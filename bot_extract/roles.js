// The four scripted creep classes of the extraction module, ported from
// src/rl/extract.ts (minerIntent / haulerIntent / upgraderIntent /
// builderIntent). Role names keep the colony bot's vocabulary so creeps
// already alive in the room carry straight over:
//   harvester = miner, transporter = hauler, upgrader, builder.
var MIN_PILE = 10;
var SITE_PRIORITY = { container: 0, road: 1, extension: 2 };

// ------------------------------------------------------------ movement
function smartMove(creep, target) {
  var m = creep.memory;
  if (creep.fatigue === 0) {
    m._stuck = (m._px === creep.pos.x && m._py === creep.pos.y) ? (m._stuck || 0) + 1 : 0;
  }
  m._px = creep.pos.x;
  m._py = creep.pos.y;
  var opts = { reusePath: 10, plainCost: 2, swampCost: 10 };
  if ((m._stuck || 0) >= 3) opts = { reusePath: 0, ignoreCreeps: false, plainCost: 2, swampCost: 10 };
  if ((m._stuck || 0) >= 6) { delete m.spot; m._stuck = 0; }
  return creep.moveTo(target, opts);
}

// A creep that has stood still steps aside when a neighbour is jammed.
function yieldToNeighbors(creep) {
  if (creep.spawning || creep.fatigue > 0) return;
  var m = creep.memory;
  var moved = m._ypx !== creep.pos.x || m._ypy !== creep.pos.y;
  m._ypx = creep.pos.x;
  m._ypy = creep.pos.y;
  if (moved) { m._still = 0; return; }
  m._still = (m._still || 0) + 1;
  if (m._still < 2) return;
  if (m.parked) return;   // a miner on its container tile holds its ground
  var jammed = creep.pos.findInRange(FIND_MY_CREEPS, 1).some(function (n) {
    return n.id !== creep.id && n.memory && (n.memory._stuck || 0) >= 2;
  });
  if (!jammed) return;
  var terrain = creep.room.getTerrain();
  var dirs = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
  for (var i = 0; i < dirs.length; i++) {
    var x = creep.pos.x + dirs[i][0], y = creep.pos.y + dirs[i][1];
    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
    if (creep.room.lookForAt(LOOK_CREEPS, x, y).length > 0) continue;
    var blocked = creep.room.lookForAt(LOOK_STRUCTURES, x, y).some(function (s) {
      return s.structureType !== STRUCTURE_ROAD && s.structureType !== STRUCTURE_CONTAINER &&
        s.structureType !== STRUCTURE_RAMPART;
    });
    if (blocked) continue;
    creep.move(creep.pos.getDirectionTo(x, y));
    return;
  }
}

// ------------------------------------------------------------- helpers
// Edge-triggered load/dump flag: flips to dump only when full, to load
// only when empty (the one bit of state every fill cycle needs).
function mode(creep) {
  var m = creep.memory;
  if (!m.mode) m.mode = 'load';
  if (m.mode === 'load' && creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) m.mode = 'dump';
  if (m.mode === 'dump' && creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0) m.mode = 'load';
  return m.mode;
}

function partCount(creep, type) {
  var n = 0;
  for (var i = 0; i < creep.body.length; i++) if (creep.body[i].type === type) n++;
  return n;
}

function cheb(a, b) { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }

function harvestSpots(src) {
  var t = src.room.getTerrain(), n = 0;
  for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    if (t.get(src.pos.x + dx, src.pos.y + dy) !== TERRAIN_MASK_WALL) n++;
  }
  return n;
}

function containerAt(src) {
  var c = src.pos.findInRange(FIND_STRUCTURES, 1, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER;
  } });
  return c.length ? c[0] : null;
}

// Nearest spawn/extension with room for energy (spawn wins ties).
function deliveryTarget(creep) {
  var best = null, bestD = Infinity;
  var sinks = creep.room.find(FIND_MY_STRUCTURES, { filter: function (s) {
    return (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_EXTENSION) &&
      s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  } });
  for (var i = 0; i < sinks.length; i++) {
    var d = cheb(creep.pos, sinks[i].pos) + (sinks[i].structureType === STRUCTURE_SPAWN ? 0 : 0.5);
    if (d < bestD) { bestD = d; best = sinks[i]; }
  }
  return best;
}

