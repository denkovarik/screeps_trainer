// Macro actions: the vocabulary shared by the scripted harvester and the
// trained policy. A macro is one tick of "work toward X" — pick the target,
// path toward it, emit the game intent when in range. The policy chooses
// WHICH macro each tick; everything below is engine-provided competence
// (Screeps itself gives bots findClosestByPath/moveTo, so pathing is not
// part of what a policy should have to learn).
import type { CreepIntent, SimCreep } from "../shared.js";
import { idx, stepToward, weightedField } from "./path.js";
import { BUILD_PRIORITY, BUILD_RANGE, HARVEST_PER_TICK, UPGRADE_RANGE, defenseTargets, moveCostGrid, planOf, repairTargets, type World } from "./world.js";
import { orderedSite } from "../rl/buildorder.js";

export type MacroAction = "harvest" | "deliver" | "feed" | "bank" | "withdraw" | "refuel" | "stored" | "build" | "upgrade" | "loadup" | "fill" | "balance" | "flee";

// Per-role action vocabularies: harvesters bring energy in, upgraders REFUEL
// (nearest of: usable source, or container/storage with energy — so a
// blocked/far source loses to a close buffer) and pump the controller,
// builders turn carried energy into structures (scripted; vocabulary used
// for intent dispatch).
// "build" (Dennis, 2026-12-11): with the containers full and nowhere to put energy, a harvester can learn to spend it
// on a construction site instead (no site: it upgrades the controller). bot/role.harvester.js mirrors.
// "feed" / "bank" (Dennis, 2026-12-11): deliver split in two so the table learns WHEN to take energy straight to the
// spawn/extensions (FEED) and when to drop it in the nearest container/storage/tower for the transporters (BANK) --
// with the haulers bit in its state (rl/env.ts) it can tell whether anyone else will move it.
export const HARVESTER_ACTIONS: MacroAction[] = ["harvest", "feed", "bank", "upgrade", "build", "flee"];
// WHERE TO GET ENERGY IS LEARNED (Dennis, 2026-12-11: "mining should be left to the harvesters, and builders and
// upgraders should get their energy from containers -- and this needs to be learned"). The old single "refuel"
// (closest of source or container, a fixed rule) is split in two choices: STORED = withdraw from a container or
// storage, HARVEST = mine a source. Mining by a non-harvester is priced like a withdrawal (rl/env.ts
// NONHARVESTER_MINE_CHARGE), so neither is free and the table learns which pays.
export const UPGRADER_ACTIONS: MacroAction[] = ["stored", "harvest", "upgrade", "flee"];
// Builders: the scripted fill/build cycle stays, but WHERE they fill (stored vs harvest) is the builder table's choice.
export const BUILDER_ACTIONS: MacroAction[] = ["stored", "harvest", "build", "deliver", "upgrade", "flee"];
// Transporters are the colony's circulation: LOADUP from the fullest buffer,
// FILL the spawn -> extension -> tower ladder, BALANCE into the emptiest
// buffer. WHEN to do which is learned (q.transporter).
export const TRANSPORTER_ACTIONS: MacroAction[] = ["loadup", "fill", "balance", "flee"];
// THE GENERALIST VOCABULARY (Dennis, 2026-12-09: "allowed to specialize ... while general enough to pick up other
// work when needed"): with --generalist every creep chooses from ALL the colony's macros through ONE shared,
// body-aware table; its body decides which are physically possible (rl/env.ts isValidAction), its state
// carries its body profile, so specialization is learned rather than assigned at spawn.
export const GENERAL_ACTIONS: MacroAction[] = ["harvest", "refuel", "loadup", "fill", "deliver", "balance", "build", "upgrade"];
export const BUFFER_TYPES = ["container", "storage"];
const GENERALIST_HARVEST_BUILD = false;
export const PRIMARY_SINKS = ["spawn", "extension", "tower"];

type BufferInfo = { id: string; x: number; y: number; energy: number; capacity: number };

export function buffers(world: World): BufferInfo[] {
  const out: BufferInfo[] = [];
  for (const s of world.room.structures) {
    if (!BUFFER_TYPES.includes(s.type)) continue;
    const st = world.structureEnergy.get(s.id);
    if (!st) continue;
    out.push({ id: s.id, x: s.x, y: s.y, energy: st.energy, capacity: st.capacity });
  }
  return out;
}

/** Energy a transporter's loadup can collect: a stocked buffer, or 10+ in a ground pile, tombstone or ruin
 *  (the transporter state's "energy to haul" bit; the bot's lib.haulableEnergy mirrors it). */
export function haulableEnergy(world: World): boolean {
  return buffers(world).some(b => b.energy > 0) || world.dropped.some(d => d.amount >= 10) ||
    world.room.structures.some(s => s.type === "ruin" && (world.structureEnergy.get(s.id)?.energy ?? 0) >= 10);
}

export function primarySinkFree(world: World): boolean {
  for (const s of world.room.structures) {
    if (!PRIMARY_SINKS.includes(s.type)) continue;
    const st = world.structureEnergy.get(s.id);
    if (st && st.capacity - st.energy > 0) return true;
  }
  return false;
}

// Distance fields are static WITHIN one world (nav never changes mid-run),
// but every training episode loads a fresh world whose synthetic structures
// — and therefore nav — can differ. Cache per world instance: a field
// computed for one episode's geometry must never leak into the next.
const fieldCache = new WeakMap<World, Map<string, Int32Array>>();
// fields go stale when construction changes the ground (a new extension
// blocks a tile; a new road makes one cheap) -- keyed by structure count
const fieldVersion = new WeakMap<World, number>();

