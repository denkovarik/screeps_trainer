// The training run as an incrementally-steppable object, so the same loop can
// be driven flat-out by the headless CLI or one-tick-at-a-time by the live
// server (which is how you get to WATCH it learn in the room viewer).
//
// Curriculum: episodes grow the world as training progresses — more creeps
// (1 up to 6) and a growing base (spawn-only, then +extensions, +container,
// +storage), so the policy learns solo work first, then crowds and the full
// delivery-priority chain. All creeps share ONE Q-table (a creep class).
import fs from "node:fs";
import path from "node:path";
import {
  BUILDER_NUM_ACTIONS, GENERAL_NUM_ACTIONS, GENERAL_NUM_STATES, GENERALIST, HarvesterEnv, NUM_ACTIONS, NUM_STATES,
  TRANSPORTER_NUM_ACTIONS, UPGRADER_NUM_ACTIONS, bestValid, isValidAction,
  stateNames, vocabFor, type ResetOptions,
  CONSTRUCTION_WEIGHT, defenseValue, reserveBonus, SPAWN_CHARGE, WEALTH_WEIGHTS,
} from "./env.js";
import { BodyEvolver } from "./evolve.js";
import { PlacementEvolver, readProgress, type PlacementElite } from "./place.js";
import { BUILDER_FILL_ACTIONS, builderFillPhase, scriptedBuilderAction, scriptedGovernor } from "./governor.js";
import { QLearner } from "./qlearn.js";
import { BuildOrderEvolver, withPriority } from "./buildorder.js";
import { DefenseEvolver, planToJSON, type DefensePlan } from "./defense.js";
import { applySaved, configureColonySim, type Saved } from "./session.js";
import { BUILDER_ACTIONS, HARVESTER_ACTIONS, TRANSPORTER_ACTIONS, UPGRADER_ACTIONS } from "../sim/macros.js";
import { BUILD_PRIORITY, setContainerDecay, setContainerPlacer, setContainerPlacementMode, setContainerSpacing, setContainerTarget, setInvadersEnabled, setRepairSink, setTowerTarget, setUnifiedSlots, TOWER_STAGE } from "../sim/world.js";
import type { TrainInfo } from "../shared.js";

// A placement is judged by the wealth-throughput window it created (from
// its placement to the next placement or episode end); windows shorter than
// this are too noisy to count. Containers appear PRE-BUILT in training (the
// human's shortcut: we optimize positions in USE, not the build process).
const PLACEMENT_MIN_WINDOW = 600;

// The human's greedy-then-joint ladder, generated up to the game's max of
// FIVE containers (PLACE_ROUND selects the round; per-room pools PERSIST
// across rounds so nothing retrains from scratch):
//   k       -- containers 1..k-1 FROZEN at their learned bests; learn ck.
//   jointk  -- all k at start; all k pools evolve together.
// ("joint" stays as an alias for joint2.)
export const MAX_CONTAINERS = 5;
const ROUND_DEFS: Record<string, { target: number; exploring: number[];
                                    joint: boolean }> = {};
for (let k = 1; k <= MAX_CONTAINERS; k++) {
  ROUND_DEFS[String(k)] = { target: k, exploring: [k], joint: false };
  if (k >= 2) {
    ROUND_DEFS["joint" + k] = {
      target: k,
      exploring: Array.from({ length: k }, (_, i) => i + 1),
      joint: true,
    };
  }
}
ROUND_DEFS["joint"] = ROUND_DEFS["joint2"];
// TOWER round (the human's design): containers exploited at their learned
// spots, INVADERS ON, the repair-sink wall active -- the tower's position
// is what explores, judged by wealth minus hostile damage.
ROUND_DEFS["tower"] = { target: MAX_CONTAINERS, exploring: [6], joint: false };
// UNIFIED slot rounds (the human's final design): slot k decides WHICH
// structure (container or tower) AND WHERE, given slots 1..k-1 frozen.
// Invaders run from the start of every slot episode.
// sjointk rounds are the UNLEARNING mechanism (the human's question:
// "can it unlearn a bad tower spot from round 1?"): after slot k is
// learned greedily, ALL slots 1..k re-explore together -- type and
// position included -- so an early decision that turned out to poison
// the fuller base gets revised under the full current pressure. This
// mirrors the greedy+joint curriculum the container experiments
// validated (20.4 vs 12.9 for greedy-only vs joint-only; the
// alternation beat both).
for (let k = 1; k <= 6; k++) {
  ROUND_DEFS["slot" + k] = { target: k, exploring: [k], joint: false };
  if (k >= 2) {
    ROUND_DEFS["sjoint" + k] = {
      target: k,
      exploring: Array.from({ length: k }, (_, i) => i + 1),
      joint: true,
    };
  }
}
const UNIFIED_ROUNDS = new Set(Object.keys(ROUND_DEFS)
  .filter(r => r.startsWith("slot") || r.startsWith("sjoint")));
const PLACEMENT_ROUND = process.env.PLACE_ROUND || "1";
const ROUND = ROUND_DEFS[PLACEMENT_ROUND] ?? ROUND_DEFS["1"];
const ROUND_EXPLORING: Record<string, number[]> =
  Object.fromEntries(Object.entries(ROUND_DEFS).map(([k, v]) => [k, v.exploring]));
const ROUND_TARGET: Record<string, number> =
  Object.fromEntries(Object.entries(ROUND_DEFS).map(([k, v]) => [k, v.target]));

/** Table files, in TrainingRun.allTables() order (general_q.json only in --generalist mode). */
export const TABLE_FILES = ["harvester_q.json", "upgrader_q.json", "builder_q.json", "transporter_q.json", "general_q.json"];

export type EpisodeStats = {
  episode: number;
  epsilon: number;
  reward: number;
  creeps: number;
  harvesters: number;
  upgraders: number;
  builders: number;
  delivered: number;
  upgraded: number;
};

// The showcase world: the bare captured room, spawn funded, one creep.
// Everything else — swarm, base, controller level — the policies build.
// (Structures are no longer gifted: construction is a real RCL-gated,
// energy-funded sim rule now.)
export const ENDGAME: ResetOptions = {
  spawnStartsFull: true,
  flicker: false,
  creeps: 1,
};