// Best pile or container to load from: amount / (1 + distance).
function pickupTarget(creep) {
  var best = null, bestScore = 0;
  var piles = creep.room.find(FIND_DROPPED_RESOURCES, { filter: function (r) {
    return r.resourceType === RESOURCE_ENERGY && r.amount >= MIN_PILE;
  } });
  for (var i = 0; i < piles.length; i++) {
    var sc = piles[i].amount / (1 + cheb(creep.pos, piles[i].pos));
    if (sc > bestScore) { bestScore = sc; best = { kind: 'pile', t: piles[i], amount: piles[i].amount }; }
  }
  var conts = creep.room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER && s.store.getUsedCapacity(RESOURCE_ENERGY) >= MIN_PILE;
  } });
  // ruins and tombstones hold energy too (ex-novice rooms: a decayed base's
  // storage/towers/extensions) and withdraw works on them like a container
  var hasE = function (o) { return o.store && o.store.getUsedCapacity(RESOURCE_ENERGY) >= MIN_PILE; };
  conts = conts.concat(creep.room.find(FIND_RUINS, { filter: hasE }), creep.room.find(FIND_TOMBSTONES, { filter: hasE }));
  for (var k = 0; k < conts.length; k++) {
    var e = conts[k].store.getUsedCapacity(RESOURCE_ENERGY);
    var sc2 = e / (1 + cheb(creep.pos, conts[k].pos));
    if (sc2 > bestScore) { bestScore = sc2; best = { kind: 'container', t: conts[k], amount: e }; }
  }
  return best;
}

function take(creep, p) {
  if (cheb(creep.pos, p.t.pos) <= 1) {
    return p.kind === 'pile' ? creep.pickup(p.t) : creep.withdraw(p.t, RESOURCE_ENERGY);
  }
  return smartMove(creep, p.t);
}

function spawnOf(room) {
  var sp = room.find(FIND_MY_SPAWNS);
  return sp.length ? sp[0] : null;
}

// Load from piles/containers first; tap the spawn only when it is nearly
// full (upgraders and builders share this).
function loadIntent(creep, fallback) {
  var p = pickupTarget(creep);
  var sp = spawnOf(creep.room);
  var spawnE = sp ? sp.store.getUsedCapacity(RESOURCE_ENERGY) : 0;
  if (p && (p.amount >= 50 || spawnE < 250)) return take(creep, p);
  if (sp && spawnE >= 250) {
    if (cheb(creep.pos, sp.pos) <= 1) return creep.withdraw(sp, RESOURCE_ENERGY);
    return smartMove(creep, sp);
  }
  if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) { creep.memory.mode = 'dump'; return fallback(creep); }
  return OK;
}

// --------------------------------------------------------------- miner
function pickSource(creep) {
  var sources = creep.room.find(FIND_SOURCES);
  var best = null, bestKey = Infinity;
  for (var i = 0; i < sources.length; i++) {
    var s = sources[i], spots = harvestSpots(s);
    if (spots === 0) continue;
    var assigned = 0;
    for (var n in Game.creeps) {
      var o = Game.creeps[n];
      if (o.id !== creep.id && o.memory.role === 'harvester' && o.memory.srcId === s.id) assigned++;
    }
    if (assigned >= spots) continue;
    var key = (assigned / spots) * 1000 + cheb(creep.pos, s.pos);
    if (key < bestKey) { bestKey = key; best = s; }
  }
  return best;
}

