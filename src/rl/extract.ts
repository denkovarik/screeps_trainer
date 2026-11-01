// EXTRACTION MODE (Dennis, 2026-10-24): one module, one number.
//
// Score = WEALTH created per tick. Every unit of energy counts ONCE at the
// same weight wherever it sits -- spawn, extension, container, on the
// floor, in a creep, or converted into controller progress -- minus a
// per-creep upkeep. Equal weights everywhere means moving energy around is
// worth nothing (no arbitrage: hand-tiered prices bred it every time they
// were tried); only MINING creates value, and only decay, creep purchases,
// construction and upkeep destroy it. Upgrading is a neutral conversion
// that pays off through what it unlocks (RCL2 -> extensions -> a 550-energy
// spawn budget -> real miner bodies) -- exactly the real game's incentive.
// Upkeep ("incentive to minimize the number of creeps") is grounded in CPU:
// every live creep costs ~0.2 CPU of a 20-CPU tick.
//
// What is a RULE and what is LEARNED (Dennis's split, 2026-10-24):
//   RULES (measurement, not search -- they port to the live bot as-is):
//   * roads are a SPANNING TREE over the known destinations (spawn, each
//     source's container tile, the controller), grown Prim-style from the
//     spawn so branches reuse existing road: each edge is the cheapest path
//     where a tile costs its build price (plain 300, swamp 1500, existing
//     road 0) plus a per-tile travel term. Heavy travel value -> straight
//     through the swamp (a paved swamp is as fast as paved plain); low ->
//     the cheap detour. The travel term is the learned knob. (Dennis's
//     design, 2026-10-24; the traffic heatmap stays in the sim for a later
//     refinement pass.)
//   * a source's container tile is the adjacent tile nearest the spawn;
//   * extensions ring the spawn two tiles out, when RCL2 lands.
//   LEARNED -- one generic KNOB abstraction, each knob a small bandit; one
//   knob explores per episode (UCB), the rest play their best arm, and the
//   explored arm is credited with the whole episode's score:
//   * workforce quotas: how many miners / haulers / upgraders / builders
//     to keep alive (the spawn rule just refills the biggest deficit);
//   * whether extensions get built; how aggressively to pave; single or
//     double lanes. (Containers are a RULE: one per source.)
//   * BODIES keep evolving in the BodyEvolver gene pool (output per tick).
import * as fs from "node:fs";
import * as path from "node:path";
import type { CreepIntent, CreepRole, SimCreep, TrainInfo } from "../shared.js";
import { DEFENSE_TYPES, RAMPART_DECAY, TOWER_REPAIR_POWER, loadWorld, stepWorld, placeSite, trySpawnCreep, bodyCostOf, siteCost,
         type World } from "../sim/world.js";
import { fieldTo, moveToward, chebyshev, type Target } from "../sim/macros.js";
import { idx, inBounds, weightedField, tracePath, BLOCKED } from "../sim/path.js";
import { BodyEvolver, setCarrylessMiners, type Elite } from "./evolve.js";
import { BuilderPolicy, BUILD_ORDERS, BUILDER_OPTIONS, OPT_BUILD, OPT_FETCH_SOURCE, OPT_FETCH_STORE,
         OPTION_TICK_CAP, STORE_MIN, SPAWN_MIN, COST_EDGES, NEAR_EDGES, costBucket, encodeBuilderState,
         handRuleOption, builderModeFromEnv, pickSite, validOptions, bucketClass, sampleSite, nearestCandidates, SWAMP_ROAD_COST, siteBucket,
         type BuilderFeatures, type BuilderCosts, type BuilderMode, type BuildOrder } from "./builder_policy.js";
import { BuildPlanner, PLAN_CLASSES, PLANNER_OPTION_CAP, BANK_CAPPED, fractionBucket, encodePlannerState,
         type PlannerFeatures } from "./build_planner.js";
import { RCL_LIMITS, setInvadersEnabled, setInvaderMode, setContainerDecay, TOWER_RESERVE, BUILD_COSTS } from "../sim/world.js";

// Room hazards the real game has and the tower answers: invader raids
// (harvest-triggered, like the server) and container decay. On by default
// in extraction mode so a tower is priced at what it saves; EXTRACT_HAZARDS=off
// reproduces the hazard-free numbers of 2026-10-24/25.
export const HAZARDS = (process.env.EXTRACT_HAZARDS ?? "on").toLowerCase() !== "off";
import { HaulerPolicy, HAULER_OPTIONS, H_LOAD_NEAREST, H_LOAD_FULLEST, H_WAIT, H_DUMP_BASE, H_DUMP_BUFFER, H_DUMP_TOWER,
         HAULER_OPTION_CAP, WAIT_TICKS, BASE_EDGES, BUFFER_EDGES, AMOUNT_EDGES, TOWER_EDGES, REPAIR_EDGE, maintenanceShaping,
         levelBucket, encodeHaulerState,
         validHaulerOptions, haulerModeFromEnv, type HaulerFeatures, type HaulerContext, type HaulerMode } from "./hauler_policy.js";

export const SPAWN_PERIOD = 25;
// travel value per road tile for the spanning-tree planner, by knob arm
// A swamp road costs 1200 more than a plain one, so: "detour" (300) walks
// up to 4 extra tiles to skip one swamp tile, "mixed" (1500) is roughly
// indifferent, "straight" (6000) is the true shortest path, swamp or not.
export const ROAD_LAMBDA: Record<string, number> = { detour: 300, mixed: 1500, straight: 6000 };
export const ROAD_BATCH = 8;   // road sites laid per batch
// heat-map roads: payback horizon per arm (ticks); a tile is paved when
// (fatigue it costs now - 1 on road) x loaded steps/tick x payback >= its price
export const HEAT_ARMS = ["none", "20k", "10k", "5k"] as const;
export const HEAT_PAYBACK: Record<string, number> = { none: 0, "20k": 20000, "10k": 10000, "5k": 5000 };
export const HEAT_PERIOD = 2000;   // ticks between heat-map placement passes (and the bot's decay period)
export const HEAT_WARMUP = 2000;   // ticks of traffic before the first pass
export const UPKEEP_PER_CREEP_TICK = parseFloat(process.env.EXTRACT_UPKEEP ?? "0.1");
const EXTENSION_RING = 2;
const MIN_PILE = 10;
const SPAWN_ORDER: CreepRole[] = ["harvester", "transporter", "upgrader", "builder"];
export const SITE_PRIORITY: Record<string, number> = { container: 0, road: 1, extension: 2 };

type Mode = "load" | "dump";

export type EpisodeStats = {
  episode: number; epsilon: number; reward: number; creeps: number;
  harvesters: number; upgraders: number; builders: number; delivered: number; upgraded: number;
  netPerTick: number; minedPerTick: number; haulers: number; ticks: number;
  upkeep: number; avgCreeps: number; rcl: number;
  built: { container: number; road: number; extension: number; tower: number };
  explored: string | null;
  roadBlocks: number;   // creep-ticks stuck while standing ON a road (lane blocking)
  // the builder class's own report card: construction progress per
  // builder-tick, how it chose to refuel, and the colony's build order
  builderEff: number;
  builderPicks: Record<string, number>;
  buildOrder: string;
  plannerPicks: Record<string, number>;   // classes the build planner chose (when it was in charge)
  haulerEff: number;                      // need-weighted energy delivered per hauler-tick
  haulerPicks: Record<string, number>;
  // maintenance, time-averaged over the episode (-1 when the room had none):
  // tower fill fraction and mean health of the decaying structures
  towerFillAvg: number; healthAvg: number;
  // miner-ticks spent beside a DRY source (nothing to mine) over all miner-ticks:
  // the waste an over-sized miner quota buys (Dennis, 2026-10-26: "the source
  // runs out and the miners just stand around")
  minerIdle: number;
  // the hazards (on unless EXTRACT_HAZARDS=off): raids landed, invaders the
  // tower shot, wealth the invaders destroyed, containers that decayed away
  raids: number; invadersKilled: number; hostileDamage: number; containersLost: number;
};

// One committed hauler option (semi-MDP), with the per-creep counters its
// reward is computed from and the target the trip committed to.
type HOpt = { action: number; state: number; reward: number; gammaPow: number; ticks: number; loaded: boolean;
              targetId: string | null };
// per-transporter delivery counters at the last tick, for the need-weighted
// value stream (kept for EVERY transporter, scripted or learned, so the two
// classes are measured alike)
type HCounters = { base: number; tower: number; cont: number; fillDep: number; wCont: number; fillW: number };

// One committed builder option (semi-MDP): the decision, the state it was
// taken in, the discounted return so far, and the trip's chosen targets.
type BOpt = { action: number; state: number; reward: number; gammaPow: number; ticks: number;
              lastProgress: number; siteId: string | null; sourceId: string | null; loaded: boolean };

// ---------------------------------------------------------------- geometry
function walkableAround(world: World, cx: number, cy: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const x = cx + dx, y = cy + dy;
    if (inBounds(x, y) && world.nav[idx(x, y)] !== 1) out.push({ x, y });
  }
  return out;
}

function spawnOf(world: World) {
  return world.room.structures.find(s => s.type === "spawn")!;
}

function bankEnergy(world: World): number {
  let t = 0;
  for (const s of world.room.structures) {
    if (s.type === "spawn" || s.type === "extension") t += world.structureEnergy.get(s.id)?.energy ?? 0;
  }
  return t;
}

function bankCapacity(world: World): number {
  let t = 0;
  for (const s of world.room.structures) {
    if (s.type === "spawn" || s.type === "extension") t += world.structureEnergy.get(s.id)?.capacity ?? 0;
  }
  return t;
}

// Free capacity in towers (counted as base need for the hauler's reward).
function towerFree(world: World): number {
  let t = 0;
  for (const s of world.room.structures) {
    if (s.type !== "tower") continue;
    const st = world.structureEnergy.get(s.id);
    if (st) t += Math.max(0, st.capacity - st.energy);
  }
  return t;
}