export type Policies = {
  harvester?: QLearner;
  upgrader?: QLearner;
  builder?: QLearner;
  transporter?: QLearner;
  general?: QLearner;      // --generalist: the one shared body-aware table every creep plays
};

type Option = {
  action: number;
  state: number;
  reward: number;    // within-option discounted return
  gammaPow: number;  // gamma^k for the option so far
  ticks: number;
  fillFrom?: number; // a builder fill option (stored vs harvest): its store when chosen -- credited for what it gathers
};

// One greedy defense-plan lap every N training episodes (rl/defense.ts); DEFENSE_EVAL_EVERY=0 turns plan
// learning off (the saved/default plan is used as is). Each lap costs one full-length episode.
export const DEFENSE_EVAL_EVERY = Math.max(0, Number(process.env.DEFENSE_EVAL_EVERY || 3) || 0);

export class TrainingRun {
  readonly env: HarvesterEnv;
  readonly agent: QLearner;        // the harvester class (shared by all of that role)
  readonly upgrader: QLearner;     // the upgrader class
  readonly builder: QLearner;      // the builder class (scripted at runtime)
  readonly transporter: QLearner;  // the transporter class (learned)
  readonly general: QLearner;      // --generalist: every creep, any macro its body allows (env.ts GENERAL_*)
  readonly episodes: number;

  epsilon: number;
  readonly epsilonMin = 0.05;
  readonly epsilonDecay: number;

  episode = 1;
  finished = false;
  // Episodes where the colony lived to the planned end. In placement
  // rounds only THESE advance the round quota (the human's rule): a
  // wiped colony still reports its miserable fitness -- that is the
  // lesson -- but it doesn't count as progress, so a round cannot end
  // until the policy learns to survive the siege (i.e. builds defense).
  survivedEpisodes = 0;
  // The gene pool persists across EPISODES (that's the whole point);
  // train.ts seeds it from policies/bodies.json on --continue.
  evolver = new BodyEvolver();
  placeEvolver!: PlacementEvolver;
  placeReadonly = false;
  placeLearn = false;
  private jointPlan: { x: number; y: number }[] | null = null;
  lastEpisode: EpisodeStats | null = null;
  history: EpisodeStats[] = [];
  onEpisodeEnd: ((s: EpisodeStats) => void) | null = null;

  // Active option per creep: a macro COMMITS until the creep's abstract
  // state changes (or a tick cap). Deciding every tick made exploration
  // dither so badly the agent never completed a full load — and then
  // "deliver at partial" (Track A's under-fill bug!) looked good.
  private options = new Map<string, Option>();
  private optionRoles = new Map<string, string>(); // creep id -> role (survives death)
  private buildersFilling = new Map<string, boolean>(); // scripted-builder fill flags
  private epReward = 0;
  private static readonly OPTION_TICK_CAP = 150;   // no-op options end here
  private static readonly SPAWNER_PERIOD = 25;     // spawner decides every N ticks

  // Playback: no learning, no exploration — just the loaded policies playing
  // the endgame showcase on repeat (the spawner grows the swarm itself).
  /** A run that only PLAYS saved policies (the viewer): tables, bodies, build order and defense plan from
   *  loadSaved(), no learning. Play it with GreedyLap -- the same lap the trainer's test laps score. */
  static forReplay(roomPath: string, maxTicks: number, saved: Saved): TrainingRun {
    const run = new TrainingRun(roomPath, 0, maxTicks, saved.policies);
    run.finished = true;
    run.epsilon = 0;
    applySaved(run, saved);
    return run;
  }

  // solo: train the harvester class alone (1 creep, artificial source
  // flicker for congestion robustness, spawner untouched). joint (default):
  // train harvester + spawner together — NO artificial blocking, because
  // the swarm the spawner builds crowds the sources for real, and fake
  // blocks would poison the spawner's value estimates.
  readonly solo: boolean;

  // freezeHarvester: harvesters act greedily and learn nothing — the joint
  // stage trains ONLY the spawner against stable workers. Cures the
  // occasional collapse where exploration crowds poisoned the (already
  // good) harvester table.
  readonly freezeHarvester: boolean;

