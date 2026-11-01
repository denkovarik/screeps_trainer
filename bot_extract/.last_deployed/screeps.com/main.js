// The EXTRACTION bot (Track B, 2026-10-24): one module, one number --
// energy extracted per tick. Rules + learned numbers from
// src/rl/extract.ts, trained in the sim on a live snapshot of this room:
//   RULES   layout.js  (container tile per source, spanning-tree roads
//                       swamp-first in batches, extension rings)
//           spawn rule: refill the biggest quota deficit, every 25 ticks
//   LEARNED params.js  (quotas, road weight, lanes, extensions, bodies)
//   CLASSES roles.js   (miner / hauler / upgrader / builder)
// Nothing here names a room: every tile is derived from the room at runtime.
var layout = require('layout');
var roles = require('roles');
var params = require('params');

var SPAWN_PERIOD = 25;
var ROAD_BATCH = 8;
var SPAWN_ORDER = ['harvester', 'transporter', 'upgrader', 'builder'];
var SURVIVAL = { harvester: { work: 1, carry: 1, move: 1 }, transporter: { work: 0, carry: 1, move: 1 },
                 upgrader: { work: 1, carry: 1, move: 1 }, builder: { work: 1, carry: 1, move: 1 } };

// ------------------------------------------------------------ the grid
// A read-only view of the room for the pure planner in layout.js.
function roomGrid(room) {
  var terrain = room.getTerrain();
  var blocked = {}, road = {};
  var structs = room.find(FIND_STRUCTURES);
  for (var i = 0; i < structs.length; i++) {
    var s = structs[i], t = layout.idx(s.pos.x, s.pos.y);
    if (s.structureType === STRUCTURE_ROAD) road[t] = true;
    else if (OBSTACLE_OBJECT_TYPES.indexOf(s.structureType) !== -1) blocked[t] = true;
  }
  var sites = room.find(FIND_CONSTRUCTION_SITES);
  for (var k = 0; k < sites.length; k++) {
    var c = sites[k], u = layout.idx(c.pos.x, c.pos.y);
    if (c.structureType === STRUCTURE_ROAD) road[u] = true;
    else if (OBSTACLE_OBJECT_TYPES.indexOf(c.structureType) !== -1) blocked[u] = true;
  }
  return {
    wall: function (t) { return terrain.get(t % 50, (t - t % 50) / 50) === TERRAIN_MASK_WALL; },
    swamp: function (t) { return terrain.get(t % 50, (t - t % 50) / 50) === TERRAIN_MASK_SWAMP; },
    blocked: function (t) { return !!blocked[t]; },
    road: function (t) { return !!road[t]; }
  };
}

function planFor(room, spawn) {
  var grid = roomGrid(room);
  var spawnTile = layout.idx(spawn.pos.x, spawn.pos.y);
  var field = layout.travelField(grid, spawnTile);
  var sources = room.find(FIND_SOURCES);
  var containers = {}, dests = [];
  for (var i = 0; i < sources.length; i++) {
    var t = layout.containerTile(grid, field, sources[i].pos.x, sources[i].pos.y);
    if (t >= 0) { containers[sources[i].id] = t; dests.push(t); }
  }
  var ct = layout.controllerTile(grid, field, room.controller.pos.x, room.controller.pos.y);
  if (ct >= 0) dests.push(ct);
  var batches = [], roadTiles = [];
  if (params.roads !== 'none') {
    var corridors = layout.planRoads(grid, spawnTile, dests, params.roadLambda, params.lanes === 2);
    batches = layout.batchRoads(grid, corridors, ROAD_BATCH);
    for (var c = 0; c < corridors.length; c++) roadTiles = roadTiles.concat(corridors[c]);
  }
  console.log('[extract] planned ' + room.name + ': containers ' + Object.keys(containers).length +
    ', road batches ' + batches.length + ' (' + roadTiles.length + ' tiles, ' + params.roads +
    ' x' + params.lanes + ' lanes), extensions ' + params.extensions);
  return { spawnId: spawn.id, containers: containers, roadBatches: batches, roadTiles: roadTiles,
           plannedAt: Game.time };
}

function countRole(room, role) {
  var n = 0;
  for (var name in Game.creeps) {
    var c = Game.creeps[name];
    if (c.room.name === room.name && (c.memory.role || 'harvester') === role) n++;
  }
  return n;
}

