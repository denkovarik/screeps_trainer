// Upgrader: feed the controller. Refueling goes to whatever is closer — a
// usable source or a container/storage with energy (so a blocked or far
// source loses to a nearby buffer). Decisions come from q.upgrader.
var lib = require('lib');
var Q = require('q.upgrader');

var ACTIONS = ['refuel', 'upgrade', 'flee'];

module.exports.run = function (creep) {
  lib.runWithPolicy(creep, Q, ACTIONS, lib.storedAvail);
};