export function fieldTo(world: World, targetId: string, x: number, y: number): Int32Array {
  let fields = fieldCache.get(world);
  if (!fields || fieldVersion.get(world) !== world.room.structures.length) {
    fields = new Map();
    fieldCache.set(world, fields);
    fieldVersion.set(world, world.room.structures.length);
  }
  let f = fields.get(targetId);
  if (!f) {
    f = weightedField(moveCostGrid(world), [idx(x, y)]).dist;
    fields.set(targetId, f);
  }
  return f;
}

export function chebyshev(ax: number, ay: number, bx: number, by: number): number {
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

export type Target = { id: string; x: number; y: number };

// Role-aware container targets (Dennis, 2026-07-12): a container NEAR a
// source is a miner's dump — keep it LOW (0.25) so harvesters never trek
// because their dump is full; every other container is demand-side stock —
// keep it HIGH (0.75) so upgraders/builders refuel next door. "Balanced"
// is this GRADIENT, not uniformity.
export function containerTarget(world: World, x: number, y: number): number {
  for (const src of world.room.sources) {
    if (chebyshev(x, y, src.x, src.y) <= 4) return 0.25;
  }
  return 0.75;
}

// Mean |fill - target| over all containers: the room's balance ERROR.
// 0 = every container sits at its role's ideal; 1 = maximally wrong.
export function balanceError(world: World): number {
  let err = 0, n = 0;
  for (const st of world.room.structures) {
    if (st.type !== "container") continue;
    const se = world.structureEnergy.get(st.id);
    if (!se || !se.capacity) continue;
    err += Math.abs(se.energy / se.capacity - containerTarget(world, st.x, st.y));
    n++;
  }
  return n > 0 ? err / n : 0;
}

// Nearest by true path distance (walls respected), not straight line.
export function nearest(world: World, creep: SimCreep, targets: Target[]): Target | null {
  let best: Target | null = null;
  let bestD = Infinity;
  for (const t of targets) {
    const d = fieldTo(world, t.id, t.x, t.y)[idx(creep.x, creep.y)];
    if (d !== -1 && d < bestD) {
      bestD = d;
      best = t;
    }
  }
  return best;
}

// A source is usable for THIS creep when it has energy, isn't artificially
// blocked, and isn't fully crowded — i.e. the creep is already adjacent, or
// at least one adjacent walkable tile is free of other creeps. Crowding is
// the natural, multi-creep version of "blocked".
function sourceUsable(world: World, id: string, creep: SimCreep): boolean {
  const st = world.sourceEnergy.get(id);
  if (!st || st.energy <= 0 || st.blocked) return false;
  const pos = world.room.sources.find(s => s.id === id);
  if (!pos) return false;
  if (chebyshev(creep.x, creep.y, pos.x, pos.y) <= 1) return true;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = pos.x + dx, y = pos.y + dy;
      const i = idx(x, y);
      if (x < 0 || x >= 50 || y < 0 || y >= 50 || world.nav[i] === 1) continue;
      if (!world.creeps.some(c => c !== creep && c.x === x && c.y === y)) return true;
    }
  }
  return false;
}

function harvestSpots(world: World, sx: number, sy: number): number {
  let n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = sx + dx, y = sy + dy;
      if (x >= 0 && x < 50 && y >= 0 && y < 50 && world.nav[idx(x, y)] !== 1) n++;
    }
  }
  return n;
}

export function pickSource(world: World, creep: SimCreep): Target | null {
  const live = world.room.sources.filter(s => sourceUsable(world, s.id, creep));
  // Slot-aware assignment: a source only "accepts" as many creeps as it has
  // harvest spots. Everyone shares one policy brain, so without this the
  // whole swarm re-picks the same nearest source in unison and stampedes
  // back and forth between the two. Because creeps pick sequentially within
  // a tick (targetId updates immediately), the swarm spreads itself:
  // early pickers fill the near source's slots, later ones see it as full.
  // Even split across sources: physical slots only cap how many creeps FIT
  // (often 4-6 tiles), but a source regens just 10/tick — the swarm legally
  // piles onto the near source, drains it early, and stampedes across the
  // room. Cap each source at its fair share of assigned gatherers so both
  // sources regen-cycle in parallel and commutes stay short.
  const sourceIds = new Set(world.room.sources.map(s => s.id));
  const gatherers = world.creeps.filter(c => c !== creep && sourceIds.has(c.targetId)).length;
  const share = Math.ceil((gatherers + 1) / world.room.sources.length);
  const hasSlot = (s: { id: string; x: number; y: number }) => {
    const assigned = world.creeps.filter(c => c !== creep && c.targetId === s.id).length;
    return assigned < Math.min(harvestSpots(world, s.x, s.y), share);
  };
  const open = live.filter(hasSlot);
  if (open.length > 0) return nearest(world, creep, open);
  // Every energized source is fully booked: a REGENERATING source with a
  // free spot beats queueing behind the mob — park there, harvest on regen.
  const regenerating = world.room.sources.filter(s =>
    !world.sourceEnergy.get(s.id)?.blocked && hasSlot(s));
  if (regenerating.length > 0) return nearest(world, creep, regenerating);
  return nearest(world, creep, live);
}