  constructor(roomPath: string, episodes = 120, maxTicks = 800, policies: Policies = {},
              epsilon0 = 1.0, solo = false, freezeHarvester = false) {
    this.solo = solo;
    this.freezeHarvester = freezeHarvester;
    // Placement evolution is PER ROOM (learned spots don't transfer between
    // room geometries): the room name keys the persisted elite pool.
    // PLACE_KEY isolates learning state (e.g. experiment arms) without
    // touching the room's main pools.
    const roomKey = process.env.PLACE_KEY
      ?? path.basename(roomPath).replace(/\.live\.json$|\.json$/, "");
    // READ-ONLY (the viewer's showcase): replay the headless trainer's
    // current learned placements, reloading them each episode; never write.
    this.placeReadonly = process.env.PLACE_READONLY === "1";
    this.placeEvolver = new PlacementEvolver(roomKey,
                                             { readonly: this.placeReadonly });
    // Round control: frozen stages exploit their learned best; the round's
    // exploring stage(s) search.
    const learnedSpot = (stage: number) => {
      const b = this.placeEvolver.best(stage);
      // prebuilt: frozen slots are the base that ALREADY exists; only the
      // slot under judgment must be built for real (hybrid mode).
      if (b) return { type: b.type ?? "container", x: b.x, y: b.y,
                      prebuilt: true };
      return this.placeEvolver.candidate(stage);
    };
    setContainerPlacer((stage) => {
      if (this.placeReadonly) {
        if (stage === 1) {
          this.placeEvolver.reload();                 // fresh state per episode
          this.placeEvolver.reloadHistoryTail();
          // Mirror the ACTIVE round's configuration (round 1 shows ONE
          // container even though later stages have data); only when no
          // round is running show everything the learning knows about.
          const prog = readProgress(this.placeEvolver.room);
          if (prog && !prog.done && Date.now() - prog.at < 60_000
              && ROUND_TARGET[prog.round] !== undefined) {
            // The SHOWCASE must replay episodes at the ACTIVE round's
            // length (10k + 5k per slot) -- it was clamped to its own
            // fixed 10k, so on screen the rounds never looked longer
            // even though the headless trainer scaled correctly (the
            // human caught this discrepancy).
            const slotN = parseInt(
              prog.round.replace("sjoint", "").replace("slot", ""), 10);
            if (Number.isFinite(slotN) && slotN >= 1) {
              this.env.maxTicks = 10_000 + 5_000 * (slotN - 1);
            }
            setContainerTarget(ROUND_TARGET[prog.round]);
            // mirror the round's timing too: only round 1 staggers; all
            // later rounds place every container at the episode start
            setContainerSpacing(prog.round === "1" ? 1000 : 0);
            const towerRound = prog.round === "tower";
            if (UNIFIED_ROUNDS.has(prog.round)) {
              setUnifiedSlots(ROUND_TARGET[prog.round] ?? 1);
              setContainerTarget(0);
              setTowerTarget(0);
              setContainerPlacementMode("hybrid");
              setInvadersEnabled(true);
              setRepairSink(true);
            } else {
              setUnifiedSlots(0);
              setTowerTarget(towerRound ? 1 : 0);
              setInvadersEnabled(towerRound);
              setRepairSink(towerRound);
            }
          } else {
            // No round running: replay the WHOLE learned pipeline the way
            // the game actually plays it (the human's request) -- typed
            // slots dropped as construction SITES, the governor hires
            // builders, transporters keep the finished tower fed against
            // the sink wall's decay, and the horde tests the result.
            configureColonySim(this.learnedLayout());      // the one colony-play setup (rl/session.ts)
          }
        }
        // alternate: even episodes replay the reigning BEST layout, odd
        // episodes replay the trainer's MOST RECENT trial -- so the human
        // sees both the answer-so-far and the live exploration. (PLACE_EVAL
        // wants pure best-layout measurements: no alternation.)
        if (process.env.PLACE_EVAL !== "1" && this.episode % 2 === 1) {
          const latest = this.placeEvolver.latestTrial(stage);
          if (latest) return latest;
        }
        return learnedSpot(stage);
      }
      // EXPLOIT mode (default -- colony training): the learned layout is
      // simply THERE, so harvesters/transporters/bodies train to best
      // leverage the containers where they actually are (the human's
      // co-adaptation loop). Only PLACE_LEARN=1 runs explore/report.
      if (!this.placeLearn) return learnedSpot(stage);
      // Diverse joint seeding (anti greedy-lock-in): a fraction of joint
      // episodes try a HYPOTHESIS layout built from distinct surrogate
      // peaks, so joint search compares basins instead of only polishing
      // the greedy-built pair. PLACE_SEED_JOINT=0 disables (experiments).
      if (ROUND.joint && stage === ROUND.exploring[0]) {
        this.jointPlan = null;
        if ((process.env.PLACE_SEED_JOINT ?? "1") === "1" && Math.random() < 0.25) {
          const plan: { x: number; y: number }[] = [];
          for (const s of ROUND.exploring) {
            const peaks = this.placeEvolver.topPeaks(s, 3, 8);
            if (peaks.length) {
              plan.push(peaks[Math.floor(Math.random() * peaks.length)]);
            }
          }
          if (plan.length === ROUND.exploring.length) this.jointPlan = plan;
        }
      }
      if (this.jointPlan && ROUND.exploring.includes(stage)) {
        return this.jointPlan[ROUND.exploring.indexOf(stage)]
          ?? this.placeEvolver.candidate(stage);
      }
      if (ROUND_EXPLORING[PLACEMENT_ROUND].includes(stage)) {
        // Container-spread constraint (the human's call: adjacent containers
        // serve the same catchment, so clustered candidates aren't even
        // worth exploring). A container candidate must sit MIN_SPREAD tiles
        // (chebyshev) from every already-frozen slot; towers are exempt --
        // defense wants to be near what it protects.
        const MIN_SPREAD = parseInt(process.env.PLACE_MIN_SPREAD ?? "8", 10);
        const prior: { x: number; y: number }[] = [];
        for (let s = 1; s < stage; s++) {
          const b = this.placeEvolver.best(s);
          if (b) prior.push({ x: b.x, y: b.y });
        }
        const farEnough = (c: { type?: string; x: number; y: number }) =>
          c.type === "tower" || prior.every(p =>
            Math.max(Math.abs(p.x - c.x), Math.abs(p.y - c.y)) >= MIN_SPREAD);
        let cand = this.placeEvolver.candidate(stage);
        for (let tries = 0; tries < 25 && !farEnough(cand); tries++) {
          cand = this.placeEvolver.candidate(stage);
        }
        return cand;
      }
      return learnedSpot(stage);
    });
    // Training-only: containers materialize fully built (positions in USE
    // are the thing under optimization). Real play still builds sites.
    setContainerPlacementMode("built");
    this.placeLearn = process.env.PLACE_LEARN === "1";
    if (this.placeLearn) {
      setContainerTarget(ROUND_TARGET[PLACEMENT_ROUND]);
      // Round 1 has a single container; later rounds place everything at
      // the episode start (frozen containers are there from tick 0).
      setContainerSpacing(PLACEMENT_ROUND === "1" ? 1000 : 0);
      const towerRound = PLACEMENT_ROUND === "tower";
      if (UNIFIED_ROUNDS.has(PLACEMENT_ROUND)) {
        setUnifiedSlots(ROUND_TARGET[PLACEMENT_ROUND]);
        setContainerTarget(0);
        setTowerTarget(0);
        // The judged slot lands as a real construction SITE (its fitness
        // pays the build cost and the builders' time); frozen slots
        // materialize built -- they were built in their own rounds.
        // sjoint rounds judge the whole CONFIGURATION in use: everything
        // pre-built (buildability was proven in the greedy rounds).
        setContainerPlacementMode(ROUND.joint ? "built" : "hybrid");
        // All slots place at episode start: only ONE slot is judged per
        // round, so staggering just eats its fitness window (slot 6 at
        // tick 3000 of 3200 could never meet the 600-tick minimum).
        setContainerSpacing(0);
        setInvadersEnabled(true);   // early invaders every episode
        // Sink wall ON while judging positions (the human's insight): a
        // tower is a PERMANENT energy liability -- wall upkeep + shooting
        // outstrip its starting tank, so transporters must keep a supply
        // line running inside the judged window, and a tower parked far
        // from the logistics core pays for its remoteness in fitness.
        setRepairSink(true);
      } else {
        setUnifiedSlots(0);
        setTowerTarget(towerRound ? 1 : 0);
        setInvadersEnabled(towerRound);
        setRepairSink(towerRound);
      }
    } else {
      // COLONY PLAY (training, test laps, the viewer -- read-only or not): the one shared setup, rl/session.ts.
      // Invaders ON (the human, 2026-07-26): creeps trained in eternal peace drifted away from correct wartime
      // behavior. Before 2026-12-08 the read-only path (branches) only applied its setup from the container
      // placer, which never fires in a room with no learned slots: no invaders, no decay.
      configureColonySim(this.learnedLayout());
    }
    console.log(`[placement] round ${PLACEMENT_ROUND}: exploring stage(s) ` +
      `${ROUND_EXPLORING[PLACEMENT_ROUND].join(",")}; pools carry ` +
      `${Object.entries(this.placeEvolver.stages).map(([s, p]) =>
        `s${s}:${(p as PlacementElite[]).reduce((a, e) => a + e.visits, 0)}t`)
        .join(" ") || "nothing yet"}`);
    this.env = new HarvesterEnv(roomPath, maxTicks);
    this.agent = policies.harvester ?? new QLearner(NUM_STATES, NUM_ACTIONS);
    this.upgrader = policies.upgrader ?? new QLearner(NUM_STATES, UPGRADER_NUM_ACTIONS);
    this.builder = policies.builder ?? new QLearner(NUM_STATES, BUILDER_NUM_ACTIONS);
    this.transporter = policies.transporter ?? new QLearner(NUM_STATES, TRANSPORTER_NUM_ACTIONS);
    this.general = policies.general ?? new QLearner(GENERAL_NUM_STATES, GENERAL_NUM_ACTIONS);
    this.episodes = episodes;
    this.epsilon = epsilon0;
    // Decay so epsilon lands near epsilonMin around 2/3 through the run.
    this.epsilonDecay = Math.pow(this.epsilonMin, 1 / Math.max(1, episodes * 0.66));
    this.env.reset(this.scenario());
  }

