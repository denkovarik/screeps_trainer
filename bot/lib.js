// Shared engine-level competence for all roles: macro actions, target
// selection, the 12-state encoding, and the policy runner. STATIC module.
// Dennis's delivery ladder: spawn, extensions, TOWER (defenses stay armed),
// container, storage. Withdrawing never touches towers.
var DELIVER_ORDER = [STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER, STRUCTURE_CONTAINER, STRUCTURE_STORAGE];
var WITHDRAW_ORDER = [STRUCTURE_CONTAINER, STRUCTURE_STORAGE, STRUCTURE_EXTENSION, STRUCTURE_SPAWN];
var BUFFER_TYPES = [STRUCTURE_CONTAINER, STRUCTURE_STORAGE];
var PRIMARY_SINKS = [STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER];

function bufferList(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return BUFFER_TYPES.indexOf(s.structureType) !== -1 && s.store;
  } });
}

function primarySinkFree(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return PRIMARY_SINKS.indexOf(s.structureType) !== -1 &&
      s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  } }).length > 0;
}

// The transporter state's "energy to haul" bit: a stocked buffer, or 10+ on the
// ground, in a tombstone or in a ruin. Same as the trainer (macros.ts haulableEnergy).
function haulableEnergy(room) {
  if (buffersHaveEnergy(room)) return true;
  var ten = function (o) { return (o.amount !== undefined ? o.amount : o.store.getUsedCapacity(RESOURCE_ENERGY)) >= 10; };
  return room.find(FIND_DROPPED_RESOURCES, { filter: function (d) { return d.resourceType === RESOURCE_ENERGY && ten(d); } }).length > 0 ||
    room.find(FIND_TOMBSTONES, { filter: ten }).length > 0 ||
    room.find(FIND_RUINS, { filter: ten }).length > 0;
}

function buffersHaveEnergy(room) {
  return bufferList(room).some(function (s) {
    return s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  });
}

// Role-aware container targets (Dennis, 2026-07-12): a container near a
// source is a miner's DUMP — keep it low (0.25) so harvesters never trek
// because their dump is full; every other buffer is demand-side STOCK —
// keep it high (0.75) so upgraders refuel next door. "Balanced" is this
// gradient, not uniformity.
function roleTarget(s) {
  return s.pos.findInRange(FIND_SOURCES, 4).length > 0 ? 0.25 : 0.75;
}

function fillTargetDelta(s) {
  return fillFraction(s) - roleTarget(s);
}

// Mean |fill - target| over the buffers: the room's balance ERROR. Above
// 0.25 counts as standing transporter work for the quota controller.
function buffersUnbalanced(room) {
  var bufs = bufferList(room);
  if (bufs.length === 0) return false;
  var err = 0;
  for (var i = 0; i < bufs.length; i++) err += Math.abs(fillTargetDelta(bufs[i]));
  return err / bufs.length > 0.25;
}

function best(table, nActions, state) {
  var b = 0;
  for (var a = 1; a < nActions; a++) {
    if (table[state * nActions + a] > table[state * nActions + b]) b = a;
  }
  return b;
}

function sinkFree(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return DELIVER_ORDER.indexOf(s.structureType) !== -1 &&
      s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  } }).length > 0;
}

function storedAvail(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return WITHDRAW_ORDER.indexOf(s.structureType) !== -1 &&
      s.store && s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  } }).length > 0;
}

function siteExists(room) {
  return room.find(FIND_CONSTRUCTION_SITES).length > 0;
}

function findByOrder(creep, order, wantFree) {
  for (var i = 0; i < order.length; i++) {
    var type = order[i];
    var t = creep.pos.findClosestByPath(FIND_STRUCTURES, { filter: function (s) {
      if (s.structureType !== type || !s.store) return false;
      return wantFree
        ? s.store.getFreeCapacity(RESOURCE_ENERGY) > 0
        : s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
    } });
    if (t) return t;
  }
  return null;
}

// Movement with stuck detection: if we wanted to move but haven't for a
// few ticks (fatigue pauses don't count), recompute a fresh path that
// routes AROUND creeps instead of bumping the cached one; if still wedged,
// forget targets so the role re-decides from scratch.
function edgesBlocked(roomName, costs) {
  for (var k = 0; k < 50; k++) {
    costs.set(k, 0, 255); costs.set(k, 49, 255); costs.set(0, k, 255); costs.set(49, k, 255);
  }
  return costs;
}

// A creep that ended up in another room anyway (an old path, a push): walk back home before anything else.
// Home = the room it was spawned in (memory.home), else the first spawn's room. Returns true while away.
function returnHome(creep) {
  var m = creep.memory;
  // Repair creeps hit by the 2026-12-10 bug that wrote a source id here (a room name never parses as one).
  if (m.home && !/^[WE]\d+[NS]\d+$/.test(m.home)) delete m.home;
  if (!m.home) {
    var sp = Game.spawns[Object.keys(Game.spawns)[0]];
    m.home = sp ? sp.room.name : creep.room.name;
  }
  if (creep.room.name === m.home) return false;
  creep.moveTo(new RoomPosition(25, 25, m.home), { reusePath: 20, range: 20 });
  return true;
}

function smartMove(creep, target) {
  var m = creep.memory;
  if (creep.fatigue === 0) {
    var stuck = (m._px === creep.pos.x && m._py === creep.pos.y) ? (m._stuck || 0) + 1 : 0;
    m._stuck = stuck;
  }
  m._px = creep.pos.x;
  m._py = creep.pos.y;

  // stay in this room: edge tiles are exits (a step onto one = the next room), so paths never use them
  // (the trainer treats them as wall too: creeps were dodging along the edge and ending up next door)
  var opts = { reusePath: 10, maxRooms: 1, costCallback: edgesBlocked };
  if ((m._stuck || 0) >= 3) {
    opts = { reusePath: 0, ignoreCreeps: false, maxRooms: 1, costCallback: edgesBlocked }; // fresh path, around creeps
  }
  if ((m._stuck || 0) >= 6) {
    delete m.srcId;        // drop the committed source
    m.qs = undefined;      // force a fresh policy decision next tick
    m._stuck = 0;
  }
  creep.moveTo(target, opts);
}

