import { DEFAULT_PLAN, type DefensePlan } from "../rl/defense.js";
import fs from "node:fs";
import type { BodySpec, CreepIntent, CreepRole, RoomExport, SimCreep, SimSite, SimSnapshot } from "../shared.js";
import { idx, inBounds } from "./path.js";

const W = 50;
const H = 50;

// Game-rule constants for a [WORK, CARRY, MOVE] creep at RCL1 scale.
// Values match the real Screeps engine so metrics stay comparable.
export const HARVEST_PER_TICK = 2;   // per WORK part
export const CARRY_CAPACITY = 50;    // per CARRY part
export const SOURCE_REGEN_TICKS = 300;
export const UPGRADE_PER_TICK = 1;   // energy -> controller progress, per WORK part
export const UPGRADE_RANGE = 3;
export const BUILD_POWER = 5;        // energy -> site progress per WORK part per tick
// Repair and decay (the real rules; user, 2026-12-06: "does the trainer model how structures get damaged over
// time and need to be repaired"): 100 hits per WORK per tick for 1 energy per 100 hits; roads lose 100 hits
// every 1000 ticks (x5 on swamp, where they also have x5 hits). Decay takes the structure's value out of the
// colony's wealth and repair puts it back, so the reward sees both.
export const REPAIR_POWER = 100;
export const REPAIR_HITS_PER_ENERGY = 100;
export const ROAD_HITS = 5000;
export const ROAD_DECAY = 100;
export const ROAD_DECAY_TIME = 1000;
// Builders: a decaying structure below REPAIR_FIRST of its hits is repaired BEFORE building (it would be lost);
// with nothing to build, anything below REPAIR_BELOW (the bot's 80%). Same rule in bot/lib.js.
export const REPAIR_FIRST = 0.25;
export const REPAIR_BELOW = 0.8;
export const DECAYING_TYPES = new Set(["road", "container"]);
export const BUILD_RANGE = 3;
export const CREEP_LIFESPAN = 1500;  // ticks; the real game's creep TTL
export const SPAWN_TICKS_PER_PART = 3;

// The real game's controller progression: energy needed to go from level
// N to N+1 (index by current level; level 8 is max).
export const RCL_PROGRESS: Record<number, number> = {
  1: 200, 2: 45_000, 3: 135_000, 4: 405_000,
  5: 1_215_000, 6: 3_645_000, 7: 10_935_000,
};

// The real game's structure availability per controller level (the subset
// the trainer models). CONTROLLER_STRUCTURES from the engine.
export const RCL_LIMITS: Record<string, number[]> = {
  //          RCL:      1  2   3   4   5   6   7   8
  spawn:     [/*L1*/ 1, 1,  1,  1,  1,  1,  2,  3],
  extension: [       0, 5, 10, 20, 30, 40, 50, 60],
  container: [       5, 5,  5,  5,  5,  5,  5,  5],
  tower:     [       0, 0,  1,  1,  2,  2,  3,  6],
  storage:   [       0, 0,  0,  1,  1,  1,  1,  1],
  link:      [       0, 0,  0,  0,  2,  3,  4,  6],
  constructedWall: [ 0, 99, 99, 99, 99, 99, 99, 99],
  rampart:   [       0, 99, 99, 99, 99, 99, 99, 99],
  road:      [    2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500],
};

// Real construction costs (energy). Filling a site with this much energy
// completes it — a simplification of builder creeps, with identical
// economics: the colony pays the same price in hauled energy.
export const BUILD_COSTS: Record<string, number> = {
  extension: 3000,
  container: 5000,
  tower: 5000,
  storage: 30_000,
  link: 5000,
  // Real-Screeps economics: a wall SITE completes for 1 energy (born at
  // 1 hit) -- the real cost is the endless REPAIR budget afterwards.
  constructedWall: 1,
  rampart: 1,         // same: 1 energy to build, born at 1 hit, then DECAYS (300/100 ticks)
  road: 300,          // plain; swamp is 1500 -- see siteCost()
};

export const SWAMP = 2;  // terrain code (0 plain, 1 wall, 2 swamp)