  // The curriculum: what the world looks like for the CURRENT episode.
  // Swarm size is NOT scheduled (the spawner owns it), and the base is NOT
  // gifted (construction is a real sim rule now) — only episode LENGTH
  // ramps, linearly from ~400 ticks to the full maxTicks: early episodes
  // iterate fast on the basics, late episodes are long enough for spawn
  // investments, construction projects, and deep economies to pay off.
  private scenario(): ResetOptions {
    const t = (this.episode - 1) / Math.max(1, this.episodes);
    // Dennis (2026-07-12; floor raised 1000 -> 3000 on 2026-07-25): the
    // colony economics (TTL waves, container cycles, and now real
    // construction projects) don't even show up in shorter laps — then
    // grows 100 ticks per episode to the full length. Placement rounds
    // SKIP the ramp: invaders only arrive after the grace period, so a
    // short episode never tests defense and would systematically judge
    // towers useless (the smoke test caught exactly this — 12 ramped
    // episodes, zero invaders ever seen).
    const minTicks = this.placeLearn
      ? this.env.defaultTicks
      : Math.min(10_000, this.env.defaultTicks);
    return {
      ticks: Math.min(this.env.defaultTicks, minTicks + 100 * (this.episode - 1)),
      // Alternate the sink regimes so upgrade states keep getting visits
      // -- but NOT in placement rounds: a 121-energy spawn (below one
      // creep's cost) breeds colonies that die at birth, and with
      // planned-window judging those corpses flooded the pools with
      // fitness ~0.04 (observed live). Placement is judged from a funded
      // start; poverty robustness is the creep curriculum's job.
      spawnStartsFull: this.placeLearn ? true : this.episode % 2 === 0,
      // Artificial source flicker DISABLED (Dennis, 2026-07-12 evening —
      // "we don't need that"): real depletion and crowding provide the
      // source-unavailable experience; the mechanism stays for --solo-style
      // experiments but no training mode turns it on.
      flicker: false,
      creeps: 1,
    };
  }

  // One WORLD tick (so a live viewer stays smooth); per-creep decisions
  // happen at option boundaries. In greedy mode, acts without learning.
  tick(): void {
    const exploring = !this.finished;

    // Workforce planning: the SCRIPTED governor (rl/governor.ts) decides
    // hiring every SPAWNER_PERIOD ticks. Deterministic and human-legible —
    // the learning lives in the creep classes. Solo mode: no hiring at all.
    if (!this.solo && this.env.world.tick % TrainingRun.SPAWNER_PERIOD === 0) {
      const order = scriptedGovernor(this.env, this.evolver);
      if (order) this.env.trySpawnWithFallback(order.body ?? order.buildIdx, order.role);
    }
    // Body evolution bookkeeping: adopt newborns, score the dead.
    this.evolver.tick(this.env.world);

    // NO auto-created sites, ever (Dennis, emphatically, 2026-07-12): a
    // construction site exists in training only if the live snapshot
    // captured one the USER placed on the real server.

    const harvestersLearn = exploring && !this.freezeHarvester;
    // Which table runs a creep, and whether that table is learning.
    const agentFor = (role: string) => GENERALIST ? this.general
      : role === "harvester" ? this.agent
      : role === "upgrader" ? this.upgrader
      : role === "transporter" ? this.transporter
      : this.builder;
    const learns = (role: string) => GENERALIST ? exploring : role === "harvester" ? harvestersLearn : exploring;

    const actions = new Map<string, number>();
    for (const c of this.env.world.creeps) {
      // Builders are SCRIPTED (no table, no learning): fill -> build while a
      // site exists, trained-harvester behavior otherwise.
      // ...except WHERE they fill (stored vs harvest), which the builder table learns like any option.
      let fillOnly = false;
      if (c.role === "builder" && !GENERALIST) {
        const scripted = scriptedBuilderAction(this.env, c, this.agent, this.buildersFilling, this.builder);
        if (!builderFillPhase(this.env, c, this.buildersFilling)) {
          this.options.delete(c.id);
          actions.set(c.id, scripted);
          continue;
        }
        fillOnly = true;
      }
      let opt = this.options.get(c.id);
      if (!opt) {
        const s = this.env.stateOf(c);
        // Masked selection: exploration and greed both pick among VALID
        // actions only (empty creeps can't "spend", full ones can't
        // "gather") — physical no-ops are unchoosable.
        const agent = agentFor(c.role);
        const vocab = vocabFor(c.role);
        const eps = learns(c.role) ? this.epsilon : 0;
        let action: number;
        if (fillOnly) {
          const [a0, a1] = BUILDER_FILL_ACTIONS;
          action = Math.random() < eps ? (Math.random() < 0.5 ? a0 : a1)
            : agent.q[s * agent.numActions + a1] > agent.q[s * agent.numActions + a0] ? a1 : a0;
        } else if (Math.random() < eps) {
          const valid = vocab.map((a, i) => isValidAction(c, a, s) ? i : -1).filter(i => i >= 0);
          action = valid.length > 0 ? valid[Math.floor(Math.random() * valid.length)] : 0;
        } else {
          action = bestValid(agent, s, c, vocab);
        }
        opt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0, fillFrom: fillOnly ? c.store : undefined };
        this.options.set(c.id, opt);
      }
      actions.set(c.id, opt.action);
    }