// Wealth: all energy in the room at equal weight + controller progress,
// minus REPAIR DEBT (Dennis, 2026-10-26: "a penalty if the structures are
// allowed to decay too much"): the hits a decaying structure is missing,
// priced at its build cost per hit -- a half-decayed container is 2,500
// energy of debt, and a tower shot that restores 800 hits pays 16 of it
// off for 10 energy. Decay now costs the colony as it happens, not only
// when the container finally collapses.
// EXTRACT_UPGRADE_W (default 1): what a unit of controller progress is worth
// against a unit of banked energy. At 1 upgrading is the only unbounded sink
// that costs the score nothing, which is why the quota knobs lean on
// upgraders (Dennis, 2026-10-26: "I feel like our system is over-rewarding
// upgrading the controller"); lower it to test that.
export const UPGRADE_W = parseFloat(process.env.EXTRACT_UPGRADE_W ?? "1");
export function wealth(world: World): number {
  let w = 0;
  for (const st of world.structureEnergy.values()) w += st.energy;
  for (const d of world.dropped) w += d.amount;
  for (const c of world.creeps) w += c.store;
  return w + UPGRADE_W * world.energyUpgraded - repairDebt(world) + defenseAsset(world);
}
// Wall/rampart hits as an ASSET at the tower's repair price (10 energy per
// 800 hits): energy the tower turns into wall is not lost to the score, so
// leveling the walls (Dennis's model) is score-neutral near the tower and
// the trainer never learns to starve the tower to protect the score.
export const REPAIR_PRICE_PER_HIT = 10 / TOWER_REPAIR_POWER;
export function defenseAsset(world: World): number {
  let a = 0;
  for (const s of world.room.structures) {
    if (!DEFENSE_TYPES.has(s.type)) continue;
    const hp = world.structureHits.get(s.id);
    if (hp) a += REPAIR_PRICE_PER_HIT * hp.hits;
  }
  return a;
}
export function repairDebt(world: World): number {
  let debt = 0;
  for (const s of world.room.structures) {
    const hp = world.structureHits.get(s.id);
    if (!hp || hp.hitsMax <= 0) continue;
    // decaying structures only: missing hits at the build price per hit
    // (walls/ramparts have no "full" -- see defenseAsset)
    if (DEFENSE_TYPES.has(s.type)) continue;
    debt += (BUILD_COSTS[s.type] ?? 0) * (hp.hitsMax - hp.hits) / hp.hitsMax;
  }
  return debt;
}

// The room's maintenance picture: tower fill (mean over towers; null without
// one), the emptiest tower, whether any tower has room, and the health of the
// decaying structures (mean and worst; null when nothing decays).
export type Maintenance = { towerFrac: number | null; lowestTower: Target | null; towerFree: boolean;
                            healthFrac: number | null; worstHealth: number | null };
export function maintenance(world: World): Maintenance {
  let tSum = 0, tN = 0, lowest: Target | null = null, lowestFrac = Infinity, towerFree = false;
  let hSum = 0, hN = 0, worst: number | null = null;
  for (const s of world.room.structures) {
    if (s.type === "tower") {
      const se = world.structureEnergy.get(s.id);
      if (!se || se.capacity <= 0) continue;
      const frac = se.energy / se.capacity;
      tSum += frac; tN++;
      if (se.energy < se.capacity) towerFree = true;
      if (frac < lowestFrac) { lowestFrac = frac; lowest = { id: s.id, x: s.x, y: s.y }; }
    }
    const hp = world.structureHits.get(s.id);
    if (hp && hp.hitsMax > 0) {
      // health = the DECAYING structures' fraction of full; walls have no
      // "full" and are left out, a rampart counts only while it is about to
      // decay away (then as 0 -- urgent)
      if (s.type === "constructedWall") continue;
      if (s.type === "rampart") { if (hp.hits > RAMPART_DECAY) continue; hSum += 0; hN++; worst = 0; continue; }
      const frac = hp.hits / hp.hitsMax;
      hSum += frac; hN++;
      if (worst === null || frac < worst) worst = frac;
    }
  }
  return { towerFrac: tN ? tSum / tN : null, lowestTower: lowest, towerFree,
           healthFrac: hN ? hSum / hN : null, worstHealth: worst };
}

// The container tile for a source: adjacent, nearest the spawn by path.
export function containerTileFor(world: World, src: { id: string; x: number; y: number }) {
  const sp = spawnOf(world);
  const field = fieldTo(world, sp.id, sp.x, sp.y);
  return walkableAround(world, src.x, src.y)
    .filter(t => field[idx(t.x, t.y)] >= 0)
    .reduce<{ x: number; y: number } | null>((b, t) =>
      !b || field[idx(t.x, t.y)] < field[idx(b.x, b.y)] ? t : b, null);
}

// ------------------------------------------------------------------ knobs
export type Arm = { key: string; n: number; mean: number };
export type Knob = { name: string; arms: Arm[] };

// A set of independent small bandits. plan(): one knob explores (UCB over
// its arms, untried first), the others exploit. report(): credit the
// explored arm with the episode's score (running mean, then EMA).
export const SPAWN_WAIT_ARMS = ["0", "0.5", "0.8", "1"] as const;

export class Knobs {
  knobs: Knob[] = [];
  readonly C = 1.0;

  add(name: string, keys: string[]): void {
    this.knobs.push({ name, arms: keys.map(k => ({ key: k, n: 0, mean: 0 })) });
  }

  best(k: Knob): Arm {
    const tried = k.arms.filter(a => a.n > 0);
    if (tried.length === 0) return k.arms[0];
    return tried.reduce((b, a) => a.mean > b.mean ? a : b);
  }

  private ucb(k: Knob): Arm {
    const untried = k.arms.filter(a => a.n === 0);
    if (untried.length > 0) return untried[Math.floor(Math.random() * untried.length)];
    const N = k.arms.reduce((s, a) => s + a.n, 0);
    const score = (a: Arm) => a.mean + this.C * Math.sqrt(2 * Math.log(N) / a.n);
    return k.arms.reduce((b, a) => score(a) > score(b) ? a : b);
  }

  plan(explore: boolean): { picks: Map<string, string>; explored: string | null } {
    const picks = new Map<string, string>();
    // EXTRACT_EXPLORE=roads,lanes narrows exploration to those knobs: after a
    // regime change (ruins added 2026-10-24) the stale arms of a knob never
    // get re-measured on their own -- UCB keeps re-sampling the leader -- so
    // reset their stats and point all exploration at them for a while.
    const only = (process.env.EXTRACT_EXPLORE ?? "").split(",").map(s => s.trim()).filter(Boolean);
    const pool = only.length ? this.knobs.filter(k => only.includes(k.name)) : this.knobs;
    const ex = explore && pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
    for (const k of this.knobs) picks.set(k.name, (k === ex ? this.ucb(k) : this.best(k)).key);
    return { picks, explored: ex?.name ?? null };
  }

  report(name: string, key: string, score: number): void {
    const arm = this.knobs.find(k => k.name === name)?.arms.find(a => a.key === key);
    if (!arm) return;
    arm.n++;
    arm.mean += (score - arm.mean) / Math.min(arm.n, 20);
  }

  summary(): string {
    return this.knobs.map(k => {
      const b = this.best(k);
      const n = k.arms.reduce((s, a) => s + a.n, 0);
      return `${k.name}=${b.key}(${b.mean.toFixed(2)},n${n})`;
    }).join("  ");
  }

  table(): string {
    return this.knobs.map(k => `  ${k.name.padEnd(14)} ` + k.arms.map(a =>
      `${a.key}:${a.n ? a.mean.toFixed(2) : "-"}(${a.n})`).join("  ")).join("\n");
  }

  toJSON() { return this.knobs; }
  load(saved: Knob[] | undefined): void {
    if (!saved) return;
    for (const k of this.knobs) {
      const old = saved.find(s => s.name === k.name);
      for (const arm of k.arms) {
        const o = old?.arms.find(a => a.key === arm.key);
        if (o) { arm.n = o.n; arm.mean = o.mean; }
      }
    }
  }
}

// --------------------------------------------------------------- the run
export class ExtractRun {
  readonly roomPath: string;
  readonly room: string;
  readonly episodes: number;
  readonly maxTicks: number;
  readonly solo = false;
  env: { world: World };
  evolver: BodyEvolver;
  knobs = new Knobs();
  epsilon: number;            // probability an episode explores a knob
  episode = 0;
  finished = false;
  lastEpisode: EpisodeStats | null = null;
  history: EpisodeStats[] = [];
  onEpisodeEnd: ((s: EpisodeStats) => void) | null = null;
  readonly saveFile: string;

  private slots = 0;
  private startWealth = 0;
  private upkeep = 0;
  private creepTicks = 0;
  private roadBlocks = 0;
  private roadQueue: number[][] = [];   // planned corridors, laid one at a time
  private extensionsPlaced = false;
  private explored: string | null = null;
  private picks = new Map<string, string>();
  private modes = new Map<string, Mode>();
  private spots = new Map<string, { x: number; y: number }>();
  private episodesDone = 0;
  readonly readonly = !!(process.env.EXTRACT_READONLY || process.env.PLACE_READONLY);
  private saveMtime = 0;
  // the learnable builder class (builder_policy.ts); one table may be shared
  // by several rooms' runs so it trains across rooms
  builder: BuilderPolicy;
  readonly builderMode: BuilderMode;
  private bopts = new Map<string, BOpt>();
  private builderTicks = 0;
  private builderProgress = 0;
  // the build planner (build_planner.ts): which structure CLASS the builders
  // work next. EXTRACT_PLANNER=learn trains it every episode (regardless of
  // the buildOrder knob); otherwise it plays only when the knob's arm is
  // "learned", greedily.
  planner: BuildPlanner;
  readonly plannerLearns = (process.env.EXTRACT_PLANNER ?? "").toLowerCase() === "learn";
  private popt: { action: number; state: number; reward: number; gammaPow: number; ticks: number;
                  builtAtStart: number; rcl: number } | null = null;
  private lastWealth = 0;
  private roadPlanTiles = new Set<number>();
  // the learnable hauler class (hauler_policy.ts)
  hauler: HaulerPolicy;
  readonly haulerMode: HaulerMode;
  private hopts = new Map<string, HOpt>();
  private hlast = new Map<string, HCounters>();
  private haulerTicks = 0;
  private haulerValue = 0;
  // maintenance averages for the episode report (tower fill, structure health)
  private towerFillSum = 0; private towerTicks = 0; private healthSum = 0; private healthTicks = 0;
  private minerTicks = 0; private minerIdleTicks = 0;

