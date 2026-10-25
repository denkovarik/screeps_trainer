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
import { loadWorld, stepWorld, placeSite, trySpawnCreep, bodyCostOf, siteCost,
         type World } from "../sim/world.js";
import { fieldTo, moveToward, chebyshev, type Target } from "../sim/macros.js";
import { idx, inBounds, weightedField, tracePath, BLOCKED } from "../sim/path.js";
import { BodyEvolver, setCarrylessMiners, type Elite } from "./evolve.js";

export const SPAWN_PERIOD = 25;
// travel value per road tile for the spanning-tree planner, by knob arm
// A swamp road costs 1200 more than a plain one, so: "detour" (300) walks
// up to 4 extra tiles to skip one swamp tile, "mixed" (1500) is roughly
// indifferent, "straight" (6000) is the true shortest path, swamp or not.
export const ROAD_LAMBDA: Record<string, number> = { detour: 300, mixed: 1500, straight: 6000 };
export const ROAD_BATCH = 8;   // road sites laid per batch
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
};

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

// Wealth: all energy in the room at equal weight + controller progress.
export function wealth(world: World): number {
  let w = 0;
  for (const st of world.structureEnergy.values()) w += st.energy;
  for (const d of world.dropped) w += d.amount;
  for (const c of world.creeps) w += c.store;
  return w + world.energyUpgraded;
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

  constructor(roomPath: string, episodes = 300, maxTicks = 10000,
              opts: { resume?: boolean; epsilon?: number } = {}) {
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
    this.knobs.add("extensions", ["none", "ring"]);
    // road network: none, or a spanning tree weighted cheap/balanced/direct
    this.knobs.add("roads", ["none", "detour", "mixed", "straight"]);
    // double lanes (Dennis, 2026-10-24): a parallel tile beside every road
    // tile so a blocked lane doesn't force the creep behind into the swamp
    this.knobs.add("lanes", ["1", "2"]);
    this.epsilon = opts.epsilon ?? 0.8;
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
  private startEpisode(): void {
    if (this.readonly) { try { this.loadSave(); } catch { /* mid-write; next episode */ } }
    const world = loadWorld(this.roomPath, { autoPlace: false });   // nothing gets built here that this module didn't decide
    this.env.world = world;
    this.modes.clear();
    this.spots.clear();
    const { picks, explored } = this.knobs.plan(!this.finished && Math.random() < this.epsilon);
    this.picks = picks;
    this.explored = explored;
    // one container per source, always (Dennis: "the minimum number of
    // containers should be the number of sources") -- on the adjacent tile
    // nearest the spawn, unless one already stands there
    for (const src of world.room.sources) {
      const has = world.room.structures.some(st => st.type === "container" && chebyshev(st.x, st.y, src.x, src.y) <= 1);
      if (has) continue;
      const t = containerTileFor(world, src);
      if (t) placeSite(world, "container", t.x, t.y);
    }
    const roadsArm = this.picks.get("roads") ?? "none";
    this.roadQueue = roadsArm === "none" ? []
      : this.batchRoads(world, this.planRoads(world, ROAD_LAMBDA[roadsArm], this.picks.get("lanes") === "2"));
    this.startWealth = wealth(world);
    this.upkeep = 0;
    this.creepTicks = 0;
    this.roadBlocks = 0;
    this.extensionsPlaced = false;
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

  netScore(world: World): number {
    return wealth(world) - this.startWealth - this.upkeep;
  }

  private endEpisode(): void {
    const world = this.env.world;
    const ticks = Math.max(1, world.tick);
    const net = this.netScore(world);
    const score = net / ticks;
    this.evolver.flush(world);
    if (this.explored && !this.finished) {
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
    };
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
    this.evolver.tick(world);
    this.maybePlaceExtensions(world);
    this.maybeLayRoads(world);
    const intents = new Map<string, CreepIntent>();
    for (const c of world.creeps) {
      intents.set(c.id, c.role === "harvester" ? this.minerIntent(world, c)
        : c.role === "builder" ? this.builderIntent(world, c)
        : c.role === "upgrader" ? this.upgraderIntent(world, c)
        : this.haulerIntent(world, c));
    }
    stepWorld(world, intents);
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

  private deliveryTarget(world: World, c: SimCreep): Target | null {
    let best: Target | null = null, bestD = Infinity;
    for (const s of world.room.structures) {
      if (s.type !== "spawn" && s.type !== "extension") continue;
      const st = world.structureEnergy.get(s.id);
      if (!st || st.energy >= st.capacity) continue;
      const d = chebyshev(s.x, s.y, c.x, c.y) + (s.type === "spawn" ? 0 : 0.5);
      if (d < bestD) { bestD = d; best = { id: s.id, x: s.x, y: s.y }; }
    }
    return best;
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

  private builderIntent(world: World, c: SimCreep): CreepIntent {
    if (world.constructionSites.length === 0 || c.body.work === 0) return this.haulerIntent(world, c);
    if (this.mode(c) === "load") return this.loadIntent(world, c, () => this.builderIntent(world, c));
    // build order (Dennis, 2026-10-24): containers first (they stop the
    // miners' harvest decaying on the ground), then roads, then extensions
    const site = world.constructionSites.reduce((b, s) => {
      if (!b) return s;
      const ps = SITE_PRIORITY[s.type] ?? 9, pb = SITE_PRIORITY[b.type] ?? 9;
      if (ps !== pb) return ps < pb ? s : b;
      return chebyshev(s.x, s.y, c.x, c.y) < chebyshev(b.x, b.y, c.x, c.y) ? s : b;
    }, null as typeof world.constructionSites[number] | null)!;
    if (chebyshev(c.x, c.y, site.x, site.y) <= 3) return { type: "build", siteId: site.id };
    return moveToward(world, c, { id: `site-${site.x}-${site.y}`, x: site.x, y: site.y });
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
        `built c${le ? le.built.container : "-"}/r${le ? le.built.road : "-"}/e${le ? le.built.extension : "-"}  ` +
        `roadblocks/kt ${le ? (le.roadBlocks / le.ticks * 1000).toFixed(1) : "-"}  ` +
        `| now ${q} roads=${this.picks.get("roads")}x${this.picks.get("lanes")} exploring=${this.explored ?? "-"}  |  best: ${this.knobs.summary()}`,
    };
  }

  policyTable(): string {
    const champ = (r: CreepRole) => { const e = this.evolver.champion(r); return e ? `W${e.genome.work}C${e.genome.carry}M${e.genome.move} ${e.fitness.toFixed(2)}/t` : "-"; };
    return ["knobs (arm:mean(n)):", this.knobs.table(),
            `bodies: miner ${champ("harvester")}  hauler ${champ("transporter")}  ` +
            `builder ${champ("builder")}  upgrader ${champ("upgrader")}`].join("\n");
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.saveFile), { recursive: true });
    fs.writeFileSync(this.saveFile, JSON.stringify({
      room: this.room, episodesDone: this.episodesDone, savedAt: new Date().toISOString(),
      bodies: this.evolver.toJSON(), knobs: this.knobs.toJSON(),
    }, null, 1));
  }
  saveHarvesterPolicy(_out: string): void { this.save(); }
  savePolicies(..._outs: string[]): void { this.save(); }
}