function site(room, tile, type) {
  return room.createConstructionSite(tile % 50, (tile - tile % 50) / 50, type) === OK;
}

// ----------------------------------------------------- construction rules
function construct(room, spawn, plan) {
  var sources = room.find(FIND_SOURCES);
  // one container per source, always, on its planned tile
  for (var i = 0; i < sources.length; i++) {
    var has = sources[i].pos.findInRange(FIND_STRUCTURES, 1, { filter: { structureType: STRUCTURE_CONTAINER } }).length > 0 ||
      sources[i].pos.findInRange(FIND_CONSTRUCTION_SITES, 1, { filter: { structureType: STRUCTURE_CONTAINER } }).length > 0;
    var t = plan.containers[sources[i].id];
    if (!has && t !== undefined) site(room, t, STRUCTURE_CONTAINER);
  }
  // extensions: up to the level's allowance, ringed around the spawn
  if (params.extensions === 'ring') {
    var limit = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level] || 0;
    var have = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_EXTENSION } }).length +
      room.find(FIND_MY_CONSTRUCTION_SITES, { filter: { structureType: STRUCTURE_EXTENSION } }).length;
    if (have < limit) {
      var reserved = {};
      for (var r = 0; r < plan.roadTiles.length; r++) reserved[plan.roadTiles[r]] = true;
      var tiles = layout.extensionTiles(roomGrid(room), spawn.pos.x, spawn.pos.y, limit - have, reserved);
      for (var e = 0; e < tiles.length; e++) site(room, tiles[e], STRUCTURE_EXTENSION);
    }
  }
  // roads: the next batch once the previous one is built and income exists
  var roadSites = room.find(FIND_MY_CONSTRUCTION_SITES, { filter: { structureType: STRUCTURE_ROAD } }).length;
  if (plan.roadBatches.length > 0 && roadSites === 0 && countRole(room, 'harvester') >= 2) {
    var batch = plan.roadBatches.shift();
    for (var b = 0; b < batch.length; b++) site(room, batch[b], STRUCTURE_ROAD);
  }
  // heat-map roads: once the planned network is laid, pave where loaded
  // creeps actually walk (mirrors ExtractRun.maybeHeatRoads)
  if (plan.roadBatches.length === 0 && roadSites === 0) heatRoads(room, plan);
}

// ------------------------------------------------------- heat-map roads
// Memory.extract[room].heat: loaded steps per tile (a creep that moved this
// tick while dragging WORK or a non-empty CARRY -- the sim's traffic rule).
// Decayed by half every HEAT_PERIOD ticks, so the counter is a rate over
// roughly the last 2 x HEAT_PERIOD ticks. Learned arm params.heatRoads is
// the payback horizon in ticks (0 = off): pave the top tiles whose saving
// (ground fatigue - 1 per step) x rate x payback covers the price.
var HEAT_PERIOD = (params.heat && params.heat.period) || 2000;
var HEAT_BATCH = 8;
function recordHeat(room, plan) {
  if (!plan.heat) { plan.heat = {}; plan.heatTicks = 0; }
  for (var n in Game.creeps) {
    var c = Game.creeps[n], m = c.memory;
    if (c.room.name !== room.name || c.spawning) continue;
    var moved = m._hx !== undefined && (m._hx !== c.pos.x || m._hy !== c.pos.y);
    m._hx = c.pos.x; m._hy = c.pos.y;
    if (!moved) continue;
    var load = 0;
    for (var i = 0; i < c.body.length; i++) {
      if (c.body[i].type === WORK) load++;
      else if (c.body[i].type === CARRY && c.store.getUsedCapacity() > 0) load++;
    }
    if (load === 0) continue;
    var t = c.pos.y * 50 + c.pos.x;
    plan.heat[t] = (plan.heat[t] || 0) + 1;
  }
  plan.heatTicks = Math.min(2 * HEAT_PERIOD, (plan.heatTicks || 0) + 1);
  if (Game.time % HEAT_PERIOD === 0) {
    for (var k in plan.heat) { plan.heat[k] *= 0.5; if (plan.heat[k] < 0.5) delete plan.heat[k]; }
  }
}
function heatRoads(room, plan) {
  var payback = params.heatRoads || 0;
  if (payback <= 0 || !plan.heat || Game.time % HEAT_PERIOD !== 0 || (plan.heatTicks || 0) < HEAT_PERIOD) return;
  var terrain = room.getTerrain(), cands = [];
  for (var k in plan.heat) {
    var t = parseInt(k, 10), x = t % 50, y = (t - x) / 50;
    var ter = terrain.get(x, y);
    if (ter === TERRAIN_MASK_WALL) continue;
    if (room.lookForAt(LOOK_STRUCTURES, x, y).length > 0 || room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y).length > 0) continue;
    var ground = ter === TERRAIN_MASK_SWAMP ? 10 : 2;
    var rate = plan.heat[k] / plan.heatTicks;
    var saving = (ground - 1) * rate;
    var price = ter === TERRAIN_MASK_SWAMP ? 1500 : 300;
    if (saving * payback >= price) cands.push({ t: t, saving: saving });
  }
  cands.sort(function (a, b) { return b.saving - a.saving; });
  var placed = 0;
  for (var i = 0; i < cands.length && placed < HEAT_BATCH; i++) {
    if (site(room, cands[i].t, STRUCTURE_ROAD)) { plan.roadTiles.push(cands[i].t); placed++; }
  }
  if (placed) console.log('[extract] heat-map roads: ' + placed + ' sites (payback ' + payback + ')');
}