    const { rewards, done } = this.env.stepAll(actions);

    // Creeps that died this tick leave orphaned options: close them as
    // terminal (their reward stream ended with them). Role lookup is gone
    // with the creep, so remember it per option would be cleaner — but the
    // update targets the right table via the id prefix map kept below.
    const alive = new Map(this.env.world.creeps.map(c => [c.id, c.role]));
    for (const [id, opt] of this.options) {
      if (alive.has(id)) continue;
      const role = this.optionRoles.get(id) ?? "harvester";
      // Killed by an invader (not old age): charge what the colony lost -- the creep's remaining value --
      // so staying in harm's way is priced and running away can pay (learned fleeing, 2026-12-10).
      const lost = this.env.world.killedNow.get(id) ?? 0;
      this.env.world.killedNow.delete(id);
      if (exploring) this.epReward -= lost * DEATH_WEIGHT;
      if (learns(role)) agentFor(role).update(opt.state, opt.action, opt.reward - opt.gammaPow * lost * DEATH_WEIGHT, 0, true, opt.gammaPow);
      this.options.delete(id);
      this.optionRoles.delete(id);
    }
    for (const c of this.env.world.creeps) this.optionRoles.set(c.id, c.role);

    for (const c of this.env.world.creeps) {
      const opt = this.options.get(c.id);
      if (!opt) continue; // spawned this very tick; first decision next tick
      const r = rewards.get(c.id) ?? 0;
      opt.reward += opt.gammaPow * r;
      opt.gammaPow *= agentFor(c.role).gamma;
      opt.ticks++;
      if (exploring) this.epReward += r;

      const sNow = this.env.stateOf(c);
      const optionOver =
        sNow !== opt.state || done || opt.ticks >= TrainingRun.OPTION_TICK_CAP;
      if (optionOver) {
        if (learns(c.role) && opt.fillFrom !== undefined) {
          // A BUILDER'S FILL CHOICE (stored vs harvest) is judged on its own: the building that follows is scripted and
          // earns nothing in this table, so bootstrapping from the next state would read columns the builder never
          // uses (they sit at the optimistic init and made mining look better than withdrawing). Credit the energy
          // gathered at the building rate it's headed for, and end the option there.
          const gathered = Math.max(0, c.store - opt.fillFrom);
          agentFor(c.role).update(opt.state, opt.action, opt.reward + opt.gammaPow * gathered * CONSTRUCTION_WEIGHT, sNow, true, opt.gammaPow);
        } else if (learns(c.role)) {
          agentFor(c.role).update(opt.state, opt.action, opt.reward, sNow, done, opt.gammaPow);
        }
        this.options.delete(c.id);
      }
    }