  constructor(roomPath: string, episodes = 300, maxTicks = 10000,
              opts: { resume?: boolean; epsilon?: number; builder?: BuilderPolicy; planner?: BuildPlanner; hauler?: HaulerPolicy } = {}) {
    this.roomPath = roomPath;
    this.room = path.basename(roomPath).replace(/\.live\.json$|\.json$/, "");
    this.episodes = episodes;
    this.maxTicks = maxTicks;
    this.saveFile = path.resolve(process.cwd(), `policies/extract.${this.room}.json`);
    setCarrylessMiners(true);
    this.evolver = new BodyEvolver();
    const probe = loadWorld(roomPath, { autoPlace: false });
    this.slots = probe.room.sources.reduce((s, src) => s + walkableAround(probe, src.x, src.y).length, 0);
    // the knobs: workforce quotas + layout yes/no + paving aggressiveness
    const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => String(lo + i));
    this.knobs.add("miners", range(1, Math.max(1, this.slots)));
    this.knobs.add("haulers", range(0, 6));
    this.knobs.add("upgraders", range(0, 6));
    // builders exist only while sites exist (spawn rule); the knob decides
    // how many -- never zero, or nothing ever finishes and no construction
    // arm can earn its score (seen 2026-10-24: zero won, nothing got built)
    this.knobs.add("builders", range(1, 3));
    // how full the bank must be before a NON-emergency spawn (a class with no
    // members spawns at once with whatever is affordable): bigger bodies vs
    // sooner bodies, learned (Dennis 2026-10-26: "optimize bodies by the
    // energy available, but still spawn when a class is missing")
    this.knobs.add("spawnWait", [...SPAWN_WAIT_ARMS]);
    this.knobs.add("extensions", ["none", "ring"]);
    // road network: none, or a spanning tree weighted cheap/balanced/direct
    this.knobs.add("roads", ["none", "detour", "mixed", "straight"]);
    // double lanes (Dennis, 2026-10-24): a parallel tile beside every road
    // tile so a blocked lane doesn't force the creep behind into the swamp
    this.knobs.add("lanes", ["1", "2"]);
    // build ORDER (2026-10-25): a colony decision -- the value of an
    // extension is a bigger spawn budget later, which no builder's own
    // reward can see -- so it is a knob credited with the episode score.
    // Train it at the 60k-tick horizon like roads: it is an investment.
    this.knobs.add("buildOrder", [...BUILD_ORDERS]);
    // HEAT-MAP ROADS (Dennis, 2026-10-25): once the planned network is laid,
    // pave where loaded creeps actually walk. The arm is the PAYBACK horizon
    // in ticks a tile must repay its build price within (saved fatigue per
    // tick x payback >= price), or none. Trained at the 60k horizon.
    this.knobs.add("heatRoads", [...HEAT_ARMS]);
    this.epsilon = opts.epsilon ?? 0.8;
    this.builderMode = builderModeFromEnv();
    this.builder = opts.builder ?? new BuilderPolicy(undefined, this.readonly || this.builderMode !== "learned");
    this.planner = opts.planner ?? new BuildPlanner(undefined, this.readonly || !this.plannerLearns);
    this.haulerMode = haulerModeFromEnv();
    this.hauler = opts.hauler ?? new HaulerPolicy(undefined, this.readonly || this.haulerMode !== "learned");
    if (opts.resume !== false) this.loadSave();
    // SHOWCASE (viewer while a headless run trains): play the save's best
    // arms and champion bodies, never write the save, and re-read it at
    // every episode start so the picture follows the headless trainer.
    if (this.readonly) this.finished = true;
    this.env = { world: probe };
    this.startEpisode();
  }

  private loadSave(): void {
    if (!fs.existsSync(this.saveFile)) return;
    const m = fs.statSync(this.saveFile).mtimeMs;
    if (m === this.saveMtime) return;
    this.saveMtime = m;
    const saved = JSON.parse(fs.readFileSync(this.saveFile, "utf8"));
    if (saved.bodies) this.evolver = new BodyEvolver(saved.bodies as Record<string, Elite[]>);
    this.knobs.load(saved.knobs);
    this.episodesDone = saved.episodesDone ?? 0;
  }

  // ---- episode lifecycle ----
  // Knob arms an evaluation PINS (eval_order.ts): re-applied after every
  // save reload, because a readonly run re-reads the save whenever a
  // concurrent training process rewrites it -- which silently un-pinned the
  // arm after episode 1 (2026-10-25: a "ranking" of 8 arms that all played
  // the knob's best arm).
  readonly pins = new Map<string, string>();
  private applyPins(): void {
    for (const [name, arm] of this.pins) {
      const knob = this.knobs.knobs.find(k => k.name === name);
      if (!knob) continue;
      for (const a of knob.arms) { a.n = a.key === arm ? 1 : 0; a.mean = a.key === arm ? 1 : 0; }
    }
  }

  private startEpisode(): void {
    if (this.readonly) { try { this.loadSave(); } catch { /* mid-write; next episode */ } }
    this.applyPins();
    const world = loadWorld(this.roomPath, { autoPlace: false });   // nothing gets built here that this module didn't decide
    setInvadersEnabled(HAZARDS);
    setInvaderMode("harvest");
    setContainerDecay(HAZARDS);
    this.env.world = world;
    this.modes.clear();
    this.spots.clear();
    const { picks, explored } = this.knobs.plan(!this.finished && Math.random() < this.epsilon);
    this.picks = picks;
    this.explored = explored;
    this.ensureContainerSites(world);
    const roadsArm = this.picks.get("roads") ?? "none";
    const corridors = roadsArm === "none" ? []
      : this.planRoads(world, ROAD_LAMBDA[roadsArm], this.picks.get("lanes") === "2");
    this.roadQueue = corridors.length ? this.batchRoads(world, corridors) : [];
    this.roadPlanTiles = new Set(corridors.flat());
    this.popt = null;
    this.planner.resetPicks();
    if (this.readonly) { try { this.planner.load(); } catch { /* mid-write */ } }
    this.hopts.clear();
    this.hlast.clear();
    this.haulerTicks = 0;
    this.haulerValue = 0;
    this.towerFillSum = 0; this.towerTicks = 0; this.healthSum = 0; this.healthTicks = 0;
    this.minerTicks = 0; this.minerIdleTicks = 0;
    this.hauler.resetPicks();
    if (this.readonly) { try { this.hauler.load(); } catch { /* mid-write */ } }
    this.startWealth = wealth(world);
    this.lastWealth = this.startWealth;
    this.upkeep = 0;
    this.creepTicks = 0;
    this.roadBlocks = 0;
    this.extensionsPlaced = false;
    this.bopts.clear();
    this.lastSite.clear();
    this.builderTicks = 0;
    this.builderProgress = 0;
    this.builder.resetPicks();
    if (this.readonly) { try { this.builder.load(); } catch { /* mid-write */ } }
  }

  // one container per source, always (Dennis: "the minimum number of
  // containers should be the number of sources") -- on the adjacent tile
  // nearest the spawn, unless one already stands there or is sited. Re-run
  // during the episode too: a container that decayed away gets re-ordered,
  // as the bot's construct() does every spawn period.
  private ensureContainerSites(world: World): void {
    for (const src of world.room.sources) {
      const has = world.room.structures.some(st => st.type === "container" && chebyshev(st.x, st.y, src.x, src.y) <= 1)
        || world.constructionSites.some(st => st.type === "container" && chebyshev(st.x, st.y, src.x, src.y) <= 1);
      if (has) continue;
      const t = containerTileFor(world, src);
      if (t) placeSite(world, "container", t.x, t.y);
    }
  }

  buildOrder(): BuildOrder {
    return (this.picks.get("buildOrder") as BuildOrder | undefined) ?? "container-road-ext";
  }

  quota(role: CreepRole): number {
    const key = role === "harvester" ? "miners" : role === "transporter" ? "haulers"
      : role === "upgrader" ? "upgraders" : "builders";
    return parseInt(this.picks.get(key) ?? "0", 10);
  }

  // RCL2 unlocks five extensions: the "ring" arm drops their sites on the
  // free tiles two out from the spawn the moment the level lands.
  private maybePlaceExtensions(world: World): void {
    if (this.extensionsPlaced || world.controllerLevel < 2) return;
    this.extensionsPlaced = true;
    if (this.picks.get("extensions") !== "ring") return;
    const sp = spawnOf(world);
    let placed = 0;
    for (let dy = -EXTENSION_RING; dy <= EXTENSION_RING && placed < 5; dy++) {
      for (let dx = -EXTENSION_RING; dx <= EXTENSION_RING && placed < 5; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== EXTENSION_RING) continue;
        if (placeSite(world, "extension", sp.x + dx, sp.y + dy)) placed++;
      }
    }
  }

  // Road network = spanning tree over destinations, grown from the spawn.
  // Tile weight: build price (0 if already road / already in the network)
  // + lambda per tile for the travel it will carry. Prim's order: always
  // connect the destination the current network can reach most cheaply, so
  // later branches ride existing road instead of paving a parallel one.
  // Returns the corridors in build order (nearest destination first); the
  // caller lays them one at a time -- a builder finishing one corridor
  // before the next appears, instead of the whole network as ghosts on
  // tick 1 (Dennis, 2026-10-24).
  private planRoads(world: World, lambda: number, doubleLane = false): number[][] {
    const corridors: number[][] = [];
    const sp = spawnOf(world);
    const spawnField = fieldTo(world, sp.id, sp.x, sp.y);
    const dests: number[] = [];
    for (const src of world.room.sources) {
      const t = containerTileFor(world, src);
      if (t) dests.push(idx(t.x, t.y));
    }
    { // controller: the tile within upgrade range nearest the spawn by path
      const ctrl = world.room.controller;
      let best = -1, bestD = Infinity;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const x = ctrl.x + dx, y = ctrl.y + dy;
        if (!inBounds(x, y) || world.nav[idx(x, y)] === 1) continue;
        const d = spawnField[idx(x, y)];
        if (d >= 0 && d < bestD) { bestD = d; best = idx(x, y); }
      }
      if (best >= 0) dests.push(best);
    }
    const network = new Set<number>([idx(sp.x, sp.y)]);
    const isRoad = new Set<number>(world.room.structures.filter(st => st.type === "road").map(st => idx(st.x, st.y)));
    const remaining = new Set(dests);
    while (remaining.size > 0) {
      const cost = new Uint16Array(world.nav.length);
      for (let i = 0; i < cost.length; i++) {
        if (world.nav[i] === 1 && !remaining.has(i)) { cost[i] = BLOCKED; continue; }
        const x = i % 50, y = (i - x) / 50;
        const build = network.has(i) || isRoad.has(i) ? 0 : siteCost(world, "road", x, y);
        cost[i] = Math.min(65000, build + lambda);
      }
      const { dist, prev } = weightedField(cost, Array.from(network), 1);
      let pick = -1, pickD = Infinity;
      for (const d of remaining) if (dist[d] >= 0 && dist[d] < pickD) { pickD = dist[d]; pick = d; }
      if (pick < 0) break;                       // unreachable leftovers
      remaining.delete(pick);
      const path = tracePath(prev, pick);           // destination first, back toward the network
      const corridor: number[] = [];
      for (const i of path) {
        network.add(i);
        corridor.push(i);
      }
      if (doubleLane) {
        // second lane: the tile perpendicular to each step, on whichever
        // side is walkable (consistent side where possible)
        let side = 1;
        for (let k = 0; k + 1 < path.length; k++) {
          const a = path[k], b = path[k + 1];
          const ax = a % 50, ay = (a - ax) / 50, bx = b % 50, by = (b - bx) / 50;
          const dx = bx - ax, dy = by - ay;
          const tryLane = (sg: number) => {
            const lx = ax - dy * sg, ly = ay + dx * sg;
            if (!inBounds(lx, ly) || world.nav[idx(lx, ly)] === 1) return false;
            corridor.push(idx(lx, ly));
            network.add(idx(lx, ly));
            return true;
          };
          if (!tryLane(side)) { side = -side; tryLane(side); }
        }
      }
      corridors.push(corridor);
    }
    return corridors;
  }

  // Construction order for the planned network (Dennis, 2026-10-24: swamp
  // first). Every paved tile saves fatigue on its own, and a swamp road
  // returns ~2x per energy what a plain one does (9 fatigue saved for 1500
  // vs 1 for 300), so: all swamp tiles first in corridor order, then plain
  // tiles corridor by corridor -- in batches, laid only when the previous
  // batch is done and the colony has income (two miners at work).
  private batchRoads(world: World, corridors: number[][]): number[][] {
    const swamp: number[] = [], plain: number[][] = [];
    for (const c of corridors) {
      const pl: number[] = [];
      for (const i of c) (world.terrain[i] === 2 ? swamp : pl).push(i);
      if (pl.length) plain.push(pl);
    }
    const batches: number[][] = [];
    for (let k = 0; k < swamp.length; k += ROAD_BATCH) batches.push(swamp.slice(k, k + ROAD_BATCH));
    for (const pl of plain) for (let k = 0; k < pl.length; k += ROAD_BATCH) batches.push(pl.slice(k, k + ROAD_BATCH));
    return batches;
  }

  private maybeLayRoads(world: World): void {
    if (this.roadQueue.length === 0 || world.tick % SPAWN_PERIOD !== 0) return;
    if (world.constructionSites.some(s => s.type === "road")) return;
    if (world.creeps.filter(c => c.role === "harvester").length < 2) return;
    const batch = this.roadQueue.shift()!;
    for (const i of batch) placeSite(world, "road", i % 50, Math.floor(i / 50));
  }

  // Heat-map refinement: after the planned network is laid, pave the tiles
  // loaded creeps actually cross most. world.traffic counts fatigue-
  // generating steps per tile since the episode began; the saving of paving
  // tile i is (ground cost - 1) per such step. Pave the best tiles whose
  // saving x payback covers the price, one batch per pass. The bot's main.js
  // mirrors this with a decayed per-tile counter in Memory.
  private maybeHeatRoads(world: World): void {
    const payback = HEAT_PAYBACK[this.picks.get("heatRoads") ?? "none"] ?? 0;
    if (payback <= 0 || this.roadQueue.length > 0) return;
    if (world.tick < HEAT_WARMUP || world.tick % HEAT_PERIOD !== 0) return;
    if (world.constructionSites.some(s => s.type === "road")) return;
    const cands: { i: number; saving: number }[] = [];
    for (let i = 0; i < 2500; i++) {
      if (world.nav[i] === 1 || world.traffic[i] <= 0) continue;
      const x = i % 50, y = Math.floor(i / 50);
      if (world.room.structures.some(s => s.x === x && s.y === y)) continue;        // built (road or otherwise)
      if (world.constructionSites.some(s => s.x === x && s.y === y)) continue;
      const ground = world.terrain[i] === 2 ? 10 : 2;
      const rate = world.traffic[i] / world.tick;                                    // loaded steps per tick
      const saving = (ground - 1) * rate;
      if (saving * payback >= siteCost(world, "road", x, y)) cands.push({ i, saving });
    }
    cands.sort((a, b) => b.saving - a.saving);
    for (const c of cands.slice(0, ROAD_BATCH)) {
      if (placeSite(world, "road", c.i % 50, Math.floor(c.i / 50))) this.roadPlanTiles.add(c.i);
    }
  }

  netScore(world: World): number {
    return wealth(world) - this.startWealth - this.upkeep;
  }

  private endEpisode(): void {
    const world = this.env.world;
    const ticks = Math.max(1, world.tick);
    const net = this.netScore(world);
    const score = net / ticks;
    this.evolver.flush(world);
    // (while the planner is learning it overrides the buildOrder arm, so that
    // arm's score would be the planner's -- never credit it then)
    if (this.explored && !this.finished && !(this.explored === "buildOrder" && this.plannerLearns)) {
      this.knobs.report(this.explored, this.picks.get(this.explored)!, score);
    }
    const count = (r: CreepRole) => world.creeps.filter(c => c.role === r).length;
    const builtOf = (t: string) => world.room.structures.filter(s => s.id.startsWith("built-") && s.type === t).length;
    const stats: EpisodeStats = {
      episode: this.episode, epsilon: this.epsilon, reward: net, creeps: world.creeps.length,
      harvesters: count("harvester"), upgraders: count("upgrader"), builders: count("builder"),
      haulers: count("transporter"), delivered: world.energyDelivered, upgraded: world.energyUpgraded,
      netPerTick: score, minedPerTick: world.energyMined / ticks, ticks,
      upkeep: this.upkeep, avgCreeps: this.creepTicks / ticks, rcl: world.controllerLevel,
      built: { container: builtOf("container"), road: builtOf("road"), extension: builtOf("extension"),
               tower: builtOf("tower") },
      explored: this.explored,
      roadBlocks: this.roadBlocks,
      builderEff: this.builderTicks ? this.builderProgress / this.builderTicks : 0,
      builderPicks: { ...this.builder.picks },
      buildOrder: this.plannerInCharge() ? "learned" : this.buildOrder(),
      plannerPicks: { ...this.planner.picks },
      haulerEff: this.haulerTicks ? this.haulerValue / this.haulerTicks : 0,
      haulerPicks: { ...this.hauler.picks },
      towerFillAvg: this.towerTicks ? this.towerFillSum / this.towerTicks : -1,
      minerIdle: this.minerTicks ? this.minerIdleTicks / this.minerTicks : 0,
      healthAvg: this.healthTicks ? this.healthSum / this.healthTicks : -1,
      raids: world.raids, invadersKilled: world.invadersKilled, hostileDamage: world.hostileDamage, containersLost: world.containersLost,
    };
    for (const [id, opt] of this.hopts) {
      if (this.haulerMode === "learned" && !this.finished) this.hauler.update(opt.state, opt.action, opt.reward, 0, true, opt.gammaPow);
      this.hopts.delete(id);
    }
    if (this.haulerMode === "learned" && !this.finished) this.hauler.episodes++;
    if (this.popt) {
      if (this.plannerLearns && !this.finished) this.planner.update(this.popt.state, this.popt.action, this.popt.reward, 0, true, this.popt.gammaPow);
      this.popt = null;
    }
    if (this.plannerLearns && !this.finished) this.planner.episodes++;
    // close the builders' open options as terminal: the episode ended
    for (const [id, opt] of this.bopts) {
      if (this.builderMode === "learned" && !this.finished) this.builder.update(opt.state, opt.action, opt.reward, 0, true, opt.gammaPow);
      this.bopts.delete(id);
    }
    if (this.builderMode === "learned" && !this.finished) this.builder.episodes++;
    this.lastEpisode = stats;
    this.history.push(stats);
    if (this.history.length > 500) this.history.shift();
    this.onEpisodeEnd?.(stats);
    if (!this.finished) {
      this.episodesDone++;
      if (this.episode % 10 === 0) this.save();
      if (this.episode >= this.episodes) {
        this.finished = true;
        this.save();
      }
    }
    this.episode++;
    this.startEpisode();
  }

  // ---- one tick ----
  tick(): void {
    if (this.episode === 0) this.episode = 1;
    const world = this.env.world;
    if (world.tick % SPAWN_PERIOD === 0) this.spawnDecision(world);
    if (world.tick % 100 === 0) this.ensureContainerSites(world);
    this.evolver.tick(world);
    this.maybePlaceExtensions(world);
    this.maybeLayRoads(world);
    this.maybeHeatRoads(world);
    const intents = new Map<string, CreepIntent>();
    for (const c of world.creeps) {
      intents.set(c.id, c.role === "harvester" ? this.minerIntent(world, c)
        : c.role === "builder" ? this.builderIntent(world, c)
        : c.role === "upgrader" ? this.upgraderIntent(world, c)
        : this.transporterIntent(world, c));
    }
    const bankFreeBefore = Math.max(0, bankCapacity(world) - bankEnergy(world));   // the real spawn is not bottomless
    const towerFracBefore = maintenance(world).towerFrac;
    stepWorld(world, intents);
    this.settleBuilderOptions(world);
    this.settleHaulerOptions(world, bankFreeBefore, towerFracBefore);
    this.settlePlanner(world);
    this.upkeep += UPKEEP_PER_CREEP_TICK * world.creeps.length;
    this.creepTicks += world.creeps.length;
    if (world.tick % 5 === 0) {   // sampled: how often a creep is stuck on a road tile
      for (const c of world.creeps) {
        if ((c.stuckTicks ?? 0) > 0 && world.room.structures.some(st => st.type === "road" && st.x === c.x && st.y === c.y)) this.roadBlocks += 5;
      }
    }
    if (world.tick >= this.maxTicks || world.dead) this.endEpisode();
  }

  // ---- the spawn RULE: refill the biggest quota deficit ----
  private spawnDecision(world: World): void {
    if (world.spawning) return;
    const count = (r: CreepRole) => world.creeps.filter(c => c.role === r).length;
    let pick: CreepRole | null = null, worst = 0;
    for (const role of SPAWN_ORDER) {
      let q = this.quota(role);
      if (role === "builder" && world.constructionSites.length === 0) q = 0;
      const have = count(role);
      if (have >= q) continue;
      const deficit = (q - have) / q;
      if (deficit > worst || (role === "harvester" && have === 0)) { worst = deficit; pick = role; }
      if (role === "harvester" && have === 0) break;   // no miners = nothing else matters
    }
    if (!pick) return;
    const wait = parseFloat(this.picks.get("spawnWait") ?? "0");
    if (count(pick) > 0 && bankEnergy(world) < wait * bankCapacity(world)) return;
    const budget = Math.min(bankCapacity(world), bankEnergy(world));
    // a miner headed for a source without a built container must CARRY,
    // or its harvest just decays on the ground
    const needCarry = pick === "harvester" && world.room.sources.some(src =>
      !world.room.structures.some(st => st.type === "container" && chebyshev(st.x, st.y, src.x, src.y) <= 1));
    const body = this.evolver.proposeBody(pick, budget, this.finished, needCarry);
    if (bodyCostOf(body) <= budget) trySpawnCreep(world, body, pick);
  }

  // ---- scripted creep classes ----
  private sourceOf(world: World, c: SimCreep) {
    return world.room.sources.find(s => s.id === c.targetId);
  }

  private minerIntent(world: World, c: SimCreep): CreepIntent {
    let src = this.sourceOf(world, c);
    if (!src) {
      let best: World["room"]["sources"][number] | undefined, bestKey = Infinity;
      for (const s of world.room.sources) {
        const spots = walkableAround(world, s.x, s.y).length;
        if (spots === 0) continue;
        const assigned = world.creeps.filter(o => o.role === "harvester" && o.targetId === s.id).length;
        const d = fieldTo(world, `src-${s.id}`, s.x, s.y)[idx(c.x, c.y)];
        const key = (assigned / spots) * 1000 + (d < 0 ? 999 : d);
        if (assigned < spots && key < bestKey) { bestKey = key; best = s; }
      }
      if (!best) return { type: "idle" };
      c.targetId = best.id;
      src = best;
      this.spots.delete(c.id);
    }
    const srcT: Target = { id: src.id, x: src.x, y: src.y };
    const st = world.sourceEnergy.get(src.id);
    const cont = world.room.structures.find(s => s.type === "container" &&
      chebyshev(s.x, s.y, src.x, src.y) <= 1);
    // Until a container stands next to the source, a miner with CARRY parts
    // walks its load home rather than dumping it to decay on the ground
    // (the early-game harvester). Carry-less miners can only drop; the body
    // evolver pays for that choice through the score.
    if (!cont && c.storeCapacity > 0) {
      const m = this.mode(c);
      if (m === "dump") {
        const sink = this.deliveryTarget(world, c);
        if (sink) {
          if (chebyshev(c.x, c.y, sink.x, sink.y) <= 1) return { type: "transfer", structureId: sink.id };
          return moveToward(world, c, sink);
        }
        // base full: nowhere to put it -- keep mining (it drops, haulers pick up)
      }
    }
    if (cont) {
      const onIt = c.x === cont.x && c.y === cont.y;
      const taken = world.creeps.some(o => o !== c && o.x === cont.x && o.y === cont.y);
      if (onIt) return { type: "harvest", sourceId: src.id };
      if (!taken) return moveToward(world, c, { id: `tile-${cont.x}-${cont.y}`, x: cont.x, y: cont.y });
    }
    if (chebyshev(c.x, c.y, src.x, src.y) <= 1) {
      return st && st.energy > 0 ? { type: "harvest", sourceId: src.id } : { type: "idle" };
    }
    let spot = this.spots.get(c.id);
    const free = (t: { x: number; y: number }) => !world.creeps.some(o => o !== c && o.x === t.x && o.y === t.y);
    if (!spot || !free(spot)) {
      const cands = walkableAround(world, src.x, src.y).filter(free);
      if (cands.length === 0) return moveToward(world, c, srcT);
      spot = cands.reduce((b, t) => chebyshev(t.x, t.y, c.x, c.y) < chebyshev(b.x, b.y, c.x, c.y) ? t : b);
      this.spots.set(c.id, spot);
    }
    return moveToward(world, c, { id: `tile-${spot.x}-${spot.y}`, x: spot.x, y: spot.y });
  }

  private mode(c: SimCreep): Mode {
    let m = this.modes.get(c.id);
    if (!m) { m = "load"; this.modes.set(c.id, m); }
    if (m === "load" && c.store >= c.storeCapacity) { m = "dump"; this.modes.set(c.id, m); }
    if (m === "dump" && c.store === 0) { m = "load"; this.modes.set(c.id, m); }
    return m;
  }

  private pickupTarget(world: World, c: SimCreep): { kind: "pile" | "container"; t: Target; amount: number } | null {
    let best: { kind: "pile" | "container"; t: Target; amount: number } | null = null;
    let bestScore = 0;
    for (const d of world.dropped) {
      if (d.amount < MIN_PILE) continue;
      const score = d.amount / (1 + chebyshev(d.x, d.y, c.x, c.y));
      if (score > bestScore) { bestScore = score; best = { kind: "pile", t: { id: d.id, x: d.x, y: d.y }, amount: d.amount }; }
    }
    for (const s of world.room.structures) {
      if (s.type !== "container" && s.type !== "ruin") continue;
      const e = world.structureEnergy.get(s.id)?.energy ?? 0;
      if (e < MIN_PILE) continue;
      const score = e / (1 + chebyshev(s.x, s.y, c.x, c.y));
      if (score > bestScore) { bestScore = score; best = { kind: "container", t: { id: s.id, x: s.x, y: s.y }, amount: e }; }
    }
    return best;
  }

  // Nearest base sink with room: spawn (wins ties), extensions, and a tower
  // below its shooting RESERVE; a tower above the reserve is topped up only
  // when nothing else needs energy. (Mirrored in roles.js deliveryTarget.)
  private deliveryTarget(world: World, c: SimCreep): Target | null {
    let best: Target | null = null, bestD = Infinity, towerTopUp: Target | null = null, topUpD = Infinity;
    for (const s of world.room.structures) {
      if (s.type !== "spawn" && s.type !== "extension" && s.type !== "tower") continue;
      const st = world.structureEnergy.get(s.id);
      if (!st || st.energy >= st.capacity) continue;
      const d = chebyshev(s.x, s.y, c.x, c.y) + (s.type === "spawn" ? 0 : 0.5);
      if (s.type === "tower" && st.energy >= TOWER_RESERVE) {
        if (d < topUpD) { topUpD = d; towerTopUp = { id: s.id, x: s.x, y: s.y }; }
        continue;
      }
      if (d < bestD) { bestD = d; best = { id: s.id, x: s.x, y: s.y }; }
    }
    return best ?? towerTopUp;
  }

  private haulerIntent(world: World, c: SimCreep): CreepIntent {
    if (c.storeCapacity === 0) return { type: "idle" };
    const m = this.mode(c);
    if (m === "load") {
      const p = this.pickupTarget(world, c);
      if (!p) {
        if (c.store > 0) { this.modes.set(c.id, "dump"); return this.haulerIntent(world, c); }
        return { type: "idle" };
      }
      if (chebyshev(c.x, c.y, p.t.x, p.t.y) <= 1) {
        return p.kind === "pile" ? { type: "pickup", pileId: p.t.id } : { type: "withdraw", structureId: p.t.id };
      }
      return moveToward(world, c, p.t);
    }
    const sink = this.deliveryTarget(world, c);
    if (!sink) return { type: "idle" };
    if (chebyshev(c.x, c.y, sink.x, sink.y) <= 1) return { type: "transfer", structureId: sink.id };
    return moveToward(world, c, sink);
  }

  // load from containers/piles first; the spawn only when it is nearly full
  private loadIntent(world: World, c: SimCreep, fallback: () => CreepIntent): CreepIntent {
    const p = this.pickupTarget(world, c);
    const sp = spawnOf(world);
    const spawnE = world.structureEnergy.get(sp.id)?.energy ?? 0;
    if (p && (p.amount >= 50 || spawnE < 250)) {
      if (chebyshev(c.x, c.y, p.t.x, p.t.y) <= 1) {
        return p.kind === "pile" ? { type: "pickup", pileId: p.t.id } : { type: "withdraw", structureId: p.t.id };
      }
      return moveToward(world, c, p.t);
    }
    if (spawnE >= 250) {
      if (chebyshev(c.x, c.y, sp.x, sp.y) <= 1) return { type: "withdraw", structureId: sp.id };
      return moveToward(world, c, { id: sp.id, x: sp.x, y: sp.y });
    }
    if (c.store > 0) { this.modes.set(c.id, "dump"); return fallback(); }
    return { type: "idle" };
  }

  private upgraderIntent(world: World, c: SimCreep): CreepIntent {
    if (c.body.work === 0 || c.storeCapacity === 0) return this.haulerIntent(world, c);
    if (this.mode(c) === "load") return this.loadIntent(world, c, () => this.upgraderIntent(world, c));
    const ctrl = world.room.controller;
    if (chebyshev(c.x, c.y, ctrl.x, ctrl.y) <= 3) return { type: "upgrade" };
    return moveToward(world, c, { id: "controller", x: ctrl.x, y: ctrl.y });
  }

  // ---- the builder class: a learned choice among options ----
  // (builder_policy.ts has the why; the bot's roles.js mirrors this)

  // Cheapest fatigue-cost from a tile (or, for an obstacle tile such as the
  // spawn or a source, from its walkable neighbours) to the field's target.
  private costFrom(world: World, field: Int32Array, x: number, y: number): number {
    const own = field[idx(x, y)];
    if (own >= 0 && world.nav[idx(x, y)] !== 1) return own;
    let best = Infinity;
    for (const t of walkableAround(world, x, y)) {
      const d = field[idx(t.x, t.y)];
      if (d >= 0 && d < best) best = d;
    }
    return best;
  }

  // Energy stores a builder may refuel from, with loadIntent's thresholds:
  // piles / containers / ruins holding a load, the spawn when nearly full.
  private storeTargets(world: World): Target[] {
    const out: Target[] = [];
    for (const d of world.dropped) if (d.amount >= STORE_MIN) out.push({ id: d.id, x: d.x, y: d.y });
    for (const s of world.room.structures) {
      const e = world.structureEnergy.get(s.id)?.energy ?? 0;
      if ((s.type === "container" || s.type === "ruin") && e >= STORE_MIN) out.push({ id: s.id, x: s.x, y: s.y });
      if (s.type === "spawn" && e >= SPAWN_MIN) out.push({ id: s.id, x: s.x, y: s.y });
    }
    return out;
  }

  // Sources this creep could mine right now: energy left and a free
  // adjacent tile (or it already stands on one).
  private minableSources(world: World, c: SimCreep): Target[] {
    const out: Target[] = [];
    for (const s of world.room.sources) {
      const st = world.sourceEnergy.get(s.id);
      if (!st || st.energy <= 0 || st.blocked) continue;
      const adjacent = chebyshev(c.x, c.y, s.x, s.y) <= 1;
      const free = walkableAround(world, s.x, s.y).some(t => !world.creeps.some(o => o !== c && o.x === t.x && o.y === t.y));
      if (adjacent || free) out.push({ id: s.id, x: s.x, y: s.y });
    }
    return out;
  }

  private siteField(world: World, site: { x: number; y: number }): Int32Array {
    return fieldTo(world, `site-${site.x}-${site.y}`, site.x, site.y);
  }

  // The builder's view of the world, all of it relative: see BuilderFeatures.
  private builderFeatures(world: World, c: SimCreep, site: { x: number; y: number }):
      { f: BuilderFeatures; costs: BuilderCosts; source: Target | null; store: Target | null } {
    const sf = this.siteField(world, site);
    const meToSite = this.costFrom(world, sf, c.x, c.y);
    let store: Target | null = null, storeToSite = Infinity, meToStore = Infinity;
    for (const t of this.storeTargets(world)) {
      const d = this.costFrom(world, sf, t.x, t.y);
      if (d < storeToSite) { storeToSite = d; store = t; }
    }
    if (store) {
      // piles are transient: approximate the walk to them, cache fields only for structures
      meToStore = store.id.startsWith("drop-") ? 2 * chebyshev(c.x, c.y, store.x, store.y)
        : this.costFrom(world, fieldTo(world, store.id, store.x, store.y), c.x, c.y);
    }
    let source: Target | null = null, sourceToSite = Infinity, meToSource = Infinity;
    for (const t of this.minableSources(world, c)) {
      const d = this.costFrom(world, sf, t.x, t.y);
      if (d < sourceToSite) { sourceToSite = d; source = t; }
    }
    if (source) meToSource = this.costFrom(world, fieldTo(world, `src-${source.id}`, source.x, source.y), c.x, c.y);
    const f: BuilderFeatures = {
      loaded: this.mode(c) === "dump",
      storeToSite: costBucket(storeToSite, COST_EDGES),
      sourceToSite: costBucket(sourceToSite, COST_EDGES),
      meToSite: costBucket(meToSite, NEAR_EDGES),
      storeOk: store !== null,
      sourceOk: source !== null,
      bigWork: c.body.work >= 2,
    };
    return { f, costs: { meToStore, storeToSite, meToSource, sourceToSite }, source, store };
  }

  private builderIntent(world: World, c: SimCreep): CreepIntent {
    if (world.constructionSites.length === 0 || c.body.work === 0) { this.bopts.delete(c.id); return this.haulerIntent(world, c); }
    let opt = this.bopts.get(c.id);
    const site = this.siteForBuilder(world, c, opt);
    if (!site) { this.bopts.delete(c.id); return this.haulerIntent(world, c); }
    if (opt && opt.siteId !== site.id) { this.closeOption(world, c, opt); opt = undefined; }   // its site is gone or the class changed
    if (!opt) {
      const { f, costs, source } = this.builderFeatures(world, c, site);
      const s = encodeBuilderState(f);
      let action: number;
      if (this.builderMode === "store") action = f.loaded ? OPT_BUILD : OPT_FETCH_STORE;
      else if (this.builderMode === "nearest") action = handRuleOption(f, costs);
      else action = this.builder.choose(s, f, this.finished ? 0 : this.builder.epsilon());
      if (!validOptions(f).includes(action)) action = validOptions(f)[0];
      this.builder.notePick(action);
      opt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0, lastProgress: c.deliveredBy.construction ?? 0,
              siteId: site.id, sourceId: action === OPT_FETCH_SOURCE && source ? source.id : null, loaded: f.loaded };
      this.bopts.set(c.id, opt);
    }
    switch (opt.action) {
      case OPT_BUILD: {
        if (c.store === 0) { this.modes.set(c.id, "load"); break; }
        if (chebyshev(c.x, c.y, site.x, site.y) <= 3) return { type: "build", siteId: site.id };
        return moveToward(world, c, { id: `site-${site.x}-${site.y}`, x: site.x, y: site.y });
      }
      case OPT_FETCH_SOURCE: {
        const src = world.room.sources.find(s => s.id === opt!.sourceId);
        if (!src) break;
        const st = world.sourceEnergy.get(src.id);
        if (!st || st.energy <= 0) { this.closeOption(world, c, opt); return { type: "idle" }; }   // ran dry: re-decide
        if (chebyshev(c.x, c.y, src.x, src.y) <= 1) return { type: "harvest", sourceId: src.id };
        const free = walkableAround(world, src.x, src.y).filter(t => !world.creeps.some(o => o !== c && o.x === t.x && o.y === t.y));
        if (free.length === 0) return moveToward(world, c, { id: `src-${src.id}`, x: src.x, y: src.y });
        const spot = free.reduce((b, t) => chebyshev(t.x, t.y, c.x, c.y) < chebyshev(b.x, b.y, c.x, c.y) ? t : b);
        return moveToward(world, c, { id: `tile-${spot.x}-${spot.y}`, x: spot.x, y: spot.y });
      }
      default:
        return this.loadIntent(world, c, () => ({ type: "idle" } as CreepIntent));
    }
    return { type: "idle" };
  }

  private closeOption(world: World, c: SimCreep | null, opt: BOpt, done = false): void {
    if (this.builderMode === "learned" && !this.finished) {
      let s2 = 0;
      const site = c && !done ? this.targetSiteFor(world, c, opt.siteId) : null;
      if (c && site) s2 = encodeBuilderState(this.builderFeatures(world, c, site).f);
      this.builder.update(opt.state, opt.action, opt.reward, s2, done || !c, opt.gammaPow);
    }
    if (c) this.bopts.delete(c.id);
  }

  // After the world stepped: credit every open builder option with this
  // tick's class reward (construction progress minus body upkeep) and end
  // the options whose abstract state changed, hit the cap, or whose creep died.
  private settleBuilderOptions(world: World): void {
    const alive = new Map(world.creeps.map(c => [c.id, c]));
    const counted = new Set<string>();
    for (const [id, opt] of this.bopts) {
      const c = alive.get(id);
      if (!c) { this.closeOption(world, null, opt, true); this.bopts.delete(id); continue; }
      const progress = (c.deliveredBy.construction ?? 0) - opt.lastProgress;
      opt.lastProgress = c.deliveredBy.construction ?? 0;
      const upkeep = c.bodyCost / 1500;
      const r = progress - upkeep;
      this.builderProgress += progress;
      this.builderTicks++;
      counted.add(id);
      opt.reward += opt.gammaPow * r;
      opt.gammaPow *= this.builder.q.gamma;
      opt.ticks++;
      if (world.constructionSites.length === 0) { this.closeOption(world, c, opt, true); continue; }
      // An option is a whole TRIP: it ends when the fill state flips (the
      // load arrived / was spent), the colony's target moved on, or the cap
      // hits -- never on a mere distance-bucket change. Ending on any state
      // change (first version, 2026-10-25) let a creep re-decide mid-walk,
      // turn around in the new state, and oscillate: 10x the decisions of
      // the baselines and almost nothing built. The bot's roles.js uses
      // these same boundaries.
      const site = this.targetSiteFor(world, c, opt.siteId);
      if (!site) { this.closeOption(world, c, opt, true); continue; }
      const loadedNow = this.mode(c) === "dump";
      if (loadedNow !== opt.loaded || opt.ticks >= OPTION_TICK_CAP || site.id !== opt.siteId) {
        if (this.builderMode === "learned" && !this.finished) {
          const sNow = encodeBuilderState(this.builderFeatures(world, c, site).f);
          this.builder.update(opt.state, opt.action, opt.reward, sNow, false, opt.gammaPow);
        }
        this.bopts.delete(id);
      }
    }
    // builders without an open option this tick (just spawned, or running the
    // hauler fallback) still cost upkeep against the class's efficiency
    for (const c of world.creeps) if (c.role === "builder" && !counted.has(c.id)) this.builderTicks++;
  }

  // ---- the hauler class: a learned choice among trips ----
  // (hauler_policy.ts has the why; the bot's roles.js mirrors this)

  // The BUFFER: the container nearest the controller by travel cost among
  // the containers that are NOT mining containers (source-adjacent ones fill
  // themselves; a free-standing container is a relay the haulers stock --
  // Dennis placed one mid-way between the swamp and the base, 2026-10-26).
  // With no free-standing container the nearest mining container serves.
  private bufferContainer(world: World): { id: string; x: number; y: number } | null {
    const ctrl = world.room.controller;
    const field = fieldTo(world, "controller", ctrl.x, ctrl.y);
    const mining = (s: { x: number; y: number }) => world.room.sources.some(src => chebyshev(src.x, src.y, s.x, s.y) <= 1);
    let best: { id: string; x: number; y: number } | null = null, bestD = Infinity, bestFree = false;
    for (const s of world.room.structures) {
      if (s.type !== "container") continue;
      const free = !mining(s);
      if (bestFree && !free) continue;
      const d = this.costFrom(world, field, s.x, s.y);
      if ((free && !bestFree) || d < bestD) { bestD = d; best = s; bestFree = free; }
    }
    return best;
  }

  // Stores a hauler may load from: piles, containers, ruins holding a load.
  private haulerStores(world: World): { t: Target; amount: number; kind: "pile" | "container" }[] {
    const out: { t: Target; amount: number; kind: "pile" | "container" }[] = [];
    for (const d of world.dropped) if (d.amount >= STORE_MIN) out.push({ t: { id: d.id, x: d.x, y: d.y }, amount: d.amount, kind: "pile" });
    for (const s of world.room.structures) {
      if (s.type !== "container" && s.type !== "ruin") continue;
      const e = world.structureEnergy.get(s.id)?.energy ?? 0;
      if (e >= STORE_MIN) out.push({ t: { id: s.id, x: s.x, y: s.y }, amount: e, kind: "container" });
    }
    return out;
  }

  private haulerFeatures(world: World, c: SimCreep): { f: HaulerFeatures; ctx: HaulerContext;
      nearest: Target | null; fullest: Target | null; buffer: Target | null; tower: Target | null } {
    const stores = this.haulerStores(world);
    let nearest: Target | null = null, bestScore = 0, fullest: Target | null = null, fullestAmt = 0, fullestCost = Infinity;
    for (const s of stores) {
      const score = s.amount / (1 + chebyshev(s.t.x, s.t.y, c.x, c.y));
      if (score > bestScore) { bestScore = score; nearest = s.t; }
      if (s.amount > fullestAmt) { fullestAmt = s.amount; fullest = s.t; }
    }
    if (fullest) fullestCost = fullest.id.startsWith("drop-") ? 2 * chebyshev(c.x, c.y, fullest.x, fullest.y)
      : this.costFrom(world, fieldTo(world, fullest.id, fullest.x, fullest.y), c.x, c.y);
    const cap = bankCapacity(world), bank = bankEnergy(world);
    const buf = this.bufferContainer(world);
    const bufSt = buf ? world.structureEnergy.get(buf.id) : undefined;
    const bufFrac = bufSt && bufSt.capacity > 0 ? bufSt.energy / bufSt.capacity : 1;
    const m = maintenance(world);
    const f: HaulerFeatures = {
      loaded: this.mode(c) === "dump",
      baseFill: levelBucket(cap > 0 ? bank / cap : 1, BASE_EDGES),
      bufferFill: levelBucket(bufFrac, BUFFER_EDGES),
      fullestAmount: levelBucket(fullestAmt, AMOUNT_EDGES),
      fullestCost: costBucket(fullestCost, COST_EDGES),
      bigCarry: c.body.carry >= 3,
      towerFill: levelBucket(m.towerFrac ?? 1, TOWER_EDGES),
      repairNeeded: m.worstHealth !== null && m.worstHealth < REPAIR_EDGE,
    };
    const ctx: HaulerContext = {
      anyStore: stores.length > 0,
      baseFree: bank < cap,
      bufferFree: !!buf && !!bufSt && bufSt.energy < bufSt.capacity && c.loadedFrom !== buf.id,
      towerFree: m.towerFree,
    };
    return { f, ctx, nearest, fullest, buffer: buf, tower: m.lowestTower };
  }

  private transporterIntent(world: World, c: SimCreep): CreepIntent {
    if (this.haulerMode !== "learned") return this.haulerIntent(world, c);
    if (c.storeCapacity === 0) return { type: "idle" };
    let opt = this.hopts.get(c.id);
    if (!opt) {
      const { f, ctx, nearest, fullest, buffer, tower } = this.haulerFeatures(world, c);
      const s = encodeHaulerState(f);
      const valid = validHaulerOptions(f, ctx);
      const action = this.hauler.choose(s, valid, this.finished ? 0 : this.hauler.epsilon());
      this.hauler.notePick(action);
      const target = action === H_LOAD_NEAREST ? nearest : action === H_LOAD_FULLEST ? fullest
        : action === H_DUMP_BUFFER ? buffer : action === H_DUMP_TOWER ? tower : null;
      opt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0, loaded: f.loaded, targetId: target?.id ?? null };
      this.hopts.set(c.id, opt);
    }
    switch (opt.action) {
      case H_LOAD_NEAREST:
      case H_LOAD_FULLEST: {
        const pile = world.dropped.find(d => d.id === opt!.targetId);
        const st = pile ? null : world.room.structures.find(s => s.id === opt!.targetId);
        const amount = pile ? pile.amount : st ? (world.structureEnergy.get(st.id)?.energy ?? 0) : 0;
        if ((!pile && !st) || amount <= 0) { this.closeHaulerOption(world, c, opt); return { type: "idle" }; }   // gone: re-decide
        const t = pile ?? st!;
        if (chebyshev(c.x, c.y, t.x, t.y) <= 1) return pile ? { type: "pickup", pileId: pile.id } : { type: "withdraw", structureId: st!.id };
        return moveToward(world, c, { id: t.id, x: t.x, y: t.y });
      }
      case H_WAIT:
        return { type: "idle" };
      case H_DUMP_BUFFER:
      case H_DUMP_TOWER: {
        const buf = world.room.structures.find(s => s.id === opt!.targetId);
        const st = buf ? world.structureEnergy.get(buf.id) : undefined;
        if (!buf || !st || st.energy >= st.capacity) { this.closeHaulerOption(world, c, opt); return { type: "idle" }; }
        if (chebyshev(c.x, c.y, buf.x, buf.y) <= 1) return { type: "transfer", structureId: buf.id };
        return moveToward(world, c, { id: buf.id, x: buf.x, y: buf.y });
      }
      default: {
        const sink = this.deliveryTarget(world, c);
        if (!sink) return { type: "idle" };   // base full: hold until space (cap ends the option)
        if (chebyshev(c.x, c.y, sink.x, sink.y) <= 1) return { type: "transfer", structureId: sink.id };
        return moveToward(world, c, sink);
      }
    }
  }

  private closeHaulerOption(world: World, c: SimCreep | null, opt: HOpt, done = false): void {
    if (this.haulerMode === "learned" && !this.finished) {
      const s2 = c && !done ? encodeHaulerState(this.haulerFeatures(world, c).f) : 0;
      this.hauler.update(opt.state, opt.action, opt.reward, s2, done || !c, opt.gammaPow);
    }
    if (c) this.hopts.delete(c.id);
  }

  // After the world stepped: this tick's need-weighted delivery value plus
  // the maintenance shaping (tower fill, structure health) minus upkeep goes
  // to the open option; it ends when the fill state flips (the trip is
  // over), a wait runs out, or the cap hits. Base deliveries are worth their
  // amount (up to the base's free capacity); tower deliveries their amount x
  // (1 - tower fill before), like a container -- so a hungry base always
  // out-earns the tower and the tower is fed once the base is full (Dennis,
  // 2026-10-26: "the base is prioritized; after the base is full, keep the
  // tower full").
  private settleHaulerOptions(world: World, bankFreeBefore: number, towerFracBefore: number | null): void {
    const m = maintenance(world);
    const shape = maintenanceShaping(m.towerFrac, m.healthFrac);
    if (m.towerFrac !== null) { this.towerFillSum += m.towerFrac; this.towerTicks++; }
    for (const c of world.creeps) {
      if (c.role !== "harvester") continue;
      this.minerTicks++;
      const src = this.sourceOf(world, c);
      const st = src ? world.sourceEnergy.get(src.id) : undefined;
      if (!src || (st && st.energy <= 0)) this.minerIdleTicks++;
    }
    if (m.healthFrac !== null) { this.healthSum += m.healthFrac; this.healthTicks++; }
    // need-weighted value stream for EVERY transporter (scripted or learned)
    const value = new Map<string, number>();
    for (const c of world.creeps) {
      if (c.role !== "transporter") continue;
      const now: HCounters = { base: (c.deliveredBy.spawn ?? 0) + (c.deliveredBy.extension ?? 0), tower: c.deliveredBy.tower ?? 0,
                               cont: c.deliveredBy.container ?? 0,
                               fillDep: c.fillDeposit, wCont: c.withdrewBy.container ?? 0, fillW: c.fillWithdraw };
      const last = this.hlast.get(c.id) ?? now;
      const baseValue = Math.min(now.base - last.base, bankFreeBefore)                  // only what the base could take
        + (now.tower - last.tower) * (1 - (towerFracBefore ?? 0));                      // tower: amount x its deficit
      const bufferValue = (now.cont - last.cont) - (now.fillDep - last.fillDep);         // amount x (1 - fill before)
      const withdrawCost = (now.wCont - last.wCont) - (now.fillW - last.fillW);          // amount x (1 - fill after)
      this.hlast.set(c.id, now);
      const v = baseValue + bufferValue - withdrawCost;
      value.set(c.id, v);
      this.haulerValue += v;
      this.haulerTicks++;
    }
    for (const id of this.hlast.keys()) if (!value.has(id)) this.hlast.delete(id);
    const alive = new Map(world.creeps.map(c => [c.id, c]));
    for (const [id, opt] of this.hopts) {
      const c = alive.get(id);
      if (!c) { this.closeHaulerOption(world, null, opt, true); this.hopts.delete(id); continue; }
      const r = (value.get(id) ?? 0) + shape - c.bodyCost / 1500;
      opt.reward += opt.gammaPow * r;
      opt.gammaPow *= this.hauler.q.gamma;
      opt.ticks++;
      const loadedNow = this.mode(c) === "dump";
      const waitOver = opt.action === H_WAIT && opt.ticks >= WAIT_TICKS;
      if (loadedNow !== opt.loaded || waitOver || opt.ticks >= HAULER_OPTION_CAP) {
        if (this.haulerMode === "learned" && !this.finished) {
          const sNow = encodeHaulerState(this.haulerFeatures(world, c).f);
          this.hauler.update(opt.state, opt.action, opt.reward, sNow, false, opt.gammaPow);
        }
        this.hopts.delete(id);
      }
    }
  }

  // ---- the build planner: which CLASS the builders work next ----
  // (build_planner.ts has the why; the bot's roles.js mirrors this)
  plannerInCharge(): boolean {
    return this.plannerLearns || this.buildOrder() === "learned";
  }

  private builtCount(world: World, type: string): number {
    return world.room.structures.filter(s => s.type === type).length;
  }

  private plannerFeatures(world: World): PlannerFeatures {
    const sources = world.room.sources;
    const withContainer = sources.filter(src => world.room.structures.some(st =>
      st.type === "container" && chebyshev(st.x, st.y, src.x, src.y) <= 1)).length;
    const level = Math.max(1, Math.min(world.controllerLevel, 8));
    const extAllowed = RCL_LIMITS.extension?.[level - 1] ?? 0;
    let roadsBuilt = 0;
    for (const t of this.roadPlanTiles) {
      const x = t % 50, y = Math.floor(t / 50);
      if (world.room.structures.some(s => s.type === "road" && s.x === x && s.y === y)) roadsBuilt++;
    }
    const cap = bankCapacity(world);
    return {
      rcl: Math.min(2, level - 1),
      containers: fractionBucket(withContainer, sources.length),
      extensions: fractionBucket(this.builtCount(world, "extension"), extAllowed),
      roads: fractionBucket(roadsBuilt, this.roadPlanTiles.size),
      bankCapped: cap > 0 && bankEnergy(world) >= BANK_CAPPED * cap,
      farWork: withContainer < sources.length,
      swampRoad: world.constructionSites.some(s => s.type === "road" && s.cost >= SWAMP_ROAD_COST),
      tower: this.builtCount(world, "tower") > 0,
    };
  }

  // Buckets with an open site right now (the planner's valid actions).
  private openClasses(world: World): number[] {
    return PLAN_CLASSES.map((cls, i) => world.constructionSites.some(s => siteBucket(s, "learned") === cls) ? i : -1).filter(i => i >= 0);
  }

  // Structures standing in a planner bucket (both road buckets count roads:
  // a completed crossing tile and a completed plain tile both end the option).
  private bucketBuilt(world: World, cls: string): number {
    return this.builtCount(world, cls.startsWith("road") ? "road" : cls);
  }

  // The planner's current class (opens an option when none is running).
  private plannerClass(world: World): string | null {
    if (!this.popt) {
      const valid = this.openClasses(world);
      if (valid.length === 0) return null;
      const f = this.plannerFeatures(world);
      const s = encodePlannerState(f);
      const eps = this.plannerLearns && !this.finished ? this.planner.epsilon() : 0;
      const action = this.planner.choose(s, valid, eps);
      this.planner.notePick(action);
      this.popt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0,
                    builtAtStart: this.bucketBuilt(world, PLAN_CLASSES[action]), rcl: world.controllerLevel };
    }
    return PLAN_CLASSES[this.popt.action];
  }

  // The site THIS builder works. The colony names the class (planner, or a
  // class ordering's top class); the builder keeps the site it committed to
  // while it stands in that class, else samples one by its own travel cost
  // and the site's progress (builder_policy.ts, per-builder site choice).
  // Site-level orderings (nearest-spawn, cheapest) stay deterministic.
  private targetSiteFor(world: World, c: SimCreep, keepId: string | null): World["constructionSites"][number] | null {
    const sp = spawnOf(world);
    const sites = world.constructionSites;
    const cls = this.plannerInCharge() ? this.plannerClass(world) : bucketClass(sites, this.buildOrder(), sp);
    // no class open (only walls/ramparts left, which no planner class names):
    // finish them nearest-first rather than leaving them unbuilt (roles.js mirrors)
    if (cls === null) return pickSite(sites, this.plannerInCharge() ? "nearest-spawn" : this.buildOrder(), sp);
    if (keepId) {
      const kept = sites.find(s => s.id === keepId && s.type === cls);
      if (kept) return kept;
    }
    const cands = nearestCandidates(sites, cls, c, this.plannerInCharge() ? "learned" : this.buildOrder()).map(s => ({
      site: s, cost: this.costFrom(world, this.siteField(world, s), c.x, c.y), progress: s.progress, total: s.cost }));
    return sampleSite(cands);
  }

  // Which site a builder should reference right now: re-sampled from where
  // it stands each time it sets off LOADED (one choice per trip -- a builder
  // refuelling on the far side then picks the far-side tile), kept while it
  // is fetching (the fetch decision is relative to that site). Dennis saw
  // the first version keep a spawn-side tile across whole swamp crossings.
  private lastSite = new Map<string, string>();
  private siteForBuilder(world: World, c: SimCreep, opt: BOpt | undefined): World["constructionSites"][number] | null {
    const starting = !opt;
    const loaded = this.mode(c) === "dump";
    const keep = starting && loaded ? null : (opt?.siteId ?? this.lastSite.get(c.id) ?? null);
    const site = this.targetSiteFor(world, c, keep);
    if (site) this.lastSite.set(c.id, site.id); else this.lastSite.delete(c.id);
    return site;
  }

  // After the world stepped: credit the open planner option with this tick's
  // colony reward (wealth created minus upkeep) and end it when a structure
  // of its class completed, its class has no site left, the RCL changed, or
  // the cap hit.
  private settlePlanner(world: World): void {
    const w = wealth(world);
    const r = w - this.lastWealth - UPKEEP_PER_CREEP_TICK * world.creeps.length;
    this.lastWealth = w;
    const opt = this.popt;
    if (!opt) return;
    opt.reward += opt.gammaPow * r;
    opt.gammaPow *= this.planner.q.gamma;
    opt.ticks++;
    const cls = PLAN_CLASSES[opt.action];
    const completed = this.bucketBuilt(world, cls) > opt.builtAtStart;
    const exhausted = !world.constructionSites.some(s => siteBucket(s, "learned") === cls);
    if (completed || exhausted || world.controllerLevel !== opt.rcl || opt.ticks >= PLANNER_OPTION_CAP) {
      if (this.plannerLearns && !this.finished) {
        const s2 = encodePlannerState(this.plannerFeatures(world));
        this.planner.update(opt.state, opt.action, opt.reward, s2, false, opt.gammaPow);
      }
      this.popt = null;
    }
  }

  // ---- reporting / persistence ----
  info(): TrainInfo {
    const le = this.lastEpisode;
    const q = ["miners", "haulers", "upgraders", "builders"].map(k => `${k[0].toUpperCase()}${this.picks.get(k)}`).join(" ");
    return {
      mode: this.readonly ? "showcase" : this.finished ? "greedy" : "training",
      episode: Math.min(this.episode, this.episodes),
      episodes: this.episodes,
      epsilon: this.finished ? 0 : this.epsilon,
      lastReward: le ? Math.round(le.netPerTick * 100) / 100 : 0,
      creeps: this.env.world.creeps.length,
      placement: `net/tick ${le ? le.netPerTick.toFixed(2) : "-"}  mined/tick ${le ? le.minedPerTick.toFixed(1) : "-"}  ` +
        `creeps avg ${le ? le.avgCreeps.toFixed(1) : "-"}  RCL${le ? le.rcl : "-"}  ` +
        `built c${le ? le.built.container : "-"}/r${le ? le.built.road : "-"}/e${le ? le.built.extension : "-"}/T${le ? le.built.tower : "-"}  ` +
        `raids ${le ? le.raids : "-"} shot ${le ? le.invadersKilled : "-"} lost-containers ${le ? le.containersLost : "-"}  ` +
        `roadblocks/kt ${le ? (le.roadBlocks / le.ticks * 1000).toFixed(1) : "-"}  ` +
        `| now ${q} roads=${this.picks.get("roads")}x${this.picks.get("lanes")} order=${this.buildOrder()} exploring=${this.explored ?? "-"}  ` +
        `| builder(${this.builderMode}) eff ${le ? le.builderEff.toFixed(2) : "-"}/t picks store${le ? le.builderPicks.fetch_store : "-"}/src${le ? le.builderPicks.fetch_source : "-"}  ` +
        `| planner${this.plannerLearns ? "(learning)" : ""} picks c${le ? le.plannerPicks.container : "-"}/e${le ? le.plannerPicks.extension : "-"}/x${le ? le.plannerPicks["road:swamp"] : "-"}/r${le ? le.plannerPicks.road : "-"}/T${le ? le.plannerPicks.tower : "-"}  ` +
        `| hauler(${this.haulerMode}) eff ${le ? le.haulerEff.toFixed(2) : "-"}/t buffer${le ? le.haulerPicks.dump_buffer : "-"}/base${le ? le.haulerPicks.dump_base : "-"}/tower${le ? le.haulerPicks.dump_tower : "-"} wait${le ? le.haulerPicks.wait : "-"} ` +
        `tower-fill ${le && le.towerFillAvg >= 0 ? Math.round(le.towerFillAvg * 100) + "%" : "-"} health ${le && le.healthAvg >= 0 ? Math.round(le.healthAvg * 100) + "%" : "-"}  ` +
        `|  best: ${this.knobs.summary()}`,
    };
  }

  policyTable(): string {
    const champ = (r: CreepRole) => { const e = this.evolver.champion(r); return e ? `W${e.genome.work}C${e.genome.carry}M${e.genome.move} ${e.fitness.toFixed(2)}/t` : "-"; };
    return ["knobs (arm:mean(n)):", this.knobs.table(),
            `bodies: miner ${champ("harvester")}  hauler ${champ("transporter")}  ` +
            `builder ${champ("builder")}  upgrader ${champ("upgrader")}`,
            this.builder.table(), this.builder.verdict(),
            this.planner.table(), this.planner.verdict(),
            this.hauler.table(), this.hauler.verdict()].join("\n");
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.saveFile), { recursive: true });
    fs.writeFileSync(this.saveFile, JSON.stringify({
      room: this.room, episodesDone: this.episodesDone, savedAt: new Date().toISOString(),
      bodies: this.evolver.toJSON(), knobs: this.knobs.toJSON(),
    }, null, 1));
    if (this.builderMode === "learned") this.builder.save();
    if (this.plannerLearns) this.planner.save();
    if (this.haulerMode === "learned") this.hauler.save();
  }
  saveHarvesterPolicy(_out: string): void { this.save(); }
  savePolicies(..._outs: string[]): void { this.save(); }
}