// --- source assignment: slot-aware, so the swarm SPREADS ---
// A source only "accepts" as many creeps as it has walkable harvest spots.
// Without this everyone piles onto the closest active source and the other
// one sits untouched (and when a source drains, the whole mob stampedes).
function sourceSpots(src) {
  if (!Memory.sourceSpots) Memory.sourceSpots = {};
  if (Memory.sourceSpots[src.id] === undefined) {
    var t = src.room.getTerrain();
    var n = 0;
    for (var dx = -1; dx <= 1; dx++) {
      for (var dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        if (t.get(src.pos.x + dx, src.pos.y + dy) !== TERRAIN_MASK_WALL) n++;
      }
    }
    Memory.sourceSpots[src.id] = n;
  }
  return Memory.sourceSpots[src.id];
}

function assignedTo(srcId, exceptName) {
  var n = 0;
  for (var c in Game.creeps) {
    if (c !== exceptName && Game.creeps[c].memory.srcId === srcId) n++;
  }
  return n;
}

function pickSource(creep) {
  var sources = creep.room.find(FIND_SOURCES);
  // Even split: slots only cap how many creeps FIT, but a source regens just
  // 10/tick — piling everyone legally onto the near one drains it early and
  // the whole mob commutes to the other. Cap each source at its fair share
  // of the creeps currently assigned to any source.
  var totalAssigned = 0;
  for (var n in Game.creeps) {
    if (n !== creep.name && Game.creeps[n].memory.srcId) totalAssigned++;
  }
  var share = Math.ceil((totalAssigned + 1) / sources.length);
  var hasSlot = function (s) {
    return assignedTo(s.id, creep.name) < Math.min(sourceSpots(s), share);
  };
  // 1st choice: an energized source with a free spot.
  var open = sources.filter(function (s) { return s.energy > 0 && hasSlot(s); });
  // 2nd: a REGENERATING source with a free spot — waiting beside it beats
  // queueing behind a mob at the other one.
  if (open.length === 0) open = sources.filter(hasSlot);
  // last resort: everything's booked — join the closest active queue.
  if (open.length === 0) return creep.pos.findClosestByPath(FIND_SOURCES_ACTIVE);
  return open.length === 1 ? open[0]
    : (creep.pos.findClosestByPath(open) || open[0]);
}

// Home source for harvesters (2026-12-10): the even split above counts only
// creeps CURRENTLY harvesting (srcId is dropped while delivering), so three
// harvesters could pile onto one source while the other ran with one and
// regenerated energy unmined. A harvester keeps a permanent memory.homeSrc (NOT
// memory.home -- that's the creep's room name, used elsewhere): the
// source with the fewest harvester WORK parts homed on it (spots permitting).
function homedOn(srcId, exceptName) {
  var r = { n: 0, work: 0, weakest: null };
  for (var c in Game.creeps) {
    var o = Game.creeps[c];
    if (o.name === exceptName || o.memory.homeSrc !== srcId) continue;
    r.n++; r.work += o.getActiveBodyparts(WORK);
    if (!r.weakest || o.getActiveBodyparts(WORK) < r.weakest.getActiveBodyparts(WORK)) r.weakest = o;
  }
  return r;
}

function workNeed(src) { return src.energyCapacity / ENERGY_REGEN_TIME / HARVEST_POWER; }

function homeSource(creep) {
  var cur = creep.memory.homeSrc ? Game.getObjectById(creep.memory.homeSrc) : null;
  var mine = creep.getActiveBodyparts(WORK);
  var sources = creep.room.find(FIND_SOURCES);
  // A full source (e.g. a one-tile source) that is under-powered -- its WORK can't drain
  // the regen -- takes a bigger harvester in place of its weakest one.
  var upgradeAt = function (s) {
    var h = homedOn(s.id, creep.name);
    return (h.n >= sourceSpots(s) && h.work < workNeed(s) && h.weakest &&
            mine > h.weakest.getActiveBodyparts(WORK)) ? h.weakest : null;
  };
  if (cur) {
    // Every 25 ticks: move to an under-powered full source if this one stays covered without me.
    if (Game.time % 25 === 0 && homedOn(cur.id, creep.name).work >= workNeed(cur)) {
      for (var j = 0; j < sources.length; j++) {
        if (sources[j].id === cur.id) continue;
        var weak = upgradeAt(sources[j]);
        if (weak) {
          weak.memory.homeSrc = cur.id; delete weak.memory.srcId;   // straight swap
          creep.memory.homeSrc = sources[j].id; delete creep.memory.srcId;
          return sources[j];
        }
      }
    }
    return cur;
  }
  var best = null, bestWork = Infinity, bestDist = Infinity;
  for (var i = 0; i < sources.length; i++) {
    var s = sources[i], h = homedOn(s.id, creep.name);
    if (h.n >= sourceSpots(s)) {
      var w = upgradeAt(s);
      if (w) {
        delete w.memory.homeSrc; delete w.memory.srcId;   // the bumped one re-picks next tick
        creep.memory.homeSrc = s.id;
        return s;
      }
      continue;
    }
    var dist = creep.pos.getRangeTo(s);
    if (h.work < bestWork || (h.work === bestWork && dist < bestDist)) { best = s; bestWork = h.work; bestDist = dist; }
  }
  if (best) creep.memory.homeSrc = best.id;
  return best;
}