    if (done) {
      this.evolver.flush(this.env.world); // score episode survivors
      if (exploring) {
        this.lastEpisode = {
          episode: this.episode,
          epsilon: this.epsilon,
          reward: this.epReward,
          creeps: this.env.world.creeps.length,
          harvesters: this.env.world.creeps.filter(c => c.role === "harvester").length,
          upgraders: this.env.world.creeps.filter(c => c.role === "upgrader").length,
          builders: this.env.world.creeps.filter(c => c.role === "builder").length,
          delivered: this.env.world.energyDelivered,
          upgraded: this.env.world.energyUpgraded,
        };
        this.history.push(this.lastEpisode);
        this.onEpisodeEnd?.(this.lastEpisode);
        // Placement fitness: only episodes long enough for the container to
        // be BUILT AND USED are informative (the human's requirement) --
        // short curriculum episodes train creeps but don't judge positions.
        if (this.placeLearn && !this.placeReadonly) {
          const w = this.env.world;
          const placements = w.containerPlacements ?? [];
          const exploring = ROUND_EXPLORING[PLACEMENT_ROUND];
          const wealthNow = w.energyDelivered + w.energyUpgraded
            + w.builtValue - w.hostileDamage;
          // DEATH RULE (the human's calibration, 2026-07-25): an episode
          // that doesn't reach the planned end earns NOTHING -- banked
          // controller progress doesn't count -- plus a small sting (-1),
          // so every dead episode ranks below every survivor without the
          // distortion of a huge flat penalty.
          for (let i = 0; i < placements.length; i++) {
            const stage = placements[i].stage ?? i + 1;
            if (!exploring.includes(stage)) continue;  // frozen stages aren't re-judged
            const start = placements[i];
            // In joint rounds everything lands at the start, so all windows
            // span (almost) the whole episode -- shared credit is inherent
            // to judging a configuration jointly.
            const endTick = ROUND.joint
              ? w.tick : (placements[i + 1]?.tick ?? w.tick);
            const endWealth = ROUND.joint
              ? wealthNow
              : (placements[i + 1]?.wealth ?? wealthNow);
            // Denominator = the PLANNED window, not the lived one. A colony
            // wiped mid-episode keeps the wealth it banked but pays for
            // every unlived tick; with lived-tick normalization a dense
            // layout that earned fast for 2000 peaceful ticks and then got
            // slaughtered kept its winning per-tick average (the human
            // spotted the symptom: containers clustering into a death-trap
            // core that still out-scored survivors).
            const dt = ((!ROUND.joint && placements[i + 1])
              ? placements[i + 1].tick : this.env.maxTicks) - start.tick;
            if (dt >= PLACEMENT_MIN_WINDOW) {
              this.placeEvolver.report(
                stage,
                { x: start.x, y: start.y,
                  type: (start as { type?: "container" | "tower" }).type },
                w.dead ? -1 : (endWealth - start.wealth) / dt);
            }
          }
        }
        if (!this.env.world.dead) this.survivedEpisodes++;
        this.episode++;
        this.epsilon = Math.max(this.epsilonMin, this.epsilon * this.epsilonDecay);
        if (this.placeLearn) {
          // survivor-gated rounds, with a hard cap so a hopeless policy
          // can't spin one round forever (25x the quota in attempts)
          if (this.survivedEpisodes >= this.episodes
              || this.episode > this.episodes * 25) {
            this.finished = true;
          }
        } else if (this.episode > this.episodes) {
          this.finished = true;
        }
      }
      this.epReward = 0;
      this.options.clear();
      this.buildersFilling.clear();
      if (exploring) this.buildOrder.score(this.lastEpisode?.reward ?? 0);
      // DEFENSE PLANS are judged on a GREEDY lap (current tables, no exploration), not on the exploring
      // episode: under heavy raids every exploring episode collapses whatever the plan, so their rewards
      // are noise (measured 2026-12-08: exploring 3375 vs 4202, greedy 51909 vs 3917 -- the learner picked
      // the 13x worse plan). Every DEFENSE_EVAL_EVERY episodes one extra lap plays a candidate plan.
      if (exploring && !this.solo && DEFENSE_EVAL_EVERY > 0 && this.lastEpisode &&
          this.lastEpisode.episode % DEFENSE_EVAL_EVERY === 0) {
        const plan = this.defense.choose(true);
        this.defense.score(this.greedyScore(this.env.defaultTicks, undefined, plan));
      }
      const next = this.finished ? ENDGAME : this.scenario();
      // the test lap runs HERE, after the ended episode was fully scored (placements, deaths read the
      // world) and before the next one starts: every bestEvery episodes, and on the last one
      if (this.bestEvery > 0 && !this.solo && this.lastEpisode && this.lastEpisode.episode !== this.lastChecked &&
          (this.lastEpisode.episode % this.bestEvery === 0 || this.finished)) {
        this.lastChecked = this.lastEpisode.episode;
        const r = this.checkBest();             // always (an optional-call argument is skipped with no listener)
        this.onBestCheck?.(this.lastEpisode.episode, r);
      }
      this.env.reset(next);
      this.env.world.buildOrder = this.buildOrder.choose(this.env.world, !this.finished);
      this.env.world.defensePlan = this.defense.choose(false);   // episodes play the best plan so far
    }
  }

  private placeInfoCache = "";
  private placeInfoAt = 0;

  // Placement-learning progress, formatted for the viewer's status line.
  // In showcase mode this re-reads the headless trainer's state file every
  // few seconds so the human watches the learning advance live.
  private placementProgress(): string {
    const now = Date.now();
    if (now - this.placeInfoAt > 5000) {
      if (this.placeReadonly) this.placeEvolver.reload();
      const parts: string[] = [];
      const prog = readProgress(this.placeEvolver.room);
      if (prog && Date.now() - prog.at < 60_000 && !prog.done) {
        parts.push(`ROUND ${prog.roundIndex}/${prog.roundsTotal} · ` +
                   `episode ${prog.episode}/${prog.episodes}`);
      } else if (prog?.done && prog.roundIndex === prog.roundsTotal) {
        parts.push(`ALL ${prog.roundsTotal} ROUNDS COMPLETE`);
      } else if (prog?.done) {
        parts.push(`round ${prog.roundIndex}/${prog.roundsTotal} done -- ` +
                   `next round starting`);
      }
      parts.push(`${this.placeEvolver.trials} trials`);
      for (const s of [1, 2]) {
        const pool = this.placeEvolver.stages[s] ?? [];
        const b = pool[0];
        const visits = pool.reduce((a, e) => a + e.visits, 0);
        if (b) {
          parts.push(`c${s}: best (${b.x},${b.y}) f=${b.fitness.toFixed(1)} ` +
                     `[${visits} judged]`);
        }
      }
      this.placeInfoCache = parts.join(" · ");
      this.placeInfoAt = now;
    }
    return this.placeInfoCache;
  }

  info(): TrainInfo {
    return {
      mode: this.placeReadonly ? "showcase"
        : this.finished ? "greedy" : "training",
      episode: Math.min(this.episode, this.episodes),
      episodes: this.episodes,
      epsilon: this.finished ? 0 : this.epsilon,
      lastReward: this.lastEpisode ? Math.round(this.lastEpisode.reward) : 0,
      creeps: this.env.world.creeps.length,
      placement: this.placementProgress(),
    };
  }

  policyTable(): string {
    return this.classTable(this.agent, HARVESTER_ACTIONS);
  }

  upgraderTable(): string {
    return this.classTable(this.upgrader, UPGRADER_ACTIONS);
  }

  builderTable(): string {
    return this.classTable(this.builder, BUILDER_ACTIONS);
  }

  transporterTable(): string {
    return this.classTable(this.transporter, TRANSPORTER_ACTIONS);
  }

  private classTable(agent: QLearner, actionNames: readonly string[]): string {
    const names = stateNames();
    const rows = names.map((n, s) => {
      const vals = agent.valuesFor(s).map(v => v.toFixed(1).padStart(8));
      return `  ${n.padEnd(26)} -> ${actionNames[agent.best(s)].padEnd(8)} (q: ${vals.join(" ")})`;
    });
    return [`  ${"state".padEnd(26)}    best     (q: ${actionNames.map(a => a.padStart(8)).join(" ")})`, ...rows].join("\n");
  }


  saveHarvesterPolicy(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(this.agent.toJSON()));
  }

  // BEST POLICY, not the last one (Dennis, 2026-12-06: "it should save the best policy"). The score
  // printed while training is an exploring episode (random moves, growing length), so it can't pick
  // the best tables; a greedy test lap can. Every few episodes the CURRENT tables play a fixed lap
  // with no exploration; the best-scoring copy is kept and is what gets saved at the end.
  best: { score: number; episode: number; tables: string[] } | null = null;
  /** How many learned placement slots this room has, and whether one is a tower (for PLACE_REPLAY). */
  private learnedLayout(): { slots: number; hasTower: boolean } {
    const known = Object.keys(this.placeEvolver.stages).map(Number)
      .filter(s => (this.placeEvolver.stages[s] ?? []).length > 0);
    return { slots: known.length, hasTower: known.some(st => this.placeEvolver.stages[st]?.[0]?.type === "tower") };
  }

  // which construction site the builders do first, learned per episode (rl/buildorder.ts)
  readonly buildOrder = new BuildOrderEvolver();
  // who raises ramparts/walls and how high, learned per episode the same way (rl/defense.ts)
  readonly defense = new DefenseEvolver();
  bestEvery = 10;                 // test lap every N episodes (0 = never)
  private lastChecked = -1;
  onBestCheck: ((episode: number, r: { score: number; best: number; isBest: boolean }) => void) | null = null;

  /** One greedy lap on a fixed setup (spawn full, 1 creep, the governor hiring): the creeps' total reward. */
  // ticks: the full episode length by default (Dennis, 2026-12-07): a 3000-tick lap judged only the opening of a
  // 25k-tick game, so the "best" was set at episode 40 and later, better long-game tables could never beat it
  greedyScore(ticks = this.env.defaultTicks, onProgress?: (ticksDone: number) => void, plan?: DefensePlan): number {
    const lap = new GreedyLap(this, { ticks, plan });
    while (!lap.step()) if (onProgress && lap.ticks % 2000 === 0) onProgress(lap.ticks);
    return Math.round(lap.total * 10) / 10;
  }

  /** THE STARTING TABLES SET THE BAR (Dennis, 2026-12-11): a --continue run scores the tables it starts from before
   *  learning anything, and only a test lap that BEATS that gets saved. Before this the first test lap was always "best
   *  so far", so a run that only made things worse still overwrote policies/ with its least-bad tables. Episode 0 in
   *  best = the starting tables (nothing beat them). Averaged over `laps` greedy laps. */
  seedBestFromStart(laps = 2): number {
    let sum = 0;
    for (let i = 0; i < laps; i++) sum += this.greedyScore();
    const score = Math.round(sum / laps * 10) / 10;
    this.best = { score, episode: 0, tables: this.allTables().map(q => JSON.stringify(q.toJSON())) };
    return score;
  }

  /** Test the current tables; keep a copy if they beat the best so far. Call at an episode end. */
  checkBest(): { score: number; best: number; isBest: boolean } {
    const score = this.greedyScore();
    const isBest = !this.best || score > this.best.score;
    if (isBest) {
      this.best = { score, episode: this.episode - 1, tables: this.allTables().map(q => JSON.stringify(q.toJSON())) };
    }
    // on disk at once (Dennis, 2026-12-07): a long run (25k-tick episodes, hours) can be deployed mid-way,
    // and a crash or Ctrl-C no longer loses the best tables
    if (isBest && this.autosaveDir) this.saveBestPolicies(this.autosaveDir);
    return { score, best: this.best!.score, isBest };
  }
  autosaveDir: string | null = null;     // set by server.ts / train.ts: write the best here whenever it improves

  /** Save the CURRENT tables (the end of the run) to dir, e.g. policies/final/: to compare with or deploy instead
   *  of the best snapshot. */
  saveFinalPolicies(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    this.allTables().forEach((q, i) => fs.writeFileSync(path.join(dir, TABLE_FILES[i]), JSON.stringify(q.toJSON())));
  }

  /** The tables in TABLE_FILES order: the four roles, plus the generalist table in --generalist mode. */
  allTables(): QLearner[] {
    const t = [this.agent, this.upgrader, this.builder, this.transporter];
    return GENERALIST ? [...t, this.general] : t;
  }

  /** Save the best tables seen (the current ones if none were tested): all four roles. */
  saveBestPolicies(dir: string): { episode: number | null; score: number | null } {
    fs.mkdirSync(dir, { recursive: true });
    const tables = this.best?.tables ?? this.allTables().map(q => JSON.stringify(q.toJSON()));
    tables.forEach((t, i) => fs.writeFileSync(path.join(dir, TABLE_FILES[i]), t));
    this.saveStrategy(dir);
    return { episode: this.best?.episode ?? null, score: this.best?.score ?? null };
  }

  /** The learned build order (+ the --build-priority it was trained with) and defense plan -> dir/build_order.json
   *  and dir/defense.json. One writer for train.ts, server.ts and the branch workers. */
  saveStrategy(dir: string): void {
    const order = this.buildOrder.best();
    if (order || BUILD_PRIORITY.length) fs.writeFileSync(path.join(dir, "build_order.json"), JSON.stringify({
      order: withPriority(order?.order ?? []).map(k => { const m = k.match(/^(\w+)@(\d+),(\d+)$/)!; return { type: m[1], x: +m[2], y: +m[3] }; }),
      meanReward: order ? Math.round(order.sum / order.n) : 0, episodes: order?.n ?? 0,
      priority: BUILD_PRIORITY }, null, 1));
    const plan = this.defense.best();
    if (plan) fs.writeFileSync(path.join(dir, "defense.json"), JSON.stringify({
      plan: planToJSON(plan.plan), meanReward: Math.round(plan.sum / plan.n), episodes: plan.n }, null, 1));
  }

  savePolicies(harvesterFile: string, upgraderFile?: string,
               builderFile?: string, transporterFile?: string): void {
    this.saveHarvesterPolicy(harvesterFile);
    if (upgraderFile) {
      fs.mkdirSync(path.dirname(upgraderFile), { recursive: true });
      fs.writeFileSync(upgraderFile, JSON.stringify(this.upgrader.toJSON()));
    }
    if (builderFile) {
      fs.mkdirSync(path.dirname(builderFile), { recursive: true });
      fs.writeFileSync(builderFile, JSON.stringify(this.builder.toJSON()));
    }
    if (transporterFile) {
      fs.mkdirSync(path.dirname(transporterFile), { recursive: true });
      fs.writeFileSync(transporterFile, JSON.stringify(this.transporter.toJSON()));
    }
  }
}

