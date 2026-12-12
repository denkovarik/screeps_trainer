// Tower control (Dennis, 2026-07-13): shoot hostiles on sight, heal hurt
// creeps, repair with whatever energy is spare.
// Priorities per tick, first match wins:
//   1. ATTACK the closest hostile creep — defense preempts everything.
//   2. HEAL the most-hurt friendly creep in the room.
//   3. REPAIR, the same tiers as the trainer (src/sim/world.ts, tower):
//      a. a rampart about to decay away (<= 300 hits) — even below the reserve
//      b. a decaying structure (road, container, ...) under 50% of its hits
//      c. FAST phase: the rampart/wall with the LOWEST hits below the learned plan's towerFloor
//         (defense.js; at least 10k, null = always full speed)
//      d. SLOW phase (Dennis, 2026-12-10: never park the walls at a cap): every towerSlowEvery ticks, while the
//         spawn + extensions are full, the weakest rampart/wall ABOVE the floor — a steady build-up toward full.
//         The rate scales with the containers/storage reserve: full = the plan's rate, half = half, <10% = off
//      e. otherwise the most-worn other structure
//      b-e only with energy above the DEFENSE_RESERVE, so a repair spree never
//      leaves the tower unable to shoot when a raid arrives. The transporters
//      keep the tower fed (third rung of the fill ladder).
// STATIC module.
var lib = require('lib');

var DEFENSE_RESERVE = 500; // energy kept back for shooting
var WALL_KEEP = 0.8;       // walls/ramparts only while the tower is above 80% full (mirrors the trainer)
var RAMPART_DECAY = 300;   // a rampart at or below this is lost at its next decay tick
var REPAIR_URGENT = 0.5;

var SURPLUS_RESERVE = 0.5;
var SURPLUS_MAX_PENDING = 1000;
function surplus(room) {
  if (room.energyAvailable < room.energyCapacityAvailable || lib.reserveFrac(room) < SURPLUS_RESERVE) return false;
  var pending = 0, sites = room.find(FIND_MY_CONSTRUCTION_SITES);
  for (var i = 0; i < sites.length; i++) pending += sites[i].progressTotal - sites[i].progress;
  return pending < SURPLUS_MAX_PENDING;
}

module.exports.run = function (tower) {
  var hostile = tower.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
  if (hostile) {
    tower.attack(hostile);
    return;
  }

  var hurt = null, worstHp = 1;
  var creeps = tower.room.find(FIND_MY_CREEPS);
  for (var i = 0; i < creeps.length; i++) {
    var f = creeps[i].hits / creeps[i].hitsMax;
    if (f < worstHp) { worstHp = f; hurt = creeps[i]; }
  }
  if (hurt) {
    tower.heal(hurt);
    return;
  }

  var plan = lib.DEFENSE;
  var cap = lib.defenseCap(plan.towerFloor);
  var dying = null, lowestDefense = null, lowestAbove = null, worst = null, worstFrac = 1;
  var all = tower.room.find(FIND_STRUCTURES, { filter: function (s) { return s.hits && s.hits < s.hitsMax; } });
  for (var j = 0; j < all.length; j++) {
    var s = all[j];
    if (lib.isDefense(s)) {
      if (s.structureType === STRUCTURE_RAMPART && !s.my) continue;
      if (s.structureType === STRUCTURE_RAMPART && s.hits <= RAMPART_DECAY && (!dying || s.hits < dying.hits)) dying = s;
      if (s.hits >= cap) {
        if (!lowestAbove || s.hits < lowestAbove.hits) lowestAbove = s;
        continue;
      }
      if (!lowestDefense || s.hits < lowestDefense.hits) lowestDefense = s;
      continue;
    }
    var frac = s.hits / s.hitsMax;
    if (!worst || frac < worstFrac) { worst = s; worstFrac = frac; }
  }
  var target = dying;
  if (!target) target = (!worst || (worstFrac >= REPAIR_URGENT && lowestDefense)) ? (lowestDefense || worst) : worst;
  // slow phase: nothing urgent and nothing under the floor
  if (!dying && lowestAbove && (!target || (target !== lowestDefense && worstFrac >= REPAIR_URGENT)) &&
      tower.room.energyAvailable >= tower.room.energyCapacityAvailable &&
      Game.time % lib.slowInterval(plan.towerSlowEvery || 5, lib.reserveFrac(tower.room)) === 0) target = lowestAbove;
  // SURPLUS MODE (2026-12-11, mirrors the trainer's surplusEnergy): spawn + extensions full, containers/storage at
  // least half full, under 1000 energy of construction left -> every tick the weakest wall/rampart, no cap.
  if (!dying && (lowestDefense || lowestAbove) && !(worst && worstFrac < REPAIR_URGENT) &&
      surplus(tower.room)) {
    var lowestAny = !lowestDefense ? lowestAbove : !lowestAbove ? lowestDefense
      : (lowestDefense.hits <= lowestAbove.hits ? lowestDefense : lowestAbove);
    target = lowestAny;
  }
  // walls/ramparts only from the top 80% of the tank (2026-12-11): keep the tower full; urgent work uses the reserve
  var keep = DEFENSE_RESERVE;
  if (target && !dying && lib.isDefense(target)) keep = Math.max(DEFENSE_RESERVE, WALL_KEEP * tower.store.getCapacity(RESOURCE_ENERGY));
  if (target && (dying || tower.store.getUsedCapacity(RESOURCE_ENERGY) > keep)) tower.repair(target);
};
