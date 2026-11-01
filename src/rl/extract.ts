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
import { HARVEST_PER_TICK, LINK_LOSS_RATIO } from "../sim/world.js";
import { MinerPolicy, minerModeFromEnv, MINER_OPTIONS, M_TO_LINK, M_TO_CONTAINER, M_CARRY_HOME, M_WAIT, MINER_OPTION_TICKS,
         HAUL_LOAD, fillBucket, encodeMinerState, validMinerOptions,
         type MinerFeatures, type MinerMode } from "./miner_policy.js";
import { RCL_LIMITS, setInvadersEnabled, setInvaderMode, setContainerDecay, TOWER_RESERVE, BUILD_COSTS } from "../sim/world.js";

// Room hazards the real game has and the tower answers: invader raids
// (harvest-triggered, like the server) and container decay. On by default
// in extraction mode so a tower is priced at what it saves; EXTRACT_HAZARDS=off
// reproduces the hazard-free numbers of 2026-10-24/25.
export const HAZARDS = (process.env.EXTRACT_HAZARDS ?? "on").toLowerCase() !== "off";
import { HaulerPolicy, HAULER_OPTIONS, H_LOAD_NEAREST, H_LOAD_FULLEST, H_WAIT, H_DUMP_BASE, H_DUMP_BUFFER, H_DUMP_TOWER, H_DUMP_LINK, H_LOAD_LINK,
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
  // links: energy that left a link, energy the 3% loss ate, energy miners and
  // haulers put into links, energy creeps took out of links; reserve: the
  // time-averaged fill of containers + links (-1 without any)
  linkSent: number; linkLost: number; linkFedMiners: number; linkFedHaulers: number; linkTaken: number;
  reserveAvg: number;
  dropped: number;        // harvest energy that fell on the ground this episode
  haulerTiles: number;    // tiles walked by haulers this episode
  // hauling per TASK (Dennis, 2026-11-01: "what we care about is how far they
  // walk per task"): energy haulers put anywhere (base, tower, containers,
  // links), loads delivered (a trip ends when the hauler empties), hauler-ticks
  haulerDelivered: number; haulerTrips: number; haulerCreepTicks: number;
  minerPicks: Record<string, number>;   // the learned miner's choices this episode
};

// One committed hauler option (semi-MDP), with the per-creep counters its
// reward is computed from and the target the trip committed to.
type HOpt = { action: number; state: number; reward: number; gammaPow: number; ticks: number; loaded: boolean;
              targetId: string | null };