/** HOW A POLICY PLAYS -- the one implementation (Dennis, 2026-12-08: trainer and viewer run the same code).
 *  The trainer's test laps (greedyScore: picking the best tables, judging defense plans) and the viewer's replay
 *  (server.ts --policy) both step this, so what you watch is exactly what was scored: the ENDGAME setup, the
 *  best build order and defense plan, the governor hiring greedily every 25 ticks, builders scripted, every
 *  other creep taking its table's best valid action, no exploration and no learning. */
// A creep killed by invaders costs its remaining value (bodyCost x ttl / lifespan) in energy, valued at the spawn
// tier like the energy spent to make it (learned fleeing, 2026-12-10).
export const DEATH_WEIGHT = SPAWN_CHARGE;

export class GreedyLap {
  total = 0;               // the creeps' summed reward, as the training score sums it, + the defense stock's change
  ticks = 0;
  private defensePrev = 0; // wall/rampart value last tick (env.defenseValue): no creep earns the tower's repairs,
                           // so the lap adds the stock's change itself -- that is what lets defense plans compete
  private spawnSpentPrev = 0;  // spawning charged (env SPAWN_CHARGE) and the reserve paid (env reserveBonus), the
                               // same way: Dennis 2026-12-10, do more with less and keep energy banked
  private towerSpentPrev = 0;
  private killedPrev = 0;     // ...and creeps lost to invaders (their remaining value), as training charges them // ...and charges what the towers burn: the haulers were already paid for delivering
                              // that energy (tower tier), so unpriced it made every tower repair count twice
  done = false;
  private readonly filling = new Map<string, boolean>();

