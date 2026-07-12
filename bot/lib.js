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

function buffersHaveEnergy(room) {
  return bufferList(room).some(function (s) {
    return s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  });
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
function smartMove(creep, target) {
  var m = creep.memory;
  if (creep.fatigue === 0) {
    var stuck = (m._px === creep.pos.x && m._py === creep.pos.y) ? (m._stuck || 0) + 1 : 0;
    m._stuck = stuck;
  }
  m._px = creep.pos.x;
  m._py = creep.pos.y;

  var opts = { reusePath: 10 };
  if ((m._stuck || 0) >= 3) {
    opts = { reusePath: 0, ignoreCreeps: false }; // fresh path, around creeps
  }
  if ((m._stuck || 0) >= 6) {
    delete m.srcId;        // drop the committed source
    m.qs = undefined;      // force a fresh policy decision next tick
    m._stuck = 0;
  }
  creep.moveTo(target, opts);
}

// --- macros ---
function doHarvest(creep) {
  var src = creep.memory.srcId ? Game.getObjectById(creep.memory.srcId) : null;
  // Commitment with hysteresis: keep the target while it has energy.
  if (!src || src.energy === 0) {
    src = creep.pos.findClosestByPath(FIND_SOURCES_ACTIVE);
    creep.memory.srcId = src ? src.id : null;
  }
  if (!src) return;
  if (creep.harvest(src) === ERR_NOT_IN_RANGE) smartMove(creep, src);
}

function doDeliver(creep) {
  var t = findByOrder(creep, DELIVER_ORDER, true);
  if (!t) return;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doWithdraw(creep) {
  var t = findByOrder(creep, WITHDRAW_ORDER, false);
  if (!t) return;
  if (creep.withdraw(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doBuild(creep) {
  var site = creep.pos.findClosestByPath(FIND_CONSTRUCTION_SITES);
  if (!site) return;
  if (creep.build(site) === ERR_NOT_IN_RANGE) smartMove(creep, site);
}

function doUpgrade(creep) {
  var c = creep.room.controller;
  if (!c) return;
  if (creep.upgradeController(c) === ERR_NOT_IN_RANGE) smartMove(creep, c);
}

// Refuel: grab energy from whatever is genuinely closer — a usable source,
// or a container/storage holding energy. A blocked/empty source loses to a
// nearby buffer automatically (FIND_SOURCES_ACTIVE skips empty ones).
function doRefuel(creep) {
  var src = creep.pos.findClosestByPath(FIND_SOURCES_ACTIVE);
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
  var r = useBuf ? creep.withdraw(target, RESOURCE_ENERGY) : creep.harvest(target);
  if (r === ERR_NOT_IN_RANGE) smartMove(creep, target);
}

// --- transporter macros ---
function fillFraction(s) {
  var cap = s.store.getCapacity(RESOURCE_ENERGY) || 1;
  return s.store.getUsedCapacity(RESOURCE_ENERGY) / cap;
}

function doLoadup(creep) {
  var bufs = bufferList(creep.room).filter(function (s) {
    return s.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  });
  if (bufs.length === 0) return;
  bufs.sort(function (a, b) { return fillFraction(b) - fillFraction(a); }); // fullest first
  var t = bufs[0];
  if (creep.withdraw(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doFill(creep) {
  var t = findByOrder(creep, PRIMARY_SINKS, true);
  if (!t) return;
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

function doBalance(creep) {
  var bufs = bufferList(creep.room).filter(function (s) {
    return s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  });
  if (bufs.length === 0) return;
  bufs.sort(function (a, b) { return fillFraction(a) - fillFraction(b); }); // emptiest first
  var t = bufs[0];
  if (creep.transfer(t, RESOURCE_ENERGY) === ERR_NOT_IN_RANGE) smartMove(creep, t);
}

var MACROS = {
  harvest: doHarvest,
  deliver: doDeliver,
  withdraw: doWithdraw,
  refuel: doRefuel,
  build: doBuild,
  upgrade: doUpgrade,
  loadup: doLoadup,
  fill: doFill,
  balance: doBalance
};

// Same 12-state encoding the trainer uses: carry bucket x role-specific
// context bit x at-controller.
function stateOf(creep, contextBit, bit3Fn) {
  var cap = creep.store.getCapacity(RESOURCE_ENERGY);
  var used = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  var carry = used === 0 ? 0 : used < cap ? 1 : 2;
  var bit3 = bit3Fn
    ? (bit3Fn(creep.room) ? 1 : 0)
    : (creep.room.controller && creep.pos.inRangeTo(creep.room.controller, 3) ? 1 : 0);
  return (carry * 2 + contextBit) * 2 + bit3;
}

// Action validity: an empty creep cannot SPEND energy, a full one cannot
// GATHER more. Masking these at decision time kills the no-op statue trap
// (e.g. "upgrade" with an empty store returns ERR_NOT_ENOUGH_RESOURCES
// before the range check, so the creep neither works nor moves — forever).
var ACTION_KIND = {
  upgrade: 'spend', build: 'spend', deliver: 'spend', fill: 'spend', balance: 'spend',
  harvest: 'gain', withdraw: 'gain', refuel: 'gain', loadup: 'gain'
};

function validAction(creep, name) {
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
  var macro = MACROS[actions[m.act]];
  if (macro) macro(creep);
}

// Yielding: a creep that has been standing still steps out of the way when
// an adjacent creep is visibly stuck (its smartMove counter is rising).
// This is what breaks single-file jams: the blockers drift aside, the
// movers flow through, and everyone re-converges on their targets after.
function yieldToNeighbors(creep) {
  if (creep.spawning || creep.fatigue > 0) return;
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

module.exports = {
  runWithPolicy: runWithPolicy,
  sinkFree: sinkFree,
  storedAvail: storedAvail,
  siteExists: siteExists,
  primarySinkFree: primarySinkFree,
  buffersHaveEnergy: buffersHaveEnergy,
  yieldToNeighbors: yieldToNeighbors,
  macros: MACROS
};
