// Transporter: the colony's circulation, TRAINED (q.transporter). Actions:
// loadup (withdraw from the fullest container/storage), fill (deliver up
// the spawn -> extension -> tower ladder), balance (deposit into the
// emptiest buffer). Context bit: do the primary sinks need energy; third
// bit: do the buffers hold any energy to haul.
var lib = require('lib');
var Q = require('q.transporter');

var ACTIONS = ['loadup', 'fill', 'balance', 'flee'];

module.exports.run = function (creep) {
  lib.runWithPolicy(creep, Q, ACTIONS, lib.primarySinkFree, lib.haulableEnergy);
  lib.drawTravelPath(creep); // dashed route in the game client

  // Anti-hoard failsafe: idle for 5+ ticks while holding energy -> give the
  // load back (any buffer, including where it came from) so the colony can
  // use it. The yield pass keeps us out of other creeps' way meanwhile.
  if ((creep.memory._still || 0) >= 5 &&
      creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
    delete creep.memory.loadedFrom;
    lib.macros.balance(creep);
  }
};