// ------------------------------------------------------- the spawn rule
function costOf(g) { return g.work * 100 + g.carry * 50 + g.move * 50; }

// No pool body fits the budget (the pools were bred at a 550 budget; a
// fresh room caps at 300): SHRINK the fittest genome part by part until it
// fits, keeping one of every part type it had (and CARRY when required).
// Found 2026-10-25: without this the bot fell to the 200-cost survival body
// while the sim fielded W2M1 miners at 250 -- half the mining, and the main
// reason the live room looked nothing like training.
function shrinkToBudget(g, budget, needCarry) {
  var b = { work: g.work, carry: g.carry, move: g.move };
  if (needCarry && b.carry === 0) b.carry = 1;
  var minW = g.work > 0 ? 1 : 0, minC = (g.carry > 0 || needCarry) ? 1 : 0;
  while (costOf(b) > budget) {
    if (b.work > minW && b.work * 100 >= b.carry * 50 && b.work >= b.move) b.work--;
    else if (b.carry > minC && b.carry >= b.move) b.carry--;
    else if (b.move > 1) b.move--;
    else if (b.work > minW) b.work--;
    else if (b.carry > minC) b.carry--;
    else return null;
  }
  return b;
}

function bodyFor(role, budget, needCarry) {
  var pool = params.bodies[role] || [];
  var pick = null;
  for (var i = 0; i < pool.length; i++) {
    if (pool[i].cost <= budget && (!needCarry || pool[i].carry > 0)) { pick = pool[i]; break; }   // pools are sorted by fitness
  }
  if (!pick && pool.length > 0) pick = shrinkToBudget(pool[0], budget, needCarry);
  if (!pick) {
    var s = SURVIVAL[role];
    if (costOf(s) > budget) return null;
    pick = s;
  }
  var body = [];
  for (var w = 0; w < pick.work; w++) body.push(WORK);
  for (var c = 0; c < pick.carry; c++) body.push(CARRY);
  for (var m = 0; m < pick.move; m++) body.push(MOVE);
  return body;
}

function spawnDecision(room, spawn) {
  if (spawn.spawning) return;
  var sites = room.find(FIND_MY_CONSTRUCTION_SITES).length;
  var pick = null, worst = 0;
  for (var i = 0; i < SPAWN_ORDER.length; i++) {
    var role = SPAWN_ORDER[i];
    var q = params.quotas[role] || 0;
    if (role === 'builder' && sites === 0) q = 0;
    // while the reserve is closed only one upgrader can be fed: don't replace
    // the ones that would stand idle (2026-11-01; ExtractRun.spawnDecision mirrors)
    if (role === 'upgrader' && roles.reserveIsClosed(room)) q = Math.min(q, 1);
    if (role === 'upgrader' && params.upgraderCap !== undefined) q = Math.min(q, params.upgraderCap);   // hard cap for now (2026-11-01)
    var have = countRole(room, role);
    if (have >= q) continue;
    var deficit = (q - have) / q;
    if (deficit > worst || (role === 'harvester' && have === 0)) { worst = deficit; pick = role; }
    if (role === 'harvester' && have === 0) break;   // no miners = nothing else matters
  }
  if (!pick) return;
  // the learned spawn wait: a class that still has members waits for the
  // bank to reach params.spawnWait of its capacity (bigger bodies); a class
  // with none spawns now with whatever is affordable
  var wait = params.spawnWait || 0;
  // miners are the income: below quota they never wait for the bank to fill
  if (countRole(room, pick) > 0 && pick !== 'harvester' && room.energyAvailable < wait * room.energyCapacityAvailable) return;
  // a miner headed for a source without a built container must CARRY, or
  // its harvest just decays on the ground
  // miners always carry (2026-11-01): a carry-less miner can only drop its
  // harvest -- no link, no emergency refill of the spawn
  var needCarry = pick === 'harvester';
  var body = bodyFor(pick, room.energyAvailable, needCarry);
  if (!body) return;
  var name = pick + '_' + Game.time;
  var rc = spawn.spawnCreep(body, name, { memory: { role: pick } });
  if (rc === OK) console.log('[extract] spawn ' + name + ' ' + body.length + ' parts');
}

