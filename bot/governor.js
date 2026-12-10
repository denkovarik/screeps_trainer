// The scripted governor: ADAPTIVE workforce quotas (mirrors the trainer's
// rl/governor.ts) and MEASURED body recipes. STATIC module.
var lib = require('lib');
// Champion bodies BRED in the trainer's evolution layer ({} until the first
// pool ships). When the room can afford a champion, it wins over the
// hand-shaped recipe — measured fitness beats my guesses.
var BODIES = require('bodies');
// The learned WORKFORCE PLAN (trainer src/rl/workforce.ts -> bot/workforce.js; Dennis 2026-12-10: do more with
// less, keep a reserve): caps on top of the adaptive quotas. No file = the old behavior (no caps).
var PLAN = { harvestWorkSlack: null, transporterMax: 10, upgraderMax: 5, upgradeReserveGate: 0 };
try { PLAN = require('workforce'); } catch (e) { /* default plan */ }
// WORK parts that drain every source exactly: capacity per 300-tick regen / 2 per WORK (5 for a 3000 source)
function harvestWorkNeed(room) {
  var need = 0;
  var srcs = room.find(FIND_SOURCES);
  for (var i = 0; i < srcs.length; i++) need += srcs[i].energyCapacity / ENERGY_REGEN_TIME / HARVEST_POWER;
  return need;
}

// --- adaptive workforce (Dennis, 2026-07-12): every role's headcount ramps
// up and down with measured NEED. Ranges are Dennis's:
//   harvester 1..8, upgrader 0..5, transporter 1..5 (floor 1 whenever a
//   container/storage exists — the buffersBuilt gate covers the 0 case).
// Builders stay event-driven: crew of 3 while a site is open, one standing
// maintenance builder otherwise.
//
// Two signals per role over a rolling 200-tick window:
//   pressure — fraction of ticks that role's WORK existed at all
//   idle     — fraction of role-creep-ticks spent work-idle (3+ ticks with
//              neither movement nor a store change; fatigue counts as moving)
// Busy crew + standing pressure -> quota +1; a mostly-idle crew -> quota -1.
// Attrition retires the surplus — we never kill creeps.
//
// These same (pressure, idle, quota) numbers are the state a per-role
// quota Q-table would read; the measurement layer is shared either way.
// transporter floor 5: measured best on 50k-tick endurance runs
// (2026-07-12 tuning session) — the artery needs standing capacity.
var RANGE = { harvester: [1, 8], upgrader: [0, 5], transporter: [5, 10] };
var START = { harvester: 6, upgrader: 4, transporter: 1 };
var WF_WINDOW = 200;
var STREAK_WINDOWS = 2; // windows a signal must HOLD before the quota moves
var BUILDER_CREW = 3;   // Dennis's knob: crew while a site is open
// Builders exist only on NEED (Dennis, 2026-07-12): a crew while a site is
// open, ONE while something needs repair, NONE otherwise.

function workPressure(room, role) {
  // harvester: somewhere to bank income (any sink on the delivery ladder)
  if (role === 'harvester') return lib.sinkFree(room);
  // upgrader: primaries topped up = surplus energy = upgrade it
  if (role === 'upgrader') return !lib.primarySinkFree(room);
  // transporter: something to haul AND somewhere primary to put it — OR
  // unbalanced containers, which are hauling work all by themselves
  // (Dennis, 2026-07-12).
  return (lib.buffersHaveEnergy(room) && lib.primarySinkFree(room)) ||
    lib.buffersUnbalanced(room);
}