function runMiner(creep) {
  var m = creep.memory;
  var src = m.srcId ? Game.getObjectById(m.srcId) : null;
  if (!src) {
    src = pickSource(creep);
    if (!src) return;
    m.srcId = src.id;
    delete m.spot;
  }
  var cont = containerAt(src);
  m.parked = false;
  // Until a container stands by the source, a miner with CARRY walks its
  // load home instead of dumping it to decay on the ground.
  if (!cont && creep.store.getCapacity(RESOURCE_ENERGY) > 0 && mode(creep) === 'dump') {
    var sink = deliveryTarget(creep);
    if (sink) {
      if (cheb(creep.pos, sink.pos) <= 1) { creep.transfer(sink, RESOURCE_ENERGY); return; }
      smartMove(creep, sink);
      return;
    }
    // nowhere to put it: keep mining (it drops, haulers pick it up)
  }
  if (cont) {
    var onIt = creep.pos.isEqualTo(cont.pos);
    if (onIt) { m.parked = true; creep.harvest(src); return; }
    var taken = cont.pos.lookFor(LOOK_CREEPS).length > 0;
    if (!taken) { smartMove(creep, cont.pos); return; }
  }
  if (cheb(creep.pos, src.pos) <= 1) {
    if (src.energy > 0) creep.harvest(src);
    return;
  }
  // head for a free adjacent tile (remembered, re-picked if someone took it)
  var spot = m.spot ? new RoomPosition(m.spot.x, m.spot.y, creep.room.name) : null;
  var free = function (pos) {
    return pos.lookFor(LOOK_CREEPS).filter(function (c) { return c.id !== creep.id; }).length === 0;
  };
  if (!spot || !free(spot)) {
    var t = creep.room.getTerrain(), cands = [];
    for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      var x = src.pos.x + dx, y = src.pos.y + dy;
      if (x < 0 || y < 0 || x > 49 || y > 49 || t.get(x, y) === TERRAIN_MASK_WALL) continue;
      var pos = new RoomPosition(x, y, creep.room.name);
      if (free(pos)) cands.push(pos);
    }
    if (cands.length === 0) { smartMove(creep, src); return; }
    spot = cands.reduce(function (b, p) { return cheb(p, creep.pos) < cheb(b, creep.pos) ? p : b; });
    m.spot = { x: spot.x, y: spot.y };
  }
  smartMove(creep, spot);
}

// -------------------------------------------------------------- hauler
function runHauler(creep) {
  if (creep.store.getCapacity(RESOURCE_ENERGY) === 0) return;
  if (mode(creep) === 'load') {
    var p = pickupTarget(creep);
    if (!p) {
      if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) { creep.memory.mode = 'dump'; runHauler(creep); }
      return;
    }
    take(creep, p);
    return;
  }
  var sink = deliveryTarget(creep);
  if (!sink) return;
  if (cheb(creep.pos, sink.pos) <= 1) creep.transfer(sink, RESOURCE_ENERGY);
  else smartMove(creep, sink);
}

// ------------------------------------------------------------ upgrader
function runUpgrader(creep) {
  if (partCount(creep, WORK) === 0 || creep.store.getCapacity(RESOURCE_ENERGY) === 0) return runHauler(creep);
  if (mode(creep) === 'load') return loadIntent(creep, runUpgrader);
  var ctrl = creep.room.controller;
  if (cheb(creep.pos, ctrl.pos) <= 3) creep.upgradeController(ctrl);
  else smartMove(creep, ctrl);
}

// ------------------------------------------------------------- builder
function runBuilder(creep) {
  var sites = creep.room.find(FIND_MY_CONSTRUCTION_SITES);
  if (sites.length === 0 || partCount(creep, WORK) === 0) return runHauler(creep);
  if (mode(creep) === 'load') return loadIntent(creep, runBuilder);
  // build order: containers first (they stop miners' harvest decaying on the
  // ground), then roads, then extensions; nearest within a class
  var site = sites.reduce(function (b, s) {
    var ps = SITE_PRIORITY[s.structureType], pb = SITE_PRIORITY[b.structureType];
    ps = ps === undefined ? 9 : ps; pb = pb === undefined ? 9 : pb;
    if (ps !== pb) return ps < pb ? s : b;
    return cheb(s.pos, creep.pos) < cheb(b.pos, creep.pos) ? s : b;
  });
  if (cheb(creep.pos, site.pos) <= 3) creep.build(site);
  else smartMove(creep, site);
}

module.exports = {
  harvester: runMiner,
  transporter: runHauler,
  upgrader: runUpgrader,
  builder: runBuilder,
  yieldToNeighbors: yieldToNeighbors
};
