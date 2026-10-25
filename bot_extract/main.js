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
  if (plan.roadBatches.length > 0 &&
      room.find(FIND_MY_CONSTRUCTION_SITES, { filter: { structureType: STRUCTURE_ROAD } }).length === 0 &&
      countRole(room, 'harvester') >= 2) {
    var batch = plan.roadBatches.shift();
    for (var b = 0; b < batch.length; b++) site(room, batch[b], STRUCTURE_ROAD);
  }
}

// ------------------------------------------------------- the spawn rule
function bodyFor(role, budget, needCarry) {
  var pool = params.bodies[role] || [];
  var pick = null;
  for (var i = 0; i < pool.length; i++) {
    if (pool[i].cost <= budget && (!needCarry || pool[i].carry > 0)) { pick = pool[i]; break; }   // pools are sorted by fitness
  }
  if (!pick) {
    var s = SURVIVAL[role];
    if (s.work * 100 + s.carry * 50 + s.move * 50 > budget) return null;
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
    var have = countRole(room, role);
    if (have >= q) continue;
    var deficit = (q - have) / q;
    if (deficit > worst || (role === 'harvester' && have === 0)) { worst = deficit; pick = role; }
    if (role === 'harvester' && have === 0) break;   // no miners = nothing else matters
  }
  if (!pick) return;
  // a miner headed for a source without a built container must CARRY, or
  // its harvest just decays on the ground
  var needCarry = pick === 'harvester' && room.find(FIND_SOURCES).some(function (src) {
    return src.pos.findInRange(FIND_STRUCTURES, 1, { filter: { structureType: STRUCTURE_CONTAINER } }).length === 0;
  });
  var body = bodyFor(pick, room.energyAvailable, needCarry);
  if (!body) return;
  var name = pick + '_' + Game.time;
  var rc = spawn.spawnCreep(body, name, { memory: { role: pick } });
  if (rc === OK) console.log('[extract] spawn ' + name + ' ' + body.length + ' parts');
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
          ' road batches left ' + plan.roadBatches.length + ' cpu ' + Game.cpu.getUsed().toFixed(1));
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
};
