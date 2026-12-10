// Builder: SCRIPTED while there is something to build (Dennis's call —
// "as long as there is something to build, just go build"): fill up on
// energy, walk to the nearest construction site, build, repeat. The
// fill/build flag is edge-triggered (flips only at empty and at full).
// With nothing to build, it falls back to the TRAINED harvester brain.
var lib = require('lib');
var Qh = require('q.harvester');

var HARVESTER_ACTIONS = ['harvest', 'deliver', 'upgrade', 'flee'];

module.exports.run = function (creep) {
  if (creep.spawning) return;

  var site = creep.pos.findClosestByPath(FIND_CONSTRUCTION_SITES);
  if (site) {
    var used = creep.store.getUsedCapacity(RESOURCE_ENERGY);
    if (used === 0) creep.memory.filling = true;
    else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) creep.memory.filling = false;
    if (creep.memory.filling === undefined) creep.memory.filling = used === 0;

    // Fill from whatever's closest: container, storage, or a source. Working: something about to decay away
    // is repaired first (lib.doUrgentRepair), otherwise build.
    // (learned defense plan, builderFirst: raise ramparts/walls under builderRaise before building)
    if (creep.memory.filling) lib.macros.refuel(creep);
    else if (!lib.doUrgentRepair(creep) && !(lib.DEFENSE.builderFirst && lib.doDefenseRepair(creep))) lib.macros.build(creep);
    return;
  }

  // No site: the learned defense plan may have builders raising ramparts/walls (to builderRaise hits).
  if (lib.defenseTargets(creep.room, lib.DEFENSE.builderRaise).length) {
    var has = creep.store.getUsedCapacity(RESOURCE_ENERGY);
    if (has === 0) creep.memory.filling = true;
    else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) creep.memory.filling = false;
    if (creep.memory.filling === undefined) creep.memory.filling = has === 0;
    if (creep.memory.filling) lib.macros.refuel(creep);
    else if (!lib.doUrgentRepair(creep)) lib.doDefenseRepair(creep);
    return;
  }

  // Standing maintenance (Dennis, 2026-07-12): with nothing to build, the
  // retained builder repairs decaying structures — same edge-triggered
  // fill/work cycle, repair instead of build. (memory.repairId keeps the
  // commitment even after the target climbs back over the 80% threshold.)
  if (creep.memory.repairId || lib.repairNeeded(creep.room)) {
    var carried = creep.store.getUsedCapacity(RESOURCE_ENERGY);
    if (carried === 0) creep.memory.filling = true;
    else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) creep.memory.filling = false;
    if (creep.memory.filling === undefined) creep.memory.filling = carried === 0;

    if (creep.memory.filling) lib.macros.refuel(creep);
    else lib.macros.repair(creep);
    return;
  }

  // Nothing to build or repair: act like a (trained) harvester.
  lib.runWithPolicy(creep, Qh, HARVESTER_ACTIONS, lib.sinkFree);
};