// Stationary miner (2026-12-10): a harvester standing on a container beside its home
// source just keeps mining, unloading into the container under it in the same tick,
// so no trips are needed and the source never sits idle. W29S44's (28,26)
// has exactly one free tile, with a container on it: a commuting harvester there let
// a third or more of each regen cycle go unmined. Returns true when it handled the tick.
function staticMine(creep) {
  if ((creep.memory.role || 'harvester') !== 'harvester' || !creep.memory.homeSrc) return false;
  if (inDanger(creep)) return false;   // under threat the trained policy decides (it may flee)
  // Same trust rule as short-hauling: only park while transporters are emptying the container.
  if (!transporterAlive() || (Memory.starvedTicks || 0) > STARVATION_GRACE) return false;
  var src = Game.getObjectById(creep.memory.homeSrc);
  if (!src || !creep.pos.isNearTo(src)) return false;
  var under = creep.pos.lookFor(LOOK_STRUCTURES).filter(function (s) {
    return s.structureType === STRUCTURE_CONTAINER;
  })[0];
  if (!under) return false;
  // container full and no room for another swing: let the trained policy decide (mirrors the trainer, 2026-12-11)
  if (under.store.getFreeCapacity(RESOURCE_ENERGY) === 0 &&
      creep.store.getFreeCapacity(RESOURCE_ENERGY) < creep.getActiveBodyparts(WORK) * HARVEST_POWER) return false;
  creep.memory.srcId = src.id;
  if (src.energy > 0) {
    // Harvest and transfer run in separate action pipelines, so both happen this tick. Unload
    // into the container BEFORE the store fills: relying on overflow-drop stalled the miner
    // for several ticks every load on the test server (8/tick instead of 10).
    if (creep.store.getFreeCapacity(RESOURCE_ENERGY) < creep.getActiveBodyparts(WORK) * HARVEST_POWER * 2 &&
        under.store.getFreeCapacity(RESOURCE_ENERGY) > 0) creep.transfer(under, RESOURCE_ENERGY);
    creep.harvest(src);
    return true;
  }
  // Source regenerating: bank the cargo into the container and wait in place.
  if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 && under.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    creep.transfer(under, RESOURCE_ENERGY);
  }
  return true;
}

// --- macros ---
function doHarvest(creep) {
  if ((creep.memory.role || 'harvester') === 'harvester') {
    var home = homeSource(creep);
    if (home && home.energy > 0) creep.memory.srcId = home.id;
  }
  var src = creep.memory.srcId ? Game.getObjectById(creep.memory.srcId) : null;
  // Commitment with hysteresis: keep the target while it has energy.
  if (!src || src.energy === 0) {
    var fresh = pickSource(creep);
    if (fresh && (!src || fresh.energy > 0)) {
      src = fresh;
      creep.memory.srcId = src.id;
    }
  }
  if (!src) return;
  // BANK-FIRST while the source regenerates: parked-with-cargo harvesters
  // were letting half the regen budget rot. Deliver the load, come back.
  if (src.energy === 0 && creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
    doDeliver(creep);
    return;
  }
  if (creep.harvest(src) === ERR_NOT_IN_RANGE) smartMove(creep, src);
}

// Division of labor: while a transporter is alive and the spawn hasn't
// been starved past the grace window, harvesters SHORT-HAUL — bank at the
// (source-adjacent) containers and get straight back to mining; the
// transporters distribute from there. Sustained starvation = the chain is
// failing, revert to direct delivery until it recovers.
var SHORT_HAUL_ORDER = [STRUCTURE_CONTAINER, STRUCTURE_STORAGE, STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER];
var STARVATION_GRACE = 150;

function transporterAlive() {
  for (var n in Game.creeps) {
    if (Game.creeps[n].memory.role === 'transporter' && !Game.creeps[n].spawning) return true;
  }
  return false;
}

// A harvester's BUILD (2026-12-11, mirrors the trainer): a construction site (the builders' pick), else the controller.
function doHarvesterBuild(creep) {
  if (!pickSite(creep)) { doUpgrade(creep); return; }
  doBuild(creep);
}

// FEED / BANK (the harvester's learned choice, 2026-12-11; mirrors src/sim/macros.ts): the nearest spawn/extension
// (feed) or container/storage/tower (bank) with free space; none of that kind -> the other kind.
var FEED_TYPES = [STRUCTURE_SPAWN, STRUCTURE_EXTENSION];
var BANK_TYPES = [STRUCTURE_CONTAINER, STRUCTURE_STORAGE, STRUCTURE_TOWER];
function nearestWithRoom(creep, types) {
  return creep.pos.findClosestByPath(FIND_STRUCTURES, { filter: function (s) {
    return types.indexOf(s.structureType) !== -1 && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
      (s.my || s.structureType === STRUCTURE_CONTAINER);
  } });
}
function putEnergy(creep, first, second) {
  var t = nearestWithRoom(creep, first) || nearestWithRoom(creep, second);
  if (!t) return;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}
function doFeed(creep) { putEnergy(creep, FEED_TYPES, BANK_TYPES); }
function doBank(creep) { putEnergy(creep, BANK_TYPES, FEED_TYPES); }

