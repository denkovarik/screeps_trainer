// Harvester: mine energy, bank it up the priority ladder, upgrade as a
// last resort. Decisions come from the trained table in q.harvester.
var lib = require('lib');
var Q = require('q.harvester');

var ACTIONS = ['harvest', 'deliver', 'upgrade'];

module.exports.run = function (creep) {
  lib.runWithPolicy(creep, Q, ACTIONS, lib.sinkFree);
};
