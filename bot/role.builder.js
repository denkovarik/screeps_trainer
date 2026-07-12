// Builder: SCRIPTED while there is something to build (Dennis's call —
// "as long as there is something to build, just go build"): fill up on
// energy, walk to the nearest construction site, build, repeat. The
// fill/build flag is edge-triggered (flips only at empty and at full).
// With nothing to build, it falls back to the TRAINED harvester brain.
var lib = require('lib');
var Qh = require('q.harvester');

var HARVESTER_ACTIONS = ['harvest', 'deliver', 'upgrade'];

module.exports.run = function (creep) {
  if (creep.spawning) return;

  var site = creep.pos.findClosestByPath(FIND_CONSTRUCTION_SITES);
  if (site) {
    var used = creep.store.getUsedCapacity(RESOURCE_ENERGY);
    if (used === 0) creep.memory.filling = true;
    else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) creep.memory.filling = false;
    if (creep.memory.filling === undefined) creep.memory.filling = used === 0;

    // Fill from whatever's closest: container, storage, or a source.
    if (creep.memory.filling) lib.macros.refuel(creep);
    else lib.macros.build(creep);
    return;
  }

  // Nothing to build: act like a (trained) harvester.
  lib.runWithPolicy(creep, Qh, HARVESTER_ACTIONS, lib.sinkFree);
};
