// Harvester: mine energy, bank it up the priority ladder, upgrade as a
// last resort. Decisions come from the trained table in q.harvester.
var lib = require('lib');
var Q = require('q.harvester');

// 'hbuild' = the trainer's harvester "build": a construction site, else the controller (2026-12-11)
var ACTIONS = ['harvest', 'feed', 'bank', 'upgrade', 'hbuild', 'flee'];

module.exports.run = function (creep) {
  if (!creep.spawning && lib.staticMine(creep)) return;
  lib.runWithPolicy(creep, Q, ACTIONS, lib.sinkFree);
};
