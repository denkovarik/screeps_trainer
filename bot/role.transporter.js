// Transporter: the colony's circulation, TRAINED (q.transporter). Actions:
// loadup (withdraw from the fullest container/storage), fill (deliver up
// the spawn -> extension -> tower ladder), balance (deposit into the
// emptiest buffer). Context bit: do the primary sinks need energy; third
// bit: do the buffers hold any energy to haul.
var lib = require('lib');
var Q = require('q.transporter');

var ACTIONS = ['loadup', 'fill', 'balance'];

module.exports.run = function (creep) {
  lib.runWithPolicy(creep, Q, ACTIONS, lib.primarySinkFree, lib.buffersHaveEnergy);
};