// Commitment with hysteresis: keep the source we're already headed to as
// long as it stays usable; re-pick only when IT goes bad. Re-picking
// "nearest usable" every tick makes a creep 180 in the middle of the room
// whenever the near source flickers blocked/unblocked — the endless
// back-and-forth Dennis has watched real bots do. If EVERY source is
// unusable, queue at the committed one (if it still has energy) rather
// than idling in the middle of the room.
// Home source for harvesters (2026-12-10): the even split above counts only
// creeps CURRENTLY harvesting, so a harvester away delivering frees its slot
// and three could pile onto one source while the other ran with one and
// regenerated energy unmined. A harvester instead keeps a permanent home: the
// source with the fewest harvester WORK parts homed on it (spots permitting).
export function homeSource(world: World, creep: SimCreep): Target | null {
  const srcs = world.room.sources;
  const cur = srcs.find(s => s.id === creep.homeId);
  if (cur) return cur;
  let best: Target | null = null, bestWork = Infinity, bestDist = Infinity;
  for (const s of srcs) {
    const homed = world.creeps.filter(c => c !== creep && c.role === "harvester" && c.homeId === s.id);
    if (homed.length >= harvestSpots(world, s.x, s.y)) continue;
    const work = homed.reduce((n, c) => n + c.body.work, 0);
    const dist = chebyshev(creep.x, creep.y, s.x, s.y);
    if (work < bestWork || (work === bestWork && dist < bestDist)) { best = s; bestWork = work; bestDist = dist; }
  }
  if (best) creep.homeId = best.id;
  return best;
}

function committedSource(world: World, creep: SimCreep): Target | null {
  if (creep.role === "harvester") {
    const home = homeSource(world, creep);
    if (home && (world.sourceEnergy.get(home.id)?.energy ?? 0) > 0 && !world.sourceEnergy.get(home.id)?.blocked) return home;
  }
  const current = world.room.sources.find(s => s.id === creep.targetId);
  if (current && sourceUsable(world, current.id, creep)) return current;
  const fresh = pickSource(world, creep);
  if (fresh) return fresh;
  if (current && (world.sourceEnergy.get(current.id)?.energy ?? 0) > 0) return current;
  return null;
}

// (The fixed delivery ladders -- spawn-first, and container-first "short-haul" -- were replaced 2026-12-11 by the
// ranked, distance-discounted choice in pickDeliveryTarget below.)
// How long the spawn may stay starved before harvesters stop trusting the
// transporters and revert to direct delivery (~2 transporter round trips).
export const STARVATION_GRACE = parseInt(process.env.STARVATION_GRACE ?? "150", 10);

// WHERE A DELIVERY GOES (Dennis, 2026-12-11: "they should put their energy in the closest energy storage structure
// ... rewarded the most for the spawn or the extensions, then container, storage, tower ... distance has to factor
// in"). Every structure with free space scores DELIVER_RANK[type] x DELIVER_DISTANCE_DISCOUNT^tiles; the best wins.
// An extension 5 tiles off (0.77) beats the container under the miner (0.67); a spawn 10 tiles off (0.60) doesn't.
// The same ranks pay a harvester's deposits (rl/env.ts HARVESTER_DEPOSIT_WEIGHTS). bot/lib.js doDeliver mirrors.
export const DELIVER_RANK: Record<string, number> = { spawn: 1.0, extension: 1.0, container: 0.7, storage: 0.7, tower: 0.7 };
export const DELIVER_DISTANCE_DISCOUNT = 0.95;
export const FEED_TYPES = ["spawn", "extension"];
export const BANK_TYPES = ["container", "storage", "tower"];
export function pickDeliveryTarget(world: World, creep: SimCreep): Target | null {
  let best: Target | null = null;
  let bestScore = 0;
  for (const st of world.room.structures) {
    const rank = DELIVER_RANK[st.type];
    if (rank === undefined) continue;
    const se = world.structureEnergy.get(st.id);
    if (!se || se.capacity - se.energy <= 0) continue;
    const score = rank * Math.pow(DELIVER_DISTANCE_DISCOUNT, chebyshev(creep.x, creep.y, st.x, st.y));
    if (score > bestScore) { bestScore = score; best = st; }
  }
  return best;
}

// Withdraw priority is the REVERSE of delivery: drain the deep buffers
// first (container, storage) and only tap the spawn/extensions as a last
// resort — the upgrader's reward penalties point the same way, this just
// keeps the macro from offering the worst option while better ones exist.
const WITHDRAW_PRIORITY = ["container", "storage", "extension", "spawn"];

export function pickWithdrawTarget(world: World, creep: SimCreep): Target | null {
  const hasEnergy = (id: string) => (world.structureEnergy.get(id)?.energy ?? 0) > 0;
  for (const type of WITHDRAW_PRIORITY) {
    const candidates = world.room.structures.filter(s => s.type === type && hasEnergy(s.id));
    const target = candidates.length > 0 ? nearest(world, creep, candidates) : null;
    if (target) return target;
  }
  return null;
}

export function moveToward(world: World, creep: SimCreep, target: Target): CreepIntent {
  const field = fieldTo(world, target.id, target.x, target.y);
  const occupied = new Set<number>();
  for (const c of world.creeps) {
    if (c !== creep) occupied.add(idx(c.x, c.y));
  }
  // Prefer a free downhill tile; failing that, push INTO the occupied one
  // anyway — the sim resolves moves simultaneously, so pushing into a tile
  // being vacated works (chains), head-on pairs swap, and a genuinely
  // blocked push just fails for a tick. Idling instead is how a tight clot
  // of creeps freezes forever: everyone waits, nobody vacates. A creep
  // that's been stuck a few ticks also accepts an equal-distance SIDESTEP,
  // which walks it around parked blockers.
  const stuck = (creep.stuckTicks ?? 0) >= 3;
  let next = stepToward(world.nav, field, creep.x, creep.y, occupied, stuck);
  if (next.x === creep.x && next.y === creep.y) {
    next = stepToward(world.nav, field, creep.x, creep.y);
  }
  if (next.x === creep.x && next.y === creep.y) return { type: "idle" }; // truly stuck
  return { type: "move", dx: next.x - creep.x, dy: next.y - creep.y };
}