function updateWorkforce(room) {
  if (!Memory.wfQuota) {
    Memory.wfQuota = { harvester: START.harvester, upgrader: START.upgrader, transporter: START.transporter };
  }
  var st = Memory.wfStats;
  if (!st) st = Memory.wfStats = { t: 0, work: {}, idle: {}, alive: {}, moved: {} };

  st.t++;
  for (var role in RANGE) {
    if (workPressure(room, role)) st.work[role] = (st.work[role] || 0) + 1;
  }
  for (var n in Game.creeps) {
    var c = Game.creeps[n];
    if (c.spawning) continue;
    var r = c.memory.role || 'harvester';
    var m = c.memory;
    var used = c.store.getUsedCapacity(RESOURCE_ENERGY);
    // fatigue is locomotion time, not idleness — and it must count as
    // "moving" or heavy bodies would measure as sedentary and lose the
    // MOVE parts they are already short on.
    var moved = c.fatigue > 0 || m._qx !== c.pos.x || m._qy !== c.pos.y;
    var busy = moved || m._qs !== used;
    m._qi = busy ? 0 : (m._qi || 0) + 1;
    m._qx = c.pos.x; m._qy = c.pos.y; m._qs = used;

    st.alive[r] = (st.alive[r] || 0) + 1;
    if (moved) st.moved[r] = (st.moved[r] || 0) + 1;
    if (RANGE[r] && m._qi >= 3) st.idle[r] = (st.idle[r] || 0) + 1;
  }
  if (st.t < WF_WINDOW) return;

  // Sustained signals only (Dennis, 2026-07-12: "if the containers are
  // unbalanced for LONG ENOUGH... if the transporters are idle LONG
  // ENOUGH"): a quota moves one step only after the signal holds for
  // STREAK_WINDOWS consecutive windows, then its streak resets. One noisy
  // window changes nothing.
  if (!Memory.wfStreak) Memory.wfStreak = { up: {}, down: {} };
  for (var r2 in RANGE) {
    var pressure = (st.work[r2] || 0) / st.t;
    var alive = st.alive[r2] || 0;
    var idleFrac = alive > 0 ? (st.idle[r2] || 0) / alive : null;
    var q = Memory.wfQuota[r2] === undefined ? START[r2] : Memory.wfQuota[r2];
    var wantUp = pressure > 0.5 && (idleFrac === null || idleFrac < 0.25);
    var wantDown = idleFrac !== null && idleFrac > 0.5;
    Memory.wfStreak.up[r2] = wantUp ? (Memory.wfStreak.up[r2] || 0) + 1 : 0;
    Memory.wfStreak.down[r2] = wantDown ? (Memory.wfStreak.down[r2] || 0) + 1 : 0;
    if (q < RANGE[r2][1] && Memory.wfStreak.up[r2] >= STREAK_WINDOWS) {
      q++;
      Memory.wfStreak.up[r2] = 0;
    } else if (q > RANGE[r2][0] && Memory.wfStreak.down[r2] >= STREAK_WINDOWS) {
      q--;
      Memory.wfStreak.down[r2] = 0;
    }
    Memory.wfQuota[r2] = q;
  }
  // Movement fraction per role feeds the body recipes (EMA over windows so
  // one odd window doesn't whipsaw the legs off a creep class).
  if (!Memory.moveFrac) Memory.moveFrac = {};
  for (var r3 in RECIPES) {
    var a = st.alive[r3] || 0;
    if (a === 0) continue;
    var f = (st.moved[r3] || 0) / a;
    Memory.moveFrac[r3] = Memory.moveFrac[r3] === undefined
      ? f : 0.5 * Memory.moveFrac[r3] + 0.5 * f;
  }
  Memory.wfStats = { t: 0, work: {}, idle: {}, alive: {}, moved: {} };
}

// --- body recipes: WORKING parts by role; MOVE parts by MEASUREMENT.
// (Dennis, 2026-07-12: "if they hardly move at all, ramp down the move
// parts and ramp up the work and carry parts" / "upgraders and harvesters
// need a lot more work and carry".) moveFrac — the measured fraction of
// ticks the role actually spends moving — sets the MOVE:other ratio,
// floored at 1-in-8 for parked roles and CAPPED per role: workers never
// spend more than 1 MOVE per 2 working parts (throughput beats speed on
// short hauls); transporters may go all the way to 1:1 (speed IS their
// throughput). A parked upgrader stops paying for legs it never uses.
var RECIPES = {
  harvester:   { parts: [WORK, CARRY], defaultMoveFrac: 0.4, moveCap: 0.5 },
  upgrader:    { parts: [WORK, WORK, CARRY], defaultMoveFrac: 0.15, moveCap: 0.5 },
  builder:     { parts: [WORK, CARRY], defaultMoveFrac: 0.4, moveCap: 0.5 },
  transporter: { parts: [CARRY], defaultMoveFrac: 0.9, moveCap: 1 }
};

function genomeCost(g) {
  return (g.work || 0) * 100 + ((g.carry || 0) + (g.move || 0)) * 50;
}

