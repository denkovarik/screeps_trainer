// The colony bot: trained Q-table brains per creep role, scripted governor.
// STATIC module — training cycles only regenerate the q.*.js tables.
var governor = require('governor');
var lib = require('lib');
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
  for (var s in Game.spawns) governor.run(Game.spawns[s]);
  for (var c in Game.creeps) {
    var creep = Game.creeps[c];
    var role = creep.memory.role || 'harvester';
    (roles[role] || roles.harvester).run(creep);
    // Courtesy pass: a creep that's been standing still steps aside when a
    // neighbor is visibly struggling to get past it.
    lib.yieldToNeighbors(creep);
  }
};
