// The four scripted creep classes of the extraction module, ported from
// src/rl/extract.ts (minerIntent / haulerIntent / upgraderIntent /
// builderIntent). Role names keep the colony bot's vocabulary so creeps
// already alive in the room carry straight over:
//   harvester = miner, transporter = hauler, upgrader, builder.
var params = require('params');
var MIN_PILE = 10;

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

// Nearest base sink with room for energy: spawn (wins ties), extensions, and
// a tower below its shooting RESERVE; a tower above the reserve is topped up
// only when nothing else needs energy. (Mirrors ExtractRun.deliveryTarget.)
var TOWER_RESERVE = (params.tower && params.tower.reserve) || 500;
function deliveryTarget(creep) {
  var best = null, bestD = Infinity, topUp = null, topUpD = Infinity;
  var sinks = creep.room.find(FIND_MY_STRUCTURES, { filter: function (s) {
    return (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_EXTENSION || s.structureType === STRUCTURE_TOWER) &&
      s.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  } });
  for (var i = 0; i < sinks.length; i++) {
    var d = cheb(creep.pos, sinks[i].pos) + (sinks[i].structureType === STRUCTURE_SPAWN ? 0 : 0.5);
    if (sinks[i].structureType === STRUCTURE_TOWER && sinks[i].store.getUsedCapacity(RESOURCE_ENERGY) >= TOWER_RESERVE) {
      if (d < topUpD) { topUpD = d; topUp = sinks[i]; }
      continue;
    }
    if (d < bestD) { bestD = d; best = sinks[i]; }
  }
  return best || topUp;
}

// Best pile or container to load from: amount / (1 + distance).
function pickupTarget(creep, closed) {
  var best = null, bestScore = 0;
  var piles = creep.room.find(FIND_DROPPED_RESOURCES, { filter: function (r) {
    return r.resourceType === RESOURCE_ENERGY && r.amount >= MIN_PILE;
  } });
  for (var i = 0; i < piles.length; i++) {
    var sc = piles[i].amount / (1 + cheb(creep.pos, piles[i].pos));
    if (sc > bestScore) { bestScore = sc; best = { kind: 'pile', t: piles[i], amount: piles[i].amount }; }
  }
  var conts = closed ? [] : creep.room.find(FIND_STRUCTURES, { filter: function (s) {
    return (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_LINK) && s.store.getUsedCapacity(RESOURCE_ENERGY) >= MIN_PILE;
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

// ---------------------------------------------------------------- links
// (2026-11-01, mirrors ExtractRun's link rule.) A link's CONSUMER COST is the
// travel cost from it to the nearer of spawn and controller -- cached per link
// in Memory, refreshed every 1500 ticks. The receiving link is the one nearest
// the consumers; a link only ever sends to one clearly nearer than itself.
var LINK_SEND_MARGIN = (params.link && params.link.sendMargin) || 5;
var linkCache = { time: -1, room: null, v: null };
function linkInfo(room) {
  if (linkCache.time === Game.time && linkCache.room === room.name) return linkCache.v;
  var links = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_LINK } });
  var mem = Memory.extract[room.name] || (Memory.extract[room.name] = {});
  var lc = mem.linkCost || (mem.linkCost = {});
  var sp = spawnOf(room), cost = {}, minC = Infinity, recv = null;
  for (var i = 0; i < links.length; i++) {
    var l = links[i], c = lc[l.id];
    if (!c || Game.time - c.t > 1500) {
      var v = Math.min(sp ? travelCost(l.pos, sp.pos) : Infinity, travelCost(l.pos, room.controller.pos));
      c = lc[l.id] = { v: v, t: Game.time };
    }
    cost[l.id] = c.v;
    if (c.v < minC) { minC = c.v; recv = l; }
  }
  for (var id in lc) if (cost[id] === undefined) delete lc[id];
  var v2 = { links: links, cost: cost, minC: minC, recv: links.length > 1 ? recv : null };
  linkCache = { time: Game.time, room: room.name, v: v2 };
  return v2;
}
// The link `l` would send to now (nearer the consumers, with room), or null.
function linkTargetOf(room, l) {
  var li = linkInfo(room), best = null, bestC = li.cost[l.id] - LINK_SEND_MARGIN;
  for (var i = 0; i < li.links.length; i++) {
    var t = li.links[i];
    if (t.id === l.id || t.store.getFreeCapacity(RESOURCE_ENERGY) === 0) continue;
    if (li.cost[t.id] < bestC) { bestC = li.cost[t.id]; best = t; }
  }
  return best;
}
// Fire every link that holds params.linkSend energy (main.js calls this each tick).
function runLinks(room) {
  var li = linkInfo(room);
  if (li.links.length < 2) return;
  var thresh = Math.min(params.linkSend || 400, 800);
  for (var i = 0; i < li.links.length; i++) {
    var l = li.links[i];
    if (l.cooldown > 0 || l.store.getUsedCapacity(RESOURCE_ENERGY) < Math.min(thresh, l.store.getCapacity(RESOURCE_ENERGY))) continue;
    var t = linkTargetOf(room, l);
    if (t) l.transferEnergy(t);
  }
}

// RESERVE (params.reserve): upgraders may draw on containers + links (and the
// spawn) only while those hold more than this fraction of their capacity; the
// oldest upgrader is always fed so the controller never starves.
// true when containers + links hold no more than params.reserve of their capacity
function reserveIsClosed(room) {
  var r = params.reserve || 0;
  if (r <= 0) return false;
  var e = 0, cap = 0;
  var stores = room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_LINK; } });
  for (var i = 0; i < stores.length; i++) { e += stores[i].store.getUsedCapacity(RESOURCE_ENERGY); cap += stores[i].store.getCapacity(RESOURCE_ENERGY); }
  return cap > 0 && e / cap <= r;
}
function reserveClosed(creep) {
  if (creep.memory.role !== 'upgrader' || !reserveIsClosed(creep.room)) return false;
  var first = null;
  for (var n in Game.creeps) if (Game.creeps[n].memory.role === 'upgrader' && (!first || n < first)) first = n;
  return creep.name !== first;
}