// -------------------------------------------------------- role visuals
// A letter above every creep in the game client (RoomVisual: owner-only,
// ~0.01 CPU per label): M miner, H hauler, U upgrader, B builder -- the
// builder's tag also says what it is doing (src = harvesting for a build,
// sto = fetching from a store). Memory.extract.visuals = false turns it off.
var ROLE_TAG = { harvester: ['M', '#ffd700'], transporter: ['H', '#7fd4ff'],
                 upgrader: ['U', '#8cff8c'], builder: ['B', '#ff9f5a'] };
function drawRoleTags() {
  if (Memory.extract.visuals === false) return;
  var visuals = {};
  for (var cn in Game.creeps) {
    var c = Game.creeps[cn];
    if (c.spawning) continue;
    var tag = ROLE_TAG[c.memory.role || 'harvester'] || ['?', '#ffffff'];
    var label = tag[0];
    if (c.memory.role === 'builder' && c.memory.opt) {
      label += c.memory.opt.a === 1 ? ' src' : c.memory.opt.a === 0 ? ' sto' : ' bld';
    }
    var v = visuals[c.room.name] || (visuals[c.room.name] = new RoomVisual(c.room.name));
    v.text(label, c.pos.x, c.pos.y - 0.6, { color: tag[1], font: 0.45, stroke: '#000000', strokeWidth: 0.06, opacity: 0.9 });
  }
}

// ------------------------------------------------------------- defense
// Mirrors the sim's tower rule (world.ts): ATTACK the nearest hostile while
// any is in the room; otherwise REPAIR the most damaged structure (lowest
// hits fraction -- a decaying container long before a scuffed road), but
// never below params.tower.reserve energy, so maintenance can't bankrupt
// defense. A tower cannot build; only WORK creeps do. Without an energized
// tower, an armed hostile triggers SAFE MODE -- a towerless room's only
// defense (one activation per RCL, 20k ticks).
var TOWER_RESERVE = (params.tower && params.tower.reserve) || 500;
// Walls and ramparts are RAISED by the tower, no cap: once the decaying
// structures are sound its spare energy goes to the wall/rampart with the
// lowest hits, so they all rise evenly (the sim's tower rule, world.ts).
var REPAIR_URGENT = 0.5;   // a decaying structure below this fraction of its hits outranks wall/rampart leveling
function isDefense(s) { return s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART; }
function defend(room) {
  var hostiles = room.find(FIND_HOSTILE_CREEPS);
  var towers = room.find(FIND_MY_STRUCTURES, { filter: { structureType: STRUCTURE_TOWER } });
  var armed = false;
  for (var i = 0; i < towers.length; i++) {
    var t = towers[i], e = t.store.getUsedCapacity(RESOURCE_ENERGY);
    if (hostiles.length > 0 && e >= 10) {
      armed = true;
      t.attack(t.pos.findClosestByRange(hostiles));
      continue;
    }
    if (e >= 10) {
      // target tiers: (1) a rampart about to decay away (born at 1 hit,
      // -RAMPART_DECAY_AMOUNT every RAMPART_DECAY_TIME ticks), (2) a decaying
      // structure (container/road/...) BELOW HALF its hits, the most damaged
      // first, (3) the wall or rampart with the LOWEST ABSOLUTE hits -- even
      // leveling, (4) any other damaged decaying structure.
      // (2026-11-01, Dennis: ramparts sat at ~800 hits beside ~49k walls --
      // with 66 roads always slightly worn, tier 2 used to take ANY damaged
      // road, so the leveling tier almost never ran and the ramparts, which
      // decay, were only ever rescued at 300 hits)
      var worst = null, worstFrac = 1, dying = null, lowestDefense = null;
      var damaged = room.find(FIND_STRUCTURES, { filter: function (s) {
        return s.hitsMax > 0 && s.hits !== undefined && s.hits < s.hitsMax;
      } });
      for (var k = 0; k < damaged.length; k++) {
        var s = damaged[k];
        if (isDefense(s)) {
          if (s.structureType === STRUCTURE_RAMPART && s.hits <= RAMPART_DECAY_AMOUNT && (!dying || s.hits < dying.hits)) dying = s;
          if (!lowestDefense || s.hits < lowestDefense.hits) lowestDefense = s;
          continue;
        }
        var frac = s.hits / s.hitsMax;
        if (frac < worstFrac) { worstFrac = frac; worst = s; }
      }
      if (dying) worst = dying;
      else if (!worst || (worstFrac >= REPAIR_URGENT && lowestDefense)) worst = lowestDefense || worst;
      // above the reserve only, except for the dying rampart
      if (worst && (e > TOWER_RESERVE || dying)) t.repair(worst);
    }
  }
  if (hostiles.length > 0 && !armed) {
    var dangerous = hostiles.some(function (h) {
      return h.getActiveBodyparts(ATTACK) + h.getActiveBodyparts(RANGED_ATTACK) + h.getActiveBodyparts(WORK) > 0;
    });
    var c = room.controller;
    if (dangerous && c && c.my && c.safeModeAvailable > 0 && !c.safeMode && !c.safeModeCooldown) {
      if (c.activateSafeMode() === OK) {
        console.log('[extract] ' + room.name + ' SAFE MODE: ' + hostiles.length + ' hostiles and no armed tower');
      }
    }
  }
}