function genomeToBody(g) {
  var body = [];
  for (var w = 0; w < (g.work || 0); w++) body.push(WORK);
  for (var c = 0; c < (g.carry || 0); c++) body.push(CARRY);
  for (var m = 0; m < (g.move || 0); m++) body.push(MOVE);
  return body;
}

// Sample a body from the evolved gene pool (Dennis, 2026-07-12): each
// genome's chance is proportional to its measured fitness, TILTED by the
// room's wealth — a poor room divides fitness by cost (value per energy,
// cheap builds win), a flush room plays raw fitness (the expensive
// high-output builds win). Richness = total room energy vs 3x what the
// spawn+extensions can hold.
function pickEvolvedBody(role, budget, roomEnergy, capacity) {
  var pool = BODIES[role];
  if (!pool || !pool.length) return null;
  var rich = Math.min(1, roomEnergy / (3 * Math.max(1, capacity)));
  var scarcity = 1 - rich;
  var cands = [];
  var total = 0;
  for (var i = 0; i < pool.length; i++) {
    var g = pool[i].genome;
    var cost = genomeCost(g);
    if (!g.move || (g.work || 0) + (g.carry || 0) < 1) continue;
    if (cost > budget || (g.work || 0) + (g.carry || 0) + (g.move || 0) > 50) continue;
    var w = Math.max(0.001, pool[i].fitness) / Math.pow(cost / 100, scarcity);
    cands.push({ genome: g, w: w });
    total += w;
  }
  if (!cands.length) return null;
  var r = Math.random() * total;
  for (var j = 0; j < cands.length; j++) {
    r -= cands[j].w;
    if (r <= 0) return genomeToBody(cands[j].genome);
  }
  return genomeToBody(cands[cands.length - 1].genome);
}

function buildBody(role, budget, roomEnergy, capacity) {
  var evolved = pickEvolvedBody(role, budget, roomEnergy, capacity);
  if (evolved) return evolved;
  var recipe = RECIPES[role];
  if (!recipe) return MINIMAL[role];
  var f = (Memory.moveFrac && Memory.moveFrac[role] !== undefined)
    ? Memory.moveFrac[role] : recipe.defaultMoveFrac;
  var ratio = Math.min(recipe.moveCap, Math.max(0.125, f));

  var body = [], cost = 0, moves = 0, others = 0, j = 0;
  function push(p) {
    if (body.length >= 50 || cost + BODYPART_COST[p] > budget) return false;
    body.push(p);
    cost += BODYPART_COST[p];
    if (p === MOVE) moves++; else others++;
    return true;
  }
  for (;;) {
    if (moves < Math.max(1, Math.ceil(ratio * others))) {
      if (!push(MOVE)) break;
    } else if (!push(recipe.parts[j++ % recipe.parts.length])) break;
  }
  // A body must move AND work; degenerate results fall back to survival.
  if (moves === 0 || others === 0) return MINIMAL[role];
  return body;
}

// Survival builds: always affordable from a bare spawn.
var MINIMAL = {
  harvester: [WORK, CARRY, MOVE],
  upgrader: [WORK, CARRY, MOVE],
  builder: [WORK, CARRY, MOVE],
  transporter: [CARRY, MOVE]
};

// How long to hold out for the desired body before settling for minimal.
// Generous on purpose (Dennis, 2026-07-12: upgraders kept spawning minimal):
// a creep lives 1500 ticks, so waiting 300 for a 4x-WORK body is a bargain.
// The top-tier upgrader costs the room's ENTIRE capacity, so the fill takes
// a while — and the wait clock is per-role, so another role spawning cheap
// doesn't reset the patience saved up for the expensive one.
var BODY_WAIT_LIMIT = 300;

function bodyCost(body) {
  var c = 0;
  for (var i = 0; i < body.length; i++) c += BODYPART_COST[body[i]];
  return c;
}