// Load from piles/containers first; tap the spawn only when it is nearly
// full (upgraders and builders share this).
function loadIntent(creep, fallback) {
  var closed = reserveClosed(creep);
  var p = pickupTarget(creep, closed);
  var sp = spawnOf(creep.room);
  var spawnE = sp && !closed ? sp.store.getUsedCapacity(RESOURCE_ENERGY) : 0;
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

// Where a mining creep puts its harvest -- NEVER on the ground (2026-11-01,
// mirrors ExtractRun.deposit): the container under a parked miner takes the
// overflow; a container beside it gets the load (transfer + harvest run in the
// same tick); with nowhere to put a harvest that no longer fits, the miner
// walks the load to the base. Returns true when it did that INSTEAD of mining.
// (The link step of the sim's rule arrives with the bot's link support.)
function minerDeposit(creep, cont, onCont) {
  var free = creep.store.getFreeCapacity(RESOURCE_ENERGY);
  if (creep.store.getCapacity(RESOURCE_ENERGY) === 0) return false;
  // a link beside it first (params.minerLink "link"), while haulers are alive
  // to empty the receiving end
  if ((params.minerLink || 'link') === 'link' && creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 &&
      creep.room.find(FIND_MY_CREEPS, { filter: function (c) { return c.memory.role === 'transporter'; } }).length > 0) {
    var link = creep.pos.findInRange(FIND_MY_STRUCTURES, 1, { filter: function (s) {
      return s.structureType === STRUCTURE_LINK && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0; } })[0];
    if (link) { creep.transfer(link, RESOURCE_ENERGY); return false; }
  }
  if (onCont && cont.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return false;
  if (cont && !onCont && cheb(creep.pos, cont.pos) <= 1 && cont.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
      creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
    creep.transfer(cont, RESOURCE_ENERGY);
    return false;
  }
  if (free >= partCount(creep, WORK) * HARVEST_POWER) return false;   // the harvest still fits
  creep.memory.mode = 'dump';
  var sink = deliveryTarget(creep);
  if (!sink) return true;   // base full too: stop mining rather than drop
  if (cheb(creep.pos, sink.pos) <= 1) creep.transfer(sink, RESOURCE_ENERGY);
  else smartMove(creep, sink);
  return true;
}

// The LEARNED miner (2026-11-01), mirroring src/rl/miner_policy.ts and
// ExtractRun.minerChoice: every MP.optionTicks a miner at its source picks
// where the harvest goes -- the link beside it, the container, home on foot,
// or wait -- from the Q-table in q_miner.js, read off relative features.
// Dropping is not forbidden here (it was priced in training). Without a
// table (or params.minerMode 'rule') minerDeposit's link-first rule plays.
var qMiner = null;
try { qMiner = require('q_miner'); } catch (e4) { qMiner = null; }
var MP = params.miner || { optionTicks: 25, fillEdges: [0.5, 0.9], numStates: 432 };
var M_TO_LINK = 0, M_TO_CONTAINER = 1, M_CARRY_HOME = 2, M_WAIT = 3;
function minerFill(frac) {
  for (var i = 0; i < MP.fillEdges.length; i++) if (frac < MP.fillEdges[i]) return i;
  return MP.fillEdges.length;
}
function encodeMinerState(f) {
  var s = f.linkAdj ? 1 : 0;
  s = s * 3 + f.linkFill;
  s = s * 2 + (f.linkSends ? 1 : 0);
  s = s * 3 + f.contFill;
  s = s * 2 + (f.storeFull ? 1 : 0);
  s = s * 3 + f.baseFill;
  s = s * 2 + (f.haulers ? 1 : 0);
  return s;
}
function validMinerOptions(ctx) {
  var v = [];
  if (ctx.link) v.push(M_TO_LINK);
  if (ctx.container) v.push(M_TO_CONTAINER);
  if (ctx.carries && ctx.hasEnergy) v.push(M_CARRY_HOME);
  v.push(M_WAIT);
  return v;
}
function minerLearnedOn() {
  return !!(qMiner && qMiner.q && qMiner.numStates === MP.numStates && params.minerMode === 'learned');
}
function noteMinerPick(a) {
  var st = Memory.extract.minerPicks || (Memory.extract.minerPicks = { link: 0, container: 0, home: 0, wait: 0 });
  var key = ['link', 'container', 'home', 'wait'][a];
  st[key] = (st[key] || 0) + 1;
}
function runLearnedMiner(creep, src, cont) {
  var m = creep.memory, room = creep.room;
  var frac = function (o) { var c = o.store.getCapacity(RESOURCE_ENERGY); return c > 0 ? o.store.getUsedCapacity(RESOURCE_ENERGY) / c : 1; };
  var link = creep.pos.findInRange(FIND_MY_STRUCTURES, 1, { filter: { structureType: STRUCTURE_LINK } })[0] || null;
  var near = cont && cheb(cont.pos, creep.pos) <= 1 ? cont : null;
  var used = creep.store.getUsedCapacity(RESOURCE_ENERGY), cap = creep.store.getCapacity(RESOURCE_ENERGY);
  var f = {
    linkAdj: !!link,
    linkFill: link ? minerFill(frac(link)) : 2,
    linkSends: link ? linkTargetOf(room, link) !== null : false,
    contFill: near ? minerFill(frac(near)) : 2,
    storeFull: used + partCount(creep, WORK) * HARVEST_POWER > cap,
    baseFill: minerFill(room.energyCapacityAvailable > 0 ? room.energyAvailable / room.energyCapacityAvailable : 1),
    haulers: room.find(FIND_MY_CREEPS, { filter: function (c) { return c.memory.role === 'transporter'; } }).length > 0
  };
  var valid = validMinerOptions({ link: !!link, container: !!near, carries: cap > 0, hasEnergy: used > 0 });
  var opt = m.mopt;
  if (opt && (valid.indexOf(opt.a) === -1 || (opt.a !== M_CARRY_HOME && Game.time - opt.t0 >= MP.optionTicks) ||
              (opt.a === M_CARRY_HOME && used === 0))) opt = null;
  if (!opt) {
    var s = encodeMinerState(f), base = s * qMiner.numActions, a = valid[0];
    for (var i = 1; i < valid.length; i++) if (qMiner.q[base + valid[i]] > qMiner.q[base + a]) a = valid[i];
    noteMinerPick(a);
    opt = m.mopt = { a: a, t0: Game.time };
  }
  m.parked = !!(near && creep.pos.isEqualTo(near.pos));
  if (opt.a === M_TO_LINK) {
    if (used > 0) creep.transfer(link, RESOURCE_ENERGY);
    if (src.energy > 0) creep.harvest(src);
  } else if (opt.a === M_TO_CONTAINER) {
    if (!m.parked && used > 0) creep.transfer(near, RESOURCE_ENERGY);
    if (src.energy > 0) creep.harvest(src);
  } else if (opt.a === M_CARRY_HOME) {
    m.mode = 'dump';   // runMiner's "away" branch walks it home from the next tick on
    m.parked = false;
    var sink = deliveryTarget(creep);
    if (sink) { if (cheb(creep.pos, sink.pos) <= 1) creep.transfer(sink, RESOURCE_ENERGY); else smartMove(creep, sink); }
  }
  // M_WAIT: stand still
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
  // Until a container stands by the source -- or whenever no hauler is alive
  // (emergency: the miners fund the next hauler) -- a miner with CARRY walks
  // its load home instead of dumping it to decay on the ground.
  var noHaulers = creep.room.find(FIND_MY_CREEPS, { filter: function (c) { return c.memory.role === 'transporter'; } }).length === 0;
  // ...or it walked off to deliver because it had nowhere to put a harvest (minerDeposit)
  var away = cont && !creep.pos.isEqualTo(cont.pos) && cheb(creep.pos, src.pos) > 1;
  if ((!cont || noHaulers || away) && creep.store.getCapacity(RESOURCE_ENERGY) > 0 && mode(creep) === 'dump') {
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
    if (onIt) { if (minerLearnedOn()) return runLearnedMiner(creep, src, cont); m.parked = true; if (!minerDeposit(creep, cont, true)) creep.harvest(src); return; }
    var taken = cont.pos.lookFor(LOOK_CREEPS).length > 0;
    if (!taken) { smartMove(creep, cont.pos); return; }
  }
  if (cheb(creep.pos, src.pos) <= 1) {
    if (minerLearnedOn()) return runLearnedMiner(creep, src, cont);
    if (src.energy > 0 && !minerDeposit(creep, cont, false)) creep.harvest(src);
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
// The scripted hauler: nearest worthwhile store -> nearest base sink. Still
// used by WORK-less upgraders/builders, and by transporters when no hauler
// table is deployed.
function runScriptedHauler(creep) {
  if (creep.store.getCapacity(RESOURCE_ENERGY) === 0) return;
  if (mode(creep) === 'load') {
    var p = pickupTarget(creep);
    if (!p) {
      if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) { creep.memory.mode = 'dump'; runScriptedHauler(creep); }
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

// The LEARNED hauler (2026-10-25), mirroring src/rl/hauler_policy.ts and
// ExtractRun.transporterIntent: one OPTION per trip -- load from the nearest
// worthwhile store, load from the fullest, wait, dump at the base, dump
// into the BUFFER (the container nearest the controller, where upgraders
// refuel without crossing the room), or dump into the TOWER (the emptiest
// one) -- chosen by the Q-table in q_hauler.js from relative features,
// which since 2026-10-26 include the tower's fill bucket and whether any
// decaying structure (container/road/rampart) is under half its hits.
// The table was trained with a per-tick reward for a full tower and sound
// structures and a penalty for a lacking tower and decay (params.hauler
// towerFillW/repairW), so feeding the tower is the table's call, not the
// base rule's. Option boundaries: fill state flips, wait runs out, target
// gone, or the cap. `loadedFrom` keeps a load from going back where it
// came from.
var qHauler = null;
try { qHauler = require('q_hauler'); } catch (e3) { qHauler = null; }
var HP = params.hauler || { options: ['load_nearest', 'load_fullest', 'wait', 'dump_base', 'dump_buffer', 'dump_tower'], costEdges: [20, 60, 150],
                            baseEdges: [0.5, 0.9], bufferEdges: [0.25, 0.75], amountEdges: [50, 300], towerEdges: [0.5, 0.9], repairEdge: 0.5,
                            storeMin: 50, optionTickCap: 200, waitTicks: 50, numStates: 2592 };
if (!HP.towerEdges) { HP.towerEdges = [0.5, 0.9]; HP.repairEdge = 0.5; }   // params from before the tower feature
var H_LOAD_NEAREST = 0, H_LOAD_FULLEST = 1, H_WAIT = 2, H_DUMP_BASE = 3, H_DUMP_BUFFER = 4, H_DUMP_TOWER = 5,
    H_DUMP_LINK = 6, H_LOAD_LINK = 7;   // link options (2026-11-01); ctx.linkFree / ctx.linkLoad gate them

function levelBucket(frac, edges) {
  for (var i = 0; i < edges.length; i++) if (frac < edges[i]) return i;
  return edges.length;
}

function encodeHaulerState(f) {
  var nCost = HP.costEdges.length + 1;
  var s = f.loaded ? 1 : 0;
  s = s * 3 + f.baseFill;
  s = s * 3 + f.bufferFill;
  s = s * 3 + f.fullestAmount;
  s = s * nCost + f.fullestCost;
  s = s * 2 + (f.bigCarry ? 1 : 0);
  s = s * 3 + f.towerFill;
  s = s * 2 + (f.repairNeeded ? 1 : 0);
  if (HP.numStates >= 5184) s = s * 2 + (f.linkReady ? 1 : 0);   // link-aware tables (2026-11-01)
  return s;
}

function validHaulerOptions(f, ctx) {
  var v = [];
  if (!f.loaded) {
    if (ctx.anyStore) { v.push(H_LOAD_NEAREST); v.push(H_LOAD_FULLEST); }
    if (ctx.linkLoad) v.push(H_LOAD_LINK);
    v.push(H_WAIT);
    return v;
  }
  if (ctx.baseFree) v.push(H_DUMP_BASE);
  if (ctx.bufferFree) v.push(H_DUMP_BUFFER);
  if (ctx.towerFree) v.push(H_DUMP_TOWER);
  if (ctx.linkFree) v.push(H_DUMP_LINK);
  return v.length ? v : [H_DUMP_BASE];
}

// The buffer: the container nearest the controller by travel cost among the
// containers that are NOT mining containers (source-adjacent ones fill
// themselves; a free-standing one is a relay the haulers stock). With no
// free-standing container the nearest mining container serves. Mirrors
// ExtractRun.bufferContainer.
function bufferContainer(room) {
  var conts = room.find(FIND_STRUCTURES, { filter: { structureType: STRUCTURE_CONTAINER } });
  var sources = room.find(FIND_SOURCES);
  var mining = function (c) {
    for (var k = 0; k < sources.length; k++) if (cheb(c.pos, sources[k].pos) <= 1) return true;
    return false;
  };
  var best = null, bestD = Infinity, bestFree = false;
  for (var i = 0; i < conts.length; i++) {
    var free = !mining(conts[i]);
    if (bestFree && !free) continue;
    var d = travelCost(conts[i].pos, room.controller.pos);
    if ((free && !bestFree) || d < bestD) { bestD = d; best = conts[i]; bestFree = free; }
  }
  return best;
}

// Stores a hauler may load from: piles, containers, ruins, tombstones holding a load.
function haulerStores(room) {
  var hasLoad = function (o) { return o.store && o.store.getUsedCapacity(RESOURCE_ENERGY) >= HP.storeMin; };
  var piles = room.find(FIND_DROPPED_RESOURCES, { filter: function (r) { return r.resourceType === RESOURCE_ENERGY && r.amount >= HP.storeMin; } })
    .map(function (r) { return { t: r, amount: r.amount, kind: 'pile' }; });
  var conts = room.find(FIND_STRUCTURES, { filter: function (s) {
      return (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_LINK) && hasLoad(s); } })
    .concat(room.find(FIND_RUINS, { filter: hasLoad }), room.find(FIND_TOMBSTONES, { filter: hasLoad }))
    .map(function (s) { return { t: s, amount: s.store.getUsedCapacity(RESOURCE_ENERGY), kind: 'container' }; });
  return piles.concat(conts);
}

// The maintenance picture (mirrors ExtractRun's maintenance()): tower fill
// (mean), the emptiest tower, and the health of the decaying structures. The
// sim decays containers only; the bot counts roads and ramparts too -- all
// three decay in the real game and the tower repairs the worst of them.
function maintenance(room) {
  var towers = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } });
  var tSum = 0, lowest = null, lowestFrac = Infinity, towerFree = false;
  for (var i = 0; i < towers.length; i++) {
    var frac = towers[i].store.getUsedCapacity(RESOURCE_ENERGY) / towers[i].store.getCapacity(RESOURCE_ENERGY);
    tSum += frac;
    if (towers[i].store.getFreeCapacity(RESOURCE_ENERGY) > 0) towerFree = true;
    if (frac < lowestFrac) { lowestFrac = frac; lowest = towers[i]; }
  }
  // health = the decaying structures' fraction of full (containers, roads);
  // walls have no "full" and are left out, a rampart counts only while it is
  // about to decay away (as 0 -- urgent). Mirrors ExtractRun.maintenance.
  var decaying = room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.hitsMax > 0 && s.hits !== undefined && (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_ROAD ||
      (s.structureType === STRUCTURE_RAMPART && s.hits <= RAMPART_DECAY_AMOUNT));
  } });
  var worst = null;
  for (var k = 0; k < decaying.length; k++) {
    var h = decaying[k].structureType === STRUCTURE_RAMPART ? 0 : decaying[k].hits / decaying[k].hitsMax;
    if (worst === null || h < worst) worst = h;
  }
  return { towerFrac: towers.length ? tSum / towers.length : null, lowestTower: lowest, towerFree: towerFree, worstHealth: worst };
}

