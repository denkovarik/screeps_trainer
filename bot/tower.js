// Tower control (Dennis, 2026-07-13): shoot hostiles on sight, heal hurt
// creeps, repair with whatever energy is spare.
// Priorities per tick, first match wins:
//   1. ATTACK the closest hostile creep — defense preempts everything.
//   2. HEAL the most-hurt friendly creep in the room.
//   3. REPAIR, the same tiers as the trainer (src/sim/world.ts, tower):
//      a. a rampart about to decay away (<= 300 hits) — even below the reserve
//      b. a decaying structure (road, container, ...) under 50% of its hits
//      c. the rampart/wall with the LOWEST hits, but only below the learned
//         defense plan's towerRaise (defense.js; at least 10k, null = no cap)
//      d. otherwise the most-worn other structure
//      b-d only with energy above the DEFENSE_RESERVE, so a repair spree never
//      leaves the tower unable to shoot when a raid arrives. The transporters
//      keep the tower fed (third rung of the fill ladder).
// STATIC module.
var lib = require('lib');

var DEFENSE_RESERVE = 500; // energy kept back for shooting
var RAMPART_DECAY = 300;   // a rampart at or below this is lost at its next decay tick
var REPAIR_URGENT = 0.5;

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

  var cap = lib.defenseCap(lib.DEFENSE.towerRaise);
  var dying = null, lowestDefense = null, worst = null, worstFrac = 1;
  var all = tower.room.find(FIND_STRUCTURES, { filter: function (s) { return s.hits && s.hits < s.hitsMax; } });
  for (var j = 0; j < all.length; j++) {
    var s = all[j];
    if (lib.isDefense(s)) {
      if (s.structureType === STRUCTURE_RAMPART && !s.my) continue;
      if (s.structureType === STRUCTURE_RAMPART && s.hits <= RAMPART_DECAY && (!dying || s.hits < dying.hits)) dying = s;
      if (s.hits >= cap) continue;
      if (!lowestDefense || s.hits < lowestDefense.hits) lowestDefense = s;
      continue;
    }
    var frac = s.hits / s.hitsMax;
    if (!worst || frac < worstFrac) { worst = s; worstFrac = frac; }
  }
  var target = dying;
  if (!target) target = (!worst || (worstFrac >= REPAIR_URGENT && lowestDefense)) ? (lowestDefense || worst) : worst;
  if (target && (dying || tower.store.getUsedCapacity(RESOURCE_ENERGY) > DEFENSE_RESERVE)) tower.repair(target);
};
