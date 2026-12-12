// The scripted governor: deterministic workforce planning, learned creeps.
// The creep-level policies (harvester/upgrader/builder Q-tables) stay
// trained; hiring quotas come from measurement instead of learning — the
// swarm-size reward sweep (eval_swarm) peaked around 10 creeps on W3N4, and
// the LEARNED governor kept drowning in its own state space (9.5k states of
// tabular Q found degenerate mixes faster than it found the optimum).
// Dennis's call, 2026-07-12: keep the governor simple and human-legible.
//
// Rules, in priority order:
//   1. Two harvesters before anything (the economy must breathe).
//   2. Builders scale with demand: a crew of BUILDER_CREW while a
//      construction site exists, ONE standing builder otherwise (on the real
//      server it maintains/repairs; the sim has no decay, so it falls back
//      to the harvester table).
//   3. Transporters, harvesters, upgraders up to their ADAPTIVE quotas.
// Replacement is automatic: TTL deaths drop the counts, the quotas refill.
import { defenseTargets, planOf, repairTargets } from "../sim/world.js";
import type { BodySpec, CreepRole, SimCreep } from "../shared.js";
import { balanceError, buffers, HARVESTER_ACTIONS, primarySinkFree } from "../sim/macros.js";
import { bestValid } from "./env.js";
import { BODY_MENU, bodyCostOf, type World } from "../sim/world.js";
import type { HarvesterEnv } from "./env.js";
import type { BodyEvolver } from "./evolve.js";
import type { QLearner } from "./qlearn.js";
import { DEFAULT_WORKFORCE, type WorkforcePlan } from "./workforce.js";
import { reserveFrac, SOURCE_REGEN_TICKS } from "../sim/world.js";

// The learned WORKFORCE PLAN (rl/workforce.ts; policies/workforce.json -> bot/workforce.js): caps on top of the
// adaptive quotas. One process-wide plan, like BUILD_PRIORITY: session.ts loads the saved one, the plan search
// (eval_workforce.ts) swaps candidates in per lap.
export let WORKFORCE: WorkforcePlan = { ...DEFAULT_WORKFORCE };
export function setWorkforcePlan(p: WorkforcePlan): void { WORKFORCE = { ...p }; }
export const HARVEST_POWER = 2;
/** WORK parts that drain every source exactly: capacity per regen / 2 per WORK (5 for a 3000 source). */
export function harvestWorkNeed(w: World): number {
  let need = 0;
  for (const src of w.room.sources) need += src.energyCapacity / SOURCE_REGEN_TICKS / HARVEST_POWER;
  return need;
}

// Adaptive workforce (Dennis, 2026-07-12) — mirror of the bot governor's:
// every role's headcount ramps up and down with measured NEED, inside
// Dennis's ranges: harvester 1..8, upgrader 0..5, transporter 1..5 (the
// buffersBuilt gate keeps transporters at 0 until a container exists).
// Sampled at the governor's 25-tick cadence over an 8-sample (~200-tick)
// window:
//   pressure — samples where that role's WORK existed at all
//   idle     — role-creep-samples spent work-idle (3+ ticks, env.idleTicks)
// Busy crew + standing pressure -> +1; mostly-idle crew -> -1. Keyed per
// World, so every training episode starts fresh at the START quotas.
// Caps are env-overridable so tuning sweeps can try mixes without editing
// code (MAX_HARVESTERS / MAX_UPGRADERS / MAX_TRANSPORTERS).
const envInt = (k: string, d: number) => {
  const v = process.env[k];
  return v ? parseInt(v, 10) : d;
};
export const RANGE: Record<string, [number, number]> = {
  harvester: [1, envInt("MAX_HARVESTERS", 8)],
  upgrader: [0, envInt("MAX_UPGRADERS", 5)],
  // floor 5 measured best on 50k-tick endurance (2026-07-12 sweep):
  // the artery needs standing capacity, not just reactive ramping.
  transporter: [envInt("MIN_TRANSPORTERS", 5), envInt("MAX_TRANSPORTERS", 10)],
};
// Idle thresholds for the streak controller — sweepable for tuning.
const IDLE_UP = Number(process.env.WF_IDLE_UP ?? "0.25");   // busy enough to grow
const IDLE_DOWN = Number(process.env.WF_IDLE_DOWN ?? "0.5"); // idle enough to shrink
export const START: Record<string, number> = { harvester: 6, upgrader: 4, transporter: 1 };
export const BUILDER_CREW = 3; // Dennis's knob: crew while a site is open
// Builders exist only on NEED (Dennis, 2026-07-12): a crew while a site is
// open, otherwise none — the sim has no decay, so "repair needed" (which
// keeps one builder alive on the real server) never happens here.

const WF_SAMPLES = 8;
export type WfStats = {
  samples: number;
  work: Record<string, number>;
  idle: Record<string, number>;
  alive: Record<string, number>;
  quota: Record<string, number>;
  // sustained-signal streaks (consecutive windows), per role
  upStreak: Record<string, number>;
  downStreak: Record<string, number>;
};
const wfStats = new WeakMap<World, WfStats>();

