// Tower control (Dennis, 2026-07-13): shoot hostiles on sight, heal hurt
// creeps, repair decaying structures with whatever energy is spare.
// Priorities per tick, first match wins:
//   1. ATTACK the closest hostile creep — defense preempts everything.
//   2. HEAL the most-hurt friendly creep in the room.
//   3. REPAIR the most-damaged structure — but only with energy above the
//      DEFENSE_RESERVE, so a repair spree never leaves the tower unable to
//      shoot when a raid arrives. Walls excluded (bottomless sink); the
//      transporters keep the tower fed (third rung of the fill ladder).
// STATIC module.
var DEFENSE_RESERVE = 500; // energy kept back for shooting

module.exports.run = function (tower) {
  var hostile = tower.pos.findClosestByRange(FIND_HOSTILE_CREEPS);
  if (hostile) {
    tower.attack(hostile);
    return;
  }

  var hurt = null, worst = 1;
  var creeps = tower.room.find(FIND_MY_CREEPS);
  for (var i = 0; i < creeps.length; i++) {
    var frac = creeps[i].hits / creeps[i].hitsMax;
    if (frac < worst) { worst = frac; hurt = creeps[i]; }
  }
  if (hurt) {
    tower.heal(hurt);
    return;
  }

  if (tower.store.getUsedCapacity(RESOURCE_ENERGY) > DEFENSE_RESERVE) {
    var damaged = tower.room.find(FIND_STRUCTURES, { filter: function (s) {
      return s.hits && s.hits < s.hitsMax * 0.8 && s.structureType !== STRUCTURE_WALL;
    } });
    if (damaged.length > 0) {
      damaged.sort(function (a, b) { return a.hits - b.hits; });
      tower.repair(damaged[0]);
    }
  }
};