// Where a delivery goes (2026-12-11, mirrors src/sim/macros.ts pickDeliveryTarget): every structure with free space
// scores rank x 0.95^tiles -- spawn/extensions 1.0, container/storage/tower 0.7 -- and the best wins.
var DELIVER_RANK = { spawn: 1.0, extension: 1.0, container: 0.7, storage: 0.7, tower: 0.7 };
function doDeliver(creep) {
  var best = null, bestScore = 0;
  var list = creep.room.find(FIND_STRUCTURES, { filter: function (s) {
    return DELIVER_RANK[s.structureType] !== undefined && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
      (s.my || s.structureType === STRUCTURE_CONTAINER);
  } });
  for (var i = 0; i < list.length; i++) {
    var sc = DELIVER_RANK[list[i].structureType] * Math.pow(0.95, creep.pos.getRangeTo(list[i]));
    if (sc > bestScore) { bestScore = sc; best = list[i]; }
  }
  var t = best;
  if (!t) return;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doWithdraw(creep) {
  var t = findByOrder(creep, WITHDRAW_ORDER, false);
  if (!t) return;
  if (creep.withdraw(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

// The learned build order (buildorder.js, from the trainer): the first open site in it, else the nearest.
var BUILD_ORDER = [];
try { BUILD_ORDER = require('buildorder'); } catch (e) { BUILD_ORDER = []; }

// Build priority (buildpriority.js, the trainer's --build-priority): site types finished first, in this order.
var BUILD_PRIORITY = [];
try { BUILD_PRIORITY = require('buildpriority'); } catch (e) { BUILD_PRIORITY = []; }

// The site to build: among the first priority type that has an open site (else all sites), the first in the
// build order, else the nearest. Same rule as the trainer (src/sim/macros.ts "build").
function pickSite(creep) {
  var type = null;
  for (var p = 0; p < BUILD_PRIORITY.length && !type; p++) {
    if (creep.room.find(FIND_MY_CONSTRUCTION_SITES, { filter: { structureType: BUILD_PRIORITY[p] } }).length) type = BUILD_PRIORITY[p];
  }
  for (var i = 0; i < BUILD_ORDER.length; i++) {
    var o = BUILD_ORDER[i];
    if (type && o.type !== type) continue;
    var here = creep.room.lookForAt(LOOK_CONSTRUCTION_SITES, o.x, o.y);
    for (var j = 0; j < here.length; j++) {
      if (here[j].structureType === o.type && here[j].my) return here[j];
    }
  }
  if (type) return creep.pos.findClosestByPath(FIND_MY_CONSTRUCTION_SITES, { filter: { structureType: type } });
  return creep.pos.findClosestByPath(FIND_CONSTRUCTION_SITES);
}

function doBuild(creep) {
  var site = pickSite(creep);
  if (!site) return;
  if (creep.build(site) === ERR_NOT_IN_RANGE) smartMove(creep, site);
}

// Maintenance: repair the nearest decayed structure, committed until it's
// back to full. Walls are excluded — their 300M hitsMax makes them a
// bottomless energy sink; everything else (containers, roads, ramparts'
// early hits) decays on its own and needs the standing builder.
function doRepair(creep) {
  var t = creep.memory.repairId ? Game.getObjectById(creep.memory.repairId) : null;
  if (!t || t.hits >= t.hitsMax) {
    delete creep.memory.repairId;
    t = creep.pos.findClosestByPath(FIND_STRUCTURES, { filter: function (s) {
      return s.hits && s.hits < s.hitsMax * 0.8 && !isDefense(s);   // ramparts/walls: the defense plan's job
    } });
    if (t) creep.memory.repairId = t.id;
  }
  if (!t) return;
  creep.say('🔧 repair');
  if (creep.repair(t) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

// The learned DEFENSE PLAN (defense.js, from the trainer; src/rl/defense.ts): who raises ramparts/walls and how
// high. builderRaise: builders raise them to this many hits (0 = never); builderFirst: before building sites;
// towerFloor: the tower raises them to this many hits at full speed (at least 10k, null = always full speed);
// towerSlowEvery: above the floor, one tower repair every N ticks while spawn + extensions are full. Same rules as
// the sim (src/sim/macros.ts "build", world.ts tower). No file = the default: builders leave them, the tower levels
// them. A plan from before 2026-12-10 (towerRaise = a hard cap) loads as the floor with a slow rate of 5.
var DEFENSE = { builderRaise: 0, builderFirst: false, towerFloor: null, towerSlowEvery: 1 };
try { DEFENSE = require('defense'); } catch (e) { /* default plan */ }
if (DEFENSE.towerFloor === undefined) DEFENSE.towerFloor = DEFENSE.towerRaise === undefined ? null : DEFENSE.towerRaise;
if (!(DEFENSE.towerSlowEvery >= 1)) DEFENSE.towerSlowEvery = 5;
// How full the reserve is, 0..1: containers + storage (storage counted up to 50k). Mirrors the sim's reserveFrac.
var RESERVE_STORAGE_CAP = 50000;
function reserveFrac(room) {
  var have = 0, cap = 0;
  var list = room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_STORAGE;
  } });
  for (var i = 0; i < list.length; i++) {
    var c = list[i].store.getCapacity(RESOURCE_ENERGY);
    if (list[i].structureType === STRUCTURE_STORAGE) c = Math.min(c, RESERVE_STORAGE_CAP);
    have += Math.min(list[i].store.getUsedCapacity(RESOURCE_ENERGY), c);
    cap += c;
  }
  return cap > 0 ? have / cap : 0;
}
// the slow phase's interval: the plan's rate at a full reserve, proportionally slower as it drains, off below 10%
function slowInterval(every, reserve) {
  return reserve < 0.1 ? Infinity : Math.max(1, Math.round(every / Math.min(1, reserve)));
}
// the tower always repairs defenses: a cap below 10k (an older plan's 0 = never) counts as 10k, as in the trainer
function capOf(v) { return v === null || v === undefined ? Infinity : Math.max(10000, Number(v) || 0); }
function isDefense(s) {
  return s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL;
}
// our ramparts/walls below `cap` hits, lowest first (border walls have no hits and are skipped)
function defenseTargets(room, cap) {
  if (!(cap > 0)) return [];
  var list = room.find(FIND_STRUCTURES, { filter: function (s) {
    return isDefense(s) && s.hits && s.hits < s.hitsMax && s.hits < cap &&
      (s.structureType === STRUCTURE_WALL || s.my);
  } });
  list.sort(function (a, b) { return a.hits - b.hits; });
  return list;
}
// builder: raise the lowest rampart/wall under the plan's builderRaise (nearest among near-equals). true = acting
function doDefenseRepair(creep) {
  var list = defenseTargets(creep.room, DEFENSE.builderRaise);
  if (!list.length) return false;
  var low = list[0].hits;
  var near = list.filter(function (s) { return s.hits <= low + 1000; });
  var t = creep.pos.findClosestByPath(near) || list[0];
  creep.say('🛡 raise');
  if (creep.repair(t) === ERR_NOT_IN_RANGE) smartMove(creep, t);
  return true;
}

// Build or repair (same rule as the trainer, src/sim/world.ts REPAIR_FIRST): a road or container below 25%
// would be lost to decay, so it's repaired BEFORE building; the worst one first.
var REPAIR_FIRST = 0.25;
function urgentRepairs(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_CONTAINER) &&
      s.hits < s.hitsMax * REPAIR_FIRST;
  } });
}