function haulerFeatures(creep) {
  var room = creep.room, stores = haulerStores(room);
  var mt = maintenance(room);
  var nearest = null, bestScore = 0, fullest = null, fullestAmt = 0;
  for (var i = 0; i < stores.length; i++) {
    var sc = stores[i].amount / (1 + cheb(stores[i].t.pos, creep.pos));
    if (sc > bestScore) { bestScore = sc; nearest = stores[i]; }
    if (stores[i].amount > fullestAmt) { fullestAmt = stores[i].amount; fullest = stores[i]; }
  }
  var fullestCost = fullest ? travelCost(creep.pos, fullest.t.pos) : Infinity;
  var cap = room.energyCapacityAvailable, bank = room.energyAvailable;
  var buf = bufferContainer(room);
  var bufFrac = buf ? buf.store.getUsedCapacity(RESOURCE_ENERGY) / buf.store.getCapacity(RESOURCE_ENERGY) : 1;
  var f = {
    loaded: mode(creep) === 'dump',
    baseFill: levelBucket(cap > 0 ? bank / cap : 1, HP.baseEdges),
    bufferFill: levelBucket(bufFrac, HP.bufferEdges),
    fullestAmount: levelBucket(fullestAmt, HP.amountEdges),
    fullestCost: bucket(fullestCost, HP.costEdges),
    bigCarry: partCount(creep, CARRY) >= 3,
    towerFill: levelBucket(mt.towerFrac === null ? 1 : mt.towerFrac, HP.towerEdges),
    repairNeeded: mt.worstHealth !== null && mt.worstHealth < HP.repairEdge
  };
  // links: dump_link goes to the nearest link with room that would send ON
  // (not the receiving link, not where the load came from); load_link
  // empties the receiving link once it holds a load
  var li = linkInfo(room), dlink = null, dd = Infinity;
  for (var j = 0; j < li.links.length; j++) {
    var l = li.links[j];
    if (l.store.getFreeCapacity(RESOURCE_ENERGY) === 0 || creep.memory.loadedFrom === l.id) continue;
    if (!(li.links.length > 1 && li.cost[l.id] - LINK_SEND_MARGIN > li.minC)) continue;
    var dl = cheb(l.pos, creep.pos);
    if (dl < dd) { dd = dl; dlink = l; }
  }
  var recv = li.recv && li.recv.store.getUsedCapacity(RESOURCE_ENERGY) >= HP.storeMin ? li.recv : null;
  f.linkReady = recv !== null;
  var ctx = {
    anyStore: stores.length > 0,
    baseFree: bank < cap,
    bufferFree: !!buf && buf.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && creep.memory.loadedFrom !== buf.id,
    towerFree: mt.towerFree,
    linkFree: dlink !== null,
    linkLoad: recv !== null
  };
  return { f: f, ctx: ctx, nearest: nearest, fullest: fullest, buffer: buf, tower: mt.lowestTower, link: dlink, recv: recv };
}

