// Macro actions: the vocabulary shared by the scripted harvester and the
// trained policy. A macro is one tick of "work toward X" — pick the target,
// path toward it, emit the game intent when in range. The policy chooses
// WHICH macro each tick; everything below is engine-provided competence
// (Screeps itself gives bots findClosestByPath/moveTo, so pathing is not
// part of what a policy should have to learn).
import type { CreepIntent, SimCreep } from "../shared.js";
import { bfsDistanceField, idx, stepToward } from "./path.js";
import { BUILD_RANGE, UPGRADE_RANGE, type World } from "./world.js";

export type MacroAction = "harvest" | "deliver" | "withdraw" | "refuel" | "build" | "upgrade" | "loadup" | "fill" | "balance";

// Per-role action vocabularies: harvesters bring energy in, upgraders REFUEL
// (nearest of: usable source, or container/storage with energy — so a
// blocked/far source loses to a close buffer) and pump the controller,
// builders turn carried energy into structures (scripted; vocabulary used
// for intent dispatch).
export const HARVESTER_ACTIONS: MacroAction[] = ["harvest", "deliver", "upgrade"];
export const UPGRADER_ACTIONS: MacroAction[] = ["refuel", "upgrade"];
// Builders REFUEL like upgraders (closest of container/storage/source) when
// stocking up for a build.
export const BUILDER_ACTIONS: MacroAction[] = ["refuel", "build", "deliver", "upgrade"];
// Transporters are the colony's circulation: LOADUP from the fullest buffer,
// FILL the spawn -> extension -> tower ladder, BALANCE into the emptiest
// buffer. WHEN to do which is learned (q.transporter).
export const TRANSPORTER_ACTIONS: MacroAction[] = ["loadup", "fill", "balance"];
export const BUFFER_TYPES = ["container", "storage"];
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

export function fieldTo(world: World, targetId: string, x: number, y: number): Int32Array {
  let fields = fieldCache.get(world);
  if (!fields) {
    fields = new Map();
    fieldCache.set(world, fields);
  }
  let f = fields.get(targetId);
  if (!f) {
    f = bfsDistanceField(world.nav, x, y);
    fields.set(targetId, f);
  }
  return f;
}

export function chebyshev(ax: number, ay: number, bx: number, by: number): number {
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

export type Target = { id: string; x: number; y: number };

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
  const open = live.filter(s => {
    const assigned = world.creeps.filter(c => c !== creep && c.targetId === s.id).length;
    return assigned < harvestSpots(world, s.x, s.y);
  });
  return nearest(world, creep, open.length > 0 ? open : live);
}

// Commitment with hysteresis: keep the source we're already headed to as
// long as it stays usable; re-pick only when IT goes bad. Re-picking
// "nearest usable" every tick makes a creep 180 in the middle of the room
// whenever the near source flickers blocked/unblocked — the endless
// back-and-forth Dennis has watched real bots do. If EVERY source is
// unusable, queue at the committed one (if it still has energy) rather
// than idling in the middle of the room.
function committedSource(world: World, creep: SimCreep): Target | null {
  const current = world.room.sources.find(s => s.id === creep.targetId);
  if (current && sourceUsable(world, current.id, creep)) return current;
  const fresh = pickSource(world, creep);
  if (fresh) return fresh;
  if (current && (world.sourceEnergy.get(current.id)?.energy ?? 0) > 0) return current;
  return null;
}

// Delivery priority (Dennis's ladder, 2026-07-12): spawn, extensions, TOWER
// (keep defenses armed), container, storage as the deepest sink.
const DELIVERY_PRIORITY = ["spawn", "extension", "tower", "container", "storage"];

export function pickDeliveryTarget(world: World, creep: SimCreep): Target | null {
  const free = (id: string) => {
    const st = world.structureEnergy.get(id);
    return st ? st.capacity - st.energy > 0 : false;
  };
  for (const type of DELIVERY_PRIORITY) {
    const candidates = world.room.structures.filter(s => s.type === type && free(s.id));
    // nearest() returns null when every candidate is unreachable — fall
    // through to the next priority tier instead of stranding the creep.
    const target = candidates.length > 0 ? nearest(world, creep, candidates) : null;
    if (target) return target;
  }
  return null;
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

// One tick of a macro action -> a concrete game intent.
export function macroIntent(world: World, creep: SimCreep, action: MacroAction): CreepIntent {
  switch (action) {
    case "harvest": {
      creep.state = "harvesting";
      // Badly stuck: abandon the committed source and re-decide — maybe the
      // other source, maybe a different approach.
      if ((creep.stuckTicks ?? 0) >= 8) creep.targetId = "none";
      const src = committedSource(world, creep);
      if (!src) { creep.targetId = "none"; return { type: "idle" }; }
      creep.targetId = src.id;
      if (chebyshev(creep.x, creep.y, src.x, src.y) <= 1) return { type: "harvest", sourceId: src.id };
      // Head for a free spot around the source, not the source itself;
      // if every spot is taken, queue toward the source the old way.
      const spot = pickHarvestSpot(world, creep, src);
      return moveToward(world, creep, spot ?? src);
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
      const withEnergy = buffers(world).filter(b => b.energy > 0);
      if (withEnergy.length === 0 || creep.store >= creep.storeCapacity) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      // fullest by FRACTION (drain the most-stocked buffer first)
      withEnergy.sort((a, b) => (b.energy / b.capacity) - (a.energy / a.capacity));
      const t = withEnergy[0];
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
      for (const type of PRIMARY_SINKS) {
        const candidates = world.room.structures.filter(s => s.type === type && free(s.id));
        const target = candidates.length > 0 ? nearest(world, creep, candidates) : null;
        if (target) {
          creep.targetId = target.id;
          if (chebyshev(creep.x, creep.y, target.x, target.y) <= 1) {
            return { type: "transfer", structureId: target.id };
          }
          return moveToward(world, creep, target);
        }
      }
      creep.targetId = "none";
      return { type: "idle" };
    }
    case "balance": {
      creep.state = "delivering";
      const withRoom = buffers(world).filter(b => b.capacity - b.energy > 0 && b.id !== creep.targetId);
      if (withRoom.length === 0 || creep.store === 0) {
        creep.targetId = "none";
        return { type: "idle" };
      }
      // emptiest by fraction: level the buffers
      withRoom.sort((a, b) => (a.energy / a.capacity) - (b.energy / b.capacity));
      const t = withRoom[0];
      creep.targetId = t.id;
      if (chebyshev(creep.x, creep.y, t.x, t.y) <= 1) return { type: "transfer", structureId: t.id };
      return moveToward(world, creep, t);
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
      creep.state = "building";
      const open = world.constructionSites.filter(st => st.progress < st.cost);
      if (open.length === 0 || creep.store === 0) { creep.targetId = "none"; return { type: "idle" }; }
      const site = nearest(world, creep, open) ?? open[0];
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