// What a site costs HERE: roads are the one structure whose price depends
// on the ground under them (real game: plain 300, swamp 1500).
// BUILD PRIORITY (Dennis, 2026-12-08: "a flag where I can set the highest priority building ... build priority =
// rampart, wall"): site types builders finish FIRST, in this order, before the learned build order (which still
// orders the sites within a type). Set with --build-priority (rl/session.ts) or BUILD_PRIORITY=...; saved with the
// build order (policies/build_order.json "priority") so the deployed bot (bot/buildpriority.js) and the viewer
// follow it too. "none" = no priority.
const SITE_ALIASES: Record<string, string> = { wall: "constructedWall", walls: "constructedWall", constructedwall: "constructedWall" };
/** "rampart,wall" -> ["rampart", "constructedWall"]; "none" -> []; an unknown type -> null. */
export function parseBuildPriority(v: string | undefined): string[] | null {
  if (v === undefined) return null;
  if (v.trim().toLowerCase() === "none" || v.trim() === "") return [];
  const out: string[] = [];
  for (const raw of v.split(",").map(x => x.trim()).filter(Boolean)) {
    const k = raw.toLowerCase();
    const t = SITE_ALIASES[k] ?? SITE_ALIASES[k.replace(/s$/, "")]
      ?? Object.keys(BUILD_COSTS).find(b => b.toLowerCase() === k || b.toLowerCase() === k.replace(/s$/, ""));
    if (!t) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}
export let BUILD_PRIORITY: string[] = parseBuildPriority(process.env.BUILD_PRIORITY) ?? [];
/** Sets the priority for this process and its children (branch workers inherit BUILD_PRIORITY). */
export function setBuildPriority(p: string[]): void {
  BUILD_PRIORITY = p;
  process.env.BUILD_PRIORITY = p.length ? p.join(",") : "none";
}

// TOMBSTONES (Dennis, 2026-12-08: dead creeps' energy sat in tombstones nobody emptied). As in the game, a dying
// creep leaves a tombstone holding its cargo for 5 ticks per body part (TOMBSTONE_DECAY_PER_PART); the energy in
// it doesn't decay, and when the tombstone goes it drops on the ground (then decays like any pile). Transporters
// empty tombstones like ground piles (macros.ts loadup; the bot's doLoadup withdraws from FIND_TOMBSTONES).
export const TOMBSTONE_DECAY_PER_PART = 5;
export function leaveTombstone(world: World, c: SimCreep): void {
  if (c.store <= 0) return;
  world.dropped.push({ id: `tomb-${++world.dropSeq}`, x: c.x, y: c.y, amount: c.store,
                       tombstone: world.tick + TOMBSTONE_DECAY_PER_PART * bodyParts(c.body) });
}

export function siteCost(world: World, type: string, x: number, y: number): number {
  const base = BUILD_COSTS[type] ?? 0;
  if (type === "road" && world.terrain[idx(x, y)] === SWAMP) return base * 5;
  return base;
}

export function roadHitsMax(world: World, x: number, y: number): number {
  return world.terrain[idx(x, y)] === SWAMP ? ROAD_HITS * 5 : ROAD_HITS;
}

/** Energy of the structure's build cost per hit point: what a hit lost to decay costs, and what repair restores. */
export function structureValuePerHit(world: World, st: { id: string; type: string; x: number; y: number }): number {
  const hp = world.structureHits.get(st.id);
  if (!hp || hp.hitsMax <= 0) return 0;
  return siteCost(world, st.type, st.x, st.y) / hp.hitsMax;
}

/** What a builder should repair: below REPAIR_FIRST (urgent=true) or below REPAIR_BELOW; nearest-worst first. */
/** The player's ramparts/walls below `cap` hits (and below their max), lowest hits first. Border walls without
 *  hits are not included. */
export function defenseTargets(world: World, cap: number): { id: string; x: number; y: number; hits: number }[] {
  const out: { id: string; x: number; y: number; hits: number }[] = [];
  if (cap <= 0) return out;
  for (const st of world.room.structures) {
    if (!DEFENSE_TYPES.has(st.type)) continue;
    const hp = world.structureHits.get(st.id);
    if (!hp || hp.hits >= hp.hitsMax || hp.hits >= cap) continue;
    out.push({ id: st.id, x: st.x, y: st.y, hits: hp.hits });
  }
  return out.sort((a, b) => a.hits - b.hits);
}
export const planOf = (world: World): DefensePlan => world.defensePlan ?? DEFAULT_PLAN;
/** How full the room's RESERVE is, 0..1: energy in containers + storage over their capacity (storage counts up to
 *  RESERVE_STORAGE_CAP, so a 1M storage doesn't make every reserve look empty). bot/lib.js reserveFrac mirrors. */
export const RESERVE_STORAGE_CAP = 50_000;
export function reserveFrac(world: World): number {
  let have = 0, cap = 0;
  for (const s of world.room.structures) {
    if (s.type !== "container" && s.type !== "storage") continue;
    const st = world.structureEnergy.get(s.id);
    if (!st) continue;
    const c = s.type === "storage" ? Math.min(st.capacity, RESERVE_STORAGE_CAP) : st.capacity;
    have += Math.min(st.energy, c);
    cap += c;
  }
  return cap > 0 ? have / cap : 0;
}
/** The slow phase's interval at this reserve level (Dennis, 2026-12-10: "the more energy stored in containers, the
 *  more they can spend"): the plan's rate at a full reserve, proportionally slower as it drains, off below 10%. */
export const RESERVE_MIN = 0.1;
export function slowInterval(every: number, reserve: number): number {
  return reserve < RESERVE_MIN ? Infinity : Math.max(1, Math.round(every / Math.min(1, reserve)));
}

/** Spawn + extensions all full (the bot's room.energyAvailable === room.energyCapacityAvailable). */
export function spawnEnergyFull(world: World): boolean {
  for (const s of world.room.structures) {
    if (s.type !== "spawn" && s.type !== "extension") continue;
    const st = world.structureEnergy.get(s.id);
    if (st && st.energy < st.capacity) return false;
  }
  return true;
}

export function repairTargets(world: World, urgent: boolean): { id: string; x: number; y: number; frac: number }[] {
  const out: { id: string; x: number; y: number; frac: number }[] = [];
  for (const st of world.room.structures) {
    if (!DECAYING_TYPES.has(st.type)) continue;
    const hp = world.structureHits.get(st.id);
    if (!hp || hp.hits >= hp.hitsMax) continue;
    const frac = hp.hits / hp.hitsMax;
    if (frac < (urgent ? REPAIR_FIRST : REPAIR_BELOW)) out.push({ id: st.id, x: st.x, y: st.y, frac });
  }
  return out;
}


// The spawn menu: the builds the spawner policy can order (all within the
// RCL1 spawn's 300-energy cap). Which build — and how many of it — is
// optimal is the spawner's problem, not ours. Part costs are the real
// game's: WORK 100, CARRY 50, MOVE 50.
export const BODY_MENU: { name: string; body: BodySpec; cost: number }[] = [
  { name: "WCM",   body: { work: 1, carry: 1, move: 1 }, cost: 200 },
  { name: "WWCM",  body: { work: 2, carry: 1, move: 1 }, cost: 300 },
  { name: "WCCMM", body: { work: 1, carry: 2, move: 2 }, cost: 300 },
  { name: "CCMM",  body: { work: 0, carry: 2, move: 2 }, cost: 200 }, // pure hauler
];

export function bodyParts(b: BodySpec): number {
  return b.work + b.carry + b.move;
}

// Structures a creep can stand on; everything else is an obstacle.
const WALKABLE_STRUCTURES = new Set(["road", "container", "rampart", "ruin"]);

function decodeTerrain(terrainStr: string): Uint8Array {
  if (terrainStr.length !== W * H) {
    throw new Error(`terrain length ${terrainStr.length} != ${W * H}. (Expected 2500)`);
  }
  const arr = new Uint8Array(W * H);
  for (let i = 0; i < terrainStr.length; i++) {
    const c = terrainStr.charCodeAt(i);
    const v = c - 48; // '0'..'2'
    arr[i] = v;
  }
  return arr;
}

function defaultEnergyCapacity(type: string): number {
  switch (type) {
    case "spawn": return 300;
    case "extension": return 50;
    case "tower": return 1000;
    case "container": return 2000;
    case "storage": return 100000;
    case "link": return 800;
    default: return 0; // roads/walls/ramparts etc.
  }
}

export type SourceState = {
  energy: number;
  capacity: number;
  regenAt: number | null; // tick at which energy refills; null while untouched/full
  // "Blocked" stands in for crowding: on a real server a source has a few
  // walkable harvest spots and other creeps can occupy them all. Harvesting
  // a blocked source yields nothing; controllers should route elsewhere.
  blocked: boolean;
};

export type World = {
  room: RoomExport;
  terrain: Uint8Array;
  // Walkability grid: terrain with obstacle structures and sources stamped
  // as walls (value 1). This is what pathfinding and movement consult.
  nav: Uint8Array;
  tick: number;
  creeps: SimCreep[];

  structureEnergy: Map<string, { energy: number; capacity: number }>;
  sourceEnergy: Map<string, SourceState>;
  energyDelivered: number;
  energyMined: number;   // lifetime harvest total (survives creep deaths)
  energyWasted: number;
  energyDroppedBy: Record<string, number>;   // the same, by the dropping creep's role (diagnostics)
  sourceWasted: Map<string, number>;   // per source: energy regen overwrote unmined
  energyDropped: number;   // harvest that fell on the GROUND (no room in the creep, no container under it) -- it decays
  // Extraction accounting (2026-10-24). energyBanked: what the spawn-sink
  // absorbed above its capacity (the "consumer" that extraction mode
  // abstracts away). energySpentSpawning: lifetime creep purchases.
  energyBanked: number;
  energySpentSpawning: number;
  // spawnSink: transfers into the spawn never bounce off a full store; the
  // surplus is banked instead. ONLY extraction mode sets this.
  spawnSink?: boolean;
  // false = this world's construction is decided entirely by its controller
  // (extraction mode); the legacy auto-placement below stays out of it.
  autoPlace?: boolean;
  // Traffic heatmap: fatigue-generating steps per tile (a step by a creep
  // dragging no load -- empty CARRY only -- costs nothing and is not counted).
  // Road placement reads this instead of guessing paths.
  traffic: Float32Array;
  roadMask?: Uint8Array;
  roadMaskCount?: number;  // source energy lost to regen before being harvested
  energyUpgraded: number;
  controllerLevel: number;
  controllerProgress: number; // toward the NEXT level (real thresholds)
  // Active construction projects (builders work the nearest one).
  constructionSites: SimSite[];
  // The learned build order (rl/buildorder.ts): site keys "type@x,y", first = build first. Unset = nearest.
  buildOrder?: string[];
  // who raises ramparts/walls and how high (learned, rl/defense.ts); unset = DEFAULT_PLAN
  defensePlan?: DefensePlan;
  siteSeq: number;
  builtValue: number; // cumulative energy embodied in structures completed this episode
  energyRepaired?: number; // energy builders spent on repair this episode
  roadsLost?: number;      // roads that decayed away
  // This episode's sequential structure placements (containers, tower),
  // each with its learning stage, the tick, and colony wealth at placement
  // time -- so each stage's fitness is the window IT created.
  containerPlacements?: { x: number; y: number; tick: number; wealth: number;
                          stage: number; type?: string }[];
  // Invader combat (tower-placement training pressure): hostiles walk in
  // from the room edge like the real game's invaders.
  hostiles: { id: string; x: number; y: number; hits: number; ttl?: number }[];
  // The room's exits ("doors"): each is one contiguous gap in the edge, listed as the tiles just inside it where
  // an invader steps in (the edge itself is wall in the sim). A raid comes through ONE door.
  exits: { side: ExitSide; tiles: { x: number; y: number }[] }[];
  hostileDamage: number;   // wealth destroyed by invaders (creeps, spawn drain)
  // Creeps killed by invaders (2026-12-10, learned fleeing): id -> the creep's remaining value at death
  // (bodyCost x ttl / lifespan), read and cleared by the trainer, which charges it to the creep's last option;
  // killedValue sums every kill for scorers (GreedyLap). Old-age deaths are not in here.
  killedNow: Map<string, number>;
  killedValue: number;
  towerEnergySpent: number; // energy towers burned (attacks + repairs): charged in the test laps' score
  invadersKilled: number;
  nextInvaderAt: number | null;
  // "harvest" invader mode (the real game's rule): a raid lands once the
  // room has mined invaderGoal energy since the last one
  invaderMinedAt: number;
  invaderGoal: number;
  raids: number;
  containersLost: number;  // containers that decayed to 0 hits (nobody repaired them)
  dead: boolean;      // colony extinct and unrecoverable -- episode should end
  // What each tower DID this tick (attack/repair + target) -- drives the
  // viewer's swivel/beam animation; rebuilt every tick.
  towerEvents: { id: string; x: number; y: number; tx: number; ty: number;
                 kind: "attack" | "repair" }[];
  // hit points for damageable/decaying structures (the repair-sink wall)
  structureHits: Map<string, { hits: number; hitsMax: number }>;
  // RAMPART DECAY, per rampart like the real game: rampart id -> the tick it next loses RAMPART_DECAY hits.
  // A rampart built here decays RAMPART_DECAY_TIME ticks after it was finished, then every RAMPART_DECAY_TIME.
  rampartDecayAt: Map<string, number>;
  // LINKS (2026-11-01): ticks until each link can send again, this tick's
  // send orders (set by the controller before stepWorld, consumed by it), and
  // lifetime counters -- energy that left a link, energy the 3% loss ate.
  linkCooldown: Map<string, number>;
  linkOrders: { from: string; to: string }[];
  linkEvents: { from: string; to: string; amount: number }[];
  linkSent: number;
  linkLost: number;
  spawning: { readyAt: number; body: BodySpec; cost: number; role: CreepRole } | null; // one job at a time
  creepSeq: number;                     // id counter for spawned creeps
  // Dropped energy on the ground (dying creeps' cargo); decays like the
  // real game: ceil(amount/1000) per tick, so small piles vanish fast.
  // tombstone: a dead creep's cargo stays in its TOMBSTONE (no decay) until this tick, then spills on the ground
  dropped: { id: string; x: number; y: number; amount: number; tombstone?: number }[];
  dropSeq: number;
  ruinDecayAt: Map<string, number>;   // ruin id -> tick it vanishes (with its energy)
  // How long the spawn has been too poor to spawn (division-of-labor
  // fallback: past a grace window, harvesters stop trusting the
  // transporters and deliver directly again).
  primaryStarvedTicks: number;
};

export function bodyCostOf(body: BodySpec): number {
  return body.work * 100 + (body.carry + body.move) * 50;
}

// Start a spawn job: costs the build's price from the spawn's store, takes
// 3 ticks per part, then the creep pops onto a free tile next to the spawn.
// Returns false (and changes nothing) if busy or unaffordable.
// `build` is a BODY_MENU index (the fixed menu) or an arbitrary BodySpec —
// the evolution layer breeds bodies the menu never imagined.
export function trySpawnCreep(world: World, buildArg: number | BodySpec = 0, role: CreepRole = "harvester"): boolean {
  const build = typeof buildArg === "number"
    ? BODY_MENU[buildArg]
    : { name: "evolved", body: buildArg, cost: bodyCostOf(buildArg) };
  const spawn = world.room.structures.find(s => s.type === "spawn");
  if (!build || !spawn || world.spawning) return false;
  if (build.body.move < 1 || build.body.carry + build.body.work < 1) return false;
  // Like the real engine, spawning draws from the spawn AND extensions.
  const banks = world.room.structures
    .filter(s => s.type === "spawn" || s.type === "extension")
    .map(s => world.structureEnergy.get(s.id))
    .filter((st): st is { energy: number; capacity: number } => !!st);
  const total = banks.reduce((sum, st) => sum + st.energy, 0);
  if (total < build.cost) return false;
  let remaining = build.cost;
  for (const st of banks) {
    const take = Math.min(st.energy, remaining);
    st.energy -= take;
    remaining -= take;
    if (remaining === 0) break;
  }
  world.energySpentSpawning += build.cost;
  world.spawning = {
    readyAt: world.tick + SPAWN_TICKS_PER_PART * bodyParts(build.body),
    body: { ...build.body },
    cost: build.cost,
    role,
  };
  return true;
}

function chebyshev(ax: number, ay: number, bx: number, by: number): number {
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

export type LoadOptions = {
  // false: no legacy auto-placement, at load or ever (extraction mode)
  autoPlace?: boolean;
  // Rooms with no extensions (e.g. a fresh RCL1 private-server room) give the
  // harvester nothing to do if the spawn starts full; training episodes also
  // want an empty sink to fill. Default matches the real game: spawn full.
  spawnStartsFull?: boolean;
  // How many harvester creeps to field (default 1). They spawn on distinct
  // walkable tiles near the spawn and physically exclude each other.
  creepCount?: number;
  // Synthetic base growth for curriculum training: rooms captured at RCL1
  // have no extensions/container/storage, so these are placed near the spawn
  // (empty, so they're real delivery targets with the standard priority).
  extensions?: number;
  container?: boolean;
  storage?: boolean;
};

// Tiles at chebyshev distance [minD, maxD] from (cx,cy) that are walkable on
// `nav`, nearest-first. Used to place synthetic structures and creeps.
function ringSpots(nav: Uint8Array, cx: number, cy: number, minD: number, maxD: number) {
  const spots: { x: number; y: number; d: number }[] = [];
  for (let d = minD; d <= maxD; d++) {
    for (let y = cy - d; y <= cy + d; y++) {
      for (let x = cx - d; x <= cx + d; x++) {
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== d) continue;
        if (!inBounds(x, y) || nav[idx(x, y)] === 1) continue;
        spots.push({ x, y, d });
      }
    }
  }
  return spots;
}

export function loadWorld(roomExportPath: string, opts: LoadOptions = {}): World {
  const spawnStartsFull = opts.spawnStartsFull ?? true;
  const creepCount = Math.max(1, opts.creepCount ?? 1);
  const raw = fs.readFileSync(roomExportPath, "utf8").trim();
  const room = JSON.parse(raw) as RoomExport;

  const terrain = decodeTerrain(room.terrain);

  const nav = terrain.slice();
  for (const st of room.structures) {
    if (!WALKABLE_STRUCTURES.has(st.type)) nav[idx(st.x, st.y)] = 1;
  }
  for (const src of room.sources) nav[idx(src.x, src.y)] = 1;
  nav[idx(room.controller.x, room.controller.y)] = 1;
  // The room's edge tiles are EXITS in the real game: stepping on one moves the creep into the next room
  // (Dennis, 2026-12-07: upgraders dodged each other along the top edge of the corridor and ended up lost next
  // door). The sim has no next room, so it treats the edge as wall and creeps learn routes that stay inside.
  const exits = findExits(terrain);
  for (let k = 0; k < 50; k++) {
    nav[idx(k, 0)] = 1; nav[idx(k, 49)] = 1; nav[idx(0, k)] = 1; nav[idx(49, k)] = 1;
  }

  // Synthetic base growth: place requested extensions/container/storage on a
  // ring around the spawn (distance 2-4; the d=1 ring stays clear so creep
  // traffic can always reach the spawn). Blocking structures stamp nav.
  const spawnSt = room.structures.find(st => st.type === "spawn");
  if (spawnSt && (opts.extensions || opts.container || opts.storage)) {
    // Blocking synthetics go on ONE checkerboard color only: with 8-way
    // movement, same-parity blockers can never enclose a tile, so every
    // structure (and everything behind it) stays reachable.
    const parity = (spawnSt.x + spawnSt.y + 1) % 2;
    const spots = ringSpots(nav, spawnSt.x, spawnSt.y, 2, 4)
      .filter(s => (s.x + s.y) % 2 === parity);
    let n = 0;
    const take = () => spots.find(s => nav[idx(s.x, s.y)] !== 1);
    for (let i = 0; i < (opts.extensions ?? 0); i++) {
      const s = take();
      if (!s) break;
      nav[idx(s.x, s.y)] = 1;
      room.structures.push({ id: `syn-ext-${++n}`, type: "extension", x: s.x, y: s.y, hits: 0 });
    }
    if (opts.container) {
      const s = take();
      if (s) room.structures.push({ id: "syn-container", type: "container", x: s.x, y: s.y, hits: 0 });
      // containers are walkable: no nav stamp
    }
    if (opts.storage) {
      const s = take();
      if (s) {
        nav[idx(s.x, s.y)] = 1;
        room.structures.push({ id: "syn-storage", type: "storage", x: s.x, y: s.y, hits: 0 });
      }
    }
  }

  // Init structure energy state (server-authoritative)
  const ruinDecayAt = new Map<string, number>();
  const liveDropped: { id: string; x: number; y: number; amount: number }[] = [];
  const structureEnergy = new Map<string, { energy: number; capacity: number }>();
  for (const st of room.structures) {
    const cap = defaultEnergyCapacity(st.type);

    // Start-of-world rule:
    // - spawn starts full (unless opts say otherwise)
    // - everything else starts empty (even if it has capacity)
    const startEnergy = st.type === "spawn" && spawnStartsFull ? cap : 0;

    structureEnergy.set(st.id, { energy: startEnergy, capacity: cap });
  }

  const sourceEnergy = new Map<string, SourceState>();
  for (const src of room.sources) {
    sourceEnergy.set(src.id, { energy: src.energyCapacity, capacity: src.energyCapacity, regenAt: null, blocked: false });
  }

  const spawn = room.structures.find(st => st.type === "spawn");

  let creeps: SimCreep[];
  if (room.state) {
    // Live snapshot: reproduce the captured creeps exactly (position, body,
    // carry, REAL remaining lifespan, fatigue, role from the creep's name)
    // and overwrite structure energy with the captured values. Creeps owned
    // by someone else are skipped until hostiles are modeled.
    creeps = room.state.creeps.filter(c => c.mine !== false).map(c => {
      const cost = c.body.work * 100 + c.body.carry * 50 + c.body.move * 50;
      return {
        id: c.name,
        x: c.x,
        y: c.y,
        targetId: "none",
        role: c.role,
        body: { ...c.body },
        bodyCost: cost,
        store: c.store,
        storeCapacity: CARRY_CAPACITY * Math.max(1, c.body.carry),
        ttl: c.ttl,
        fatigue: c.fatigue ?? 0,
        state: "harvesting" as const,
        delivered: 0,
        mined: 0,
        fillDeposit: 0,
        fillWithdraw: 0,
        upgraded: 0,
        deliveredBy: {},
        withdrewBy: {}
      };
    });
    for (const [id, energy] of Object.entries(room.state.structures)) {
      const st = structureEnergy.get(id);
      if (st) st.energy = Math.min(energy, st.capacity);
    }
    // Ruins: modeled as walkable "structures" holding energy, so withdraw,
    // wealth and the snapshot all see them with no special cases; they never
    // block a construction site (the real game lets you build over them).
    for (const r of room.state.ruins ?? []) {
      if (r.energy <= 0) continue;
      room.structures.push({ id: r.id, type: "ruin", x: r.x, y: r.y, hits: 0 });
      structureEnergy.set(r.id, { energy: r.energy, capacity: r.energy });
      ruinDecayAt.set(r.id, r.decayIn);
    }
    // sources as the server shows them: partly mined, regen clock running
    for (const [id, live] of Object.entries(room.state.sources ?? {})) {
      const se = sourceEnergy.get(id);
      if (!se) continue;
      se.energy = Math.min(live.energy, se.capacity);
      se.regenAt = se.energy < se.capacity ? Math.max(1, live.regenIn) : null;
    }
    for (const d of room.state.dropped ?? []) {
      if (d.amount > 0) liveDropped.push({ id: `drop-live-${liveDropped.length}`, x: d.x, y: d.y, amount: d.amount });
    }
  } else {
    const creepSpots = spawn
      ? ringSpots(nav, spawn.x, spawn.y, 1, 5).slice(0, creepCount)
      : [{ x: 25, y: 25, d: 0 }];
    if (creepSpots.length < creepCount) {
      throw new Error(`only ${creepSpots.length} walkable tiles near spawn for ${creepCount} creeps`);
    }
    const starterBuild = BODY_MENU[0];
    creeps = creepSpots.map((s, i) => ({
      id: `creep${i + 1}`,
      x: s.x,
      y: s.y,
      targetId: "none",
      role: "harvester" as CreepRole,
      body: { ...starterBuild.body },
      bodyCost: starterBuild.cost,
      store: 0,
      storeCapacity: CARRY_CAPACITY * starterBuild.body.carry,
      ttl: CREEP_LIFESPAN,
      fatigue: 0,
      state: "harvesting",
      delivered: 0,
      mined: 0,
      fillDeposit: 0,
      fillWithdraw: 0,
      upgraded: 0,
      deliveredBy: {},
      withdrewBy: {}
    }));
  }

  const world: World = {
    room,
    terrain,
    nav,
    tick: 0,
    creeps,
    structureEnergy,
    sourceEnergy,
    energyDelivered: 0,
    energyMined: 0,
    energyWasted: 0,
    energyDropped: 0,
    sourceWasted: new Map(),
    energyDroppedBy: {},
    energyBanked: 0,
    energySpentSpawning: 0,
    traffic: new Float32Array(W * H),
    energyUpgraded: 0,
    controllerLevel: room.controller.level ?? 1,
    controllerProgress: room.controller.progress ?? 0,
    constructionSites: [],
    siteSeq: 0,
    builtValue: 0,
    spawning: null,
    creepSeq: creeps.length,
    dropped: liveDropped,
    dropSeq: liveDropped.length,
    ruinDecayAt,
    primaryStarvedTicks: 0,
    hostiles: [],
    exits,
    hostileDamage: 0,
    killedNow: new Map(),
    killedValue: 0,
    towerEnergySpent: 0,
    invadersKilled: 0,
    nextInvaderAt: null,
    invaderMinedAt: 0,
    invaderGoal: rollInvaderGoal(),
    raids: 0,
    containersLost: 0,
    dead: false,
    towerEvents: [],
    structureHits: new Map(),
    rampartDecayAt: new Map(),
    linkCooldown: new Map(),
    linkOrders: [],
    linkEvents: [],
    linkSent: 0,
    linkLost: 0
  };
  // Containers DECAY (CONTAINER_DECAY 5000 hits per 500 ticks in an owned
  // room, 250k hits max); the snapshot carries their current hits, so a
  // half-dead live container is half-dead here too. Towers repair them.
  for (const st of room.structures) {
    if (st.type === "road") {
      const max = roadHitsMax(world, st.x, st.y);
      world.structureHits.set(st.id, { hits: st.hits > 0 ? Math.min(st.hits, max) : max, hitsMax: max });
    }
    if (st.type === "container") {
      world.structureHits.set(st.id, { hits: st.hits > 0 ? Math.min(st.hits, CONTAINER_HITS) : CONTAINER_HITS, hitsMax: CONTAINER_HITS });
    }
    // the player's walls/ramparts (hits known); the room-edge novice-zone
    // walls export without hits and are obstacles only
    if ((st.type === "constructedWall" || st.type === "rampart") && st.hits > 0) {
      const max = defenseHitsMax(st.type, world.controllerLevel);
      world.structureHits.set(st.id, { hits: Math.min(st.hits, max), hitsMax: max });
      // the export doesn't say where a standing rampart is in its 100-tick decay cycle: start it anywhere
      if (st.type === "rampart") world.rampartDecayAt.set(st.id, 1 + Math.floor(Math.random() * RAMPART_DECAY_TIME));
    }
  }

  // Construction sites the USER placed on the real server ride in with the
  // live snapshot — the only way sites ever exist in training.
  for (const liveSite of room.state?.sites ?? []) {
    if (!BUILD_COSTS[liveSite.type]) continue;
    world.constructionSites.push({
      id: `site-live-${++world.siteSeq}`,
      type: liveSite.type,
      x: liveSite.x,
      y: liveSite.y,
      progress: liveSite.progress ?? 0,
      cost: liveSite.progressTotal ?? BUILD_COSTS[liveSite.type],
    });
  }


  world.autoPlace = opts.autoPlace;
  autoPlaceContainer(world);   // returns at once when autoPlace === false
  return world;
}

// The human's experiment (2026-07-25): once the controller reaches level 2,
// the room auto-places exactly ONE container construction site. The position
// is RANDOM for now -- deliberately: random placement is the baseline the
// trainer will later learn to beat, making WHERE the trainable variable.
// Builders already spawn once a site exists; that machinery is untouched.
// Pluggable placement brain: when training sets a placer, IT chooses the
// candidate tile for the given STAGE (1st container, 2nd, ...); otherwise
// positions are random -- the baseline the learner must beat.
// SEQUENTIAL placement (the human's design): one container at a time, with
// CONTAINER_SPACING ticks between placements so the colony adapts to each
// container before the next location is chosen/judged.
export type PlacementSpec = { type?: "container" | "tower"; x: number; y: number;
                               prebuilt?: boolean };
export let containerPlacer: ((stage: number) => PlacementSpec) | null = null;
export function setContainerPlacer(
  fn: ((stage: number) => PlacementSpec) | null): void {
  containerPlacer = fn;
}
// Unified slot mode (the human's design): ONE policy decides which
// structure comes next -- container or tower -- and where. slot k explores
// given slots 1..k-1 frozen. Invaders run from the episode start so
// defenseless openings pay their true price.
export let unifiedSlots = 0;
export function setUnifiedSlots(n: number): void {
  unifiedSlots = Math.max(0, Math.min(6, n));
}
export let containerTarget = 2;
export function setContainerTarget(n: number): void {
  containerTarget = Math.max(0, Math.min(5, n));
}

// --- combat & tower training flags (the human's design) ---
// Invaders walk in from the room edge like the real game's NPC invaders;
// they kill adjacent creeps and drain the spawn. Towers shoot them with the
// real damage-by-range curve. Between invasions a tower REPAIRS -- but only
// above an energy RESERVE, so defense is never bankrupted by maintenance
// (the human's budget rule). The repair sink is a decaying wall placed for
// testing that rule.
export const TOWER_STAGE = 6;
export const TOWER_RESERVE = 500;
export const TOWER_WALL_KEEP = 0.8;
export const SURPLUS_RESERVE = 0.5;        // surplus mode: containers/storage at least half full...
export const SURPLUS_MAX_PENDING = 1000;   // ...and less than this much energy of construction left to fund
/** The room has energy to spare for walls: spawn + extensions full, the reserve at least SURPLUS_RESERVE full, and
 *  under SURPLUS_MAX_PENDING energy of construction still to fund. */
export function surplusEnergy(world: World): boolean {
  if (!spawnEnergyFull(world) || reserveFrac(world) < SURPLUS_RESERVE) return false;
  let pending = 0;
  for (const site of world.constructionSites) pending += Math.max(0, site.cost - site.progress);
  return pending < SURPLUS_MAX_PENDING;
}   // walls/ramparts are repaired only while the tower is above 80% full      // energy kept for shooting, never repaired away
export let invadersEnabled = false;
// INVADERS=0 (or the trainer's --no-invaders) keeps them off whatever a mode asks for (Dennis, 2026-12-06: a
// tower can't even be placed before RCL3, so raids at RCL1 teach nothing but losing).
export function setInvadersEnabled(v: boolean): void { invadersEnabled = v && process.env.INVADERS !== "0"; }
// Invader cadence. "horde": the placement-training pressure above (waves
// every few hundred ticks after a 5000-tick grace). "harvest": the REAL
// game's rule -- a raid of 1-3 invaders (1500-tick lifetime) lands each time
// the room has mined ~100k energy since the last raid (INVADERS_ENERGY_GOAL),
// so a 7-energy/tick room sees one roughly every 14k ticks. Extraction
// training uses "harvest": it prices a tower at what it really saves.
export type InvaderMode = "horde" | "harvest";
export let invaderMode: InvaderMode = "horde";
export function setInvaderMode(m: InvaderMode): void { invaderMode = m; }
export const INVADERS_ENERGY_GOAL = 100_000;
export const INVADER_HITS = 1000;
export const INVADER_LIFETIME = 1500;
// Damage an invader does to a rampart/wall per tick it spends attacking one (a small melee invader: a few
// ATTACK parts at 30 each). A rampart is born at 1 hit, so it holds only once the tower has raised it.
export const INVADER_STRUCTURE_DAMAGE = 90;
// INVADER SETTINGS (Dennis, 2026-12-08). Each has a flag (train.ts, branches.ts, server.ts) and an env var; the
// flag writes the env var too, so child processes (branch workers) inherit it.
//   --invader-grace N   INVADER_GRACE  ticks before the first horde wave (default 5000): earlier raids pressure the
//                                      colony to build its tower sooner
//   --invader-exits S   INVADER_EXITS  which exits raids use, e.g. "left" or "left,top" (default: every exit). The
//                                      room above W29S44 walls off our top door, so real raids come from the left
//   --invader-wave N    INVADER_WAVE   invaders per horde wave (default 2, growing to 4)
//   --invader-every N   INVADER_EVERY  ticks between horde waves (default 300-500)
export const EXIT_SIDES = ["top", "bottom", "left", "right"] as const;
export type ExitSide = typeof EXIT_SIDES[number];
const envNum = (name: string): number | null => {
  const v = process.env[name];
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
};
const parseExits = (v: string | undefined): ExitSide[] | null => {
  if (!v) return null;
  const sides = v.split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  return sides.every(x => (EXIT_SIDES as readonly string[]).includes(x)) && sides.length ? sides as ExitSide[] : null;
};
export let INVADER_GRACE = envNum("INVADER_GRACE") ?? 5000;
export let INVADER_EXITS: ExitSide[] | null = parseExits(process.env.INVADER_EXITS);
export let INVADER_WAVE: number | null = envNum("INVADER_WAVE");
export let INVADER_EVERY: number | null = envNum("INVADER_EVERY");
/** Applies the --invader-* flags (as "--flag N" or "--flag=N") and returns argv without them and their values. */
export function applyInvaderArgs(argv: string[]): string[] {
  const flags: Record<string, { env: string; check: (v: string) => boolean; hint: string }> = {
    "--invader-grace": { env: "INVADER_GRACE", check: v => envNumOk(v), hint: "a tick count, e.g. --invader-grace 1500" },
    "--invader-exits": { env: "INVADER_EXITS", check: v => parseExits(v) !== null, hint: "exits from top,bottom,left,right, e.g. --invader-exits left" },
    "--invader-wave":  { env: "INVADER_WAVE",  check: v => envNumOk(v) && Number(v) >= 1, hint: "invaders per wave, e.g. --invader-wave 8" },
    "--invader-every": { env: "INVADER_EVERY", check: v => envNumOk(v) && Number(v) >= 1, hint: "ticks between waves, e.g. --invader-every 200" },
  };
  let out = argv;
  for (const [name, f] of Object.entries(flags)) {
    const i = out.findIndex(a => a === name || a.startsWith(name + "="));
    if (i < 0) continue;
    const inline = out[i].includes("=");
    const v = inline ? out[i].slice(name.length + 1) : out[i + 1];
    if (v === undefined || !f.check(v)) {
      console.error(`${name} needs ${f.hint}; got: ${v ?? "nothing"}`);
      process.exit(1);
    }
    process.env[f.env] = v;
    out = out.filter((_, j) => j !== i && (inline || j !== i + 1));
  }
  INVADER_GRACE = envNum("INVADER_GRACE") ?? 5000;
  INVADER_EXITS = parseExits(process.env.INVADER_EXITS);
  INVADER_WAVE = envNum("INVADER_WAVE");
  INVADER_EVERY = envNum("INVADER_EVERY");
  return out;
}
function envNumOk(v: string): boolean { const n = Number(v); return v !== "" && Number.isFinite(n) && n >= 0; }
/** One line for the scripts' startup banner. */
export function describeInvaders(): string {
  if (process.env.INVADERS === "0") return "no invaders";
  return `first raid ~tick ${INVADER_GRACE}, exits ${INVADER_EXITS ? INVADER_EXITS.join("+") : "all"}, ` +
         `${INVADER_WAVE ?? "2-4"} per wave every ${INVADER_EVERY ?? "300-500"} ticks`;
}
/** The room's exits from terrain: runs of non-wall edge tiles, one entry per contiguous gap, each listed as the
 *  tiles one step inside (where an invader enters). Corners are wall in every real room. */
export function findExits(terrain: Uint8Array): World["exits"] {
  const exits: World["exits"] = [];
  const sides: [World["exits"][number]["side"], (k: number) => [number, number], (k: number) => [number, number]][] = [
    ["top",    k => [k, 0],  k => [k, 1]],
    ["bottom", k => [k, 49], k => [k, 48]],
    ["left",   k => [0, k],  k => [1, k]],
    ["right",  k => [49, k], k => [48, k]],
  ];
  for (const [side, edge, inner] of sides) {
    let run: { x: number; y: number }[] = [];
    for (let k = 1; k <= 49; k++) {
      const [ex, ey] = edge(k);
      const open = k < 49 && terrain[idx(ex, ey)] !== 1;
      if (open) { const [ix, iy] = inner(k); if (terrain[idx(ix, iy)] !== 1) run.push({ x: ix, y: iy }); }
      else if (run.length) { exits.push({ side, tiles: run }); run = []; }
    }
  }
  return exits;
}

/** Puts a raid of `count` invaders into the room through ONE randomly chosen exit, on free tiles just inside it
 *  (the real game: a raid walks in from a neighbouring room). A room with no exits gets no raid. */
function spawnRaid(world: World, count: number, make: (id: string, x: number, y: number) => World["hostiles"][number]): void {
  const doors = INVADER_EXITS ? world.exits.filter(e => INVADER_EXITS!.includes(e.side)) : world.exits;
  if (!doors.length) return;
  const door = doors[Math.floor(Math.random() * doors.length)];
  const free = door.tiles.filter(t => world.nav[idx(t.x, t.y)] !== 1 &&
                                      !world.hostiles.some(h => h.x === t.x && h.y === t.y));
  for (let n = 0; n < count && free.length; n++) {
    const t = free.splice(Math.floor(Math.random() * free.length), 1)[0];
    world.hostiles.push(make(`inv-${world.tick}-${n}`, t.x, t.y));
  }
}
export function rollInvaderGoal(): number { return Math.round(INVADERS_ENERGY_GOAL * (0.75 + Math.random() * 0.75)); }
// Container decay (the real rule); off by default so the older training
// modes keep their numbers, on in extraction mode.
export const CONTAINER_HITS = 250_000;
// Walls and ramparts: built for 1 energy at 1 hit, then RAISED by repair --
// the real caps (300M for walls, RCL-scaled for ramparts), so there is no
// artificial "full". The tower levels them EVENLY: after the decaying
// structures are sound, its spare energy goes to the wall/rampart with the
// LOWEST hits (Dennis 2026-10-26: "the tower constantly repairs them,
// cycling through all of them so they are all even"). Ramparts decay.
export const WALL_HITS_MAX = 300_000_000;
export const RAMPART_HITS_MAX = [0, 0, 300_000, 1_000_000, 3_000_000, 10_000_000, 30_000_000, 100_000_000, 300_000_000];
export function defenseHitsMax(type: string, rcl: number): number {
  return type === "rampart" ? RAMPART_HITS_MAX[Math.max(2, Math.min(8, rcl))] : WALL_HITS_MAX;
}
export const DEFENSE_TYPES = new Set(["constructedWall", "rampart"]);
export const RAMPART_DECAY = 300;
export const RAMPART_DECAY_TIME = 100;
export const CONTAINER_DECAY = 5000;
export const CONTAINER_DECAY_TIME = 500;
export let containerDecayEnabled = false;
export function setContainerDecay(v: boolean): void { containerDecayEnabled = v; }
// Tower repair/attack power by range (the real curves): full within 5 tiles,
// linear fall-off to a quarter at 20+.
export const TOWER_REPAIR_POWER = 800;
export function towerFalloff(power: number, range: number): number {
  return range <= 5 ? power : range >= 20 ? power / 4 : power - (power * 0.75) * (range - 5) / 15;
}
export let towerTarget = 0;
export function setTowerTarget(n: number): void { towerTarget = Math.max(0, Math.min(1, n)); }
export let repairSinkEnabled = false;
export function setRepairSink(v: boolean): void { repairSinkEnabled = v; }
export let containerSpacing = 1000;
export function setContainerSpacing(n: number): void {
  containerSpacing = Math.max(0, n);
}

// Placement-training shortcut (the human's call): the build PROCESS is not
// what we're optimizing, the position in USE is. In "built" mode the
// container appears fully constructed at placement time, so every episode
// measures the position's value from tick 0 with no builder-path noise.
// "hybrid" (training): FROZEN slots from earlier rounds materialize built
// (they are the base that already exists); the slot under judgment lands
// as a real construction SITE, so its fitness pays the build cost and the
// builder effort (the human's rule: nothing springs into existence).
export let containerPlacementMode: "site" | "built" | "hybrid" = "site";
export function setContainerPlacementMode(mode: "site" | "built" | "hybrid"): void {
  containerPlacementMode = mode;
}

function placeBuiltContainer(world: World, x: number, y: number): boolean {
  if (!inBounds(x, y)) return false;
  if (world.nav[idx(x, y)] === 1) return false;
  if (world.room.structures.some(s => s.x === x && s.y === y && s.type !== "ruin")) return false;
  if (world.constructionSites.some(s => s.x === x && s.y === y)) return false;
  const id = `auto-container-${x}-${y}`;
  world.room.structures.push({ id, type: "container", x, y, hits: 0 });
  world.structureEnergy.set(id, {
    energy: 0,
    capacity: defaultEnergyCapacity("container"),
  });
  return true;
}

function placeBuiltTower(world: World, x: number, y: number): boolean {
  if (!inBounds(x, y)) return false;
  if (world.nav[idx(x, y)] === 1) return false;
  if (world.room.structures.some(s => s.x === x && s.y === y && s.type !== "ruin")) return false;
  if (world.constructionSites.some(s => s.x === x && s.y === y)) return false;
  const id = `auto-tower-${x}-${y}`;
  world.room.structures.push({ id, type: "tower", x, y, hits: 0 });
  world.nav[idx(x, y)] = 1;                    // towers block movement
  // Only the defense reserve is gifted -- the colony must keep the tank
  // topped up (a full free tank let a mis-placed tower coast through the
  // whole judged window without ever needing its supply line).
  world.structureEnergy.set(id, { energy: TOWER_RESERVE, capacity: 1000 });
  return true;
}

function autoPlaceTower(world: World): void {
  if (towerTarget <= 0) return;
  if (world.room.structures.some(s => s.type === "tower")) return;
  const placements = (world.containerPlacements ??= []);
  const record = (x: number, y: number) => placements.push({
    x, y, tick: world.tick, stage: TOWER_STAGE,
    wealth: world.energyDelivered + world.energyUpgraded + world.builtValue
            - world.hostileDamage,
  });
  if (containerPlacer) {
    const c = containerPlacer(TOWER_STAGE);
    for (let tries = 0; tries < 30; tries++) {
      const x = Math.max(1, Math.min(48, c.x + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      const y = Math.max(1, Math.min(48, c.y + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      if (placeBuiltTower(world, x, y)) {
        record(x, y);
        return;
      }
    }
  }
  for (let tries = 0; tries < 200; tries++) {
    const x = 1 + Math.floor(Math.random() * 48);
    const y = 1 + Math.floor(Math.random() * 48);
    if (placeBuiltTower(world, x, y)) {
      record(x, y);
      return;
    }
  }
}

export function autoPlaceContainer(world: World): void {
  if (world.autoPlace === false) return;
  if (world.controllerLevel < 2) return;
  const placements = (world.containerPlacements ??= []);
  if (unifiedSlots > 0) {
    if (placements.length >= unifiedSlots) return;
    const last = placements[placements.length - 1];
    if (last && world.tick - last.tick < containerSpacing) return;
    // One project at a time (the human's rule): the next slot waits until
    // the previous structure is FULLY BUILT -- a pile of open sites splits
    // the builders and funds nothing to completion. (The tower's 1-energy
    // wall site doesn't count as a project.)
    if (containerPlacementMode !== "built"
        && world.constructionSites.some(s => s.type !== "constructedWall")) {
      return;
    }
    const stage = placements.length + 1;
    const spec = containerPlacer
      ? containerPlacer(stage)
      : { type: (Math.random() < 0.3 ? "tower" : "container") as "tower" | "container",
          x: 1 + Math.floor(Math.random() * 48), y: 1 + Math.floor(Math.random() * 48) };
    let type = spec.type ?? "container";
    // real limits: 5 containers, 1 tower -- a capped type coerces to the other
    const nContainers = world.room.structures.filter(s2 => s2.type === "container").length
      + world.constructionSites.filter(s2 => s2.type === "container").length;
    const nTowers = world.room.structures.filter(s2 => s2.type === "tower").length;
    if (type === "tower" && nTowers >= 1) type = "container";
    if (type === "container" && nContainers >= 5) type = "tower";
    // SITE mode: a type the current RCL forbids must coerce (or the slot
    // queue jams -- observed: tower at RCL2 rejected on every tile, slot 2
    // stuck retrying forever, slots 3-6 never placed).
    if (containerPlacementMode === "site") {
      const lvl = Math.max(1, Math.min(world.controllerLevel, 8));
      const allowed = (t: string) => {
        const lim = RCL_LIMITS[t]?.[lvl - 1] ?? 0;
        const n = t === "tower"
          ? nTowers + world.constructionSites.filter(s2 => s2.type === "tower").length
          : nContainers;
        return n < lim;
      };
      if (!allowed(type)) {
        const other = type === "tower" ? "container" : "tower";
        if (allowed(other)) { type = other; } else { return; }
      }
    }
    const tryPlaceU = (x: number, y: number): boolean => {
      const asBuilt = containerPlacementMode === "built"
        || (containerPlacementMode === "hybrid" && spec.prebuilt === true);
      if (asBuilt) {
        return type === "tower" ? placeBuiltTower(world, x, y)
                                : placeBuiltContainer(world, x, y);
      }
      return placeSite(world, type, x, y, containerPlacementMode === "hybrid");
    };
    const recordU = (x: number, y: number) => placements.push({
      x, y, tick: world.tick, stage, type,
      wealth: world.energyDelivered + world.energyUpgraded + world.builtValue
              - world.hostileDamage,
    });
    for (let tries = 0; tries < 30; tries++) {
      const x = Math.max(1, Math.min(48, spec.x + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      const y = Math.max(1, Math.min(48, spec.y + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      if (tryPlaceU(x, y)) { recordU(x, y); return; }
    }
    for (let tries = 0; tries < 200; tries++) {
      const x = 1 + Math.floor(Math.random() * 48);
      const y = 1 + Math.floor(Math.random() * 48);
      if (tryPlaceU(x, y)) { recordU(x, y); return; }
    }
    return;
  }
  const existing =
    world.room.structures.filter(s => s.type === "container").length +
    world.constructionSites.filter(s => s.type === "container").length;
  if (existing >= containerTarget) {
    autoPlaceTower(world);   // tower placement follows the containers
    return;
  }
  // SEQUENTIAL: one container at a time, spaced so the colony adapts to
  // each before the next location is chosen (and judged).
  const last = placements[placements.length - 1];
  if (last && world.tick - last.tick < containerSpacing) return;
  const stage = existing + 1;
  const tryPlace = (x: number, y: number): boolean =>
    containerPlacementMode === "built"
      ? placeBuiltContainer(world, x, y)
      : placeSite(world, "container", x, y);
  const record = (x: number, y: number, recStage = stage) => placements.push({
    x, y, tick: world.tick, stage: recStage,
    wealth: world.energyDelivered + world.energyUpgraded + world.builtValue
            - world.hostileDamage,
  });
  if (containerPlacer) {
    // learned candidate first; jitter locally if the exact tile is invalid
    const c = containerPlacer(stage);
    for (let tries = 0; tries < 30; tries++) {
      const x = Math.max(1, Math.min(48, c.x + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      const y = Math.max(1, Math.min(48, c.y + (tries ? Math.floor(Math.random() * 5) - 2 : 0)));
      if (tryPlace(x, y)) {
        record(x, y);
        return;
      }
    }
  }
  for (let tries = 0; tries < 200; tries++) {
    const x = 1 + Math.floor(Math.random() * 48);
    const y = 1 + Math.floor(Math.random() * 48);
    if (tryPlace(x, y)) {
      record(x, y);
      return;
    }
  }
}

// A USER build order: place a construction site of `type` at (x,y).
// Validates the real constraints — RCL structure limits, walkable ground,
// nothing already there, one project at a time.
// Road tiles as a bitmap, rebuilt only when the structure list changes.
function roadMask(world: World): Uint8Array {
  if (!world.roadMask || world.roadMaskCount !== world.room.structures.length) {
    const m = new Uint8Array(W * H);
    for (const st of world.room.structures) if (st.type === "road") m[idx(st.x, st.y)] = 1;
    world.roadMask = m;
    world.roadMaskCount = world.room.structures.length;
  }
  return world.roadMask;
}

// Fatigue cost of ENTERING each tile (plain 2, swamp 10, road 1, blocked
// impassable), rebuilt only when the structure list changes. Pathfinding
// consults this, so creeps dodge swamps and favor roads like real ones.
const moveCostCache = new WeakMap<World, { count: number; grid: Uint16Array }>();
export function moveCostGrid(world: World): Uint16Array {
  const hit = moveCostCache.get(world);
  if (hit && hit.count === world.room.structures.length) return hit.grid;
  const roads = roadMask(world);
  const grid = new Uint16Array(W * H);
  for (let i = 0; i < W * H; i++) {
    grid[i] = world.nav[i] === 1 ? 65535 : roads[i] ? 1 : world.terrain[i] === SWAMP ? 10 : 2;
  }
  moveCostCache.set(world, { count: world.room.structures.length, grid });
  return grid;
}

export function placeSite(world: World, type: string, x: number, y: number,
                          ignoreRcl = false): boolean {
  if (!BUILD_COSTS[type] || !inBounds(x, y)) return false;
  const cost = siteCost(world, type, x, y);
  if (!ignoreRcl) {
    const level = Math.min(world.controllerLevel, 8);
    const limit = RCL_LIMITS[type]?.[level - 1] ?? 0;
    const count = world.room.structures.filter(s => s.type === type).length +
      world.constructionSites.filter(s => s.type === type).length;
    if (count >= limit) return false;
  }
  if (world.nav[idx(x, y)] === 1) return false;
  if (world.room.structures.some(s => s.x === x && s.y === y && s.type !== "ruin")) return false;
  if (world.constructionSites.some(s => s.x === x && s.y === y)) return false;
  world.constructionSites.push({
    id: `site-${++world.siteSeq}`,
    type, x, y,
    progress: 0,
    cost,
  });
  return true;
}


// Advance the world one tick, applying at most one intent per creep.
// Controllers (scripted or trained) decide; only this function mutates.
export function stepWorld(world: World, intents: Map<string, CreepIntent> = new Map()): SimSnapshot {
  world.tick++;

  // Spawn regeneration (real engine rule, missing until 2026-10-24 and the
  // reason sim colonies "died" while real ones recovered): while the room's
  // spawn+extension energy totals under 300, the spawn gains 1 per tick.
  {
    let total = 0;
    let spawnSt: { energy: number; capacity: number } | undefined;
    for (const st of world.room.structures) {
      if (st.type !== "spawn" && st.type !== "extension") continue;
      const se = world.structureEnergy.get(st.id);
      if (!se) continue;
      total += se.energy;
      if (st.type === "spawn" && !spawnSt) spawnSt = se;
    }
    if (spawnSt && total < 300 && spawnSt.energy < spawnSt.capacity) spawnSt.energy += 1;
  }

  // Sequential auto-placement checks in periodically: the NEXT container
  // appears only after CONTAINER_SPACING ticks of adaptation to the last.
  if (world.tick % 25 === 0) autoPlaceContainer(world);

  // Source regeneration: a source refills to capacity SOURCE_REGEN_TICKS
  // after it first drops below full.
  for (const [srcId, src] of world.sourceEnergy) {
    if (src.energy < src.capacity && src.regenAt === null) {
      src.regenAt = world.tick + SOURCE_REGEN_TICKS;
    }
    if (src.regenAt !== null && world.tick >= src.regenAt) {
      // energy still in the tank when regen overwrites it = extraction we
      // could have made this cycle but didn't
      world.energyWasted += src.energy;
      world.sourceWasted.set(srcId, (world.sourceWasted.get(srcId) ?? 0) + src.energy);   // per source (miner reward)

      src.energy = src.capacity;
      src.regenAt = null;
    }
  }

  // Lifespans: creeps age every tick and die at 0 (any carried energy is
  // lost with them, like an unattended real-game death).
  world.creeps = world.creeps.filter(c => {
    if (--c.ttl > 0) return true;
    leaveTombstone(world, c);
    return false;
  });

  // Ground energy decays (real rule: ceil(amount/1000) per tick).
  for (const d of world.dropped) {
    if (d.tombstone !== undefined) {                  // energy in a tombstone doesn't decay...
      if (world.tick >= d.tombstone) delete d.tombstone;   // ...until the tombstone goes and it hits the ground
      continue;
    }
    d.amount -= Math.max(1, Math.ceil(d.amount / 1000));
  }
  world.dropped = world.dropped.filter(d => d.amount > 0);
  // ruins vanish (energy and all) when their decay tick arrives or they run dry
  if (world.ruinDecayAt.size > 0) {
    const gone = world.room.structures.filter(s => s.type === "ruin" &&
      (world.tick >= (world.ruinDecayAt.get(s.id) ?? Infinity) || (world.structureEnergy.get(s.id)?.energy ?? 0) <= 0));
    for (const g of gone) {
      world.room.structures.splice(world.room.structures.indexOf(g), 1);
      world.structureEnergy.delete(g.id);
      world.ruinDecayAt.delete(g.id);
    }
  }

  // Starvation clock: how long the spawn has been unable to afford the
  // cheapest creep. Brief dips (right after hiring) are normal; sustained
  // starvation means the distribution chain is failing.
  const spawnSt = world.room.structures.find(s => s.type === "spawn");
  const spawnEnergy = spawnSt ? world.structureEnergy.get(spawnSt.id)?.energy ?? 0 : 0;
  world.primaryStarvedTicks = spawnEnergy < 200 ? world.primaryStarvedTicks + 1 : 0;

  // Dead-room detection (the human's request: don't simulate a graveyard).
  // No creeps, none being made, and either the banks can't fund the
  // cheapest body (200) or invaders are camped with no energized tower to
  // clear them: nothing can ever happen again -- end the episode.
  if (!world.dead && world.tick > 50 && world.creeps.length === 0 && !world.spawning) {
    const funds = world.room.structures
      .filter(s => s.type === "spawn" || s.type === "extension")
      .reduce((a, s) => a + (world.structureEnergy.get(s.id)?.energy ?? 0), 0);
    const towerReady = world.room.structures.some(s => s.type === "tower"
      && (world.structureEnergy.get(s.id)?.energy ?? 0) >= 10);
    // (funds no longer end an episode: spawn regeneration refunds a creep
    // in <=200 ticks, exactly as on the real server)
    void funds;
    if (world.hostiles.length > 0 && !towerReady) {
      world.dead = true;
    }
  }



  // Finish a spawn job: the new creep appears on a free tile next to the
  // spawn (waits a tick if the whole ring is momentarily crowded).
  if (world.spawning && world.tick >= world.spawning.readyAt) {
    const spawn = world.room.structures.find(s => s.type === "spawn");
    const build = { body: world.spawning.body, cost: world.spawning.cost };
    if (spawn && build) {
      const spot = ringSpots(world.nav, spawn.x, spawn.y, 1, 2)
        .find(s => !world.creeps.some(c => c.x === s.x && c.y === s.y));
      if (spot) {
        world.creeps.push({
          id: `creep${++world.creepSeq}`,
          x: spot.x,
          y: spot.y,
          targetId: "none",
          role: world.spawning.role,
          body: { ...build.body },
          bodyCost: build.cost,
          store: 0,
          storeCapacity: CARRY_CAPACITY * build.body.carry,
          ttl: CREEP_LIFESPAN,
          fatigue: 0,
          state: "harvesting",
          delivered: 0,
          mined: 0,
          fillDeposit: 0,
          fillWithdraw: 0,
          upgraded: 0,
          deliveredBy: {},
          withdrewBy: {}
        });
        world.spawning = null;
      }
    } else {
      world.spawning = null;
    }
  }

  // Movement phase: creeps occupy tiles exclusively, but moves resolve
  // SIMULTANEOUSLY like the real engine — a creep may enter a tile being
  // vacated this same tick (chains), and two creeps moving into each
  // other's tiles swap. Without the swap rule, two creeps meeting head-on
  // in a 1-wide corridor deadlock forever (we watched whole episodes
  // flatline on exactly that).
  type Move = { creep: (typeof world.creeps)[number]; nx: number; ny: number };
  const moves: Move[] = [];
  for (const creep of world.creeps) {
    const intent = intents.get(creep.id);
    if (!intent || intent.type !== "move") continue;
    if (creep.fatigue > 0) continue; // still recovering from the last step
    const nx = creep.x + Math.max(-1, Math.min(1, intent.dx));
    const ny = creep.y + Math.max(-1, Math.min(1, intent.dy));
    if (inBounds(nx, ny) && world.nav[idx(nx, ny)] !== 1) moves.push({ creep, nx, ny });
  }

  const pos = new Map<number, (typeof world.creeps)[number]>();
  for (const c of world.creeps) pos.set(idx(c.x, c.y), c);

  // Fatigue on a successful step: 2 per WORK part, plus 2 per CARRY part
  // when loaded (empty CARRYs are weightless, like the real game). MOVE
  // parts recover 2/tick each, applied at end of tick — so a body with
  // MOVEs matching its working parts runs at full speed.
  // Real fatigue: each non-MOVE part (empty CARRY excluded) costs 2 on
  // plain, 10 in swamp, 1 on a road -- measured on the tile just entered.
  const roads = roadMask(world);
  const stepFatigue = (c: SimCreep) => {
    const i = idx(c.x, c.y);
    const ground = roads[i] ? 1 : world.terrain[i] === SWAMP ? 10 : 2;
    const load = c.body.work + (c.store > 0 ? c.body.carry : 0);
    if (load > 0) world.traffic[i] += 1;
    return ground * load;
  };

  // Vacancy chains: keep executing any move whose target tile is free.
  const pending = new Set(moves);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const m of pending) {
      const ti = idx(m.nx, m.ny);
      if (pos.has(ti)) continue;
      pos.delete(idx(m.creep.x, m.creep.y));
      pos.set(ti, m.creep);
      m.creep.x = m.nx;
      m.creep.y = m.ny;
      m.creep.fatigue += stepFatigue(m.creep);
      pending.delete(m);
      progressed = true;
    }
  }

  // Mutual swaps among whatever remains blocked.
  for (const m of pending) {
    const other = pos.get(idx(m.nx, m.ny));
    if (!other || other === m.creep) continue;
    const om = [...pending].find(p =>
      p.creep === other && p.nx === m.creep.x && p.ny === m.creep.y);
    if (!om) continue;
    pos.set(idx(m.creep.x, m.creep.y), other);
    pos.set(idx(other.x, other.y), m.creep);
    const [ax, ay] = [m.creep.x, m.creep.y];
    m.creep.x = other.x; m.creep.y = other.y;
    other.x = ax; other.y = ay;
    m.creep.fatigue += stepFatigue(m.creep);
    other.fatigue += stepFatigue(other);
    pending.delete(m);
    pending.delete(om);
  }

  // Stuck accounting: creeps that submitted a move and went nowhere are
  // stuck (fatigued creeps never submitted). Everyone else resets.
  const failed = new Set([...pending].map(m => m.creep));
  for (const creep of world.creeps) {
    creep.stuckTicks = failed.has(creep) ? (creep.stuckTicks ?? 0) + 1 : 0;
  }

  // Yielding: an idle creep (no move submitted) adjacent to a creep that is
  // visibly stuck steps aside to a free tile — this is what breaks
  // single-file jams behind a parked creep.
  const submitted = new Set(moves.map(m => m.creep));
  for (const creep of world.creeps) {
    if (submitted.has(creep) || creep.fatigue > 0) continue;
    // A creep that's WORKING this tick (mining, upgrading, building, a transfer...) holds its tile (Dennis,
    // 2026-12-11: at the top source, whose mining spots sit on the main road, miners kept getting shoved off by
    // stuck haulers, walked back, got shoved again -- everyone dodging, nobody mining). Only true idlers yield.
    const own = intents.get(creep.id);
    if (own && own.type !== "idle") continue;
    const jammed = world.creeps.some(n => n !== creep &&
      (n.stuckTicks ?? 0) >= 2 &&
      Math.abs(n.x - creep.x) <= 1 && Math.abs(n.y - creep.y) <= 1);
    if (!jammed) continue;
    for (const [dx, dy] of [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]]) {
      const nx = creep.x + dx, ny = creep.y + dy;
      const ni = idx(nx, ny);
      if (!inBounds(nx, ny) || world.nav[ni] === 1 || pos.has(ni)) continue;
      pos.delete(idx(creep.x, creep.y));
      pos.set(ni, creep);
      creep.x = nx;
      creep.y = ny;
      creep.fatigue += stepFatigue(creep);
      break;
    }
  }

  // Work phase: everything that isn't movement.
  for (const creep of world.creeps) creep.xfer = [];
  for (const creep of world.creeps) {
    const intent = intents.get(creep.id);
    if (!intent || intent.type === "idle" || intent.type === "move") continue;

    switch (intent.type) {
      case "harvest": {
        const src = world.sourceEnergy.get(intent.sourceId);
        const pos = world.room.sources.find(s => s.id === intent.sourceId);
        if (!src || !pos || src.blocked) break;
        if (chebyshev(creep.x, creep.y, pos.x, pos.y) > 1) break;
        // the real game runs harvest and transfer in the same tick (separate
        // action pipelines); the sim's one-intent-per-creep carries it as an
        // optional rider: a parked miner mines AND fills the link beside it.
        // Applied FIRST so the emptied store has room for this tick's harvest
        if (intent.transferTo) {
          const tst = world.structureEnergy.get(intent.transferTo);
          const tpos = world.room.structures.find(s => s.id === intent.transferTo);
          if (tst && tpos && chebyshev(creep.x, creep.y, tpos.x, tpos.y) <= 1) {
            const amt = Math.min(creep.store, tst.capacity - tst.energy);
            tst.energy += amt;
            creep.store -= amt;
            creep.delivered += amt;
            creep.deliveredBy[tpos.type] = (creep.deliveredBy[tpos.type] ?? 0) + amt;
            world.energyDelivered += amt;
          }
        }
        // Real rule: a creep mines 2/WORK regardless of cargo space; what it
        // can't hold DROPS on its own tile -- straight into a container
        // standing there, else onto the ground (static mining).
        const amount = Math.min(HARVEST_PER_TICK * creep.body.work, src.energy);
        const kept = Math.min(amount, creep.storeCapacity - creep.store);
        let overflow = amount - kept;
        src.energy -= amount;
        creep.store += kept;
        creep.mined += amount;
        world.energyMined += amount;
        if (overflow > 0) {
          const under = world.room.structures.find(s => s.type === "container"
            && s.x === creep.x && s.y === creep.y);
          const cst = under ? world.structureEnergy.get(under.id) : undefined;
          if (cst) {
            const into = Math.min(overflow, cst.capacity - cst.energy);
            cst.energy += into;
            overflow -= into;
            creep.deliveredBy.container = (creep.deliveredBy.container ?? 0) + into;   // a miner's deposit (miner reward)
          }
          if (overflow > 0) {
            world.energyDropped += overflow;
            world.energyDroppedBy[creep.role] = (world.energyDroppedBy[creep.role] ?? 0) + overflow;
            creep.dropped = (creep.dropped ?? 0) + overflow;
            const pile = world.dropped.find(d => d.x === creep.x && d.y === creep.y && d.tombstone === undefined);
            if (pile) pile.amount += overflow;
            else world.dropped.push({ id: `drop-${++world.dropSeq}`, x: creep.x, y: creep.y, amount: overflow });
          }
        }
        break;
      }
      case "build": {
        // Real construction: a creep with WORK parts spends its carried
        // energy into the site — 5 energy per WORK per tick, 1 progress per
        // energy, range 3.
        const site = world.constructionSites.find(st => st.id === intent.siteId);
        if (!site) break;
        if (chebyshev(creep.x, creep.y, site.x, site.y) > BUILD_RANGE) break;
        const amount = Math.min(BUILD_POWER * creep.body.work, creep.store,
                                site.cost - site.progress);
        site.progress += amount;
        creep.store -= amount;
        creep.deliveredBy.construction = (creep.deliveredBy.construction ?? 0) + amount;
        if (site.progress >= site.cost) {
          world.room.structures.push({
            id: `built-${site.id}`, type: site.type, x: site.x, y: site.y, hits: 0,
          });
          if (!WALKABLE_STRUCTURES.has(site.type)) world.nav[idx(site.x, site.y)] = 1;
          world.structureEnergy.set(`built-${site.id}`, {
            energy: 0,
            capacity: defaultEnergyCapacity(site.type),
          });
          if (site.type === "constructedWall" || site.type === "rampart") {
            // born at 1 hit like the real game: building it is trivial,
            // RAISING it is the tower's job (the placement-training sink
            // keeps its 50k cap)
            world.structureHits.set(`built-${site.id}`,
                                    { hits: 1, hitsMax: repairSinkEnabled ? 50000 : defenseHitsMax(site.type, world.controllerLevel) });
            // a new rampart first decays RAMPART_DECAY_TIME ticks after it is finished (walls never decay)
            if (site.type === "rampart") world.rampartDecayAt.set(`built-${site.id}`, world.tick + RAMPART_DECAY_TIME);
          }
          if (site.type === "container") {
            world.structureHits.set(`built-${site.id}`, { hits: CONTAINER_HITS, hitsMax: CONTAINER_HITS });
          }
          if (site.type === "road") {
            const max = roadHitsMax(world, site.x, site.y);
            world.structureHits.set(`built-${site.id}`, { hits: max, hitsMax: max });
          }
          world.builtValue += site.cost;
          world.constructionSites = world.constructionSites.filter(st => st.id !== site.id);
        }
        break;
      }
      case "repair": {
        const hp = world.structureHits.get(intent.structureId);
        const pos = world.room.structures.find(s2 => s2.id === intent.structureId);
        if (!hp || !pos || hp.hits >= hp.hitsMax) break;
        if (chebyshev(creep.x, creep.y, pos.x, pos.y) > BUILD_RANGE) break;
        const hits = Math.min(REPAIR_POWER * creep.body.work, hp.hitsMax - hp.hits, creep.store * REPAIR_HITS_PER_ENERGY);
        if (hits <= 0) break;
        const energy = Math.ceil(hits / REPAIR_HITS_PER_ENERGY);
        hp.hits += hits;
        creep.store -= energy;
        const value = structureValuePerHit(world, pos) * hits;      // the share of the structure's cost restored
        world.builtValue += value;
        world.energyRepaired = (world.energyRepaired ?? 0) + energy;
        creep.deliveredBy.construction = (creep.deliveredBy.construction ?? 0) + value;
        break;
      }
      case "transfer": {
        const st = world.structureEnergy.get(intent.structureId);
        const pos = world.room.structures.find(s => s.id === intent.structureId);
        if (!st || !pos) break;
        if (chebyshev(creep.x, creep.y, pos.x, pos.y) > 1) break;
        const sink = !!world.spawnSink && pos.type === "spawn";
        const amount = sink ? creep.store : Math.min(creep.store, st.capacity - st.energy);
        // fill fraction BEFORE the deposit: the marginal value of energy in
        // a container falls as it fills (need-weighted rewards).
        if ((pos.type === "container" || pos.type === "link") && st.capacity > 0) {
          creep.fillDeposit += amount * (st.energy / st.capacity);
        }
        st.energy += amount;
        if (sink && st.energy > st.capacity) {
          world.energyBanked += st.energy - st.capacity;
          st.energy = st.capacity;
        }
        creep.store -= amount;
        creep.delivered += amount;
        creep.deliveredBy[pos.type] = (creep.deliveredBy[pos.type] ?? 0) + amount;
        world.energyDelivered += amount;
        if (amount > 0) creep.xfer?.push({ id: pos.id, amount, dir: 1 });
        break;
      }
      case "withdraw": {
        const st = world.structureEnergy.get(intent.structureId);
        const pos = world.room.structures.find(s => s.id === intent.structureId);
        if (!st || !pos) break;
        if (chebyshev(creep.x, creep.y, pos.x, pos.y) > 1) break;
        const amount = Math.min(creep.storeCapacity - creep.store, st.energy);
        st.energy -= amount;
        // fill fraction AFTER the withdrawal (the same marginal the deposit
        // side uses — a full deposit+withdraw cycle nets exactly zero).
        if ((pos.type === "container" || pos.type === "link") && st.capacity > 0) {
          creep.fillWithdraw += amount * (st.energy / st.capacity);
        }
        creep.store += amount;
        creep.withdrewBy[pos.type] = (creep.withdrewBy[pos.type] ?? 0) + amount;
        if (amount > 0) creep.xfer?.push({ id: pos.id, amount, dir: -1 });
        creep.loadedFrom = intent.structureId; // never re-deposit here
        break;
      }
      case "pickup": {
        const pile = world.dropped.find(d => d.id === intent.pileId);
        if (!pile) break;
        if (chebyshev(creep.x, creep.y, pile.x, pile.y) > 1) break;
        const amount = Math.min(creep.storeCapacity - creep.store, pile.amount);
        pile.amount -= amount;
        creep.store += amount;
        creep.loadedFrom = undefined; // ground energy: bank it anywhere
        break;
      }
      case "upgrade": {
        const ctrl = world.room.controller;
        if (chebyshev(creep.x, creep.y, ctrl.x, ctrl.y) > UPGRADE_RANGE) break;
        const amount = Math.min(UPGRADE_PER_TICK * creep.body.work, creep.store);
        creep.store -= amount;
        creep.upgraded += amount;
        world.controllerProgress += amount;
        world.energyUpgraded += amount;
        // Level up at the real thresholds; remainder carries over. New
        // structure allowances unlock via the construction queue.
        while (world.controllerLevel < 8 &&
               world.controllerProgress >= RCL_PROGRESS[world.controllerLevel]) {
          world.controllerProgress -= RCL_PROGRESS[world.controllerLevel];
          world.controllerLevel++;
          world.room.controller.level = world.controllerLevel;
          autoPlaceContainer(world);
        }
        break;
      }
    }
  }

  resolveLinks(world);

  // ---- combat & tower behavior (the human's design) ----
  // Towers act first: ATTACK when hostiles exist (real damage-by-range),
  // otherwise REPAIR -- but never below TOWER_RESERVE, so maintenance can't
  // bankrupt defense.
  world.towerEvents = [];
  for (const st of world.room.structures) {
    if (st.type !== "tower") continue;
    const se = world.structureEnergy.get(st.id);
    if (!se) continue;
    if (world.hostiles.length && se.energy >= 10) {
      let target = world.hostiles[0];
      let bd = Infinity;
      for (const h of world.hostiles) {
        const d = Math.max(Math.abs(h.x - st.x), Math.abs(h.y - st.y));
        if (d < bd) { bd = d; target = h; }
      }
      const dmg = bd <= 5 ? 600 : bd >= 20 ? 150 : 600 - (bd - 5) * 30;
      se.energy -= 10;
      world.towerEnergySpent += 10;
      target.hits -= dmg;
      world.towerEvents.push({ id: st.id, x: st.x, y: st.y,
                               tx: target.x, ty: target.y, kind: "attack" });
      if (target.hits <= 0) {
        world.hostiles = world.hostiles.filter(h => h !== target);
        world.invadersKilled++;
      }
    } else if (se.energy >= 10) {
      // repair the MOST damaged structure (lowest hits fraction), real
      // range curve: 800 hits per 10 energy within 5 tiles, 200 at 20+ --
      // only above the RESERVE, except for a rampart about to decay away
      // (born at 1 hit, -300 every 100 ticks: without this exception it
      // lives or dies on whether a hauler tops the tower in its first 100
      // ticks; the bot's defend() mirrors it)
      // target tiers: (1) a rampart about to decay away, (2) the most
      // damaged DECAYING structure (containers here; roads too in the bot),
      // (3) the wall/rampart with the LOWEST hits -- even leveling, no cap
      let worst: { id: string; hp: { hits: number; hitsMax: number }; frac: number } | null = null;
      let dying: { id: string; hp: { hits: number; hitsMax: number }; frac: number } | null = null;
      let lowestDefense: { id: string; hp: { hits: number; hitsMax: number }; frac: number } | null = null;
      let lowestAbove: { id: string; hp: { hits: number; hitsMax: number }; frac: number } | null = null;
      for (const [hid, hp] of world.structureHits) {
        if (hp.hits >= hp.hitsMax) continue;
        const frac = hp.hits / hp.hitsMax;
        const s2 = world.room.structures.find(st => st.id === hid);
        if (!s2) continue;
        if (DEFENSE_TYPES.has(s2.type)) {
          // a rampart about to decay away is always saved; the learned plan only caps the raising
          if (s2.type === "rampart" && hp.hits <= RAMPART_DECAY && (!dying || hp.hits < dying.hp.hits)) dying = { id: hid, hp, frac };
          // the learned plan: FAST up to the floor; above it the SLOW phase (lowestAbove) picks it up
          if (hp.hits >= planOf(world).towerFloor) {
            if (!lowestAbove || hp.hits < lowestAbove.hp.hits) lowestAbove = { id: hid, hp, frac };
            continue;
          }
          if (!lowestDefense || hp.hits < lowestDefense.hp.hits) lowestDefense = { id: hid, hp, frac };
          continue;
        }
        if (!worst || frac < worst.frac) worst = { id: hid, hp, frac };
      }
      // (2026-11-01) a decaying structure only outranks wall/rampart leveling
      // below REPAIR_URGENT of its hits -- otherwise always-worn roads starve
      // the leveling tier and decaying ramparts fall far behind the walls
      // (main.js defend mirrors)
      if (dying) worst = dying;
      else if (!worst || (worst.frac >= REPAIR_URGENT && lowestDefense)) worst = lowestDefense ?? worst;
      // SLOW phase (Dennis, 2026-12-10: "it should be constantly repairing ... till they're at full strength"):
      // nothing urgent and nothing under the floor -> every towerSlowEvery ticks (slower as the containers/storage
      // reserve drains, off below 10%), while the spawn + extensions are full (spawning comes first), raise the
      // weakest wall/rampart above the floor. Never stops for good, just slows.
      if (!dying && lowestAbove && (!worst || (worst !== lowestDefense && worst.frac >= REPAIR_URGENT)) &&
          spawnEnergyFull(world) &&
          world.tick % slowInterval(planOf(world).towerSlowEvery, reserveFrac(world)) === 0) worst = lowestAbove;
      // SURPLUS MODE (Dennis, 2026-12-11: "when there's plenty of energy, repair the walls and ramparts until they're
      // at their max hit points -- provided there aren't a bunch of construction sites pending"): spawn + extensions
      // full, containers/storage at least SURPLUS_RESERVE full, under SURPLUS_MAX_PENDING energy of building left ->
      // every tick, the weakest wall/rampart, no cap. Urgent work (dying rampart, worn road/container) still first,
      // and the 80% keep (below) still holds. bot/tower.js mirrors.
      const lowestAny = lowestDefense && lowestAbove
        ? (lowestDefense.hp.hits <= lowestAbove.hp.hits ? lowestDefense : lowestAbove) : (lowestDefense ?? lowestAbove);
      if (!dying && lowestAny && (!worst || worst === lowestDefense || worst === lowestAbove || worst.frac >= REPAIR_URGENT) &&
          surplusEnergy(world)) worst = lowestAny;
      if (worst) {
        const ws = world.room.structures.find(s2 => s2.id === worst!.id);
        // Walls/ramparts only from the top TOWER_WALL_KEEP of the tank (Dennis, 2026-12-11: "the tower isn't kept full
        // of energy when there's a ton in the containers"): with the 30k floor, decaying ramparts kept the tower
        // spending everything above its 500 reserve, so it sat at 50% for thousands of ticks. Urgent work (a dying
        // rampart, worn roads/containers) still runs down to the reserve. bot/tower.js mirrors.
        const onWall = worst === lowestDefense || worst === lowestAbove || worst === lowestAny;
        const keep = onWall ? Math.max(TOWER_RESERVE, TOWER_WALL_KEEP * se.capacity) : TOWER_RESERVE;
        if (ws && (se.energy > keep || dying)) {
          const range = Math.max(Math.abs(ws.x - st.x), Math.abs(ws.y - st.y));
          se.energy -= 10;
          world.towerEnergySpent += 10;
          worst.hp.hits = Math.min(worst.hp.hitsMax, worst.hp.hits + towerFalloff(TOWER_REPAIR_POWER, range));
          world.towerEvents.push({ id: st.id, x: st.x, y: st.y, tx: ws.x, ty: ws.y, kind: "repair" });
        }
      }
    }
  }
  // The tower's sink (the human's design): any tower automatically orders
  // a wall construction site beside it. BUILDING the wall is trivial (1
  // energy, a builder finishes it in one touch); KEEPING it standing
  // against decay is the tower's perpetual repair demand -- which the
  // transporters must fund, which prices the tower's supply line into
  // its placement fitness.
  if (repairSinkEnabled) {
    const tower = world.room.structures.find(s => s.type === "tower");
    const hasWall = world.room.structures.some(s => s.type === "constructedWall")
      || world.constructionSites.some(s => s.type === "constructedWall");
    if (tower && !hasWall) {
      for (const spot of ringSpots(world.nav, tower.x, tower.y, 2, 4)) {
        if (placeSite(world, "constructedWall", spot.x, spot.y, true)) break;
      }
    }
  }

  // containers decay (5000 hits per 500 ticks); one that reaches 0 is gone
  // and spills its energy on the floor -- the loss a tower's repair prevents
  if (containerDecayEnabled && world.tick % CONTAINER_DECAY_TIME === 0) {
    for (const st of [...world.room.structures]) {
      if (st.type !== "container") continue;
      const hp = world.structureHits.get(st.id);
      if (!hp) continue;
      hp.hits -= CONTAINER_DECAY;
      world.builtValue -= structureValuePerHit(world, st) * Math.min(CONTAINER_DECAY, CONTAINER_DECAY + hp.hits);
      if (hp.hits > 0) continue;
      const se = world.structureEnergy.get(st.id);
      if (se && se.energy > 0) world.dropped.push({ id: `drop-${++world.dropSeq}`, x: st.x, y: st.y, amount: se.energy });
      world.structureEnergy.delete(st.id);
      world.structureHits.delete(st.id);
      world.room.structures = world.room.structures.filter(s2 => s2 !== st);
      world.containersLost++;
    }
  }

  // roads decay (100 hits per 1000 ticks, x5 on swamp); one at 0 is gone and walking there is slow again
  if (containerDecayEnabled && world.tick % ROAD_DECAY_TIME === 0) {
    for (const st of [...world.room.structures]) {
      if (st.type !== "road") continue;
      const hp = world.structureHits.get(st.id);
      if (!hp) continue;
      const dec = ROAD_DECAY * (hp.hitsMax / ROAD_HITS);
      world.builtValue -= structureValuePerHit(world, st) * Math.min(dec, hp.hits);
      hp.hits -= dec;
      if (hp.hits > 0) continue;
      world.structureHits.delete(st.id);
      world.room.structures = world.room.structures.filter(s2 => s2 !== st);
      world.roadsLost = (world.roadsLost ?? 0) + 1;
    }
  }

  // ramparts decay like the real game: RAMPART_DECAY hits every RAMPART_DECAY_TIME ticks, each on its own clock
  // (from when it was built); one at 0 hits is gone. Repairing doesn't reset the clock. Walls never decay.
  if (containerDecayEnabled) {
    for (const [id, at] of world.rampartDecayAt) {
      if (world.tick < at) continue;
      const hp = world.structureHits.get(id);
      if (!hp) { world.rampartDecayAt.delete(id); continue; }
      hp.hits -= RAMPART_DECAY;
      world.rampartDecayAt.set(id, at + RAMPART_DECAY_TIME);
      if (hp.hits > 0) continue;
      world.structureHits.delete(id);
      world.rampartDecayAt.delete(id);
      world.room.structures = world.room.structures.filter(s2 => s2.id !== id);
    }
  }

  // the repair sink decays steadily -- constant maintenance demand
  if (repairSinkEnabled) {
    for (const hp of world.structureHits.values()) {
      hp.hits = Math.max(0, hp.hits - 20);
    }
  }
  // invaders: walk in through one of the room's exits, hunt creeps, drain the spawn
  if (invadersEnabled) {
    // THE HORDE (the human's tuning, 2026-07-25): the colony gets INVADER_GRACE (default 5000)
    // ticks to establish its economy AND physically build its structures,
    // then waves land for the back half of the 10k-tick episode --
    // growing 2 -> 4 invaders, arriving even while old ones live.
    if (invaderMode === "harvest") {
      if (world.energyMined - world.invaderMinedAt >= world.invaderGoal) {
        world.invaderMinedAt = world.energyMined;
        world.invaderGoal = rollInvaderGoal();
        world.raids++;
        const raidSize = 1 + Math.floor(Math.random() * 3);
        spawnRaid(world, raidSize, (id, x, y) => ({ id, x, y, hits: INVADER_HITS, ttl: INVADER_LIFETIME }));
      }
      for (const h of world.hostiles) if (h.ttl !== undefined) h.ttl--;
      world.hostiles = world.hostiles.filter(h => h.ttl === undefined || h.ttl > 0);
    } else if (world.nextInvaderAt === null) {
      world.nextInvaderAt = INVADER_GRACE + Math.floor(Math.random() * 400);
    } else if (world.tick >= world.nextInvaderAt && world.hostiles.length < Math.max(8, 2 * (INVADER_WAVE ?? 0))) {
      const waveSize = INVADER_WAVE ?? Math.min(4,
        2 + Math.floor((world.tick - INVADER_GRACE) / 500));
      spawnRaid(world, waveSize, (id, x, y) => ({ id, x, y, hits: 800 }));
      world.nextInvaderAt = world.tick + (INVADER_EVERY ?? 300 + Math.floor(Math.random() * 200));
    }
    // DEFENSES (Dennis, 2026-12-08: wall off the left exit). The player's ramparts block invaders like walls do
    // (they were walkable to everyone here, so building them could never pay); a blocked invader slides along the
    // line looking for a gap, and hits the rampart/wall in its way when there is none. A creep on a rampart can't
    // be hit until the rampart falls. Structures without hits (novice-zone border walls) can't be damaged.
    type Structure = World["room"]["structures"][number];
    const defenseAt = new Map<number, Structure>();
    if (world.hostiles.length) for (const st of world.room.structures) {
      if (DEFENSE_TYPES.has(st.type) && world.structureHits.has(st.id)) defenseAt.set(idx(st.x, st.y), st);
    }
    const hitDefense = (st: Structure) => {
      const hp = world.structureHits.get(st.id)!;
      hp.hits -= INVADER_STRUCTURE_DAMAGE;
      if (hp.hits > 0) return;
      world.structureHits.delete(st.id);
      world.rampartDecayAt.delete(st.id);
      world.room.structures = world.room.structures.filter(s2 => s2 !== st);
      defenseAt.delete(idx(st.x, st.y));
      if (st.type === "constructedWall") world.nav[idx(st.x, st.y)] = 0;
    };
    for (const h of [...world.hostiles]) {
      let victim = null;
      let bd = Infinity;
      for (const c of world.creeps) {
        const d = Math.max(Math.abs(c.x - h.x), Math.abs(c.y - h.y));
        if (d < bd) { bd = d; victim = c; }
      }
      if (victim && bd <= 1) {
        const shield = defenseAt.get(idx(victim.x, victim.y));
        if (shield?.type === "rampart") { hitDefense(shield); continue; }
        world.creeps = world.creeps.filter(c => c !== victim);
        leaveTombstone(world, victim);
        world.hostileDamage += 200;      // a worker creep's rough value
        const lost = victim.bodyCost * Math.max(0, victim.ttl) / CREEP_LIFESPAN;
        world.killedNow.set(victim.id, lost);
        world.killedValue += lost;
        continue;
      }
      const sp = world.room.structures.find(s => s.type === "spawn");
      if (sp && Math.max(Math.abs(sp.x - h.x), Math.abs(sp.y - h.y)) <= 1) {
        const se = world.structureEnergy.get(sp.id);
        if (se) {
          const drain = Math.min(20, se.energy);
          se.energy -= drain;
          world.hostileDamage += drain + 5;
        }
        continue;
      }
      const tx = victim ? victim.x : sp ? sp.x : h.x;
      const ty = victim ? victim.y : sp ? sp.y : h.y;
      const dx = Math.sign(tx - h.x), dy = Math.sign(ty - h.y);
      let moved = false, blocker: Structure | undefined;
      for (const [nx, ny] of [[h.x + dx, h.y + dy], [h.x + dx, h.y], [h.x, h.y + dy]]) {
        if (nx < 0 || nx >= W || ny < 0 || ny >= H || (nx === h.x && ny === h.y)) continue;
        const def = defenseAt.get(idx(nx, ny));
        if (def) { blocker ??= def; continue; }
        if (world.nav[idx(nx, ny)] !== 1) {
          h.x = nx; h.y = ny; moved = true;
          break;
        }
      }
      if (!moved && blocker) hitDefense(blocker);
    }
  }

  // MOVE parts work off fatigue at end of tick (2 per MOVE), so a step's
  // fatigue can clear the same tick it was gained if MOVEs match the load.
  for (const creep of world.creeps) {
    creep.fatigue = Math.max(0, creep.fatigue - 2 * creep.body.move);
  }

  return buildSnapshot(world);
}

// LINKS (the real StructureLink, docs.screeps.com/api/#StructureLink): a
// link sends energy to ANY other link in the room -- no fixed sender or
// receiver; who sends where is the controller's decision, issued as
// world.linkOrders before stepWorld. Rules: the sender must be off cooldown
// and hold energy; the amount is everything it holds, capped by the target's
// free capacity; 3% of it is lost (LINK_LOSS_RATIO, rounded up); the sender
// then cools down 1 tick per tile of straight-line distance (LINK_COOLDOWN).
// A link on cooldown can still RECEIVE.
export const REPAIR_URGENT = 0.5;   // tower tiers: decaying structures below this fraction outrank wall/rampart leveling
export const LINK_CAPACITY = 800;
export const LINK_LOSS_RATIO = 0.03;
export function linkTransfer(world: World, fromId: string, toId: string): number {
  if (fromId === toId) return 0;
  const from = world.room.structures.find(s => s.id === fromId && s.type === "link");
  const to = world.room.structures.find(s => s.id === toId && s.type === "link");
  if (!from || !to) return 0;
  if ((world.linkCooldown.get(fromId) ?? 0) > 0) return 0;
  const fe = world.structureEnergy.get(fromId), te = world.structureEnergy.get(toId);
  if (!fe || !te) return 0;
  const amount = Math.min(fe.energy, te.capacity - te.energy);
  if (amount <= 0) return 0;
  const lost = Math.ceil(amount * LINK_LOSS_RATIO);
  fe.energy -= amount;
  te.energy += amount - lost;
  world.linkCooldown.set(fromId, Math.max(Math.abs(from.x - to.x), Math.abs(from.y - to.y)));
  world.linkSent += amount;
  world.linkLost += lost;
  world.linkEvents.push({ from: fromId, to: toId, amount });
  return amount;
}

function resolveLinks(world: World): void {
  world.linkEvents = [];
  for (const [id, cd] of world.linkCooldown) {
    if (cd <= 1) world.linkCooldown.delete(id); else world.linkCooldown.set(id, cd - 1);
  }
  for (const o of world.linkOrders) linkTransfer(world, o.from, o.to);
  world.linkOrders = [];
}

export function buildSnapshot(world: World): SimSnapshot {
  return {
    tick: world.tick,
    roomName: world.room.roomName,
    creeps: world.creeps.map(c => ({ ...c })),
    hostiles: world.hostiles.map(h => ({ ...h })),
    towerActions: world.towerEvents.map(e => ({ ...e })),
    structures: world.room.structures.map(st => {
      const se = world.structureEnergy.get(st.id);
      const hp = world.structureHits.get(st.id);
      return {
        id: st.id,
        energy: se?.energy ?? 0,
        energyCapacity: se?.capacity ?? 0,
        ...(hp ? { hits: hp.hits, hitsMax: hp.hitsMax } : {})
      };
    }),
    sources: world.room.sources.map(src => {
      const se = world.sourceEnergy.get(src.id);
      return {
        id: src.id,
        energy: se?.energy ?? 0,
        energyCapacity: se?.capacity ?? 0,
        blocked: se?.blocked ?? false
      };
    }),
    energyDelivered: world.energyDelivered,
    energyUpgraded: world.energyUpgraded,
    controllerProgress: world.controllerProgress,
    controllerLevel: world.controllerLevel,
    sites: world.constructionSites.map(s => ({ ...s })),
    dropped: world.dropped.map(d => ({ ...d })),
    spawnBusy: world.spawning !== null
  };
}
