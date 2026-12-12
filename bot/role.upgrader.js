// Upgrader: feed the controller. Where it gets energy is LEARNED (2026-12-11): "stored" withdraws from a
// container/storage, "harvest" mines a source. Decisions come from q.upgrader.
var lib = require('lib');
var Q = require('q.upgrader');

var ACTIONS = ['stored', 'harvest', 'upgrade', 'flee'];

module.exports.run = function (creep) {
  lib.runWithPolicy(creep, Q, ACTIONS, lib.storedAvail);
};