// A specific free tile adjacent to the source for THIS creep to stand on.
// Pathing every harvester to the source itself funnels them all down one
// gradient — in tight terrain that becomes a single-file conga line behind
// whoever got there first. Distinct spot targets make them fan out.
function pickHarvestSpot(world: World, creep: SimCreep, src: Target): Target | null {
  let best: Target | null = null;
  let bestD = Infinity;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = src.x + dx, y = src.y + dy;
      if (x < 0 || x >= 50 || y < 0 || y >= 50 || world.nav[idx(x, y)] === 1) continue;
      if (world.creeps.some(c => c !== creep && c.x === x && c.y === y)) continue;
      const spot: Target = { id: `spot-${x}-${y}`, x, y };
      const d = fieldTo(world, spot.id, x, y)[idx(creep.x, creep.y)];
      if (d !== -1 && d < bestD) {
        bestD = d;
        best = spot;
      }
    }
  }
  return best;
}

// Coverage: transporters spread across the room by CLAIMING their current
// target — others pick among unclaimed targets first (falling back to all
// when everything's claimed). Same de-confliction idea as harvest slots.
// Energy already EN ROUTE to a sink: what colleagues claiming it carry.
// A sink is "covered" only when that inbound energy fills its deficit —
// one 250-capacity feeder never covers a spawn that just spent 550.
function inboundCarry(world: World, creep: SimCreep, id: string): number {
  let sum = 0;
  for (const c of world.creeps) {
    if (c !== creep && c.role === "transporter" && c.targetId === id) sum += c.store;
  }
  return sum;
}

// Carry capacity already HEADED FOR a pickup target: what colleagues
// claiming it can still take. The mirror of inboundCarry — one hauler on a
// 40-tick round trip never covers a source dump refilling at 10/tick, and
// strict claiming was capping every dump at one hauler (the "harvesters
// trek to far containers" bug, Dennis 2026-07-12).
function outboundCapacity(world: World, creep: SimCreep, id: string): number {
  let sum = 0;
  for (const c of world.creeps) {
    if (c !== creep && c.role === "transporter" && c.targetId === id) {
      sum += c.storeCapacity - c.store;
    }
  }
  return sum;
}

function unclaimedFirst<T extends { id: string }>(world: World, creep: SimCreep, targets: T[]): T[] {
  const claimed = new Set(
    world.creeps
      .filter(c => c !== creep && c.role === "transporter")
      .map(c => c.targetId));
  const free = targets.filter(t => !claimed.has(t.id));
  return free.length > 0 ? free : targets;
}

// One tick of a macro action -> a concrete game intent.
// Busy tiles: anywhere a creep must STAND to do work — adjacent to a
// source, a store-bearing structure, or the controller. An idle creep
// parked on one is in somebody's way.
const busyCache = new WeakMap<World, Set<number>>();

export function busyTiles(world: World): Set<number> {
  let busy = busyCache.get(world);
  if (busy) return busy;
  busy = new Set<number>();
  const mark = (x: number, y: number) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = x + dx, ty = y + dy;
        if (tx >= 0 && tx < 50 && ty >= 0 && ty < 50) busy.add(idx(tx, ty));
      }
    }
  };
  for (const src of world.room.sources) mark(src.x, src.y);
  if (world.room.controller) mark(world.room.controller.x, world.room.controller.y);
  for (const st of world.room.structures) {
    if (["spawn", "extension", "tower", "container", "storage"].includes(st.type)) mark(st.x, st.y);
  }
  busyCache.set(world, busy);
  return busy;
}

export function isInTheWay(world: World, creep: SimCreep): boolean {
  return busyTiles(world).has(idx(creep.x, creep.y));
}

// Parking (Dennis, 2026-07-12): an idle creep should stand somewhere OUT
// OF THE WAY. If it's loitering on a work tile, drift to a quiet neighbor;
// once out of the way, truly idle. The reward side backs this up: the idle
// penalty is waived for creeps parked off the work tiles.
//
// Transporters STAGE instead of parking anywhere: they wait near the most
// over-target buffer (a source dump about to burst), so when it spikes the
// response is seconds, not a cross-room sprint — which is when harvesters
// otherwise find their dump full and trek (Dennis, 2026-07-12).
function stagingTarget(world: World, creep: SimCreep): Target | null {
  let best: Target | null = null;
  let bestOver = 0.05; // only stage at buffers meaningfully above target
  for (const b of buffers(world)) {
    if (!b.capacity) continue;
    const over = b.energy / b.capacity - containerTarget(world, b.x, b.y);
    if (over > bestOver) {
      bestOver = over;
      best = b;
    }
  }
  return best;
}

function parkIntent(world: World, creep: SimCreep): CreepIntent {
  if (creep.role === "transporter") {
    const stage = stagingTarget(world, creep);
    if (stage && chebyshev(creep.x, creep.y, stage.x, stage.y) > 3) {
      return moveToward(world, creep, stage);
    }
  }
  const busy = busyTiles(world);
  if (!busy.has(idx(creep.x, creep.y))) return { type: "idle" };
  let fallback: { dx: number; dy: number } | null = null;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = creep.x + dx, y = creep.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (world.nav[idx(x, y)] === 1) continue;
      if (world.creeps.some(c => c !== creep && c.x === x && c.y === y)) continue;
      if (!busy.has(idx(x, y))) return { type: "move", dx, dy };
      if (!fallback) fallback = { dx, dy };
    }
  }
  // no quiet neighbor: at least shuffle off this exact work tile
  return fallback ? { type: "move", ...fallback } : { type: "idle" };
}