function doUrgentRepair(creep) {
  var list = urgentRepairs(creep.room);
  if (!list.length) return false;
  list.sort(function (a, b) { return a.hits / a.hitsMax - b.hits / b.hitsMax; });
  var t = list[0];
  creep.say('🔧 urgent');
  if (creep.repair(t) === ERR_NOT_IN_RANGE) smartMove(creep, t);
  return true;
}

function repairNeeded(room) {
  return room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.hits && s.hits < s.hitsMax * 0.8 && !isDefense(s);     // ramparts/walls: the defense plan's job
  } }).length > 0;
}

function doUpgrade(creep) {
  var c = creep.room.controller;
  if (!c) return;
  if (creep.upgradeController(c) === ERR_NOT_IN_RANGE) smartMove(creep, c);
}

// Refuel: grab energy from whatever is genuinely closer — a usable source,
// or a container/storage holding energy. A blocked/empty source loses to a
// nearby buffer automatically (FIND_SOURCES_ACTIVE skips empty ones).
// STORED (learned choice, 2026-12-11): withdraw from the nearest container/storage holding energy; nothing stored
// anywhere -> mine instead. Mirrors src/sim/macros.ts "stored".
function doStored(creep) {
  var buf = creep.pos.findClosestByPath(FIND_STRUCTURES, { filter: function (s) {
    return BUFFER_TYPES.indexOf(s.structureType) !== -1 &&
      s.store && s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  } });
  if (!buf) { doHarvest(creep); return; }
  delete creep.memory.srcId;   // not holding a harvest slot
  if (creep.withdraw(buf, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, buf);
}

function doRefuel(creep) {
  var src = pickSource(creep);
  var buf = creep.pos.findClosestByPath(FIND_STRUCTURES, { filter: function (s) {
    return BUFFER_TYPES.indexOf(s.structureType) !== -1 &&
      s.store && s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  } });
  var useBuf = buf && (!src || creep.pos.getRangeTo(buf) < creep.pos.getRangeTo(src));
  var target = useBuf ? buf : src;
  if (!target) {
    // Nothing to take anywhere (sources drained, buffers empty): park next
    // to the nearest source so we're first in line when it regenerates,
    // instead of standing uselessly wherever we happen to be.
    var wait = creep.pos.findClosestByPath(FIND_SOURCES);
    if (wait && !creep.pos.isNearTo(wait)) smartMove(creep, wait);
    return;
  }
  if (useBuf) {
    delete creep.memory.srcId; // not holding a harvest slot
    if (creep.withdraw(target, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, target);
  } else {
    creep.memory.srcId = target.id; // refuel-harvesting occupies a slot too
    if (creep.harvest(target) === ERR_NOT_IN_RANGE) smartMove(creep, target);
  }
}

// --- transporter macros ---
// Coverage: a transporter CLAIMS its current target (memory.haulTarget);
// colleagues pick among unclaimed targets first, so the crew spreads across
// containers and sinks instead of convoying to the same one.
function unclaimedFirst(creep, targets) {
  var claimed = {};
  for (var n in Game.creeps) {
    var c = Game.creeps[n];
    if (c.name !== creep.name && c.memory.role === 'transporter' && c.memory.haulTarget) {
      claimed[c.memory.haulTarget] = true;
    }
  }
  var free = targets.filter(function (t) { return !claimed[t.id]; });
  return free.length > 0 ? free : targets;
}

function fillFraction(s) {
  var cap = s.store.getCapacity(RESOURCE_ENERGY) || 1;
  return s.store.getUsedCapacity(RESOURCE_ENERGY) / cap;
}

function doLoadup(creep) {
  // Dropped energy first: it decays, so scooping it beats any buffer.
  var pile = creep.pos.findClosestByPath(FIND_DROPPED_RESOURCES, { filter: function (r) {
    return r.resourceType === RESOURCE_ENERGY && r.amount >= 10;
  } });
  if (pile) {
    delete creep.memory.loadedFrom; // ground energy can be banked anywhere
    creep.memory.haulTarget = pile.id;
    if (creep.pickup(pile) === ERR_NOT_IN_RANGE) smartMove(creep, pile);
    return;
  }
  // Then tombstones (a dead creep's cargo) and ruins: both vanish with their
  // energy. Same order as the trainer (src/sim/macros.ts loadup).
  var salvage = creep.pos.findClosestByPath(FIND_TOMBSTONES, { filter: function (t) {
    return t.store.getUsedCapacity(RESOURCE_ENERGY) >= 10;
  } }) || creep.pos.findClosestByPath(FIND_RUINS, { filter: function (r) {
    return r.store.getUsedCapacity(RESOURCE_ENERGY) >= 10;
  } });
  if (salvage) {
    delete creep.memory.loadedFrom; // salvaged energy can be banked anywhere
    creep.memory.haulTarget = salvage.id;
    if (creep.withdraw(salvage, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, salvage);
    return;
  }
  var stocked = bufferList(creep.room).filter(function (s) {
    return s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  });
  if (stocked.length === 0) return;
  // Coverage-aware claiming: a buffer stays a valid pickup while its
  // surplus above the role target exceeds the free capacity of the
  // transporters already claiming it — several may converge on a stuffed
  // source dump (one hauler per dump couldn't keep pace with mining).
  var uncovered = stocked.filter(function (s) {
    var surplus = s.store.getUsedCapacity(RESOURCE_ENERGY) -
      roleTarget(s) * (s.store.getCapacity(RESOURCE_ENERGY) || 1);
    var claimedCap = 0;
    for (var n in Game.creeps) {
      var c = Game.creeps[n];
      if (c.name !== creep.name && c.memory.role === 'transporter' &&
          c.memory.haulTarget === s.id) {
        claimedCap += c.store.getFreeCapacity(RESOURCE_ENERGY);
      }
    }
    return surplus > claimedCap;
  });
  var bufs = uncovered.length > 0 ? uncovered : unclaimedFirst(creep, stocked);
  bufs.sort(function (a, b) { return fillTargetDelta(b) - fillTargetDelta(a); }); // most above target first
  var t = bufs[0];
  // Pointless-load guard: only pull from a buffer if the load has somewhere
  // better to go — a primary sink with room, or a meaningfully emptier
  // buffer (else it's the withdraw/re-deposit carousel).
  var srcFrac = fillFraction(t);
  var worthIt = primarySinkFree(creep.room) ||
    bufferList(creep.room).some(function (b) {
      return b.id !== t.id &&
        b.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
        fillFraction(b) + 0.15 < srcFrac;
    });
  if (!worthIt) return;
  creep.memory.haulTarget = t.id;
  if (creep.withdraw(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
  else creep.memory.loadedFrom = t.id;
}

function doFill(creep) {
  var t = null;
  // At most TWO haulers converge on the primaries; the rest serve the
  // relay/balance (mirror of the sim's division of labor).
  var primaryClaimants = 0;
  for (var pn in Game.creeps) {
    var pc = Game.creeps[pn];
    if (pc.name === creep.name || pc.memory.role !== 'transporter') continue;
    var pt = pc.memory.haulTarget ? Game.getObjectById(pc.memory.haulTarget) : null;
    if (pt && pt.structureType && PRIMARY_SINKS.indexOf(pt.structureType) !== -1) primaryClaimants++;
  }
  for (var i = 0; primaryClaimants < 2 && i < PRIMARY_SINKS.length && !t; i++) {
    var type = PRIMARY_SINKS[i];
    var candidates = unclaimedFirst(creep, creep.room.find(FIND_STRUCTURES, { filter: function (s) {
      return s.structureType === type && s.store &&
        s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    } }));
    if (candidates.length > 0) t = creep.pos.findClosestByPath(candidates) || candidates[0];
  }
  // URGENCY RELAY TIER: a demand-side container below 25% starves its
  // upgraders — stock it right after the primaries.
  if (!t) {
    var dry = unclaimedFirst(creep, bufferList(creep.room).filter(function (s) {
      return roleTarget(s) > 0.5 && fillFraction(s) < 0.25 &&
        s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    }));
    if (dry.length > 0) t = creep.pos.findClosestByPath(dry) || dry[0];
  }
  if (!t) return;
  creep.memory.haulTarget = t.id;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doBalance(creep) {
  var bufs = unclaimedFirst(creep, bufferList(creep.room).filter(function (s) {
    // never back into the buffer this load came from (the carousel)
    return s.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
      s.id !== creep.memory.loadedFrom;
  }));
  if (bufs.length === 0 && creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
    // Nothing else has room: RETURN the load rather than hoard it — idle
    // creeps holding energy lock it away from the colony.
    bufs = bufferList(creep.room).filter(function (s) {
      return s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    });
  }
  if (bufs.length === 0) return;
  bufs.sort(function (a, b) { return fillTargetDelta(a) - fillTargetDelta(b); }); // most below target first
  var t = bufs[0];
  creep.memory.haulTarget = t.id;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

// LEARNED FLEEING (2026-12-10; mirrors src/sim/macros.ts): every role's action list ends in 'flee', choosable
// only while an attacker is within DANGER_RANGE (the danger bit of the state). The trained table decides WHEN to
// run; this is only HOW: step away from every attacker (PathFinder flee), preferring to end on one of our
// ramparts (an invader can't hit a creep standing on one), else toward the tower, else the spawn.
var DANGER_RANGE = 5;
function attackersNear(creep, range) {
  return creep.pos.findInRange(FIND_HOSTILE_CREEPS, range, { filter: function (h) {
    return h.getActiveBodyparts(ATTACK) > 0 || h.getActiveBodyparts(RANGED_ATTACK) > 0;
  } });
}
function inDanger(creep) { return attackersNear(creep, DANGER_RANGE).length > 0; }

function doFlee(creep) {
  var foes = attackersNear(creep, DANGER_RANGE + 3);
  if (!foes.length) return;
  // already on our rampart and nothing can walk onto us: stay put
  var onRampart = creep.pos.lookFor(LOOK_STRUCTURES).some(function (s) { return s.structureType === STRUCTURE_RAMPART && s.my; });
  if (onRampart) return;
  var rampart = creep.pos.findClosestByRange(FIND_MY_STRUCTURES, { filter: function (s) {
    if (s.structureType !== STRUCTURE_RAMPART) return false;
    if (s.pos.lookFor(LOOK_CREEPS).length) return false;
    for (var i = 0; i < foes.length; i++) if (foes[i].pos.getRangeTo(s) <= creep.pos.getRangeTo(s)) return false;
    return true;
  } });
  if (rampart && creep.pos.getRangeTo(rampart) <= 4) { creep.moveTo(rampart, { reusePath: 0, range: 0 }); return; }
  var ret = PathFinder.search(creep.pos, foes.map(function (f) { return { pos: f.pos, range: 8 }; }),
    { flee: true, maxRooms: 1, roomCallback: function (name) { return name === creep.room.name ? undefined : false; } });
  if (ret.path.length) { creep.move(creep.pos.getDirectionTo(ret.path[0])); return; }
  var home = creep.room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } })[0] ||
             creep.room.find(FIND_MY_SPAWNS)[0];
  if (home) creep.moveTo(home, { reusePath: 0 });
}

var MACROS = {
  flee: doFlee,
  harvest: doHarvest,
  deliver: doDeliver,
  withdraw: doWithdraw,
  refuel: doRefuel,
  stored: doStored,
  hbuild: doHarvesterBuild,
  feed: doFeed,
  bank: doBank,
  build: doBuild,
  repair: doRepair,
  upgrade: doUpgrade,
  loadup: doLoadup,
  fill: doFill,
  balance: doBalance
};

// Same 24-state encoding the trainer uses: danger x carry bucket x role-specific
// context bit x at-controller.
function stateOf(creep, contextBit, bit3Fn) {
  var cap = creep.store.getCapacity(RESOURCE_ENERGY);
  var used = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  // "full" for a creep with WORK = the next harvest swing no longer fits (mirrors src/rl/env.ts carryBucket)
  var work = creep.getActiveBodyparts(WORK);
  var swing = work > 0 ? work * HARVEST_POWER : 1;
  var carry = used === 0 ? 0 : cap - used < swing ? 2 : 1;
  var bit3 = bit3Fn
    ? (bit3Fn(creep.room) ? 1 : 0)
    : (creep.room.controller && creep.pos.inRangeTo(creep.room.controller, 3) ? 1 : 0);
  var danger = inDanger(creep) ? 1 : 0;   // states 24..47: the same situations under threat
  var haulers = transporterAlive() ? 1 : 0;   // 12..23 (and 36..47): a transporter is alive (mirrors rl/env.ts)
  // a TRANSPORTER sees "spawn + extensions at least half full" in that bit instead (mirrors rl/env.ts SPAWN_LOW_FRAC)
  if (creep.memory.role === 'transporter') {
    var cap2 = creep.room.energyCapacityAvailable;
    haulers = cap2 > 0 && creep.room.energyAvailable < 0.5 * cap2 ? 0 : 1;
  }
  return danger * 24 + haulers * 12 + (carry * 2 + contextBit) * 2 + bit3;
}

// Action validity: an empty creep cannot SPEND energy, a full one cannot
// GATHER more. Masking these at decision time kills the no-op statue trap
// (e.g. "upgrade" with an empty store returns ERR_NOT_ENOUGH_RESOURCES
// before the range check, so the creep neither works nor moves — forever).
var ACTION_KIND = {
  upgrade: 'spend', build: 'spend', hbuild: 'spend', feed: 'spend', bank: 'spend', deliver: 'spend', fill: 'spend', balance: 'spend',
  harvest: 'gain', withdraw: 'gain', refuel: 'gain', loadup: 'gain', stored: 'gain'
};

function validAction(creep, name) {
  if (name === 'flee') return inDanger(creep);
  var kind = ACTION_KIND[name];
  if (kind === 'spend') return creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  if (kind === 'gain') return creep.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  return true;
}

function bestValid(creep, table, actions, s) {
  var b = -1;
  for (var a = 0; a < actions.length; a++) {
    if (!validAction(creep, actions[a])) continue;
    if (b === -1 || table[s * actions.length + a] > table[s * actions.length + b]) b = a;
  }
  return b === -1 ? 0 : b;
}

// The policy runner: greedy action from the role's Q-table, with option
// persistence (re-decide only when the abstract state changes — the same
// semi-MDP commitment that fixed dithering in the trainer). Also re-decides
// periodically (the bot's version of the trainer's option tick cap): this
// bounds any staleness — bad caches, tables hot-swapped by a mid-training
// deploy, vocabulary changes.
function runWithPolicy(creep, table, actions, contextFn, bit3Fn) {
  if (creep.spawning) return;
  var m = creep.memory;
  var s = stateOf(creep, contextFn(creep.room) ? 1 : 0, bit3Fn);
  var expired = Game.time - (m.qt || 0) >= 20;
  if (m.qs !== s || m.act === undefined || m.nact !== actions.length ||
      expired || !validAction(creep, actions[m.act])) {
    m.qs = s;
    m.qt = Game.time;
    m.nact = actions.length;
    m.act = bestValid(creep, table, actions, s);
  }
  var action = actions[m.act];
  // Only gatherers hold a harvest slot; release it while doing other work
  // so the source's spots stay honest.
  if (action !== 'harvest' && action !== 'refuel') delete m.srcId;
  var macro = MACROS[action];
  if (macro) macro(creep);
}

// Yielding: a creep that has been standing still steps out of the way when
// an adjacent creep is visibly stuck (its smartMove counter is rising).
// This is what breaks single-file jams: the blockers drift aside, the
// movers flow through, and everyone re-converges on their targets after.
// A creep that did WORK this tick (harvest, upgrade, build, repair, transfer, withdraw returned OK) holds its tile:
// miners on the top source's road-side spots kept getting shoved off by stuck haulers (Dennis, 2026-12-11). Same
// rule as the trainer (src/sim/world.ts yielding). Creep objects are rebuilt every tick, so the flag is per tick.
if (!Creep.prototype._workFlagWrapped) {
  ['harvest', 'upgradeController', 'build', 'repair', 'transfer', 'withdraw'].forEach(function (fn) {
    var orig = Creep.prototype[fn];
    Creep.prototype[fn] = function () {
      var r = orig.apply(this, arguments);
      if (r === OK) this._working = true;
      return r;
    };
  });
  Creep.prototype._workFlagWrapped = true;
}

function yieldToNeighbors(creep) {
  if (creep.spawning || creep.fatigue > 0 || creep._working) return;
  var m = creep.memory;
  var moved = m._ypx !== creep.pos.x || m._ypy !== creep.pos.y;
  m._ypx = creep.pos.x;
  m._ypy = creep.pos.y;
  if (moved) { m._still = 0; return; }
  m._still = (m._still || 0) + 1;
  if (m._still < 2) return;

  var jammed = creep.pos.findInRange(FIND_MY_CREEPS, 1).some(function (n) {
    return n.id !== creep.id && n.memory && (n.memory._stuck || 0) >= 2;
  });
  if (!jammed) return;

  var terrain = creep.room.getTerrain();
  var dirs = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
  for (var i = 0; i < dirs.length; i++) {
    var x = creep.pos.x + dirs[i][0];
    var y = creep.pos.y + dirs[i][1];
    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
    if (creep.room.lookForAt(LOOK_CREEPS, x, y).length > 0) continue;
    var blockedByStructure = creep.room.lookForAt(LOOK_STRUCTURES, x, y).some(function (s) {
      return s.structureType !== STRUCTURE_ROAD &&
        s.structureType !== STRUCTURE_CONTAINER &&
        s.structureType !== STRUCTURE_RAMPART;
    });
    if (blockedByStructure) continue;
    creep.move(creep.pos.getDirectionTo(x, y));
    return;
  }
}

// Parking (Dennis, 2026-07-12): idle creeps should stand OUT OF THE WAY.
// A creep is "in the way" when it occupies a work tile — anything adjacent
// to a source, a store-bearing structure, or the controller. Work-idle
// creeps (tracked by the governor's _qi counter: no movement, no store
// change) drift to a quiet neighboring tile and wait there.
var HOTSPOT_TYPES = [STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER, STRUCTURE_CONTAINER, STRUCTURE_STORAGE];

function posInTheWay(pos, room) {
  if (pos.findInRange(FIND_SOURCES, 1).length > 0) return true;
  if (room.controller && pos.getRangeTo(room.controller) <= 1) return true;
  return pos.findInRange(FIND_STRUCTURES, 1, { filter: function (s) {
    return HOTSPOT_TYPES.indexOf(s.structureType) !== -1;
  } }).length > 0;
}

function parkIdle(creep) {
  if ((creep.memory._qi || 0) < 5) return;                 // not loitering yet
  var act = creep.memory.act;
  if (act === 'harvest' || act === 'refuel' || act === 'loadup') return; // deliberate wait
  // Transporters STAGE near the most over-target buffer (usually a source
  // dump about to burst) instead of parking anywhere — instant response
  // beats a cross-room sprint, and harvesters stop finding their dump full.
  if (creep.memory.role === 'transporter') {
    var stage = null, bestOver = 0.05;
    var bufs = bufferList(creep.room);
    for (var i = 0; i < bufs.length; i++) {
      var over = fillTargetDelta(bufs[i]);
      if (over > bestOver) { bestOver = over; stage = bufs[i]; }
    }
    if (stage && creep.pos.getRangeTo(stage) > 3) {
      smartMove(creep, stage);
      return;
    }
  }
  if (!posInTheWay(creep.pos, creep.room)) return;         // already harmless
  var t = creep.room.getTerrain();
  var fallback = null;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      var x = creep.pos.x + dx, y = creep.pos.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (t.get(x, y) === TERRAIN_MASK_WALL) continue;
      var pos = new RoomPosition(x, y, creep.room.name);
      if (pos.lookFor(LOOK_CREEPS).length > 0) continue;
      var blocked = pos.lookFor(LOOK_STRUCTURES).some(function (s) {
        return s.structureType !== STRUCTURE_ROAD && s.structureType !== STRUCTURE_CONTAINER &&
          s.structureType !== STRUCTURE_RAMPART;
      });
      if (blocked) continue;
      if (!posInTheWay(pos, creep.room)) {
        creep.move(creep.pos.getDirectionTo(pos));
        return;
      }
      if (!fallback) fallback = pos;
    }
  }
  if (fallback) creep.move(creep.pos.getDirectionTo(fallback));
}

// In-game route visual (Dennis, 2026-07-12): draw the EXACT cached path a
// creep is about to walk (moveTo keeps it in memory._move) as a dashed
// teal polyline in the real Screeps client, with a ring on the destination.
// Visuals last one tick, so this is called every tick while traveling.
function drawTravelPath(creep) {
  var mv = creep.memory._move;
  if (!mv || !mv.path) return;
  var path;
  try {
    path = Room.deserializePath(mv.path);
  } catch (e) {
    return;
  }
  if (!path || !path.length) return;
  var pts = [[creep.pos.x, creep.pos.y]];
  for (var i = 0; i < path.length; i++) pts.push([path[i].x, path[i].y]);
  creep.room.visual.poly(pts, {
    stroke: '#1abc9c', strokeWidth: 0.12, opacity: 0.5, lineStyle: 'dashed'
  });
  var last = path[path.length - 1];
  creep.room.visual.circle(last.x, last.y, {
    radius: 0.35, stroke: '#1abc9c', fill: 'transparent', opacity: 0.6
  });
}

module.exports = {
  runWithPolicy: runWithPolicy,
  staticMine: staticMine,
  inDanger: inDanger,
  returnHome: returnHome,
  drawTravelPath: drawTravelPath,
  parkIdle: parkIdle,
  sinkFree: sinkFree,
  storedAvail: storedAvail,
  stateOf: stateOf,
  siteExists: siteExists,
  repairNeeded: repairNeeded,
  DEFENSE: DEFENSE,
  defenseCap: capOf,
  reserveFrac: reserveFrac,
  slowInterval: slowInterval,
  isDefense: isDefense,
  defenseTargets: defenseTargets,
  doDefenseRepair: doDefenseRepair,
  urgentRepairs: urgentRepairs,
  doUrgentRepair: doUrgentRepair,
  primarySinkFree: primarySinkFree,
  buffersHaveEnergy: buffersHaveEnergy,
  haulableEnergy: haulableEnergy,
  buffersUnbalanced: buffersUnbalanced,
  yieldToNeighbors: yieldToNeighbors,
  macros: MACROS
};
