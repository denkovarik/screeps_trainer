// The colony bot: trained Q-table brains per creep role, scripted governor.
// STATIC module — training cycles only regenerate the q.*.js tables.
var governor = require('governor');
var lib = require('lib');
var tower = require('tower');
var roles = {
  harvester: require('role.harvester'),
  upgrader: require('role.upgrader'),
  builder: require('role.builder'),
  transporter: require('role.transporter')
};

module.exports.loop = function () {
  for (var name in Memory.creeps) {
    if (!Game.creeps[name]) delete Memory.creeps[name];
  }
  // Starvation clock: how long the spawn has been unable to afford the
  // cheapest creep (sustained = the distribution chain is failing, and
  // harvesters fall back to delivering directly).
  var starved = false;
  for (var sp in Game.spawns) {
    if (Game.spawns[sp].store.getUsedCapacity(RESOURCE_ENERGY) < 200) starved = true;
  }
  Memory.starvedTicks = starved ? (Memory.starvedTicks || 0) + 1 : 0;

  for (var s in Game.spawns) governor.run(Game.spawns[s]);
  for (var r in Game.rooms) {
    var towers = Game.rooms[r].find(FIND_MY_STRUCTURES, { filter: function (t) {
      return t.structureType === STRUCTURE_TOWER;
    } });
    for (var ti = 0; ti < towers.length; ti++) tower.run(towers[ti]);
  }
  for (var c in Game.creeps) {
    var creep = Game.creeps[c];
    if (lib.returnHome(creep)) continue;     // wandered into the next room: walk back first
    var role = creep.memory.role || 'harvester';
    (roles[role] || roles.harvester).run(creep);
    // Courtesy pass: a creep that's been standing still steps aside when a
    // neighbor is visibly struggling to get past it.
    lib.yieldToNeighbors(creep);
    lib.parkIdle(creep);
  }
};