// ---------------------------------------------------------------- loop
module.exports.loop = function () {
  for (var n in Memory.creeps) if (!Game.creeps[n]) delete Memory.creeps[n];
  if (!Memory.extract) Memory.extract = {};

  for (var rn in Game.rooms) {
    var room = Game.rooms[rn];
    if (!room.controller || !room.controller.my) continue;
    var spawns = room.find(FIND_MY_SPAWNS);
    if (spawns.length === 0) continue;
    var spawn = spawns[0];
    try {
      var plan = Memory.extract[rn];
      if (!plan || plan.replan || plan.spawnId !== spawn.id) plan = Memory.extract[rn] = planFor(room, spawn);
      recordHeat(room, plan);
      defend(room);
      roles.runLinks(room);   // links fire toward the consumers (2026-11-01)
      if (Game.time % SPAWN_PERIOD === 0) {
        construct(room, spawn, plan);
        spawnDecision(room, spawn);
      }
      if (Game.time % 100 === 0) {
        console.log('[extract] ' + rn + ' t' + Game.time + ' RCL' + room.controller.level +
          ' energy ' + room.energyAvailable + '/' + room.energyCapacityAvailable +
          ' M' + countRole(room, 'harvester') + ' H' + countRole(room, 'transporter') +
          ' U' + countRole(room, 'upgrader') + ' B' + countRole(room, 'builder') +
          ' sites ' + room.find(FIND_MY_CONSTRUCTION_SITES).length +
          ' road batches left ' + plan.roadBatches.length + ' order ' + params.buildOrder +
          ' builder picks ' + JSON.stringify(Memory.extract.builderPicks || {}) +
          ' planner picks ' + JSON.stringify(Memory.extract.plannerPicks || {}) +
          ' class ' + (plan.planOpt ? plan.planOpt.cls : '-') +
          ' cpu ' + Game.cpu.getUsed().toFixed(1));
      }
    } catch (err) {
      console.log('[extract] layout/spawn error in ' + rn + ': ' + (err && err.stack || err));
    }
  }

  for (var cn in Game.creeps) {
    var creep = Game.creeps[cn];
    if (creep.spawning) continue;
    var role = creep.memory.role || 'harvester';
    try {
      (roles[role] || roles.harvester)(creep);
      roles.yieldToNeighbors(creep);
    } catch (err2) {
      console.log('[extract] creep error ' + cn + ': ' + (err2 && err2.stack || err2));
    }
  }
  try { drawRoleTags(); } catch (err3) { console.log('[extract] visuals error: ' + (err3 && err3.stack || err3)); }
};