// LEARNED FLEEING (Dennis, 2026-12-10: "make fleeing learned"). Every role's vocabulary ends in "flee",
// which is only choosable while an invader is within DANGER_RANGE (the danger bit of the state, rl/env.ts).
// The policy learns WHEN running beats finishing the job; this macro is only HOW: step to the neighbor tile
// farthest (by walking distance) from every invader, treating a rampart as safe ground (invaders can't hit a
// creep on one), ties broken toward the tower, else the spawn -- where the tower can cover it.
export const DANGER_RANGE = 5;
export function inDanger(world: World, creep: SimCreep): boolean {
  for (const h of world.hostiles) if (chebyshev(creep.x, creep.y, h.x, h.y) <= DANGER_RANGE) return true;
  return false;
}
const FLEE_SAFE = 8; // walking distance past which a tile counts as fully safe
let threatCache: { world: World; tick: number; field: Int32Array } | null = null;
function threatField(world: World): Int32Array {
  if (threatCache && threatCache.world === world && threatCache.tick === world.tick) return threatCache.field;
  const field = new Int32Array(2500).fill(FLEE_SAFE);
  const queue: number[] = [];
  for (const h of world.hostiles) { const i = idx(h.x, h.y); if (field[i] !== 0) { field[i] = 0; queue.push(i); } }
  for (let qi = 0; qi < queue.length; qi++) {
    const i = queue[qi], x = i % 50, y = (i - x) / 50, d = field[i] + 1;
    if (d >= FLEE_SAFE) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
      const j = idx(nx, ny);
      if (world.nav[j] === 1 || field[j] <= d) continue;
      field[j] = d; queue.push(j);
    }
  }
  threatCache = { world, tick: world.tick, field };
  return field;
}
function fleeIntent(world: World, creep: SimCreep): CreepIntent {
  creep.targetId = "flee";
  if (world.hostiles.length === 0) return { type: "idle" };
  const field = threatField(world);
  const ramparts = new Set(world.room.structures.filter(s => s.type === "rampart").map(s => idx(s.x, s.y)));
  const home = world.room.structures.find(s => s.type === "tower") ?? world.room.structures.find(s => s.type === "spawn");
  const occupied = new Set<number>();
  for (const c of world.creeps) if (c !== creep) occupied.add(idx(c.x, c.y));
  const score = (x: number, y: number) => {
    const i = idx(x, y);
    return (ramparts.has(i) ? FLEE_SAFE : field[i]) * 10 - (home ? chebyshev(x, y, home.x, home.y) * 0.1 : 0);
  };
  let bx = creep.x, by = creep.y, best = score(creep.x, creep.y);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const nx = creep.x + dx, ny = creep.y + dy;
    if ((!dx && !dy) || nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
    const j = idx(nx, ny);
    if (world.nav[j] === 1 || occupied.has(j)) continue;
    const sc = score(nx, ny);
    if (sc > best) { best = sc; bx = nx; by = ny; }
  }
  if (bx === creep.x && by === creep.y) return { type: "idle" };
  return { type: "move", dx: bx - creep.x, dy: by - creep.y };
}

// Stationary miner (mirrors bot/lib.js staticMine, 2026-12-10): a harvester standing on a
// container beside its home source keeps mining whatever the policy picked; the overflow
// drops into the container under it (world.ts). Only while transporters are hauling.
function staticMineIntent(world: World, creep: SimCreep): CreepIntent | null {
  if (creep.role !== "harvester" || !creep.homeId) return null;
  if (inDanger(world, creep)) return null; // under threat the policy decides (it may flee)
  if (!world.creeps.some(c => c.role === "transporter") || world.primaryStarvedTicks > STARVATION_GRACE) return null;
  const src = world.room.sources.find(s => s.id === creep.homeId);
  if (!src || chebyshev(creep.x, creep.y, src.x, src.y) > 1) return null;
  const under = world.room.structures.find(s => s.type === "container" && s.x === creep.x && s.y === creep.y);
  if (!under) return null;
  // The container under it is FULL and the creep can't hold another swing: mining on would spill on the ground. Hand
  // the choice back to the learned policy (deliver somewhere else, upgrade, build...) -- Dennis, 2026-12-11.
  const ust = world.structureEnergy.get(under.id);
  if (ust && ust.energy >= ust.capacity && creep.storeCapacity - creep.store < HARVEST_PER_TICK * creep.body.work) return null;
  creep.state = "harvesting";
  creep.targetId = src.id;
  const st = world.sourceEnergy.get(src.id);
  if (st && st.energy > 0 && !st.blocked) return { type: "harvest", sourceId: src.id, transferTo: under.id };
  return { type: "idle" }; // regenerating: wait in place (harvest's transferTo already banked the cargo)
}

export function macroIntent(world: World, creep: SimCreep, action: MacroAction): CreepIntent {
  const stat = staticMineIntent(world, creep);
  if (stat) return stat;
  const intent = macroIntentRaw(world, creep, action);
  // A DELIBERATE idle (nothing to do, target released) becomes a park-step
  // toward somewhere harmless; stuck-mid-work idles keep their place.
  if (intent.type === "idle" && creep.targetId === "none") return parkIntent(world, creep);
  return intent;
}