// One committed miner option, and the per-miner counters its reward reads.
type MOpt = { action: number; state: number; reward: number; gammaPow: number; ticks: number; wasAway: boolean };
type MCounters = { link: number; cont: number; base: number; dropped: number; x: number; y: number };
// per-transporter delivery counters at the last tick, for the need-weighted
// value stream (kept for EVERY transporter, scripted or learned, so the two
// classes are measured alike)
type HCounters = { base: number; tower: number; cont: number; fillDep: number; wCont: number; fillW: number; x: number; y: number };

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
// LINKS (2026-11-01). minerLink: what a miner standing beside a link does
// with its harvest -- "link" fills the link first (the container takes the
// overflow), "spill" fills the container first and the link only once the
// container is 3/4 full, "off" ignores links. linkSend: how much energy a link
// gathers before it fires (800 = full). Both are colony trade-offs credited
// with the episode score, like the quotas.
// 2026-11-01: "link" is now the RULE (Dennis's design, and it measured best
// on score and distance per delivery); the other arms stay in the code for evals
export const MINER_LINK_ARMS = ["link"] as const;
export const LINK_SEND_ARMS = ["400", "100", "800"] as const;
// RESERVE (Dennis, 2026-11-01: "always keep a reserve in the containers for
// building projects and refilling the spawn"): upgraders may draw on the
// containers + links only while those hold more than this fraction of their
// capacity; one upgrader is always fed so the controller never starves.
// Builders and haulers may use the reserve -- that is what it is for.
export const RESERVE_ARMS = ["0.25", "0", "0.1", "0.5"] as const;
// DROPPED ENERGY and HAULER TRAVEL (Dennis, 2026-11-01: "in no circumstance
// should a miner drop energy on the ground ... there should be a penalty for
// it", "minimize the distance haulers have to travel"). DROP_W: extra score
// charged per energy that a harvest dropped on the ground (on top of what
// decay already takes). TRAVEL_W: hauler-reward charge per tile a hauler moves.
export const DROP_W = parseFloat(process.env.EXTRACT_DROP_W ?? "1");
export const TRAVEL_W = parseFloat(process.env.EXTRACT_TRAVEL_W ?? "0.5");
export const SPILL_FILL = 0.75;
export const STORE_DISCOUNT = 0.8;   // stored energy is worth this fraction of delivered energy (hauler reward v3)
export const UPGRADER_CAP = parseInt(process.env.EXTRACT_UPGRADER_CAP ?? "2", 10);   // hard cap for now (Dennis, 2026-11-01)      // minerLink "spill": container fill before the link gets energy
export const LINK_SEND_MARGIN = 5;   // a link only sends to one at least this much closer (travel cost) to the consumers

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
  private reserveSum = 0; private reserveTicks = 0;
  private linkFedMiners = 0; private linkFedHaulers = 0; private linkTaken = 0;
  private haulerTiles = 0; private haulerDelivered = 0; private haulerTrips = 0; private haulerCreepTicks = 0;
  private haulerHadLoad = new Map<string, boolean>();
  // the learnable miner class (miner_policy.ts)
  miner: MinerPolicy;
  readonly minerMode: MinerMode;
  private mopts = new Map<string, MOpt>();
  private mlast = new Map<string, MCounters>();
  private wastedSeen = new Map<string, number>();
  private cargoValue = new Map<string, number>();   // per hauler: what its cargo was worth where it took it   // per source: sourceWasted already charged

  constructor(roomPath: string, episodes = 300, maxTicks = 10000,
              opts: { resume?: boolean; epsilon?: number; builder?: BuilderPolicy; planner?: BuildPlanner; hauler?: HaulerPolicy; miner?: MinerPolicy } = {}) {
    this.roomPath = roomPath;
    this.room = path.basename(roomPath).replace(/\.live\.json$|\.json$/, "");
    this.episodes = episodes;
    this.maxTicks = maxTicks;
    this.saveFile = path.resolve(process.cwd(), `policies/extract.${this.room}.json`);
    // miners always carry (Dennis, 2026-11-01): a carry-less miner can only drop
    // its harvest -- it cannot fill a link, and cannot refill the spawn when the
    // haulers are gone
    setCarrylessMiners(false);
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
    this.knobs.add("minerLink", [...MINER_LINK_ARMS]);
    this.knobs.add("linkSend", [...LINK_SEND_ARMS]);
    this.knobs.add("reserve", [...RESERVE_ARMS]);
    this.epsilon = opts.epsilon ?? 0.8;
    this.builderMode = builderModeFromEnv();
    this.builder = opts.builder ?? new BuilderPolicy(undefined, this.readonly || this.builderMode !== "learned");
    this.planner = opts.planner ?? new BuildPlanner(undefined, this.readonly || !this.plannerLearns);
    this.haulerMode = haulerModeFromEnv();
    this.hauler = opts.hauler ?? new HaulerPolicy(undefined, this.readonly || this.haulerMode !== "learned");
    this.minerMode = minerModeFromEnv();
    this.miner = opts.miner ?? new MinerPolicy(undefined, this.readonly || this.minerMode !== "learned");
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
    this.reserveSum = 0; this.reserveTicks = 0;
    this.linkFedMiners = 0; this.linkFedHaulers = 0; this.linkTaken = 0;
    this.haulerTiles = 0; this.haulerDelivered = 0; this.haulerTrips = 0; this.haulerCreepTicks = 0;
    this.haulerHadLoad.clear();
    this.prebuild(world);
    this.hauler.resetPicks();
    if (this.readonly) { try { this.hauler.load(); } catch { /* mid-write */ } }
    this.mopts.clear();
    this.mlast.clear();
    this.wastedSeen.clear();
    this.cargoValue.clear();
    this.miner.resetPicks();
    if (this.readonly) { try { this.miner.load(); } catch { /* mid-write */ } }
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

  // EXTRACT_PREBUILD=link[,tower,...]: complete the snapshot's construction
  // sites of these types before the episode starts -- training how to USE a
  // structure the human has ordered (2026-11-01: the two link sites) without
  // spending most episodes waiting for builders to finish it.
  private prebuild(world: World): void {
    const types = (process.env.EXTRACT_PREBUILD ?? "").split(",").map(t => t.trim()).filter(Boolean);
    if (!types.length) return;
    for (const site of [...world.constructionSites]) {
      if (!types.includes(site.type)) continue;
      const id = `built-${site.id}`;
      world.room.structures.push({ id, type: site.type, x: site.x, y: site.y, hits: 0 });
      if (site.type !== "road" && site.type !== "container" && site.type !== "rampart") world.nav[idx(site.x, site.y)] = 1;
      world.structureEnergy.set(id, { energy: 0, capacity: site.type === "link" ? 800 : site.type === "tower" ? 1000 : 0 });
      world.constructionSites = world.constructionSites.filter(s2 => s2 !== site);
    }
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
    return wealth(world) - this.startWealth - this.upkeep - DROP_W * world.energyDropped;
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
      linkSent: world.linkSent, linkLost: world.linkLost, linkFedMiners: this.linkFedMiners,
      linkFedHaulers: this.linkFedHaulers, linkTaken: this.linkTaken,
      reserveAvg: this.reserveTicks ? this.reserveSum / this.reserveTicks : -1,
      dropped: world.energyDropped, haulerTiles: this.haulerTiles,
      haulerDelivered: this.haulerDelivered, haulerTrips: this.haulerTrips, haulerCreepTicks: this.haulerCreepTicks,
      minerPicks: { ...this.miner.picks },
    };
    for (const [id, opt] of this.hopts) {
      if (this.haulerMode === "learned" && !this.finished) this.hauler.update(opt.state, opt.action, opt.reward, 0, true, opt.gammaPow);
      this.hopts.delete(id);
    }
    if (this.haulerMode === "learned" && !this.finished) this.hauler.episodes++;
    for (const [id, opt] of this.mopts) {
      if (this.minerMode === "learned" && !this.finished) this.miner.update(opt.state, opt.action, opt.reward, 0, true, opt.gammaPow);
      this.mopts.delete(id);
    }
    if (this.minerMode === "learned" && !this.finished) this.miner.episodes++;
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
    world.linkOrders = this.linkOrders(world);
    const linkBefore = this.linkCounters(world);
    const bankFreeBefore = Math.max(0, bankCapacity(world) - bankEnergy(world));   // the real spawn is not bottomless
    const towerFracBefore = maintenance(world).towerFrac;
    stepWorld(world, intents);
    this.settleBuilderOptions(world);
    this.settleHaulerOptions(world, bankFreeBefore, towerFracBefore);
    this.settleMinerOptions(world);
    this.settlePlanner(world);
    this.settleLinkStats(world, linkBefore);
    this.upkeep += UPKEEP_PER_CREEP_TICK * world.creeps.length;
    this.creepTicks += world.creeps.length;
    if (world.tick % 5 === 0) {   // sampled: how often a creep is stuck on a road tile
      for (const c of world.creeps) {
        if ((c.stuckTicks ?? 0) > 0 && world.room.structures.some(st => st.type === "road" && st.x === c.x && st.y === c.y)) this.roadBlocks += 5;
      }
    }
    if (world.tick >= this.maxTicks || world.dead) this.endEpisode();
  }

  // ---- links: the firing rule, and what the creeps did with them ----
  private links(world: World) { return world.room.structures.filter(s => s.type === "link"); }

  // Travel cost from a link to the room's consumers (spawn, controller) --
  // the "where is energy used" measure the firing rule compares.
  private consumerCost(world: World, s: { x: number; y: number }): number {
    const sp = spawnOf(world), ctrl = world.room.controller;
    return Math.min(this.costFrom(world, fieldTo(world, sp.id, sp.x, sp.y), s.x, s.y),
                    this.costFrom(world, fieldTo(world, "controller", ctrl.x, ctrl.y), s.x, s.y));
  }

  // The firing RULE (until the logistics policy replaces it): a link off
  // cooldown holding at least linkSend energy sends to the link nearest the
  // consumers that is clearly nearer than itself and has room. Never toward
  // the source side, so energy cannot ping-pong between links.
  private linkOrders(world: World): { from: string; to: string }[] {
    const links = this.links(world);
    if (links.length < 2) return [];
    const thresh = Math.min(parseFloat(this.picks.get("linkSend") ?? "400"), 800);
    const cost = new Map(links.map(l => [l.id, this.consumerCost(world, l)]));
    const out: { from: string; to: string }[] = [];
    for (const l of links) {
      if ((world.linkCooldown.get(l.id) ?? 0) > 0) continue;
      const e = world.structureEnergy.get(l.id);
      if (!e || e.energy < Math.min(thresh, e.capacity)) continue;
      let best: string | null = null, bestC = cost.get(l.id)! - LINK_SEND_MARGIN;
      for (const t of links) {
        if (t.id === l.id) continue;
        const te = world.structureEnergy.get(t.id);
        if (!te || te.energy >= te.capacity) continue;
        const c = cost.get(t.id)!;
        if (c < bestC) { bestC = c; best = t.id; }
      }
      if (best) out.push({ from: l.id, to: best });
    }
    return out;
  }

  private linkCounters(world: World) {
    let miners = 0, haulers = 0, taken = 0;
    for (const c of world.creeps) {
      const fed = c.deliveredBy.link ?? 0;
      if (c.role === "harvester") miners += fed; else haulers += fed;
      taken += c.withdrewBy.link ?? 0;
    }
    return { miners, haulers, taken, ids: new Set(world.creeps.map(c => c.id)) };
  }

  private settleLinkStats(world: World, before: ReturnType<ExtractRun["linkCounters"]>): void {
    let miners = 0, haulers = 0, taken = 0;
    for (const c of world.creeps) {
      if (!before.ids.has(c.id)) continue;   // spawned this tick
      const fed = c.deliveredBy.link ?? 0;
      if (c.role === "harvester") miners += fed; else haulers += fed;
      taken += c.withdrewBy.link ?? 0;
    }
    // creeps that died this tick drop out of both sides; counters only grow
    this.linkFedMiners += Math.max(0, miners - before.miners);
    this.linkFedHaulers += Math.max(0, haulers - before.haulers);
    this.linkTaken += Math.max(0, taken - before.taken);
    const r = this.reserveFill(world);
    if (r !== null) { this.reserveSum += r; this.reserveTicks++; }
  }

  // Fill of the room's stores (containers + links), null when it has none.
  private reserveFill(world: World): number | null {
    let e = 0, cap = 0;
    for (const s of world.room.structures) {
      if (s.type !== "container" && s.type !== "link") continue;
      const st = world.structureEnergy.get(s.id);
      if (st) { e += st.energy; cap += st.capacity; }
    }
    return cap > 0 ? e / cap : null;
  }

  // RESERVE gate for upgraders: stores at or under the reserve are closed to
  // them, except to ONE upgrader (the oldest id) so the controller is always fed.
  private reserveClosed(world: World, c: SimCreep): boolean {
    const r = parseFloat(this.picks.get("reserve") ?? "0");
    if (r <= 0) return false;
    const fill = this.reserveFill(world);
    if (fill === null || fill > r) return false;
    const first = world.creeps.filter(o => o.role === "upgrader").map(o => o.id).sort()[0];
    return c.id !== first;
  }

  // ---- the spawn RULE: refill the biggest quota deficit ----
  private spawnDecision(world: World): void {
    if (world.spawning) return;
    const count = (r: CreepRole) => world.creeps.filter(c => c.role === r).length;
    let pick: CreepRole | null = null, worst = 0;
    for (const role of SPAWN_ORDER) {
      let q = this.quota(role);
      if (role === "builder" && world.constructionSites.length === 0) q = 0;
      // while the reserve is closed only one upgrader can be fed: don't replace
      // the idle ones (Dennis, 2026-11-01: four idle upgraders kept being respawned)
      if (role === "upgrader") {
        const r = parseFloat(this.picks.get("reserve") ?? "0"), fill = this.reserveFill(world);
        if (r > 0 && fill !== null && fill <= r) q = Math.min(q, 1);
        q = Math.min(q, UPGRADER_CAP);   // hard cap for now (Dennis, 2026-11-01) -- see CLAUDE.md open issue
      }
      const have = count(role);
      if (have >= q) continue;
      const deficit = (q - have) / q;
      if (deficit > worst || (role === "harvester" && have === 0)) { worst = deficit; pick = role; }
      if (role === "harvester" && have === 0) break;   // no miners = nothing else matters
    }
    if (!pick) return;
    const wait = parseFloat(this.picks.get("spawnWait") ?? "0");
    // miners are the income: below quota they never wait for the bank to fill
    // (2026-11-01: a colony whose miners aged out together waited for an 80%
    // bank that could no longer fill, and died)
    if (count(pick) > 0 && pick !== "harvester" && bankEnergy(world) < wait * bankCapacity(world)) return;
    const budget = Math.min(bankCapacity(world), bankEnergy(world));
    // a miner headed for a source without a built container must CARRY,
    // or its harvest just decays on the ground
    const needCarry = pick === "harvester";   // always (see setCarrylessMiners above)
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
    // EMERGENCY (Dennis, 2026-11-01): with no hauler alive a parked miner walks
    // its load to the spawn itself, so a colony whose haulers all died can
    // still fund the next one
    const noHaulers = !world.creeps.some(o => o.role === "transporter");
    const away = cont && !(c.x === cont.x && c.y === cont.y) && chebyshev(c.x, c.y, src.x, src.y) > 1;   // walked off to deliver
    if ((!cont || noHaulers || away) && c.storeCapacity > 0) {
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
      if (onIt) return this.minerMode === "learned" ? this.minerChoice(world, c, src, cont)
        : this.deposit(world, c, { type: "harvest", sourceId: src.id }, cont, true);
      if (!taken) return moveToward(world, c, { id: `tile-${cont.x}-${cont.y}`, x: cont.x, y: cont.y });
    }
    if (chebyshev(c.x, c.y, src.x, src.y) <= 1) {
      if (this.minerMode === "learned") return this.minerChoice(world, c, src, cont ?? null);
      return st && st.energy > 0 ? this.deposit(world, c, { type: "harvest", sourceId: src.id }, cont ?? null, false) : { type: "idle" };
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

  // ---- the miner class: a learned choice of where the harvest goes ----
  // (miner_policy.ts has the why; the bot's roles.js will mirror this)

  // Effective travel cost from a store to the consumers: a link that can send
  // passes its energy on, so its cost is the receiving link's.
  private effectiveCost(world: World, s: { id: string; x: number; y: number; type: string }): number {
    if (s.type === "link") {
      const t = this.linkTarget(world, s);
      if (t) return this.consumerCost(world, t);
    }
    return this.consumerCost(world, s);
  }
  // The link a link would send to now (nearer the consumers, with room), if any.
  private linkTarget(world: World, l: { id: string; x: number; y: number }) {
    const links = this.links(world);
    let best: typeof links[number] | null = null, bestC = this.consumerCost(world, l) - LINK_SEND_MARGIN;
    for (const t of links) {
      if (t.id === l.id) continue;
      const te = world.structureEnergy.get(t.id);
      if (!te || te.energy >= te.capacity) continue;
      const c2 = this.consumerCost(world, t);
      if (c2 < bestC) { bestC = c2; best = t; }
    }
    return best;
  }
  // What a unit of energy sitting in a container/link is worth to the hauler
  // reward: STORE_DISCOUNT x (1 - hauling still needed); a sending link passes
  // its energy on (minus the 3% loss).
  private storeValue(world: World, st: { id: string; x: number; y: number; type: string }): number {
    const loss = st.type === "link" && this.linkTarget(world, st) ? LINK_LOSS_RATIO : 0;
    return STORE_DISCOUNT * Math.max(0, 1 - loss - this.haulCost(this.effectiveCost(world, st)));
  }
  private haulCost(cost: number): number {
    return Math.min(1, TRAVEL_W * 2 * (Number.isFinite(cost) ? cost : 200) / HAUL_LOAD);
  }

  private minerView(world: World, c: SimCreep, cont: { id: string; x: number; y: number } | null) {
    const link = this.links(world).find(l => chebyshev(l.x, l.y, c.x, c.y) <= 1) ?? null;
    const near = cont && chebyshev(cont.x, cont.y, c.x, c.y) <= 1 ? cont : null;
    const frac = (id: string) => { const e = world.structureEnergy.get(id); return e && e.capacity > 0 ? e.energy / e.capacity : 1; };
    const cap = bankCapacity(world);
    const f: MinerFeatures = {
      linkAdj: link !== null,
      linkFill: link ? fillBucket(frac(link.id)) : 2,
      linkSends: link ? this.linkTarget(world, link) !== null : false,
      contFill: near ? fillBucket(frac(near.id)) : 2,
      storeFull: c.store + HARVEST_PER_TICK * c.body.work > c.storeCapacity,
      baseFill: fillBucket(cap > 0 ? bankEnergy(world) / cap : 1),
      haulers: world.creeps.some(o => o.role === "transporter"),
    };
    const valid = validMinerOptions({ link: link !== null, container: near !== null, carries: c.storeCapacity > 0, hasEnergy: c.store > 0 });
    return { f, valid, link, near };
  }

  private minerChoice(world: World, c: SimCreep, src: { id: string; x: number; y: number },
                      cont: { id: string; x: number; y: number } | null): CreepIntent {
    let opt = this.mopts.get(c.id);
    const view = this.minerView(world, c, cont);
    if (opt && !view.valid.includes(opt.action)) { this.closeMinerOption(world, c, opt, cont); opt = undefined; }
    if (!opt) {
      const s = encodeMinerState(view.f);
      const action = this.miner.choose(s, view.valid, this.finished ? 0 : this.miner.epsilon());
      this.miner.notePick(action);
      opt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0, wasAway: false };
      this.mopts.set(c.id, opt);
    }
    const harvest: CreepIntent & { type: "harvest" } = { type: "harvest", sourceId: src.id };
    const srcE = world.sourceEnergy.get(src.id)?.energy ?? 0;
    switch (opt.action) {
      case M_TO_LINK:
        return srcE > 0 ? { ...harvest, transferTo: view.link!.id } : (c.store > 0 ? { type: "transfer", structureId: view.link!.id } : { type: "idle" });
      case M_TO_CONTAINER: {
        const onIt = c.x === view.near!.x && c.y === view.near!.y;
        if (srcE <= 0) return !onIt && c.store > 0 ? { type: "transfer", structureId: view.near!.id } : { type: "idle" };
        return onIt ? harvest : { ...harvest, transferTo: view.near!.id };
      }
      case M_CARRY_HOME: {
        this.modes.set(c.id, "dump");
        opt.wasAway = true;
        const sink = this.deliveryTarget(world, c);
        if (!sink) return { type: "idle" };
        if (chebyshev(c.x, c.y, sink.x, sink.y) <= 1) return { type: "transfer", structureId: sink.id };
        return moveToward(world, c, sink);
      }
      default:
        return { type: "idle" };   // wait
    }
  }

  private closeMinerOption(world: World, c: SimCreep | null, opt: MOpt, cont: { id: string; x: number; y: number } | null, done = false): void {
    if (this.minerMode === "learned" && !this.finished) {
      const s2 = c && !done ? encodeMinerState(this.minerView(world, c, cont).f) : 0;
      this.miner.update(opt.state, opt.action, opt.reward, s2, done || !c, opt.gammaPow);
    }
    if (c) this.mopts.delete(c.id);
  }

  // After the world stepped: each miner's deposits valued by where they landed
  // (see miner_policy.ts REWARD), its drops charged, its walking and upkeep
  // paid; options end on their tick budget, or once a carry_home delivery is
  // done (the miner has emptied and is back in load mode).
  private settleMinerOptions(world: World): void {
    const alive = new Map(world.creeps.map(c => [c.id, c]));
    const sp = spawnOf(world);
    // energy a source's regen just overwrote unmined is charged to the miners
    // working it (split evenly): a miner that waits while its source is full
    // pays for the energy lost for good (2026-11-01: a lone miner learned to
    // wait forever and the colony starved -- waiting had cost nothing)
    const wasteShare = new Map<string, number>();
    for (const [srcId, total] of world.sourceWasted) {
      const fresh = total - (this.wastedSeen.get(srcId) ?? 0);
      this.wastedSeen.set(srcId, total);
      if (fresh <= 0) continue;
      const mine = world.creeps.filter(c => c.role === "harvester" && c.targetId === srcId);
      for (const c of mine) wasteShare.set(c.id, (wasteShare.get(c.id) ?? 0) + fresh / mine.length);
    }
    for (const c of world.creeps) {
      if (c.role !== "harvester") continue;
      const now: MCounters = { link: c.deliveredBy.link ?? 0, cont: c.deliveredBy.container ?? 0,
                               base: (c.deliveredBy.spawn ?? 0) + (c.deliveredBy.extension ?? 0) + (c.deliveredBy.tower ?? 0),
                               dropped: c.dropped ?? 0, x: c.x, y: c.y };
      const last = this.mlast.get(c.id) ?? now;
      this.mlast.set(c.id, now);
      const opt = this.mopts.get(c.id);
      if (!opt) continue;
      const linkS = world.room.structures.find(s => s.type === "link" && chebyshev(s.x, s.y, c.x, c.y) <= 1);
      const contS = world.room.structures.find(s => s.type === "container" && chebyshev(s.x, s.y, c.x, c.y) <= 1);
      const here = { id: `tile-${c.x}-${c.y}`, x: c.x, y: c.y, type: "tile" };
      let r = 0;
      if (now.link > last.link && linkS) r += (now.link - last.link) * (1 - LINK_LOSS_RATIO - this.haulCost(this.effectiveCost(world, linkS)));
      if (now.cont > last.cont && contS) r += (now.cont - last.cont) * (1 - this.haulCost(this.consumerCost(world, contS)));
      if (now.base > last.base) r += now.base - last.base;
      // a drop is charged exactly as the colony score charges it (DROP_W on top of
      // the pile's value) -- the first version charged miners less than the colony,
      // and they learned to dump on every full container (2026-11-01)
      // (v2) and NO credit for the pile's value: piles decay (ceil(amount/1000) per
      // tick) and cost hauler trips, and crediting them left a drop at ~-0.1 per
      // energy -- learned miners dropped 14k/episode and lost 10% to the
      // never-drop rule. A drop now simply costs DROP_W per energy.
      if (now.dropped > last.dropped) r -= (now.dropped - last.dropped) * DROP_W;
      if (now.x !== last.x || now.y !== last.y) r -= TRAVEL_W;
      r -= c.bodyCost / 1500;
      r -= wasteShare.get(c.id) ?? 0;
      opt.reward += opt.gammaPow * r;
      opt.gammaPow *= this.miner.q.gamma;
      opt.ticks++;
      const homeDone = opt.action === M_CARRY_HOME && c.store === 0;
      if (opt.ticks >= MINER_OPTION_TICKS && opt.action !== M_CARRY_HOME || homeDone || opt.ticks >= 400) {
        const src = this.sourceOf(world, c);
        const cont = src ? world.room.structures.find(s => s.type === "container" && chebyshev(s.x, s.y, src.x, src.y) <= 1) ?? null : null;
        this.closeMinerOption(world, c, opt, cont);
      }
    }
    for (const [id, opt] of this.mopts) {
      if (alive.has(id)) continue;
      this.closeMinerOption(world, null, opt, null, true);
      this.mopts.delete(id);
    }
    for (const id of this.mlast.keys()) if (!alive.has(id)) this.mlast.delete(id);
    void sp;
  }

  // Where a mining creep puts its harvest -- NEVER on the ground (Dennis,
  // 2026-11-01: "in no circumstance should a miner drop energy"):
  //   1. a link beside it (minerLink knob: "link" first, "spill" once the
  //      container is 3/4 full, "off" never)
  //   2. a container beside it with room (the container UNDER a parked miner
  //      takes the overflow by itself)
  //   3. nothing with room and the harvest would not fit in its own store:
  //      walk the load to the base instead of mining onto the floor
  private deposit(world: World, c: SimCreep, intent: CreepIntent & { type: "harvest" },
                  cont: { id: string; x: number; y: number } | null | undefined, onCont: boolean): CreepIntent {
    if (c.storeCapacity === 0) return intent;
    const room = (id: string) => { const e = world.structureEnergy.get(id); return e ? e.capacity - e.energy : 0; };
    const noHaulers = !world.creeps.some(o => o.role === "transporter");
    const arm = this.picks.get("minerLink") ?? "link";
    // emergency (no hauler alive): nobody empties the base link -- keep the
    // load; minerIntent's emergency branch walks it to the spawn
    if (!noHaulers && arm !== "off") {
      const link = this.links(world).find(l => chebyshev(l.x, l.y, c.x, c.y) <= 1 && room(l.id) > 0);
      const spillWait = arm === "spill" && cont && (world.structureEnergy.get(cont.id)?.energy ?? 0) < SPILL_FILL * (world.structureEnergy.get(cont.id)?.capacity ?? 0);
      if (link && !spillWait) return { ...intent, transferTo: link.id };
    }
    if (onCont && cont && room(cont.id) > 0) return intent;   // overflow lands in the container under it
    if (!noHaulers && cont && !onCont && chebyshev(cont.x, cont.y, c.x, c.y) <= 1 && room(cont.id) > 0) return { ...intent, transferTo: cont.id };
    const harvest = HARVEST_PER_TICK * c.body.work;
    if (c.store + harvest <= c.storeCapacity) return intent;   // still fits in its own store
    // nowhere to put it: carry it home rather than drop it
    this.modes.set(c.id, "dump");
    const sink = this.deliveryTarget(world, c);
    if (!sink) return { type: "idle" };   // base full too: stop mining, never drop
    if (chebyshev(c.x, c.y, sink.x, sink.y) <= 1) return { type: "transfer", structureId: sink.id };
    return moveToward(world, c, sink);
  }

  private mode(c: SimCreep): Mode {
    let m = this.modes.get(c.id);
    if (!m) { m = "load"; this.modes.set(c.id, m); }
    if (m === "load" && c.store >= c.storeCapacity) { m = "dump"; this.modes.set(c.id, m); }
    if (m === "dump" && c.store === 0) { m = "load"; this.modes.set(c.id, m); }
    return m;
  }

  private pickupTarget(world: World, c: SimCreep, closed = false): { kind: "pile" | "container"; t: Target; amount: number } | null {
    let best: { kind: "pile" | "container"; t: Target; amount: number } | null = null;
    let bestScore = 0;
    for (const d of world.dropped) {
      if (d.amount < MIN_PILE) continue;
      const score = d.amount / (1 + chebyshev(d.x, d.y, c.x, c.y));
      if (score > bestScore) { bestScore = score; best = { kind: "pile", t: { id: d.id, x: d.x, y: d.y }, amount: d.amount }; }
    }
    for (const s of world.room.structures) {
      if (s.type !== "container" && s.type !== "ruin" && s.type !== "link") continue;
      if (closed && s.type !== "ruin") continue;   // the reserve is not the upgraders' to spend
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
    const closed = c.role === "upgrader" && this.reserveClosed(world, c);
    const p = this.pickupTarget(world, c, closed);
    const sp = spawnOf(world);
    const spawnE = closed ? 0 : world.structureEnergy.get(sp.id)?.energy ?? 0;   // nor the spawn's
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
      if ((s.type === "container" || s.type === "ruin" || s.type === "link") && e >= STORE_MIN) out.push({ id: s.id, x: s.x, y: s.y });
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
      if (s.type !== "container" && s.type !== "ruin" && s.type !== "link") continue;
      const e = world.structureEnergy.get(s.id)?.energy ?? 0;
      if (e >= STORE_MIN) out.push({ t: { id: s.id, x: s.x, y: s.y }, amount: e, kind: "container" });
    }
    return out;
  }

  private haulerFeatures(world: World, c: SimCreep): { f: HaulerFeatures; ctx: HaulerContext;
      nearest: Target | null; fullest: Target | null; buffer: Target | null; tower: Target | null; link: Target | null; recv: Target | null } {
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
    // dump_link target: the nearest link with room that the load did not come from
    // -- and only a link the firing rule would send ON (one with another link
    // clearly nearer the consumers): dropping a load into the link nearest the
    // consumers moves it nowhere
    let link: Target | null = null, linkD = Infinity;
    const links = this.links(world);
    const lc = new Map(links.map(l => [l.id, links.length > 1 ? this.consumerCost(world, l) : 0]));
    const minC = Math.min(...lc.values());
    for (const l of links) {
      const le = world.structureEnergy.get(l.id);
      if (!le || le.energy >= le.capacity || c.loadedFrom === l.id) continue;
      if (!(lc.get(l.id)! - LINK_SEND_MARGIN > minC)) continue;
      const d = chebyshev(l.x, l.y, c.x, c.y);
      if (d < linkD) { linkD = d; link = { id: l.id, x: l.x, y: l.y }; }
    }
    // the RECEIVING link: nearest the consumers (load_link empties it)
    let recv: Target | null = null;
    if (links.length > 1) {
      const r = links.find(l => lc.get(l.id) === minC)!;
      if ((world.structureEnergy.get(r.id)?.energy ?? 0) >= STORE_MIN) recv = { id: r.id, x: r.x, y: r.y };
    }
    f.linkReady = recv !== null;
    const ctx: HaulerContext = {
      linkLoad: recv !== null,
      anyStore: stores.length > 0,
      baseFree: bank < cap,
      bufferFree: !!buf && !!bufSt && bufSt.energy < bufSt.capacity && c.loadedFrom !== buf.id,
      towerFree: m.towerFree,
      linkFree: link !== null,
    };
    return { f, ctx, nearest, fullest, buffer: buf, tower: m.lowestTower, link, recv };
  }

  private transporterIntent(world: World, c: SimCreep): CreepIntent {
    if (this.haulerMode !== "learned") return this.haulerIntent(world, c);
    if (c.storeCapacity === 0) return { type: "idle" };
    let opt = this.hopts.get(c.id);
    if (!opt) {
      const { f, ctx, nearest, fullest, buffer, tower, link, recv } = this.haulerFeatures(world, c);
      const s = encodeHaulerState(f);
      const valid = validHaulerOptions(f, ctx);
      const action = this.hauler.choose(s, valid, this.finished ? 0 : this.hauler.epsilon());
      this.hauler.notePick(action);
      const target = action === H_LOAD_NEAREST ? nearest : action === H_LOAD_FULLEST ? fullest
        : action === H_DUMP_BUFFER ? buffer : action === H_DUMP_TOWER ? tower : action === H_DUMP_LINK ? link : action === H_LOAD_LINK ? recv : null;
      opt = { action, state: s, reward: 0, gammaPow: 1, ticks: 0, loaded: f.loaded, targetId: target?.id ?? null };
      this.hopts.set(c.id, opt);
    }
    switch (opt.action) {
      case H_LOAD_NEAREST:
      case H_LOAD_FULLEST:
      case H_LOAD_LINK: {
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
      case H_DUMP_TOWER:
      case H_DUMP_LINK: {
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
                               cont: (c.deliveredBy.container ?? 0) + (c.deliveredBy.link ?? 0),
                               fillDep: c.fillDeposit, wCont: (c.withdrewBy.container ?? 0) + (c.withdrewBy.link ?? 0), fillW: c.fillWithdraw,
                               x: c.x, y: c.y };
      const last = this.hlast.get(c.id) ?? now;
      const moved = last.x !== now.x || last.y !== now.y ? 1 : 0;
      this.haulerTiles += moved;
      this.haulerCreepTicks++;
      this.haulerDelivered += (now.base - last.base) + (now.tower - last.tower) + (now.cont - last.cont);
      const had = this.haulerHadLoad.get(c.id) ?? false;
      if (had && c.store === 0 && (now.base + now.tower + now.cont) > (last.base + last.tower + last.cont)) this.haulerTrips++;   // emptied by delivering
      this.haulerHadLoad.set(c.id, c.store > 0);
      // ENERGY VALUED BY WHERE IT SITS (2026-11-01, v3 of the hauler reward):
      // a hauler earns value(where it dropped it) - value(where it took it).
      // Spawn/extensions are worth 1 per energy (up to what the bank could take),
      // a tower its deficit (full value up to half empty, tapering to 0 when
      // full), a container/link STORE_DISCOUNT x (1 - the hauling still needed
      // to reach the consumers). Piles and ruins are free to take (they decay).
      // A shuttle in a circle nets zero; container -> hungry base earns >= 20%
      // of the load. The old withdrawal charge (amount x (1 - fill after))
      // wiped out exactly that trip, and with the travel charge on top a big
      // hauler on the live room learned to stand still (2026-11-01).
      // CREDITED AT DROP-OFF (v3b): nothing is charged when the hauler loads;
      // the creep remembers what its cargo was worth where it took it (cv, per
      // energy) and is paid value(destination) - cv when it unloads. Charging at
      // pickup and paying ~50 ticks later let the per-tick discount (gamma
      // 0.99) turn every trip negative -- "wait" won (2026-11-01).
      let v = 0, baseLeft = bankFreeBefore;
      let cv = this.cargoValue.get(c.id) ?? 0;
      for (const x of c.xfer ?? []) {
        const st = world.room.structures.find(s2 => s2.id === x.id);
        if (!st) continue;
        if (x.dir === -1) {
          const val = st.type === "container" || st.type === "link" ? this.storeValue(world, st) : 0;   // ruins: free
          const held = Math.max(1, c.store);
          cv = (cv * (held - x.amount) + val * x.amount) / held;
          continue;
        }
        let dest = cv;   // energy put somewhere worth no more than it was
        if (st.type === "spawn" || st.type === "extension") { const a = Math.min(x.amount, baseLeft); baseLeft -= a; v += a * (1 - cv); continue; }
        if (st.type === "tower") dest = Math.min(1, 2 * (1 - (towerFracBefore ?? 0)));
        else if (st.type === "container" || st.type === "link") dest = this.storeValue(world, st);
        v += x.amount * (dest - cv);
      }
      if (c.store === 0) cv = 0;
      this.cargoValue.set(c.id, cv);
      this.hlast.set(c.id, now);
      v -= TRAVEL_W * moved;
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
        `| links sent ${le ? le.linkSent : "-"} lost ${le ? le.linkLost : "-"} fed m${le ? le.linkFedMiners : "-"}/h${le ? le.linkFedHaulers : "-"} taken ${le ? le.linkTaken : "-"} ` +
        `reserve ${le && le.reserveAvg >= 0 ? Math.round(le.reserveAvg * 100) + "%" : "-"} dropped ${le ? le.dropped : "-"} hauler-tiles ${le ? le.haulerTiles : "-"} ` +
        `tiles/load ${le && le.haulerTrips ? (le.haulerTiles / le.haulerTrips).toFixed(1) : "-"} loads ${le ? le.haulerTrips : "-"}  ` +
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
            this.hauler.table(), this.hauler.verdict(),
            this.miner.table(), this.miner.verdict()].join("\n");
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
    if (this.minerMode === "learned") this.miner.save();
  }
  saveHarvesterPolicy(_out: string): void { this.save(); }
  savePolicies(..._outs: string[]): void { this.save(); }
}