function noteHaulerPick(a) {
  var st = Memory.extract.haulerPicks || (Memory.extract.haulerPicks = { near: 0, full: 0, wait: 0, base: 0, buffer: 0, tower: 0 });
  var key = ['near', 'full', 'wait', 'base', 'buffer', 'tower', 'toLink', 'fromLink'][a];
  st[key] = (st[key] || 0) + 1;
}

function runHauler(creep) {
  if (creep.store.getCapacity(RESOURCE_ENERGY) === 0) return;
  if (!qHauler || !qHauler.q || qHauler.numStates !== HP.numStates || creep.memory.role !== 'transporter') return runScriptedHauler(creep);
  var m = creep.memory;
  var loaded = mode(creep) === 'dump';
  var opt = m.hopt;
  if (opt && (opt.loaded !== loaded || Game.time - opt.t0 >= HP.optionTickCap ||
              (opt.a === H_WAIT && Game.time - opt.t0 >= HP.waitTicks))) opt = null;
  if (!opt) {
    var view = haulerFeatures(creep);
    var valid = validHaulerOptions(view.f, view.ctx);
    var s = encodeHaulerState(view.f), base = s * qHauler.numActions, a = valid[0];
    for (var i = 1; i < valid.length; i++) if (qHauler.q[base + valid[i]] > qHauler.q[base + a]) a = valid[i];
    noteHaulerPick(a);
    var target = a === H_LOAD_NEAREST ? view.nearest : a === H_LOAD_FULLEST ? view.fullest : a === H_DUMP_BUFFER ? view.buffer
      : a === H_DUMP_LINK ? view.link : a === H_LOAD_LINK ? view.recv
      : a === H_DUMP_TOWER ? view.tower : null;
    opt = m.hopt = { a: a, loaded: loaded, target: target ? (target.t ? target.t.id : target.id) : null, t0: Game.time };
  }
  if (opt.a === H_WAIT) return;
  if (opt.a === H_LOAD_NEAREST || opt.a === H_LOAD_FULLEST || opt.a === H_LOAD_LINK) {
    var t = Game.getObjectById(opt.target);
    var amount = t ? (t.amount !== undefined ? t.amount : (t.store ? t.store.getUsedCapacity(RESOURCE_ENERGY) : 0)) : 0;
    if (!t || amount <= 0) { delete m.hopt; return; }
    if (cheb(creep.pos, t.pos) <= 1) {
      if (t.amount !== undefined) { creep.pickup(t); delete m.loadedFrom; }
      else { creep.withdraw(t, RESOURCE_ENERGY); m.loadedFrom = t.id; }
      return;
    }
    smartMove(creep, t);
    return;
  }
  if (opt.a === H_DUMP_BUFFER || opt.a === H_DUMP_TOWER || opt.a === H_DUMP_LINK) {
    var buf = Game.getObjectById(opt.target);
    if (!buf || buf.store.getFreeCapacity(RESOURCE_ENERGY) === 0) { delete m.hopt; return; }
    if (cheb(creep.pos, buf.pos) <= 1) creep.transfer(buf, RESOURCE_ENERGY);
    else smartMove(creep, buf);
    return;
  }
  var sink = deliveryTarget(creep);
  if (!sink) return;   // base full: hold until space (the cap ends the option)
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
// The LEARNED builder class (2026-10-25), mirroring src/rl/builder_policy.ts
// and ExtractRun.builderIntent: a builder commits to one OPTION -- refuel at
// a store, refuel by harvesting the source nearest its site, or build --
// chosen by the Q-table in q_builder.js from RELATIVE features (fatigue-
// weighted travel costs, fill state, body size; no coordinates). The table
// was trained in the sim across several rooms; params.builder carries the
// bucket edges it was trained with. Without a table the class falls back to
// the legacy behaviour (always refuel at the store).
// Difference from the sim, deliberately: the sim re-decides whenever any
// feature bucket changes; the bot re-decides at mode flips, target changes
// and the tick cap only, so PathFinder runs a handful of times per trip.
var qBuilder = null;
try { qBuilder = require('q_builder'); } catch (e) { qBuilder = null; }
var BP = params.builder || { options: ['fetch_store', 'fetch_source', 'build'], costEdges: [20, 60, 150],
                             nearEdges: [20, 60], storeMin: 50, spawnMin: 250, optionTickCap: 200, numStates: 768 };
var OPT_FETCH_STORE = 0, OPT_FETCH_SOURCE = 1, OPT_BUILD = 2;
var CLASS_RANK = { 'container-road-ext': { container: 0, road: 1, extension: 2, tower: 3 },
                   'container-ext-road': { container: 0, extension: 1, road: 2, tower: 3 },
                   'container-swamproad-ext-road': { container: 0, 'road:swamp': 1, extension: 2, road: 3, tower: 4 },
                   'ext-first': { extension: 0, container: 1, road: 2, tower: 3 },
                   'tower-first': { tower: 0, container: 1, extension: 2, road: 3 } };
var SWAMP_ROAD_COST = 1500;
// A site's bucket under an ordering (mirrors builder_policy.ts siteBucket):
// its class, except the swamp-road ordering splits roads by price (a swamp
// road costs 1500, a plain one 300 -- the price tells the terrain).
function siteBucket(s, order) {
  // the swamp-road ordering and the LEARNED planner both see roads as two buckets
  if ((order === 'container-swamproad-ext-road' || order === 'learned') && s.structureType === 'road') {   // literal: runs in the mirror test too
    return s.progressTotal >= SWAMP_ROAD_COST ? 'road:swamp' : 'road';
  }
  return s.structureType;
}

// Fatigue-unit travel cost (plain 2, swamp 10, road 1; obstacles impassable),
// the same units the sim's moveCostGrid measures in. Infinity when unreachable.
var costMatrixCache = { time: -1, room: null, matrix: null };
function costMatrix(room) {
  if (costMatrixCache.time === Game.time && costMatrixCache.room === room.name) return costMatrixCache.matrix;
  var cm = new PathFinder.CostMatrix();
  var structs = room.find(FIND_STRUCTURES);
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i];
    if (s.structureType === STRUCTURE_ROAD) cm.set(s.pos.x, s.pos.y, 1);
    else if (OBSTACLE_OBJECT_TYPES.indexOf(s.structureType) !== -1) cm.set(s.pos.x, s.pos.y, 255);
  }
  costMatrixCache = { time: Game.time, room: room.name, matrix: cm };
  return cm;
}
function travelCost(from, to) {
  var r = PathFinder.search(from, { pos: to, range: 1 },
    { plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: 4000,
      roomCallback: function (name) { var room = Game.rooms[name]; return room ? costMatrix(room) : false; } });
  return r.incomplete ? Infinity : r.cost;
}