module.exports.run = function (spawn) {
  // The measurement window must tick EVERY tick — even while spawning or
  // broke — or need and movement stats stretch and lag.
  updateWorkforce(spawn.room);
  if (spawn.spawning) return;
  // spawnCreep draws from the spawn AND extensions — use the room totals.
  var available = spawn.room.energyAvailable;
  var capacity = spawn.room.energyCapacityAvailable;
  if (available < 100) return; // can't afford even a minimal transporter

  var counts = { harvester: 0, upgrader: 0, builder: 0, transporter: 0 };
  for (var name in Game.creeps) {
    var r = Game.creeps[name].memory.role || 'harvester';
    if (counts[r] !== undefined) counts[r]++;
  }
  var siteOpen = spawn.room.find(FIND_CONSTRUCTION_SITES).length > 0;

  var buffersBuilt = spawn.room.find(FIND_STRUCTURES, { filter: function (s) {
    return s.structureType === STRUCTURE_CONTAINER || s.structureType === STRUCTURE_STORAGE;
  } }).length > 0;

  // Builders scale with demand: a full crew while the user has a site open,
  // one while repairs are pending, none when there is nothing to do.
  var builderTarget = siteOpen ? BUILDER_CREW : (lib.repairNeeded(spawn.room) ? 1 : 0);
  var q = Memory.wfQuota;

  // the workforce plan's caps (same rules as the trainer's rl/governor.ts)
  var harvWork = 0;
  for (var hn in Game.creeps) {
    var hc = Game.creeps[hn];
    if ((hc.memory.role || 'harvester') === 'harvester') harvWork += hc.getActiveBodyparts(WORK);
  }
  var slack = PLAN.harvestWorkSlack === null || PLAN.harvestWorkSlack === undefined ? Infinity : PLAN.harvestWorkSlack;
  var harvCapped = harvWork >= harvestWorkNeed(spawn.room) * (1 + slack);
  var tQuota = Math.min(q.transporter, PLAN.transporterMax || 10);
  var uQuota = Math.min(q.upgrader, PLAN.upgraderMax || 5);
  var uGate = counts.upgrader === 0 || lib.reserveFrac(spawn.room) >= (PLAN.upgradeReserveGate || 0);

  var role = null;
  if (counts.harvester < 2) role = 'harvester';
  else if (counts.builder < builderTarget) role = 'builder';
  else if (buffersBuilt && counts.transporter < tQuota) role = 'transporter';
  else if (counts.harvester < q.harvester && !harvCapped) role = 'harvester';
  else if (counts.upgrader < uQuota && uGate) role = 'upgrader';
  if (!role) return;

  // Body budget (Dennis, 2026-07-12): spawn+extension CAPACITY, bounded by
  // the energy that actually EXISTS in the room — banked in containers/
  // storage, lying on the ground, or in transit on creeps — plus what's
  // already in the spawn/extensions. All of it can find its way to the
  // spawn, so it funds the body; designing a body richer than the room
  // means waiting on energy that isn't coming.
  var roomEnergy = available;
  spawn.room.find(FIND_STRUCTURES, { filter: function (s) {
    return (s.structureType === STRUCTURE_CONTAINER ||
            s.structureType === STRUCTURE_STORAGE) && s.store;
  } }).forEach(function (s) {
    roomEnergy += s.store.getUsedCapacity(RESOURCE_ENERGY);
  });
  spawn.room.find(FIND_DROPPED_RESOURCES).forEach(function (d) {
    if (d.resourceType === RESOURCE_ENERGY) roomEnergy += d.amount;
  });
  for (var cn in Game.creeps) {
    roomEnergy += Game.creeps[cn].store.getUsedCapacity(RESOURCE_ENERGY);
  }
  var budget = Math.min(capacity, roomEnergy);

  // Body selection: recipe scaled to the budget when the economy supports
  // it, minimal when it can't — a big body must never deadlock the colony.
  var body = buildBody(role, budget, roomEnergy, capacity);
  var emergency = counts.harvester === 0 ||
    (counts.harvester < 2 && (Memory.starvedTicks || 0) > 50);
  if (emergency || bodyCost(body) > capacity) {
    // Economy collapsed, or the desired body can never fit this room's
    // spawn+extension capacity: go minimal right now.
    body = MINIMAL[role];
  } else if (bodyCost(body) > available) {
    // Affordable in principle — wait for the fill, but not forever.
    if (!Memory.bodyWait) Memory.bodyWait = {};
    Memory.bodyWait[role] = (Memory.bodyWait[role] || 0) + 1;
    if (Memory.bodyWait[role] <= BODY_WAIT_LIMIT) return;
    body = MINIMAL[role];
  }
  if (bodyCost(body) > available) return;

  if (spawn.spawnCreep(body, role + '_' + Game.time, { memory: { role: role } }) === OK) {
    if (Memory.bodyWait) Memory.bodyWait[role] = 0;
  }
};