  private readonly maxTicks: number;
  private readonly hiring: boolean;

  /** opts: ticks (default the episode length), plan (default the best defense plan), setup (default ENDGAME),
   *  hiring (default on unless solo) -- train.ts's diagnostic evals vary the setup; scoring and the viewer don't. */
  constructor(private readonly run: TrainingRun,
              opts: { ticks?: number; plan?: DefensePlan; setup?: ResetOptions; hiring?: boolean } = {}) {
    this.maxTicks = opts.ticks ?? run.env.defaultTicks;
    this.hiring = opts.hiring ?? !run.solo;
    run.env.reset(opts.setup ?? ENDGAME);   // the same setup as the end-of-training showcase (no flicker)
    run.env.world.buildOrder = run.buildOrder.choose(run.env.world, false);   // the best order so far
    run.env.world.defensePlan = opts.plan ?? run.defense.choose(false);       // and the best defense plan
    this.defensePrev = defenseValue(run.env.world);
    this.towerSpentPrev = run.env.world.towerEnergySpent;
    this.spawnSpentPrev = run.env.world.energySpentSpawning;
    this.killedPrev = run.env.world.killedValue;
  }

  /** One world tick. Returns true when the lap is over (the episode ended or maxTicks reached). */
  step(): boolean {
    if (this.done) return true;
    const run = this.run, env = run.env;
    if (this.hiring && env.world.tick % 25 === 0) {
      const order = scriptedGovernor(env, run.evolver, true);
      if (order) env.trySpawnWithFallback(order.body ?? order.buildIdx, order.role);
    }
    const acts = new Map<string, number>();
    for (const c of env.world.creeps) {
      if (c.role === "builder" && !GENERALIST) {
        acts.set(c.id, scriptedBuilderAction(env, c, run.agent, this.filling, run.builder));
        continue;
      }
      const agent = GENERALIST ? run.general : c.role === "harvester" ? run.agent
        : c.role === "transporter" ? run.transporter : run.upgrader;
      acts.set(c.id, bestValid(agent, env.stateOf(c), c, vocabFor(c.role)));
    }
    const r = env.stepAll(acts);
    for (const v of r.rewards.values()) this.total += v;
    const dv = defenseValue(env.world);
    const rp = env.rewardParts, add = (k: string, v: number) => { if (v) rp[k] = (rp[k] ?? 0) + v; };
    add("lap:defense", dv - this.defensePrev);
    add("lap:tower", -(env.world.towerEnergySpent - this.towerSpentPrev) * WEALTH_WEIGHTS.tower);
    add("lap:spawning", -(env.world.energySpentSpawning - this.spawnSpentPrev) * SPAWN_CHARGE);
    add("lap:reserve", reserveBonus(env.world));
    add("lap:killed", -(env.world.killedValue - this.killedPrev) * DEATH_WEIGHT);
    this.total += dv - this.defensePrev;
    this.defensePrev = dv;
    this.total -= (env.world.towerEnergySpent - this.towerSpentPrev) * WEALTH_WEIGHTS.tower;
    this.towerSpentPrev = env.world.towerEnergySpent;
    this.total -= (env.world.energySpentSpawning - this.spawnSpentPrev) * SPAWN_CHARGE;
    this.spawnSpentPrev = env.world.energySpentSpawning;
    this.total += reserveBonus(env.world);
    this.total -= (env.world.killedValue - this.killedPrev) * DEATH_WEIGHT;
    this.killedPrev = env.world.killedValue;
    env.world.killedNow.clear();   // nobody learns in a test lap
    this.ticks++;
    if (r.done || this.ticks >= this.maxTicks) this.done = true;
    return this.done;
  }
}