function bucket(c, edges) {
  if (!(c >= 0) || c === Infinity) return edges.length;
  for (var i = 0; i < edges.length; i++) if (c <= edges[i]) return i;
  return edges.length;
}

function encodeState(f) {
  var nCost = BP.costEdges.length + 1, nNear = BP.nearEdges.length + 1;
  var s = f.loaded ? 1 : 0;
  s = s * nCost + f.storeToSite;
  s = s * nCost + f.sourceToSite;
  s = s * nNear + f.meToSite;
  s = s * 2 + (f.storeOk ? 1 : 0);
  s = s * 2 + (f.sourceOk ? 1 : 0);
  s = s * 2 + (f.bigWork ? 1 : 0);
  return s;
}

function validOptions(f) {
  if (f.loaded) return [OPT_BUILD];
  var v = [];
  if (f.storeOk) v.push(OPT_FETCH_STORE);
  if (f.sourceOk) v.push(OPT_FETCH_SOURCE);
  return v.length ? v : [OPT_FETCH_STORE, OPT_FETCH_SOURCE];
}

// Energy stores a builder may refuel from (loadIntent's thresholds), nearest
// six to the site so PathFinder work stays bounded.
function storeTargets(room, sitePos) {
  var out = [];
  var hasLoad = function (o) { return o.store && o.store.getUsedCapacity(RESOURCE_ENERGY) >= BP.storeMin; };
  var piles = room.find(FIND_DROPPED_RESOURCES, { filter: function (r) { return r.resourceType === RESOURCE_ENERGY && r.amount >= BP.storeMin; } });
  out = out.concat(piles,
    room.find(FIND_STRUCTURES, { filter: function (s) {
      return (s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_LINK) && hasLoad(s); } }),
    room.find(FIND_RUINS, { filter: hasLoad }), room.find(FIND_TOMBSTONES, { filter: hasLoad }),
    room.find(FIND_MY_SPAWNS, { filter: function (s) { return s.store.getUsedCapacity(RESOURCE_ENERGY) >= BP.spawnMin; } }));
  out.sort(function (a, b) { return cheb(a.pos, sitePos) - cheb(b.pos, sitePos); });
  return out.slice(0, 6);
}