// Streak thresholds (Dennis, 2026-07-12: the Q-table quota won't see enough
// training time — "find the best threshold"): a quota only moves after the
// signal HOLDS for STREAK_WINDOWS consecutive 200-tick windows. One noisy
// window changes nothing; sustained imbalance or sustained idleness does.
const STREAK_WINDOWS = 2;

function sinkFreeAny(w: World): boolean {
  for (const s of w.room.structures) {
    if (!["spawn", "extension", "tower", "container", "storage"].includes(s.type)) continue;
    const st = w.structureEnergy.get(s.id);
    if (st && st.capacity - st.energy > 0) return true;
  }
  return false;
}

// Standing transporter work: the room's role-aware balance error (mean
// distance of each container from its role's ideal fill — near-source LOW,
// demand-side HIGH) above 0.25.
function buffersUnbalanced(w: World): boolean {
  return balanceError(w) > 0.25;
}

function workPressure(w: World, role: string): boolean {
  // harvester: somewhere to bank income (any sink on the delivery ladder)
  if (role === "harvester") return sinkFreeAny(w);
  // upgrader: primaries topped up = surplus energy = upgrade it
  if (role === "upgrader") return !primarySinkFree(w);
  // transporter: something to haul AND somewhere primary to put it — OR
  // unbalanced containers, hauling work all by themselves
  return (buffers(w).some(b => b.energy > 0) && primarySinkFree(w)) ||
    buffersUnbalanced(w);
}

// endurance/debug: peek at the live quota + streak state for a world
export function debugWorkforce(env: HarvesterEnv): WfStats | undefined {
  return wfStats.get(env.world);
}

function workforceQuotas(env: HarvesterEnv): Record<string, number> {
  const w = env.world;
  let st = wfStats.get(w);
  if (!st) {
    st = { samples: 0, work: {}, idle: {}, alive: {}, quota: { ...START },
           upStreak: {}, downStreak: {} };
    wfStats.set(w, st);
  }

  st.samples++;
  for (const role of Object.keys(RANGE)) {
    if (workPressure(w, role)) st.work[role] = (st.work[role] ?? 0) + 1;
  }
  for (const c of w.creeps) {
    if (!RANGE[c.role]) continue;
    st.alive[c.role] = (st.alive[c.role] ?? 0) + 1;
    if (env.idleTicks(c.id) >= 3) st.idle[c.role] = (st.idle[c.role] ?? 0) + 1;
  }

  if (st.samples >= WF_SAMPLES) {
    for (const role of Object.keys(RANGE)) {
      const pressure = (st.work[role] ?? 0) / st.samples;
      const alive = st.alive[role] ?? 0;
      const idleFrac = alive > 0 ? (st.idle[role] ?? 0) / alive : null;
      const [lo, hi] = RANGE[role];

      // Sustained signals only: need present and crew busy -> up-streak;
      // crew mostly idle -> down-streak. A quota moves one step after
      // STREAK_WINDOWS consecutive windows agree, then the streak resets.
      const wantUp = pressure > 0.5 && (idleFrac === null || idleFrac < IDLE_UP);
      const wantDown = idleFrac !== null && idleFrac > IDLE_DOWN;
      st.upStreak[role] = wantUp ? (st.upStreak[role] ?? 0) + 1 : 0;
      st.downStreak[role] = wantDown ? (st.downStreak[role] ?? 0) + 1 : 0;
      if (st.quota[role] < hi && (st.upStreak[role] ?? 0) >= STREAK_WINDOWS) {
        st.quota[role]++;
        st.upStreak[role] = 0;
      } else if (st.quota[role] > lo && (st.downStreak[role] ?? 0) >= STREAK_WINDOWS) {
        st.quota[role]--;
        st.downStreak[role] = 0;
      }
    }
    st.samples = 0;
    st.work = {};
    st.idle = {};
    st.alive = {};
  }
  return st.quota;
}

const WCM = 0;  // BODY_MENU index of the balanced starter body
const CCMM = 3; // the pure-hauler body for transporters
const MINIMAL_HARVESTER: BodySpec = { work: 1, carry: 1, move: 1 };

// Body budget (mirror of the bot's, Dennis 2026-07-12): spawn+extension
// CAPACITY bounded by the energy that actually exists in the room — banked,
// dropped, or riding on creeps — all of which can find its way to the spawn.
function bodyBudget(w: World): number {
  let capacity = 0, roomEnergy = 0;
  for (const s of w.room.structures) {
    const st = w.structureEnergy.get(s.id);
    if (!st) continue;
    if (s.type === "spawn" || s.type === "extension") capacity += st.capacity;
    if (["spawn", "extension", "container", "storage"].includes(s.type)) roomEnergy += st.energy;
  }
  for (const d of w.dropped) roomEnergy += d.amount;
  for (const c of w.creeps) roomEnergy += c.store;
  return Math.min(capacity, roomEnergy);
}

export type SpawnOrder = { role: CreepRole; buildIdx?: number; body?: BodySpec };

