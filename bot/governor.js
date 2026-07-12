// The scripted governor: deterministic workforce quotas (mirrors the
// trainer's rl/governor.ts). Builders are hired ONLY while a construction
// site the user placed exists. STATIC module.
var WORKFORCE = {
  harvesters: 6,
  upgraders: 4,
  buildersWhileSiteOpen: 5, // Dennis's setting — his knob, do not revert
  transporters: 1           // hired once a container/storage exists
};

var BODIES = {
  harvester: [WORK, CARRY, MOVE],
  upgrader: [WORK, CARRY, MOVE],
  builder: [WORK, CARRY, MOVE],
  transporter: [CARRY, CARRY, MOVE, MOVE] // pure hauler: 100 capacity, fast
};

module.exports.run = function (spawn) {
  if (spawn.spawning) return;
  if (spawn.store.getUsedCapacity(RESOURCE_ENERGY) < 200) return;

  var counts = { harvester: 0, upgrader: 0, builder: 0, transporter: 0 };
  for (var name in Game.creeps) {
    var r = Game.creeps[name].memory.role || 'harvester';
    if (counts[r] !== undefined) counts[r]++;
  }
  var siteOpen = spawn.room.find(FIND_CONSTRUCTION_SITES).length > 0;

  var buffersBuilt = spawn.room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_STORAGE;
  } }).length > 0;

  var role = null;
  if (counts.harvester < 2) role = 'harvester';
  else if (siteOpen && counts.builder < WORKFORCE.buildersWhileSiteOpen) role = 'builder';
  else if (buffersBuilt && counts.transporter < WORKFORCE.transporters) role = 'transporter';
  else if (counts.harvester < WORKFORCE.harvesters) role = 'harvester';
  else if (counts.upgrader < WORKFORCE.upgraders) role = 'upgrader';
  if (!role) return;

  spawn.spawnCreep(BODIES[role], role + '_' + Game.time, { memory: { role: role } });
};