function freeTileNear(creep, pos) {
  var t = creep.room.getTerrain(), best = null, bestD = Infinity;
  for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    var x = pos.x + dx, y = pos.y + dy;
    if (x < 0 || y < 0 || x > 49 || y > 49 || t.get(x, y) === TERRAIN_MASK_WALL) continue;
    var p = new RoomPosition(x, y, creep.room.name);
    if (p.lookFor(LOOK_CREEPS).some(function (c) { return c.id !== creep.id; })) continue;
    var d = cheb(p, creep.pos);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

// Sources this creep could mine now: energy left and a free adjacent tile.
function minableSources(creep) {
  return creep.room.find(FIND_SOURCES).filter(function (s) {
    return s.energy > 0 && (cheb(creep.pos, s.pos) <= 1 || freeTileNear(creep, s.pos) !== null);
  });
}

// The builder's view of the world -- all of it relative (see builder_policy.ts).
function builderFeatures(creep, site) {
  var meToSite = travelCost(creep.pos, site.pos);
  var store = null, storeToSite = Infinity;
  var stores = storeTargets(creep.room, site.pos);
  for (var i = 0; i < stores.length; i++) {
    var d = travelCost(stores[i].pos, site.pos);
    if (d < storeToSite) { storeToSite = d; store = stores[i]; }
  }
  var source = null, sourceToSite = Infinity;
  var srcs = minableSources(creep);
  for (var k = 0; k < srcs.length; k++) {
    var d2 = travelCost(srcs[k].pos, site.pos);
    if (d2 < sourceToSite) { sourceToSite = d2; source = srcs[k]; }
  }
  var f = {
    loaded: mode(creep) === 'dump',
    storeToSite: bucket(storeToSite, BP.costEdges),
    sourceToSite: bucket(sourceToSite, BP.costEdges),
    meToSite: bucket(meToSite, BP.nearEdges),
    storeOk: store !== null,
    sourceOk: source !== null,
    bigWork: partCount(creep, WORK) >= 2
  };
  return { f: f, source: source, store: store };
}

// Colony build order (params.buildOrder, a learned knob): the ONE site the
// colony works next. Ties: nearest the spawn, then most finished.
function pickSite(sites, order, spawnPos) {
  var rank = CLASS_RANK[order] || {};
  var key = function (s) {
    var remaining = s.progressTotal - s.progress, d = cheb(s.pos, spawnPos);
    var bucket = siteBucket(s, order);
    var cls = rank[bucket] === undefined ? 9 : rank[bucket];
    if (order === 'nearest-spawn') return [d, remaining];
    if (order === 'cheapest') return [remaining, d];
    return [cls, d, remaining];
  };
  return sites.reduce(function (best, s) {
    var a = key(s), b = key(best);
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? s : best;
    return best;
  });
}

// ------------------------------------------------- the build planner
// Mirrors src/rl/build_planner.ts: when params.buildOrder is 'learned', the
// CLASS the builders work next comes from the Q-table in q_planner.js, read
// from a room-agnostic colony state (fractions and bits). The option (a
// class) persists in Memory.extract[room].planOpt until a structure of that
// class completes, the class has no site left, the RCL changes, or the cap.
var qPlanner = null;
try { qPlanner = require('q_planner'); } catch (e2) { qPlanner = null; }
var PP = params.planner || { classes: ['container', 'extension', 'road:swamp', 'road', 'tower'], bankCapped: 0.9, optionTickCap: 1500, numStates: 3072 };

function fractionBucket(done, total) {
  if (total <= 0 || done >= total) return 3;
  if (done <= 0) return 0;
  return done * 2 < total ? 1 : 2;
}

function encodePlannerState(f) {
  var s = f.rcl;
  s = s * 4 + f.containers;
  s = s * 4 + f.extensions;
  s = s * 4 + f.roads;
  s = s * 2 + (f.bankCapped ? 1 : 0);
  s = s * 2 + (f.farWork ? 1 : 0);
  s = s * 2 + (f.swampRoad ? 1 : 0);
  s = s * 2 + (f.tower ? 1 : 0);
  return s;
}

function plannerFeatures(room, plan) {
  var sources = room.find(FIND_SOURCES);
  var withContainer = sources.filter(function (s) { return containerAt(s) !== null; }).length;
  var level = Math.max(1, Math.min(room.controller.level, 8));
  var extAllowed = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][level] || 0;
  var extBuilt = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_EXTENSION } }).length;
  var planTiles = (plan && plan.roadTiles) || [];
  var roadsBuilt = 0;
  for (var i = 0; i < planTiles.length; i++) {
    var t = planTiles[i], x = t % 50, y = (t - x) / 50;
    if (room.lookForAt(LOOK_STRUCTURES, x, y).some(function (s) { return s.structureType === STRUCTURE_ROAD; })) roadsBuilt++;
  }
  return {
    rcl: Math.min(2, level - 1),
    containers: fractionBucket(withContainer, sources.length),
    extensions: fractionBucket(extBuilt, extAllowed),
    roads: fractionBucket(roadsBuilt, planTiles.length),
    bankCapped: room.energyCapacityAvailable > 0 && room.energyAvailable >= PP.bankCapped * room.energyCapacityAvailable,
    farWork: withContainer < sources.length,
    swampRoad: room.find(FIND_MY_CONSTRUCTION_SITES).some(function (s) {
      return s.structureType === STRUCTURE_ROAD && s.progressTotal >= SWAMP_ROAD_COST;
    }),
    tower: room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } }).length > 0
  };
}