// evolver (optional): bodies come from the gene pool instead of BODY_MENU;
// greedyBodies plays champions only (evals, never mutates).
export function scriptedGovernor(
  env: HarvesterEnv,
  evolver?: BodyEvolver,
  greedyBodies = false,
): SpawnOrder | null {
  const w = env.world;
  if (w.spawning) return null;
  const spawn = w.room.structures.find(s => s.type === "spawn");
  if (!spawn) return null;

  const count = (role: CreepRole) => w.creeps.filter(c => c.role === role).length;
  const h = count("harvester");

  // STARVATION GUARD (Dennis, 2026-07-12): no harvesters means no income —
  // whatever the quotas or gene pool say, hire a minimal harvester NOW,
  // before the room starves out completely.
  if (h === 0) return { role: "harvester", body: { ...MINIMAL_HARVESTER } };

  const energy = w.structureEnergy.get(spawn.id)?.energy ?? 0;
  if (energy < BODY_MENU[WCM].cost) return null;

  const u = count("upgrader");
  const b = count("builder");

  const t = count("transporter");
  const buffersBuilt = w.room.structures.some(
    st => st.type === "container" || st.type === "storage");

  // no site but the learned defense plan has builders raising ramparts/walls: one standing builder (the bot keeps one too)
  const builderTarget = w.constructionSites.length > 0 ? BUILDER_CREW
    : defenseTargets(w, planOf(w).builderRaise).length > 0 ? 1 : 0;
  const quota = workforceQuotas(env);

  const budget = bodyBudget(w);
  const order = (role: CreepRole, buildIdx: number): SpawnOrder =>
    evolver
      ? { role, body: evolver.proposeBody(role, budget, greedyBodies) }
      : { role, buildIdx };

  // the workforce plan's caps (Dennis 2026-12-10: do more with less; bot/governor.js mirrors)
  const plan = WORKFORCE;
  const harvWork = w.creeps.reduce((n, c) => n + (c.role === "harvester" ? c.body.work : 0), 0);
  const harvCapped = harvWork >= harvestWorkNeed(w) * (1 + plan.harvestWorkSlack);
  const tQuota = Math.min(quota.transporter, plan.transporterMax);
  const uQuota = Math.min(quota.upgrader, plan.upgraderMax);
  const uGate = u === 0 || reserveFrac(w) >= plan.upgradeReserveGate;

  if (h < 2) return order("harvester", WCM);
  if (b < builderTarget) return order("builder", WCM);
  if (buffersBuilt && t < tQuota) return order("transporter", CCMM);
  if (h < quota.harvester && !harvCapped) return order("harvester", WCM);
  if (u < uQuota && uGate) return order("upgrader", WCM);
  return null;
}

// The SCRIPTED builder (Dennis's call -- training builders is a fool's errand): while a site exists, fill up then
// build, edge-triggered like the classic fill cycle; with nothing to build, act on the trained HARVESTER table.
// WHERE it fills is learned (Dennis, 2026-12-11): the builder table picks STORED (container/storage) or HARVEST (a
// source) -- greedily here; the trainer explores it (builderFillPhase). Returns an index into BUILDER_ACTIONS
// ["stored", "harvest", "build", "deliver", "upgrade", "flee"].
export const BUILDER_FILL_ACTIONS = [0, 1];
function builderWorkOpen(env: HarvesterEnv): boolean {
  return env.world.constructionSites.some(st => st.progress < st.cost)
    || repairTargets(env.world, false).length > 0
    || defenseTargets(env.world, planOf(env.world).builderRaise).length > 0;   // learned plan: builders raise defenses
}
/** True when this builder is in the fill half of its scripted cycle (call after scriptedBuilderAction). */
export function builderFillPhase(env: HarvesterEnv, creep: SimCreep, filling: Map<string, boolean>): boolean {
  return builderWorkOpen(env) && filling.get(creep.id) === true;
}
export function scriptedBuilderAction(
  env: HarvesterEnv,
  creep: SimCreep,
  harvester: QLearner,
  filling: Map<string, boolean>,
  builder?: QLearner,
): number {
  if (builderWorkOpen(env)) {
    if (creep.store === 0) filling.set(creep.id, true);
    else if (creep.store >= creep.storeCapacity) filling.set(creep.id, false);
    if (!filling.has(creep.id)) filling.set(creep.id, creep.store === 0);
    if (!filling.get(creep.id)) return 2;                            // build
    if (!builder) return 0;                                          // no table: stored
    const s = env.stateOf(creep);
    return builder.q[s * builder.numActions + 1] > builder.q[s * builder.numActions] ? 1 : 0;
  }
  // No site: the harvester policy decides (its actions map onto builder
  // action indices: harvest->1, feed/bank->3 (deliver), upgrade->4, build->2, flee->5), masked like every policy choice.
  const a = bestValid(harvester, env.stateOf(creep, "harvester"), creep, HARVESTER_ACTIONS);
  return [1, 3, 3, 4, 2, 5][a];
}