function macroIntentRaw(world: World, creep: SimCreep, action: MacroAction): CreepIntent {
  switch (action) {
    case "flee": return fleeIntent(world, creep);
    case "harvest": {
      creep.state = "harvesting";
      // Badly stuck: abandon the committed source and re-decide — maybe the
      // other source, maybe a different approach.
      if ((creep.stuckTicks ?? 0) >= 8) creep.targetId = "none";
      const src = committedSource(world, creep);
      if (!src) { creep.targetId = "none"; return { type: "idle" }; }
      // BANK-FIRST while the source regenerates (the waste/t fix, Dennis's
      // autonomous-tuning session 2026-07-12): a drained source used to
      // park its whole crew — cargo and all — for up to 300 ticks. Half of
      // all source energy regenerated away unharvested. Carrying anything?
      // Deliver it and come back; the commitment survives in targetId, and
      // the round trip roughly spans the refill.
      {
        const st = world.sourceEnergy.get(src.id);
        if (st && st.energy === 0 && creep.store > 0) {
          return macroIntentRaw(world, creep, "deliver");
        }
      }
      creep.targetId = src.id;
      if (chebyshev(creep.x, creep.y, src.x, src.y) <= 1) return { type: "harvest", sourceId: src.id };
      // Head for a free spot around the source, not the source itself;
      // if every spot is taken, queue toward the source the old way.
      const spot = pickHarvestSpot(world, creep, src);
      return moveToward(world, creep, spot ?? src);
    }
    case "feed":
    case "bank": {
      // nearest structure of the chosen kind with free space; none -> the other kind (never stranded with energy)
      const kinds = action === "feed" ? FEED_TYPES : BANK_TYPES;
      const pick = (types: string[]) => {
        const c = world.room.structures.filter(st => types.includes(st.type) &&
          ((world.structureEnergy.get(st.id)?.capacity ?? 0) - (world.structureEnergy.get(st.id)?.energy ?? 0)) > 0);
        return c.length ? nearest(world, creep, c) : null;
      };
      const st = pick(kinds) ?? pick(action === "feed" ? BANK_TYPES : FEED_TYPES);
      creep.state = "delivering";
      if (!st) { creep.targetId = "none"; return { type: "idle" }; }
      creep.targetId = st.id;
      if (chebyshev(creep.x, creep.y, st.x, st.y) <= 1) return { type: "transfer", structureId: st.id };
      return moveToward(world, creep, st);
    }
    case "deliver": {
      creep.state = "delivering";
      const st = pickDeliveryTarget(world, creep);
      if (!st) { creep.targetId = "none"; return { type: "idle" }; }
      creep.targetId = st.id;
      if (chebyshev(creep.x, creep.y, st.x, st.y) <= 1) return { type: "transfer", structureId: st.id };
      return moveToward(world, creep, st);
    }
    case "withdraw": {
      creep.state = "withdrawing";
      const st = pickWithdrawTarget(world, creep);
      if (!st) { creep.targetId = "none"; return { type: "idle" }; }
      creep.targetId = st.id;
      if (chebyshev(creep.x, creep.y, st.x, st.y) <= 1) return { type: "withdraw", structureId: st.id };
      return moveToward(world, creep, st);
    }
    case "loadup": {
      creep.state = "withdrawing";
      if (creep.store >= creep.storeCapacity) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      // Dropped energy first: it's decaying, so scooping it is always worth
      // more than the same energy sitting safely in a buffer. Tombstones (a
      // dead creep's cargo, world.dropped with .tombstone) and ruins count
      // too: both vanish with their energy (2026-12-08; the bot mirrors it).
      const piles = unclaimedFirst(world, creep, world.dropped.filter(d => d.amount >= 10));
      if (piles.length > 0) {
        const pile = nearest(world, creep, piles) ?? piles[0];
        creep.targetId = pile.id;
        if (chebyshev(creep.x, creep.y, pile.x, pile.y) <= 1) {
          return { type: "pickup", pileId: pile.id };
        }
        return moveToward(world, creep, pile);
      }
      const ruins = unclaimedFirst(world, creep, world.room.structures.filter(s =>
        s.type === "ruin" && (world.structureEnergy.get(s.id)?.energy ?? 0) >= 10));
      if (ruins.length > 0) {
        const ruin = nearest(world, creep, ruins) ?? ruins[0];
        creep.targetId = ruin.id;
        if (chebyshev(creep.x, creep.y, ruin.x, ruin.y) <= 1) return { type: "withdraw", structureId: ruin.id };
        return moveToward(world, creep, ruin);
      }
      const stocked = buffers(world).filter(b => b.energy > 0);
      if (stocked.length === 0) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      // Coverage-aware claiming: a buffer stays a valid pickup while its
      // SURPLUS above the role target exceeds what claimants can haul away
      // — several transporters may converge on a stuffed source dump.
      const uncovered = stocked.filter(b =>
        b.energy - containerTarget(world, b.x, b.y) * (b.capacity || 1) >
        outboundCapacity(world, creep, b.id));
      const withEnergy = uncovered.length > 0 ? uncovered
        : unclaimedFirst(world, creep, stocked);
      // take from the buffer most ABOVE its role target (source dumps first)
      const overfill = (b: BufferInfo) =>
        b.energy / (b.capacity || 1) - containerTarget(world, b.x, b.y);
      withEnergy.sort((a, b) => overfill(b) - overfill(a));
      const t = withEnergy[0];
      // Pointless-load guard: only pull from a buffer if the load will have
      // somewhere better to go — a primary sink with room, or another
      // buffer meaningfully emptier (else: withdraw + re-deposit carousel).
      const srcFrac = t.energy / t.capacity;
      const worthIt = primarySinkFree(world) ||
        buffers(world).some(b => b.id !== t.id &&
          b.capacity - b.energy > 0 &&
          (b.energy / b.capacity) + 0.15 < srcFrac);
      if (!worthIt) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      creep.targetId = t.id;
      if (chebyshev(creep.x, creep.y, t.x, t.y) <= 1) return { type: "withdraw", structureId: t.id };
      return moveToward(world, creep, t);
    }
    case "fill": {
      creep.state = "delivering";
      const free = (id: string) => {
        const st = world.structureEnergy.get(id);
        return st ? st.capacity - st.energy > 0 : false;
      };
      // Division of labor (Dennis, 2026-07-12; tightened 2026-07-13): at
      // most TWO haulers converge on the primaries at a time — a dedicated
      // pair covers every spawn wave (500 carried vs 550 deficits), and
      // capping the convergence frees the rest of the crew for the relay
      // and balancing. Without the cap, "spawn has free capacity" (true
      // almost always while spawning) vacuumed in the whole crew and the
      // controller relay ran dry 62% of the time.
      const primaryIds = new Set(
        world.room.structures.filter(st => PRIMARY_SINKS.includes(st.type)).map(st => st.id));
      const primaryClaimants = world.creeps.filter(c =>
        c !== creep && c.role === "transporter" && primaryIds.has(c.targetId)).length;
      let sawFree = false;
      // Under attack the tower comes FIRST: the diagnostic showed camped
      // invaders drain the spawn 20/t, so "spawn has free capacity" is
      // permanently true mid-siege and the fixed spawn-first order starved
      // the tower dry (179 defenseless ticks, colony wiped) exactly when
      // shooting mattered.
      const sinkOrder = world.hostiles.length > 0
        ? ["tower", "spawn", "extension"] : PRIMARY_SINKS;
      for (const type of primaryClaimants < 2 ? sinkOrder : []) {
        const withRoom = world.room.structures.filter(s => s.type === type && free(s.id));
        if (withRoom.length > 0) sawFree = true;
        const pickFrom = withRoom.filter(t => {
          // towers are exempt from the trip-economy filter: defense
          // readiness wants topping off even when the deficit is small
          if (type === "tower") return true;
          const st = world.structureEnergy.get(t.id);
          const deficit = st ? st.capacity - st.energy : 0;
          return deficit > inboundCarry(world, creep, t.id);
        });
        if (pickFrom.length === 0) continue;
        const target = nearest(world, creep, pickFrom);
        if (target) {
          creep.targetId = target.id;
          if (chebyshev(creep.x, creep.y, target.x, target.y) <= 1) {
            return { type: "transfer", structureId: target.id };
          }
          return moveToward(world, creep, target);
        }
      }
      // URGENCY RELAY TIER (Dennis's monitoring round, 2026-07-13): a
      // demand-side container below 25% is starving its upgraders — the
      // probe measured the controller relay dry 62% of ticks and upgraders
      // empty 22% of theirs. Stock it right after the primaries, ahead of
      // generic balancing.
      const dryDemand = buffers(world).filter(b => b.capacity > 0 &&
        containerTarget(world, b.x, b.y) > 0.5 &&
        b.energy / b.capacity < 0.25 &&
        b.capacity - b.energy > inboundCarry(world, creep, b.id));
      if (dryDemand.length > 0) {
        const target = nearest(world, creep, dryDemand);
        if (target) {
          creep.targetId = target.id;
          if (chebyshev(creep.x, creep.y, target.x, target.y) <= 1) {
            return { type: "transfer", structureId: target.id };
          }
          return moveToward(world, creep, target);
        }
      }
      if (sawFree) {
        // primaries need energy but colleagues have them all covered
        return macroIntentRaw(world, creep, "balance");
      }
      creep.targetId = "none";
      return { type: "idle" };
    }
    case "balance": {
      creep.state = "delivering";
      // Never deposit back into the buffer this load came from — that's
      // the pointless withdraw/re-deposit carousel... UNLESS it's the only
      // place left: returning the load beats hoarding it (idle creeps
      // holding energy lock it away from the colony).
      let withRoom = unclaimedFirst(world, creep, buffers(world).filter(b =>
        b.capacity - b.energy > 0 && b.id !== creep.loadedFrom));
      if (withRoom.length === 0 && creep.store > 0) {
        withRoom = buffers(world).filter(b => b.capacity - b.energy > 0);
      }
      if (withRoom.length === 0 || creep.store === 0) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      // most-BELOW-target first: stock the demand-side (controller) buffers
      // before topping the source dumps (role-aware gradient)
      const shortfall = (b: BufferInfo) =>
        b.energy / (b.capacity || 1) - containerTarget(world, b.x, b.y);
      withRoom.sort((a, b) => shortfall(a) - shortfall(b));
      const t = withRoom[0];
      creep.targetId = t.id;
      if (chebyshev(creep.x, creep.y, t.x, t.y) <= 1) return { type: "transfer", structureId: t.id };
      return moveToward(world, creep, t);
    }
    case "stored": {
      // Withdraw from the nearest container/storage holding energy. Nothing stored anywhere: mine instead (there's
      // nothing else to take). bot/lib.js doStored mirrors.
      const bufs = world.room.structures.filter(st => (st.type === "container" || st.type === "storage") &&
        (world.structureEnergy.get(st.id)?.energy ?? 0) > 0);
      const buf = bufs.length > 0 ? nearest(world, creep, bufs) : null;
      if (!buf) return macroIntentRaw(world, creep, "harvest");
      creep.state = "withdrawing";
      creep.targetId = buf.id;
      if (chebyshev(creep.x, creep.y, buf.x, buf.y) <= 1) return { type: "withdraw", structureId: buf.id };
      return moveToward(world, creep, buf);
    }
    case "refuel": {
      // Nearest energy, source or buffer: a usable source competes with
      // containers/storage that hold energy; closest by path wins, so a
      // blocked or distant source loses to a nearby buffer.
      const src = pickSource(world, creep);
      const buffers = world.room.structures.filter(s =>
        (s.type === "container" || s.type === "storage") &&
        (world.structureEnergy.get(s.id)?.energy ?? 0) > 0);
      const buf = buffers.length > 0 ? nearest(world, creep, buffers) : null;
      const dist = (t: Target | null) =>
        t ? fieldTo(world, t.id, t.x, t.y)[idx(creep.x, creep.y)] : -1;
      const dSrc = dist(src);
      const dBuf = dist(buf);
      const useBuf = buf !== null && (src === null || (dBuf !== -1 && (dSrc === -1 || dBuf < dSrc)));
      const target = useBuf ? buf : src;
      if (!target) {
        // Nothing to take anywhere: park by the nearest source (even a
        // drained one) so we're ready when it regenerates.
        creep.state = "harvesting";
        creep.targetId = "none";
        const wait = nearest(world, creep, world.room.sources);
        if (wait && chebyshev(creep.x, creep.y, wait.x, wait.y) > 1) {
          return moveToward(world, creep, wait);
        }
        return { type: "idle" };
      }
      creep.state = useBuf ? "withdrawing" : "harvesting";
      creep.targetId = target.id;
      if (chebyshev(creep.x, creep.y, target.x, target.y) <= 1) {
        return useBuf ? { type: "withdraw", structureId: target.id }
                      : { type: "harvest", sourceId: target.id };
      }
      return moveToward(world, creep, target);
    }
    case "build": {
      // a harvester's build: a construction site, else the controller (never repair -- that's the builders' job)
      if (creep.role === "harvester" && !GENERALIST_HARVEST_BUILD) {
        const site = world.constructionSites.filter(st => st.progress < st.cost);
        if (site.length === 0 || creep.store === 0) return macroIntentRaw(world, creep, "upgrade");
        const pri = BUILD_PRIORITY.find(t => site.some(x => x.type === t));
        const pool = pri ? site.filter(x => x.type === pri) : site;
        const t = orderedSite(pool, world.buildOrder) ?? nearest(world, creep, pool) ?? pool[0];
        creep.state = "building";
        creep.targetId = t.id;
        if (chebyshev(creep.x, creep.y, t.x, t.y) <= BUILD_RANGE) return { type: "build", siteId: t.id };
        return moveToward(world, creep, { id: t.id, x: t.x, y: t.y });
      }
      creep.state = "building";
      const open = world.constructionSites.filter(st => st.progress < st.cost);
      // build or repair (user, 2026-12-06): something about to be lost (below REPAIR_FIRST) is repaired first;
      // then sites; with no site, repair what's below REPAIR_BELOW. Worst first, nearest among equals.
      const fix = repairTargets(world, true);
      const fixLater = open.length === 0 ? repairTargets(world, false) : [];
      // the learned defense plan (rl/defense.ts): raise ramparts/walls below builderRaise -- before sites if
      // builderFirst, else only when no site is open. Lowest hits first, nearest among near-equals.
      const plan = planOf(world);
      const defense = !fix.length && plan.builderRaise > 0 && (plan.builderFirst || open.length === 0)
        ? defenseTargets(world, plan.builderRaise) : [];
      if (defense.length && creep.store > 0) {
        const low = defense[0].hits;
        const t = nearest(world, creep, defense.filter(d => d.hits <= low + 1000)) ?? defense[0];
        creep.targetId = t.id;
        creep.state = "repairing";        // the viewer draws a repair beam to the structure, not a build beam
        if (chebyshev(creep.x, creep.y, t.x, t.y) <= BUILD_RANGE) return { type: "repair", structureId: t.id };
        return moveToward(world, creep, { id: t.id, x: t.x, y: t.y });
      }
      const repair = fix.length ? fix : fixLater;
      if (repair.length && creep.store > 0) {
        const worst = Math.min(...repair.map(r => r.frac));
        const t = nearest(world, creep, repair.filter(r => r.frac <= worst + 0.05)) ?? repair[0];
        creep.targetId = t.id;
        creep.state = "repairing";        // the viewer draws a repair beam to the structure, not a build beam
        if (chebyshev(creep.x, creep.y, t.x, t.y) <= BUILD_RANGE) return { type: "repair", structureId: t.id };
        return moveToward(world, creep, { id: t.id, x: t.x, y: t.y });
      }
      if (open.length === 0 || creep.store === 0) { creep.targetId = "none"; return { type: "idle" }; }
      // --build-priority: the first listed type with an open site goes first; the learned order (else nearest)
      // picks among those
      const pri = BUILD_PRIORITY.find(t => open.some(s => s.type === t));
      const pool = pri ? open.filter(s => s.type === pri) : open;
      const site = orderedSite(pool, world.buildOrder) ?? nearest(world, creep, pool) ?? pool[0];
      creep.targetId = site.id;
      if (chebyshev(creep.x, creep.y, site.x, site.y) <= BUILD_RANGE) return { type: "build", siteId: site.id };
      return moveToward(world, creep, { id: site.id, x: site.x, y: site.y });
    }
    case "upgrade": {
      creep.state = "upgrading";
      const ctrl = world.room.controller;
      creep.targetId = ctrl.id;
      if (chebyshev(creep.x, creep.y, ctrl.x, ctrl.y) <= UPGRADE_RANGE) return { type: "upgrade" };
      return moveToward(world, creep, ctrl);
    }
  }
}