// Structures standing in a planner bucket (both road buckets count roads).
function builtOfClass(room, cls) {
  var type = cls.indexOf('road') === 0 ? STRUCTURE_ROAD : cls;
  return room.find(FIND_STRUCTURES, { filter: function (s) { return s.structureType === type; } }).length;
}

// The bucket to work now, or null when no site is open. Without a table the
// 'learned' arm degrades to containers, crossing, extensions, roads.
function plannedClass(room, sites) {
  var plan = Memory.extract && Memory.extract[room.name];
  if (!plan) return null;
  var open = PP.classes.filter(function (cls) { return sites.some(function (s) { return siteBucket(s, 'learned') === cls; }); });
  if (open.length === 0) { delete plan.planOpt; return null; }
  if (!qPlanner || !qPlanner.q || qPlanner.numStates !== PP.numStates || qPlanner.numActions !== PP.classes.length) {
    var order = ['container', 'tower', 'road:swamp', 'extension', 'road'];
    for (var i = 0; i < order.length; i++) if (open.indexOf(order[i]) !== -1) return order[i];
    return open[0];
  }
  var opt = plan.planOpt;
  if (opt && (open.indexOf(opt.cls) === -1 || builtOfClass(room, opt.cls) > opt.built ||
              room.controller.level !== opt.rcl || Game.time - opt.t0 >= PP.optionTickCap)) opt = null;
  if (!opt) {
    var s = encodePlannerState(plannerFeatures(room, plan)), base = s * qPlanner.numActions;
    var best = open[0];
    for (var k = 1; k < open.length; k++) {
      if (qPlanner.q[base + PP.classes.indexOf(open[k])] > qPlanner.q[base + PP.classes.indexOf(best)]) best = open[k];
    }
    opt = plan.planOpt = { cls: best, built: builtOfClass(room, best), rcl: room.controller.level, t0: Game.time };
    var st = Memory.extract.plannerPicks || (Memory.extract.plannerPicks = { container: 0, extension: 0, 'road:swamp': 0, road: 0, tower: 0 });
    st[best] = (st[best] || 0) + 1;
  }
  return opt.cls;
}

// ------------------------------------------ per-builder site choice
// Mirrors builder_policy.ts (siteScore / sampleSite / bucketClass): the
// colony names the CLASS, each builder samples its own site inside it by its
// travel cost and the site's progress, softmax-weighted. sampleSite consumes
// exactly one rand() so the mirror test can check it with a seeded sequence.
var SITE_COST_SCALE = BP.siteCostScale || 20, SITE_PROGRESS_BONUS = BP.siteProgressBonus || 2;
var SITE_TEMPERATURE = BP.siteTemperature === undefined ? 1 : BP.siteTemperature, SITE_CANDIDATES = BP.siteCandidates || 8;
var CLASS_ORDERS = ['container-road-ext', 'container-ext-road', 'container-swamproad-ext-road', 'ext-first', 'tower-first'];

function siteScore(cost, progress, total) {
  return -(cost / SITE_COST_SCALE) + SITE_PROGRESS_BONUS * (total > 0 ? progress / total : 0);
}

function bucketClass(sites, order, spawnPos) {
  if (CLASS_ORDERS.indexOf(order) === -1) return null;
  var top = pickSite(sites, order, spawnPos);
  return top ? siteBucket(top, order) : null;
}

function sampleSite(cands, rand) {
  rand = rand || Math.random;
  var pool = cands.filter(function (c) { return c.cost !== Infinity && c.cost >= 0; });
  if (pool.length === 0) pool = cands;
  if (pool.length === 0) return null;
  var scores = pool.map(function (c) { return siteScore(c.cost, c.progress, c.total); });
  var max = Math.max.apply(null, scores);
  if (SITE_TEMPERATURE <= 0) return pool[scores.indexOf(max)].site;
  var weights = scores.map(function (s) { return Math.exp((s - max) / SITE_TEMPERATURE); });
  var r = rand() * weights.reduce(function (a, b) { return a + b; }, 0);
  for (var i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) return pool[i].site; }
  return pool[pool.length - 1].site;
}

function nearestCandidates(sites, bucket, pos, order) {
  return sites.filter(function (s) { return siteBucket(s, order || 'learned') === bucket; })
    .map(function (s) { return { s: s, d: cheb(s.pos, pos) }; })
    .sort(function (a, b) { return a.d - b.d; }).slice(0, SITE_CANDIDATES).map(function (x) { return x.s; });
}

// The site THIS builder works: keep `keepId` while it stands in the bucket,
// else sample a new one in the bucket from where the creep is.
function siteForBuilder(creep, sites, bucket, keepId, order) {
  if (keepId) {
    var kept = Game.getObjectById(keepId);
    if (kept && kept.progressTotal !== undefined && siteBucket(kept, order || 'learned') === bucket) return kept;
  }
  var cands = nearestCandidates(sites, bucket, creep.pos, order).map(function (s) {
    return { site: s, cost: travelCost(creep.pos, s.pos), progress: s.progress, total: s.progressTotal };
  });
  return sampleSite(cands);
}

function chooseOption(f) {
  var valid = validOptions(f);
  if (!qBuilder || !qBuilder.q || qBuilder.numStates !== BP.numStates) {
    return f.loaded ? OPT_BUILD : OPT_FETCH_STORE;   // no table: legacy class
  }
  var s = encodeState(f), base = s * qBuilder.numActions, best = valid[0];
  for (var i = 1; i < valid.length; i++) if (qBuilder.q[base + valid[i]] > qBuilder.q[base + best]) best = valid[i];
  return best;
}

function notePick(a) {
  var st = Memory.extract && Memory.extract.builderPicks;
  if (!st) { if (!Memory.extract) Memory.extract = {}; st = Memory.extract.builderPicks = { store: 0, src: 0, build: 0 }; }
  if (a === OPT_FETCH_STORE) st.store++; else if (a === OPT_FETCH_SOURCE) st.src++; else st.build++;
}

function runBuilder(creep) {
  var m = creep.memory;
  var sites = creep.room.find(FIND_MY_CONSTRUCTION_SITES);
  if (sites.length === 0 || partCount(creep, WORK) === 0) { delete m.opt; return runHauler(creep); }
  var sp = spawnOf(creep.room);
  var spawnPos = sp ? sp.pos : creep.pos;
  var order = params.buildOrder || 'container-road-ext';
  var cls = order === 'learned' ? plannedClass(creep.room, sites) : bucketClass(sites, order, spawnPos);
  var loaded = mode(creep) === 'dump';
  var opt = m.opt;
  // option boundaries: fill state flipped, the chosen source vanished, or the cap
  if (opt && (opt.loaded !== loaded || Game.time - opt.t0 >= BP.optionTickCap ||
              (opt.a === OPT_FETCH_SOURCE && !Game.getObjectById(opt.src)))) opt = null;
  // the site: re-sampled from where the creep stands each time it sets off
  // LOADED (one choice per trip), kept while fetching (mirrors siteForBuilder
  // in extract.ts)
  var keep = (!opt && loaded) ? null : (opt ? opt.site : m.site || null);
  var site;
  if (cls) site = siteForBuilder(creep, sites, cls, keep, order);   // per-builder choice inside the bucket
  else if (order === 'learned') site = pickSite(sites, 'nearest-spawn', spawnPos);   // only walls/ramparts left: nearest-first (sim mirrors)
  else site = pickSite(sites, order, spawnPos);                      // site-level orderings stay deterministic
  if (!site) { delete m.opt; delete m.site; return runHauler(creep); }
  m.site = site.id;
  if (opt && opt.site !== site.id) opt = null;                        // its site is gone or the bucket changed
  if (!opt) {
    var view = builderFeatures(creep, site);
    var a = chooseOption(view.f);
    var valid = validOptions(view.f);
    if (valid.indexOf(a) === -1) a = valid[0];
    notePick(a);
    opt = m.opt = { a: a, loaded: loaded, site: site.id, src: a === OPT_FETCH_SOURCE && view.source ? view.source.id : null, t0: Game.time };
  }
  if (opt.a === OPT_BUILD) {
    if (cheb(creep.pos, site.pos) <= 3) creep.build(site);
    else smartMove(creep, site);
    return;
  }
  if (opt.a === OPT_FETCH_SOURCE) {
    var src = Game.getObjectById(opt.src);
    if (!src || src.energy === 0) { delete m.opt; return; }   // ran dry: re-decide next tick
    if (cheb(creep.pos, src.pos) <= 1) { creep.harvest(src); return; }
    var spot = freeTileNear(creep, src.pos);
    smartMove(creep, spot || src);
    return;
  }
  loadIntent(creep, function () { return OK; });
}

module.exports = {
  harvester: runMiner,
  transporter: runHauler,
  upgrader: runUpgrader,
  builder: runBuilder,
  yieldToNeighbors: yieldToNeighbors,
  runLinks: runLinks,
  reserveIsClosed: reserveIsClosed,
  // pure pieces of the builder class, exported so the trainer's mirror test
  // (src/rl/verify_builder_mirror.ts) can prove bot and sim encode alike
  _builder: { encodeState: encodeState, bucket: bucket, validOptions: validOptions, pickSite: pickSite, chooseOption: chooseOption,
              siteScore: siteScore, sampleSite: sampleSite, bucketClass: bucketClass, siteBucket: siteBucket },
  _planner: { encodePlannerState: encodePlannerState, fractionBucket: fractionBucket },
  _hauler: { encodeHaulerState: encodeHaulerState, levelBucket: levelBucket, validHaulerOptions: validHaulerOptions },
  _miner: { encodeMinerState: encodeMinerState, validMinerOptions: validMinerOptions, minerFill: minerFill }
};
