// The harvester environment: reset()/step() around the sim, macro actions in,
// reward out. The reward encodes Dennis's priority, not the behavior itself:
// energy INTO structures pays 1.0/unit, energy into the controller pays
// 0.5/unit, and every tick costs a little. Deliver-when-possible /
// upgrade-otherwise has to EMERGE from those prices.
//
// Multi-creep: every creep runs the same policy (one shared Q-table — a
// homogeneous swarm class, which is exactly Track B's "creep class" idea).
// Each creep sees its own state and earns its own reward; crowding around
// sources is real (creeps exclude each other), so with enough creeps the
// congestion training comes from the swarm itself.
import { DANGER_RANGE, inDanger, haulableEnergy, balanceError, BUILDER_ACTIONS, buffers, GENERAL_ACTIONS, HARVESTER_ACTIONS, isInTheWay, macroIntent, PRIMARY_SINKS, primarySinkFree, TRANSPORTER_ACTIONS, UPGRADER_ACTIONS } from "../sim/macros.js";
import {
  BODY_MENU, CREEP_LIFESPAN, HARVEST_PER_TICK, loadWorld, repairTargets, stepWorld, trySpawnCreep,
  UPGRADE_RANGE, DEFENSE_TYPES, reserveFrac, type World,
} from "../sim/world.js";
import type { BodySpec, CreepIntent, CreepRole, SimCreep } from "../shared.js";

// Tiered prices per unit of energy, by where it lands (Dennis's priority
// order, 2026-07-12): spawn pays best, then extension, container, storage,
// and upgrading the controller pays least — but still pays, so it stays the
// right move when every sink is full.
// ONE value system: a unit of energy is worth what it's worth WHERE IT SITS
// (Dennis's priority ladder), and every reward is a change in colony wealth.
// Hand-tuned per-role prices kept spawning arbitrage strategies (spawn-
// withdraw farming, builders-as-haulers); wealth deltas make "moving energy
// around" net zero by construction — only harvesting, banking it higher up
// the ladder, building, and upgrading create value.
export const WEALTH_WEIGHTS: Record<string, number> = {
  spawn: 1.0,
  extension: 0.8,
  tower: 0.7, // defenses stay armed: third on Dennis's delivery ladder
  container: 0.6,
  storage: 0.4,
};
export const CONSTRUCTION_WEIGHT = 0.9; // energy embodied in sites/structures
export const CONTROLLER_WEIGHT = 0.9;   // energy converted to controller progress
export const TICK_PENALTY = 0.01;

// DEFENSE AS AN ASSET (Dennis, 2026-12-10). Wall/rampart hits used to be worth only their 1-energy build cost
// spread over 300M hits -- effectively zero -- so every repair above the minimum scored as wasted energy and the
// learner parked all defenses at 10k. Now hits are valued at the energy price of putting them there (a creep repairs
// 100 hits per energy), as embodied construction, with diminishing returns: hit h is worth
// DEFENSE_HIT_VALUE / (1 + h / DEFENSE_SATURATION). So a tower repair (800 hits / 10 energy up close) roughly breaks
// even against energy held in a tower at low hits, and beats energy idling in storage until ~300k; past that, walls
// only pay if raids actually hit them. It's a stock: decay and invader damage take it away automatically.
export const DEFENSE_HIT_VALUE = CONSTRUCTION_WEIGHT / 100;
export const DEFENSE_SATURATION = 300_000;
// THE RESERVE (Dennis, 2026-12-10: "create some type of incentive to keep the containers full of energy ... after an
// attack they need to repair a bunch of buildings ... or all the creeps die, they can spawn new creeps"). Every tick
// the test laps pay RESERVE_BONUS x (reserve fill / RESERVE_TARGET), capped at 1: an insurance premium for holding
// banked energy. It saturates at RESERVE_TARGET (60%) so source containers never fill up and waste mining.
// Holding the target for a whole 15k-tick lap pays ~7.5k -- a few % of a lap's score: enough to beat spending that
// energy on extra creeps, not enough to beat upgrading the surplus above the target.
export const RESERVE_BONUS = 0.5;
export const RESERVE_TARGET = 0.6;
export function reserveBonus(world: World): number {
  return RESERVE_BONUS * Math.min(1, reserveFrac(world) / RESERVE_TARGET);
}
// Spawning is charged in the test laps at the average spawn/extension price: the haulers were paid for filling the
// spawn and extensions, so an unpriced spawn made every extra creep count as profit ("spawn everything it can").
export const SPAWN_CHARGE = (WEALTH_WEIGHTS.spawn + WEALTH_WEIGHTS.extension) / 2;

export function defenseValue(world: World): number {
  let v = 0;
  for (const st of world.room.structures) {
    if (!DEFENSE_TYPES.has(st.type)) continue;
    const hp = world.structureHits.get(st.id);
    if (!hp || hp.hits <= 0) continue;
    v += DEFENSE_HIT_VALUE * DEFENSE_SATURATION * Math.log1p(hp.hits / DEFENSE_SATURATION);
  }
  return v;
}

// Loitering: a creep that neither moves nor works for more than IDLE_GRACE
// consecutive ticks bleeds extra reward — parked creeps clog paths.
export const IDLE_GRACE = 5;
export const IDLE_PENALTY = 0.05;
// Hoarding: idling WHILE HOLDING energy is worse than plain idling — that
// energy is locked away from the rest of the colony. Give it back instead.
export const HOARD_PENALTY = 0.1;
// Starvation pressure (Dennis, 2026-07-12, cranked to DO-OR-DIE on his
// call): every tick a primary sink (spawn/extension/tower) has free
// capacity, transporters bleed hard — scaled by the WEALTH_WEIGHT of the
// most valuable unfilled sink, so spawn/extensions (1.0/0.8) dominate the
// tower (0.7) and everything else. At 0.15/tick an unfilled spawn wipes out
// any other income a transporter could be chasing — keeping the spawn and
// extensions full IS the job; the rest is what you do when that's done.
// Charged only while there is energy they could actually move (carrying, or
// a buffer has stock) — a starving room isn't the transporter's fault.
export const STARVE_PENALTY = 0.15;
// Container balance objective (Dennis, 2026-07-12, refined the same day):
// balanceError is the mean distance of each container from its ROLE's ideal
// fill — near-source containers LOW (miners need dump headroom; a full one
// sends harvesters trekking), demand-side containers HIGH (upgraders refuel
// next door). Transporters bleed in proportion, so minimizing the error is
// their standing objective once the primaries are fed. Deliberately an
// order below the starvation penalty.
export const BALANCE_PENALTY = 0.05;
// Parking shaping (Dennis, 2026-07-12): a LOITERING creep is punished every
// tick it sits on a work tile (the clogging idle penalty below) and paid a
// one-time bonus the moment it steps OFF the work tiles. The mirror charge
// for stepping back on makes an oscillation net zero — parking can't be
// farmed, only genuinely gotten out of the way.
export const PARK_BONUS = 0.05;
// Need-weighted containers (Dennis, 2026-07-12): energy in a container is
// worth MORE when the container is empty — marginal value slides from 0.6
// (empty, the container base) down to 0.4 (full, storage tier). Balancing
// a full container into an empty one is then REAL earned wealth, and
// overstuffing one container pays less and less.
export const CONTAINER_NEED_SPAN = 0.2;
// SPAWN NEED (2026-12-11): the same need weighting for the spawn and extensions. A deposit there is worth
// SPAWN_NEED_SPAN more the emptier they are (spawn + extensions together: +0.4 when empty, +0 when full). Without it,
// with near-empty containers (withdraw costs 0.6), feeding an extension (0.8) and "balancing" into an empty controller
// container (0.6 + container need) both netted ~+0.2, learning noise flipped full transporters to balance, the spawn
// starved and the colony died at the first raid. The starve charge couldn't fix it: every hauler pays it, whatever it
// chooses.
export const SPAWN_NEED_SPAN = 0.4;
// Distance discipline (Dennis, 2026-07-12: "maximize the energy they
// transport while minimizing the distance they travel"): transporters pay
// per tile moved. Aimless shuttling — wealth-neutral container loops —
// now bleeds; a purposeful haul out-earns its mileage many times over.
export const TRANSPORT_MOVE_COST = 0.05;
// Tower readiness (the human, 2026-07-25): the flat starve penalty made
// 950/1000 hurt exactly as much as 501/1000, so transporters learned to
// refill in big batches. This term scales with the DEFICIT, so nearly-full
// is always better than half-full and topping off keeps paying.
export const TOWER_TOPOFF_PENALTY = 0.1;

// A creep is a depreciating asset: worth its build cost fresh, zero at
// death. Buying one is wealth-neutral (spawn energy becomes creep value);
// its DEPRECIATION is the ongoing cost it must out-earn to be worth having.
export const creepValue = (c: SimCreep) => c.bodyCost * (c.ttl / CREEP_LIFESPAN);

// The carry bucket: 0 empty, 1 partial, 2 FULL. For a creep with WORK, "full" starts when the next harvest swing
// (2/WORK) no longer fits (Dennis, 2026-12-11: harvesters kept mining at nearly-full and the overflow dropped on the
// ground and rotted). It's what the creep SEES; what it does about it -- unload now, or take one more swing -- is
// learned, with DROP_CHARGE pricing the spill. bot/lib.js stateOf mirrors this.
export function carryBucket(creep: SimCreep): number {
  if (creep.store === 0) return 0;
  const swing = creep.body && creep.body.work > 0 ? HARVEST_PER_TICK * creep.body.work : 1;
  return creep.storeCapacity - creep.store < swing ? 2 : 1;
}
// Energy a creep mines and lets fall to the ground is charged at the container tier: mined energy is worth nothing
// until it's PLACED (Dennis, 2026-12-11: "energy should not count until it's placed in a container or storage"),
// and spilling it is a loss. A transporter that scoops the pile up later still earns its delivery.
export const DROP_CHARGE = 0.6;
// UNMINED ENERGY (Dennis, 2026-12-11: "whatever energy was left over right before the reset ... so they learn that
// they have to mine everything they can"). A source refills to full every 300 ticks; what's still in it then is gone.
// At each refill, the leftover is charged to the harvesters homed on that source (all harvesters if none is), split
// by WORK parts. Small on purpose -- a nudge, not the main signal: 0.1 per energy, so a whole untouched 3000-energy
// source costs 300, about what delivering 500 energy to the spawn earns.
export const WASTE_CHARGE = 0.1;
// Mining by anyone but a harvester (an upgrader or builder that chose "harvest") is charged like a withdrawal from a
// container: energy in a source is the colony's either way, so taking it isn't free. Before this, a withdrawal cost
// 0.6/energy and mining cost nothing, so the reward itself taught upgraders and builders to crowd the sources.
export const NONHARVESTER_MINE_CHARGE = 0.6;
// What a HARVESTER earns per energy placed (Dennis, 2026-12-11): spawn and extensions most, then container, storage
// and tower equally, then a construction site last. Distance is priced by the deliver macro (sim/macros.ts
// DELIVER_RANK x 0.95/tile) and by the time a long walk costs. Other roles keep WEALTH_WEIGHTS.
// ...except that energy BANKED in a container or storage while no transporter is alive is worth only BANK_NO_HAULERS:
// nobody will move it on to the spawn (Dennis, 2026-12-11: "if there are no transporters, the harvesters can learn
// to move their energy directly to the spawn or extensions"). Feeding pays the full 1.0 either way.
export const BANK_NO_HAULERS = 0.3;
export const HARVESTER_DEPOSIT_WEIGHTS: Record<string, number> = {
  spawn: 1.0, extension: 1.0, container: 0.7, storage: 0.7, tower: 0.7, construction: 0.5,
};

// State: carry bucket (empty / partial / full) x a context bit x
// am-I-in-upgrade-range-of-the-controller. The context bit is role-specific:
// harvesters see "is there anywhere to dump", upgraders see "is there stored
// energy to withdraw". The at-controller bit exists because upgrading drains
// 1 energy/tick, which parks the creep in "partial" for ~48 ticks AT the
// controller — without the bit, that aliases with "partial after one harvest
// tick at the source" and the two situations poison each other's Q-value.
// Deliberately still tiny; the macro layer owns all other spatial reasoning.
// DANGER (2026-12-10, learned fleeing): the top bit -- an invader within DANGER_RANGE. States 0..11 are the
// old safe layout unchanged, 12..23 the same situations under threat, where "flee" becomes choosable.
// HAULERS (Dennis, 2026-12-11: "give the creeps an idea of the other types of creeps ... if there are no transporters
// the harvesters can learn to move their energy directly to the spawn or extensions, otherwise they're safe dumping
// it in the nearest container"): the next bit up -- is any transporter alive. States 0..11 no haulers, 12..23 with
// haulers, each half as before; 24..47 the same under DANGER.
// For TRANSPORTERS that bit means "spawn + extensions at least SPAWN_LOW_FRAC full" instead (they'd always see
// themselves): states 0..11 = the spawn is LOW, 12..23 = it isn't. stateNames still prints it as "/no-haulers".
export const SPAWN_LOW_FRAC = 0.5;
export const BASE_STATES = 12;
export const SAFE_STATES = BASE_STATES * 2;
export const NUM_STATES = SAFE_STATES * 2;
export { DANGER_RANGE };
export const NUM_ACTIONS = HARVESTER_ACTIONS.length;       // 3
export const UPGRADER_NUM_ACTIONS = UPGRADER_ACTIONS.length; // 2 (refuel/upgrade)
export const BUILDER_NUM_ACTIONS = BUILDER_ACTIONS.length;   // 4
export const TRANSPORTER_NUM_ACTIONS = TRANSPORTER_ACTIONS.length; // 3 (loadup/fill/balance)

// GENERALIST MODE (--generalist, or GENERALIST=1 so child processes inherit it): one shared body-aware table
// for every creep instead of one table per role. Off by default: the deployed bot is the per-role design.
export let GENERALIST = process.env.GENERALIST === "1";
export function setGeneralist(v: boolean): void { GENERALIST = v; if (v) process.env.GENERALIST = "1"; }
// state: carry (3) x body profile (4: no WORK / carry-heavy / mixed / work-heavy) x a primary sink needs energy (2)
// x energy to haul (2) x work to do -- a site, or something decaying to repair (2) x within upgrade range (2)
export const GENERAL_NUM_STATES = 3 * 4 * 2 * 2 * 2 * 2;   // 192
export const GENERAL_NUM_ACTIONS = GENERAL_ACTIONS.length; // 8
/** The body profile the generalist state carries: 0 no WORK (can't harvest/build/upgrade), then by the WORK share of
 *  the WORK+CARRY parts: 1 carry-heavy (< 0.4), 2 mixed (< 0.65), 3 work-heavy. */
export function bodyProfile(b: { work: number; carry: number }): number {
  if (b.work <= 0) return 0;
  const f = b.work / Math.max(1, b.work + b.carry);
  return f < 0.4 ? 1 : f < 0.65 ? 2 : 3;
}
export type LifeRecord = {
  id: string; role: CreepRole; body: BodySpec; born: number; ticks: number;
  acts: Record<string, number>;      // ticks per macro chosen
  moved: number; fillSum: number;    // ticks it moved; summed fill fraction (mean = fillSum / ticks)
  mined: number; upgraded: number; built: number; delivered: Record<string, number>;
  died: boolean;                     // false: the episode ended first
};
export const BODY_PROFILE_NAMES = ["noWORK", "carry-heavy", "mixed", "work-heavy"];

export function vocabFor(role: CreepRole) {
  if (GENERALIST) return GENERAL_ACTIONS;
  return role === "harvester" ? HARVESTER_ACTIONS
    : role === "upgrader" ? UPGRADER_ACTIONS
    : role === "transporter" ? TRANSPORTER_ACTIONS
    : BUILDER_ACTIONS;
}

// Action validity (mirrors the bot's masking): an empty creep cannot SPEND
// energy, a full one cannot GATHER more. Without this, a policy can choose
// physical no-ops — e.g. empty transporters picking "fill" and standing at
// the spawn transferring nothing.
const SPEND_ACTIONS = new Set(["deliver", "feed", "bank", "upgrade", "build", "fill", "balance"]);
const GAIN_ACTIONS = new Set(["harvest", "withdraw", "refuel", "loadup", "stored"]);

// Body masking: harvesting, building and upgrading need a WORK part; refuel may pick a source, so it does too
// (a WORK-less creep gathers with loadup). Every creep the sim spawns has CARRY, so nothing masks on that.
const WORK_ACTIONS = new Set(["harvest", "build", "upgrade", "refuel"]);

/** state: the creep's current state index, when known -- "flee" is valid only in a danger state. */
export function isValidAction(creep: SimCreep, action: string, state?: number): boolean {
  if (action === "flee") return state !== undefined && !GENERALIST && state >= SAFE_STATES;
  if (WORK_ACTIONS.has(action) && creep.body && creep.body.work <= 0) return false;
  if (SPEND_ACTIONS.has(action)) return creep.store > 0;
  if (GAIN_ACTIONS.has(action)) return creep.store < creep.storeCapacity;
  return true;
}

// Greedy best among VALID actions only (epsilon handled by callers).
export function bestValid(agent: { q: Float64Array; numActions: number },
                          state: number, creep: SimCreep, vocab: readonly string[]): number {
  let b = -1;
  for (let a = 0; a < vocab.length; a++) {
    if (!isValidAction(creep, vocab[a], state)) continue;
    if (b === -1 || agent.q[state * agent.numActions + a] > agent.q[state * agent.numActions + b]) b = a;
  }
  return b === -1 ? 0 : b;
}

export function stateNames(): string[] {
  const carry = ["empty", "partial", "full"];
  const sink = ["sinks-full", "sink-free"];
  const at = ["afield", "at-ctrl"];
  const names: string[] = [];
  for (const d of ["", "/DANGER"]) for (const h of ["/no-haulers", ""]) for (const c of carry) for (const s of sink)
    for (const a of at) names.push(`${c}/${s}/${a}${h}${d}`);
  return names;
}

// The spawner is the workforce planner: state = harvester count x upgrader
// count x how much it can afford (broke / cheap build / any build) x
// early/late in the episode. Actions = wait, or order any BODY_MENU build
// as either role; reward = the GLOBAL income stream minus per-creep upkeep.
// Optimal swarm size, role mix, AND body composition are all its problem.
// The early/late bit exists because a creep pays for itself over hundreds
// of ticks: buying early is good, buying at the buzzer is pure loss, and
// without the bit those opposite outcomes share one Q-cell.
export const MAX_HARV_BUCKET = 10;  // 10+ aliases; above the measured optimum
export const MAX_UPG_BUCKET = 5;    // 5+ upgraders is already a lot
export const MAX_BLD_BUCKET = 3;    // builders are a small specialist corps
const SPAWN_ROLES: CreepRole[] = ["harvester", "upgrader", "builder"];
export const SPAWNER_STATES =
  (MAX_HARV_BUCKET + 1) * (MAX_UPG_BUCKET + 1) * (MAX_BLD_BUCKET + 1) * 3 * 2 * 2;
// wait + role x build. (Construction sites are the player's call now — the
// governor just reads the site bit and staffs accordingly.)
export const SPAWNER_ACTIONS = 1 + SPAWN_ROLES.length * BODY_MENU.length;
export function spawnerStateNames(): string[] {
  const names: string[] = [];
  for (let h = 0; h <= MAX_HARV_BUCKET; h++)
    for (let u = 0; u <= MAX_UPG_BUCKET; u++)
      for (let b = 0; b <= MAX_BLD_BUCKET; b++)
        for (const a of ["broke", "cheap", "flush"])
          for (const t of ["early", "late"])
            for (const s of ["nosite", "site"])
              names.push(`h=${h}/u=${u}/b=${b}/${a}/${t}/${s}`);
  return names;
}
export const SPAWNER_ACTION_NAMES = [
  "wait",
  ...SPAWN_ROLES.flatMap(r => BODY_MENU.map(b => `${r[0].toUpperCase()}:${b.name}`)),
];
// Decode an action index (1..) into role + build (BUILD is handled apart).
export function spawnerActionSpec(action: number): { role: CreepRole; buildIdx: number } | null {
  if (action <= 0 || action > SPAWN_ROLES.length * BODY_MENU.length) return null;
  const i = action - 1;
  return {
    role: SPAWN_ROLES[Math.floor(i / BODY_MENU.length)],
    buildIdx: i % BODY_MENU.length,
  };
}

export type ResetOptions = {
  spawnStartsFull?: boolean;
  flicker?: boolean;   // artificial source blocking (crowding stand-in)
  creeps?: number;
  extensions?: number;
  container?: boolean;
  storage?: boolean;
  ticks?: number;      // this episode's length (defaults to the env's default)
};

export class HarvesterEnv {
  readonly roomPath: string;
  readonly defaultTicks: number;
  maxTicks: number; // current episode's length (curriculum ramps it up)
  world!: World;

  // Source flicker: the source nearest a creep randomly becomes "blocked"
  // (crowded) and later unblocks — the condition that makes naive
  // nearest-source bots ping-pong in mid-room. Used for LOW creep counts;
  // once the swarm is big enough, real crowding takes over.
  private flicker = false;
  private blockedId: string | null = null;
  private flickerAt = 0;

  // Per-creep reward attribution baselines.
  private prevDeliveredBy = new Map<string, Record<string, number>>();
  private prevWithdrewBy = new Map<string, Record<string, number>>();
  private prevUpgraded = new Map<string, number>();
  private prevDropped = new Map<string, number>();
  private prevSourceWasted = new Map<string, number>();
  private prevMined = new Map<string, number>();
  /** Running totals of every reward part, summed over all creeps (diagnostics: which charge dominates). */
  rewardParts: Record<string, number> = {};
  // Consecutive do-nothing ticks per creep (no move, no store change).
  private idleStreak = new Map<string, number>();
  private prevInWay = new Map<string, boolean>();
  private prevFillDep = new Map<string, number>();
  private prevFillWdr = new Map<string, number>();

  constructor(roomPath: string, maxTicks = 800) {
    this.roomPath = roomPath;
    this.defaultTicks = maxTicks;
    this.maxTicks = maxTicks;
    this.reset({});
  }

  // ------------------------------------------------------------ LIFE RECORDS (niche discovery, rl/niches.ts)
  // With recordLives on, every creep's life is summarized as it is lived: its body, how many ticks it spent on
  // each macro, how often it moved, how full it ran, what it produced. A life ends when the creep dies (died) or
  // the episode resets (cut short). The niche report clusters these BEHAVIOR FINGERPRINTS to find the colony's
  // niches without being told what they are.
  recordLives = false;
  lives: LifeRecord[] = [];
  private living = new Map<string, LifeRecord>();
  /** Close the lives still running (episode over) into `lives`. */
  flushLives(): void {
    for (const r of this.living.values()) this.lives.push(r);
    this.living.clear();
  }

  reset(opts: ResetOptions): number {
    this.flushLives();
    this.maxTicks = opts.ticks ?? this.defaultTicks;
    this.world = loadWorld(this.roomPath, {
      spawnStartsFull: opts.spawnStartsFull ?? false,
      creepCount: opts.creeps ?? 1,
      extensions: opts.extensions ?? 0,
      container: opts.container ?? false,
      storage: opts.storage ?? false,
    });
    this.flicker = opts.flicker ?? false;
    this.blockedId = null;
    this.flickerAt = 30 + Math.floor(Math.random() * 80);
    this.prevDeliveredBy.clear();
    this.prevWithdrewBy.clear();
    this.prevUpgraded.clear();
    this.prevDropped.clear();
    this.prevSourceWasted.clear();
    this.prevMined.clear();
    this.rewardParts = {};
    this.idleStreak.clear();
    this.prevInWay.clear();
    this.prevFillDep.clear();
    this.prevFillWdr.clear();
    this.spawnFailStreak = 0;
    this.prevWealth = this.worldWealth();
    return this.stateOf(this.world.creeps[0]);
  }

  private applyFlicker() {
    // Once the swarm is big enough, crowding is real and the artificial
    // stand-in retires (Dennis called this: "the creeps will block the
    // sources themselves"). No creeps (all died) -> nothing to pressure.
    // Runs in every training mode, whatever the swarm size (Dennis's call —
    // real crowding exists too, but the artificial blocks guarantee steady
    // exposure). Only skipped when no creeps exist to pressure.
    if (!this.flicker || this.world.creeps.length === 0) return;
    if (this.world.tick < this.flickerAt) return;
    if (this.blockedId) {
      const st = this.world.sourceEnergy.get(this.blockedId);
      if (st) st.blocked = false;
      this.blockedId = null;
      this.flickerAt = this.world.tick + 40 + Math.floor(Math.random() * 120);
    } else {
      const c = this.world.creeps[0];
      let best: string | null = null;
      let bestD = Infinity;
      for (const s of this.world.room.sources) {
        const d = Math.max(Math.abs(c.x - s.x), Math.abs(c.y - s.y));
        if (d < bestD) { bestD = d; best = s.id; }
      }
      if (best) {
        this.world.sourceEnergy.get(best)!.blocked = true;
        this.blockedId = best;
      }
      this.flickerAt = this.world.tick + 30 + Math.floor(Math.random() * 90);
    }
  }

  private sinkFree(): boolean {
    for (const s of this.world.room.structures) {
      if (WEALTH_WEIGHTS[s.type] === undefined) continue; // all deliverable types
      const st = this.world.structureEnergy.get(s.id);
      if (st && st.capacity - st.energy > 0) return true;
    }
    return false;
  }

  private storedEnergyAvailable(): boolean {
    for (const s of this.world.room.structures) {
      if (s.type !== "spawn" && s.type !== "extension" &&
          s.type !== "container" && s.type !== "storage") continue;
      if ((this.world.structureEnergy.get(s.id)?.energy ?? 0) > 0) return true;
    }
    return false;
  }

  // the room-wide generalist bits, computed once per tick (every creep reads them)
  private roomBitsAt = -1;
  private roomBits = { sink: 0, haul: 0, work: 0 };
  generalState(creep: SimCreep): number {
    const w = this.world;
    if (this.roomBitsAt !== w.tick) {
      this.roomBitsAt = w.tick;
      this.roomBits = {
        sink: primarySinkFree(w) ? 1 : 0,
        haul: haulableEnergy(w) ? 1 : 0,
        work: w.constructionSites.length > 0 || repairTargets(w, false).length > 0 ? 1 : 0,
      };
    }
    const carry = carryBucket(creep);
    const ctrl = w.room.controller;
    const at = Math.max(Math.abs(creep.x - ctrl.x), Math.abs(creep.y - ctrl.y)) <= UPGRADE_RANGE ? 1 : 0;
    const { sink, haul, work } = this.roomBits;
    return ((((carry * 4 + bodyProfile(creep.body)) * 2 + sink) * 2 + haul) * 2 + work) * 2 + at;
  }

  /** This tick's charge per creep for source energy lost to regen (WASTE_CHARGE): the leftover of each source that
   *  just refilled, split by WORK among the harvesters homed on it (all harvesters if none is). */
  private chargeUnmined(): Map<string, number> {
    const out = new Map<string, number>();
    const w = this.world;
    for (const [srcId, total] of w.sourceWasted) {
      const lost = total - (this.prevSourceWasted.get(srcId) ?? 0);
      this.prevSourceWasted.set(srcId, total);
      if (lost <= 0) continue;
      const harvesters = w.creeps.filter(c => c.role === "harvester" && c.body.work > 0);
      const homed = harvesters.filter(c => c.homeId === srcId);
      const crew = homed.length ? homed : harvesters;
      const work = crew.reduce((a, c) => a + c.body.work, 0);
      for (const c of crew) out.set(c.id, (out.get(c.id) ?? 0) + WASTE_CHARGE * lost * c.body.work / work);
    }
    return out;
  }

  stateOf(creep: SimCreep, roleOverride?: CreepRole): number {
    if (GENERALIST && !roleOverride) return this.generalState(creep);
    const role = roleOverride ?? creep.role;
    const ctrl = this.world.room.controller;
    const carry = carryBucket(creep);
    // The context bit is role-specific: harvesters see "anywhere to dump",
    // upgraders see "stored energy to take", builders see "site to build",
    // transporters see "do the primary sinks (spawn/ext/tower) need energy".
    const context = (role === "harvester" ? this.sinkFree()
      : role === "upgrader" ? this.storedEnergyAvailable()
      : role === "transporter" ? primarySinkFree(this.world)
      : this.world.constructionSites.length > 0) ? 1 : 0;
    // Third bit: at-controller for workers; for transporters it's "is there
    // energy to haul" (buffers, ground piles, tombstones, ruins).
    const bit3 = role === "transporter"
      ? (haulableEnergy(this.world) ? 1 : 0)
      : (Math.max(Math.abs(creep.x - ctrl.x), Math.abs(creep.y - ctrl.y)) <= UPGRADE_RANGE ? 1 : 0);
    const danger = inDanger(this.world, creep) ? 1 : 0;
    // for a TRANSPORTER the haulers bit would always be 1 (it counts itself), so it carries SPAWN NOT LOW instead:
    // 0 = spawn + extensions under half full (2026-12-11, after learned tables kept choosing "balance" while the spawn
    // starved -- "has some room" alone couldn't tell a topped-up spawn from an empty one)
    const haulers = role === "transporter" ? (this.primaryFill() >= SPAWN_LOW_FRAC ? 1 : 0)
      : this.world.creeps.some(c => c.role === "transporter") ? 1 : 0;
    return danger * SAFE_STATES + haulers * BASE_STATES + (carry * 2 + context) * 2 + bit3;
  }

  spawnerState(): number {
    const spawn = this.world.room.structures.find(s => s.type === "spawn");
    const energy = spawn ? this.world.structureEnergy.get(spawn.id)?.energy ?? 0 : 0;
    const cheapest = Math.min(...BODY_MENU.map(b => b.cost));
    const priciest = Math.max(...BODY_MENU.map(b => b.cost));
    const afford = this.world.spawning || energy < cheapest ? 0
      : energy < priciest ? 1
      : 2;
    const late = this.world.tick * 2 > this.maxTicks ? 1 : 0;
    const h = Math.min(this.world.creeps.filter(c => c.role === "harvester").length, MAX_HARV_BUCKET);
    const u = Math.min(this.world.creeps.filter(c => c.role === "upgrader").length, MAX_UPG_BUCKET);
    const b = Math.min(this.world.creeps.filter(c => c.role === "builder").length, MAX_BLD_BUCKET);
    const site = this.world.constructionSites.length > 0 ? 1 : 0;
    return ((((h * (MAX_UPG_BUCKET + 1) + u) * (MAX_BLD_BUCKET + 1) + b) * 3 + afford) * 2 + late) * 2 + site;
  }


  // Affordability fallback (Dennis, 2026-07-12 — the population-collapse
  // fix): an evolved body is priced against TOTAL room energy, but spawning
  // can only draw from the spawn+extensions. If an order keeps failing
  // (banks too low), settle for the survival build after ~150 ticks instead
  // of deadlocking the hiring ladder while the colony TTLs out.
  private spawnFailStreak = 0;

  trySpawnWithFallback(build: number | BodySpec | undefined, role: CreepRole): boolean {
    if (this.trySpawn(build, role)) {
      this.spawnFailStreak = 0;
      return true;
    }
    this.spawnFailStreak++;
    if (this.spawnFailStreak >= 6) { // 6 governor calls ~ 150 ticks of failing
      const minimalIdx = role === "transporter" ? 3 : 0; // CCMM : WCM
      if (this.trySpawn(minimalIdx, role)) {
        this.spawnFailStreak = 0;
        return true;
      }
    }
    return false;
  }

  trySpawn(build: number | BodySpec | undefined, role: CreepRole): boolean {
    // Builder policy lives in the governor (Dennis, 2026-07-12): a crew
    // while a site is open, ONE standing maintenance builder otherwise — so
    // no builder veto here. A veto below the governor deadlocks the whole
    // hiring ladder: the failed order just gets re-issued forever.
    return trySpawnCreep(this.world, build ?? 0, role);
  }

  // Wealth baseline for the governor's delta reward.
  private prevWealth = 0;

  // One world tick: every creep executes its assigned macro. Returns each
  // creep's individually-attributed reward plus the spawner's global reward
  // (everyone's income minus creeps bought this tick).
  stepAll(actions: Map<string, number>): {
    rewards: Map<string, number>;
    globalReward: number;
    done: boolean;
  } {
    this.applyFlicker();

    // Snapshot pre-step position/store to detect do-nothing ticks.
    const before = new Map<string, { x: number; y: number; store: number }>();
    for (const c of this.world.creeps) before.set(c.id, { x: c.x, y: c.y, store: c.store });
    const spawnNeed = SPAWN_NEED_SPAN * (1 - this.primaryFill());

    const intents = new Map<string, CreepIntent>();
    for (const c of this.world.creeps) {
      const a = actions.get(c.id);
      if (a === undefined) continue;
      intents.set(c.id, macroIntent(this.world, c, vocabFor(c.role)[a]));
    }
    stepWorld(this.world, intents);

    // Per-creep rewards: each creep's actions valued in wealth terms.
    // Depositing energy earns the tier's weight; withdrawing pays it back
    // symmetrically; converting energy into structures or controller
    // progress earns those weights. Moving energy around nets zero.
    const rewards = new Map<string, number>();
    const starvedWeight = this.starvedSinkWeight();
    const bufs = buffers(this.world);
    const bufferStock = bufs.some(b => b.energy > 0);
    const balanceErr = balanceError(this.world);
    const wasteCharge = this.chargeUnmined();
    const haulersAlive = this.world.creeps.some(c => c.role === "transporter");
    for (const c of this.world.creeps) {
      const prevBy = this.prevDeliveredBy.get(c.id) ?? {};
      const prevWd = this.prevWithdrewBy.get(c.id) ?? {};
      let earned = 0;
      for (const [type, total] of Object.entries(c.deliveredBy)) {
        const delta = total - (prevBy[type] ?? 0);
        earned += delta * (c.role === "harvester" && !GENERALIST
                             ? ((type === "container" || type === "storage") && !haulersAlive ? BANK_NO_HAULERS : HARVESTER_DEPOSIT_WEIGHTS[type] ?? 0)
                           : type === "construction" ? CONSTRUCTION_WEIGHT
                           : WEALTH_WEIGHTS[type] ?? 0)
                 + (type === "spawn" || type === "extension" ? delta * spawnNeed : 0);
      }
      for (const [type, total] of Object.entries(c.withdrewBy)) {
        earned -= (total - (prevWd[type] ?? 0)) * (WEALTH_WEIGHTS[type] ?? 0);
      }
      // Need weighting: container deposits were credited at the flat 0.6
      // above; subtract the fill-weighted part so an EMPTY container pays
      // full base and a full one pays storage tier. Withdrawals mirror it.
      earned -= CONTAINER_NEED_SPAN * (c.fillDeposit - (this.prevFillDep.get(c.id) ?? 0));
      earned += CONTAINER_NEED_SPAN * (c.fillWithdraw - (this.prevFillWdr.get(c.id) ?? 0));
      this.prevFillDep.set(c.id, c.fillDeposit);
      this.prevFillWdr.set(c.id, c.fillWithdraw);
      earned += (c.upgraded - (this.prevUpgraded.get(c.id) ?? 0)) * CONTROLLER_WEIGHT;
      const dropDelta = ((c.dropped ?? 0) - (this.prevDropped.get(c.id) ?? 0)) * DROP_CHARGE;
      if (dropDelta) this.rewardParts[`${c.role}:~drop`] = (this.rewardParts[`${c.role}:~drop`] ?? 0) - dropDelta;
      earned -= dropDelta;
      if (wasteCharge.get(c.id)) this.rewardParts[`${c.role}:~unmined`] = (this.rewardParts[`${c.role}:~unmined`] ?? 0) - wasteCharge.get(c.id)!;
      earned -= wasteCharge.get(c.id) ?? 0;
      if (c.role !== "harvester" && !GENERALIST) {
        const m = (c.mined - (this.prevMined.get(c.id) ?? 0)) * NONHARVESTER_MINE_CHARGE;
        if (m) this.rewardParts[`${c.role}:~mining`] = (this.rewardParts[`${c.role}:~mining`] ?? 0) - m;
        earned -= m;
      }
      this.prevMined.set(c.id, c.mined);
      this.prevDropped.set(c.id, c.dropped ?? 0);
      this.prevDeliveredBy.set(c.id, { ...c.deliveredBy });
      this.prevWithdrewBy.set(c.id, { ...c.withdrewBy });
      this.prevUpgraded.set(c.id, c.upgraded);

      const b = before.get(c.id);
      const moved = b !== undefined && (b.x !== c.x || b.y !== c.y);
      const idle = b !== undefined && !moved && b.store === c.store;
      const prevStreak = this.idleStreak.get(c.id) ?? 0;
      const streak = idle ? prevStreak + 1 : 0;
      this.idleStreak.set(c.id, streak);

      const movable = c.store > 0 || bufferStock;
      // the hauler shaping below: transporters by role, or in generalist mode every WORK-less body (the same
      // creeps today -- only transporters are bred without WORK -- but keyed on the body, not a label)
      const hauler = GENERALIST ? c.body.work <= 0 : c.role === "transporter";
      const starve = hauler && movable
        ? STARVE_PENALTY * starvedWeight
        : 0;
      const topoff = hauler && movable
        ? TOWER_TOPOFF_PENALTY * this.towerDeficitFrac() : 0;
      const unbalance = hauler && movable
        ? BALANCE_PENALTY * balanceErr : 0;
      const mileage = hauler && moved ? TRANSPORT_MOVE_COST : 0;
      // Idling OUT OF THE WAY is free (Dennis, 2026-07-12): the idle
      // penalty exists because parked creeps clog paths — a creep parked
      // off the work tiles isn't clogging anything. Hoarding stays priced:
      // energy locked in a parked creep is lost to the colony wherever it
      // sits.
      const inWay = isInTheWay(this.world, c);
      const clogging = streak > IDLE_GRACE && inWay;
      // The transition bonus/charge: only for creeps that were LOITERING
      // (past grace) — a working creep crossing busy tiles is just working.
      const wasInWay = this.prevInWay.get(c.id);
      let park = 0;
      if (prevStreak > IDLE_GRACE && wasInWay !== undefined && wasInWay !== inWay) {
        park = wasInWay && !inWay ? PARK_BONUS : -PARK_BONUS;
      }
      this.prevInWay.set(c.id, inWay);
      if (this.recordLives) {
        const a = actions.get(c.id);
        if (a !== undefined) {
          let rec = this.living.get(c.id);
          if (!rec) {
            rec = { id: c.id, role: c.role, body: { ...c.body }, born: this.world.tick, ticks: 0, acts: {}, moved: 0,
                    fillSum: 0, mined: 0, upgraded: 0, delivered: {}, built: 0, died: false };
            this.living.set(c.id, rec);
          }
          const name = vocabFor(c.role)[a] ?? String(a);
          rec.ticks++;
          rec.acts[name] = (rec.acts[name] ?? 0) + 1;
          if (moved) rec.moved++;
          rec.fillSum += c.storeCapacity > 0 ? c.store / c.storeCapacity : 0;
          rec.mined = c.mined; rec.upgraded = c.upgraded; rec.built = c.deliveredBy.construction ?? 0;
          rec.delivered = { ...c.deliveredBy };
        }
      }
      const rp = this.rewardParts, add = (k: string, v: number) => { if (v) rp[k] = (rp[k] ?? 0) + v; };
      add(`${c.role}:earned`, earned); add(`${c.role}:tick`, -TICK_PENALTY); add(`${c.role}:starve`, -starve);
      add(`${c.role}:topoff`, -topoff); add(`${c.role}:unbalance`, -unbalance); add(`${c.role}:mileage`, -mileage);
      add(`${c.role}:park`, park); add(`${c.role}:idle`, clogging ? -IDLE_PENALTY : 0);
      add(`${c.role}:hoard`, streak > IDLE_GRACE && c.store > 0 ? -HOARD_PENALTY : 0);
      rewards.set(c.id,
        earned - TICK_PENALTY - starve - topoff - unbalance - mileage + park -
        (clogging ? IDLE_PENALTY : 0) -
        (streak > IDLE_GRACE && c.store > 0 ? HOARD_PENALTY : 0));
    }

    if (this.recordLives && this.living.size) {
      const alive = new Set(this.world.creeps.map(c => c.id));
      for (const [id, r] of this.living) if (!alive.has(id)) { r.died = true; this.lives.push(r); this.living.delete(id); }
    }

    // The governor's reward is the change in COLONY NET WORTH. Spawning is
    // wealth-neutral at purchase (spawn energy becomes creep asset value);
    // creeps then depreciate to zero over their lifespan, so a creep pays
    // for itself only by out-earning its own depreciation. No upkeep knob,
    // no settlement bookkeeping — the accounting does it all.
    const wealthNow = this.worldWealth();
    const globalReward = wealthNow - this.prevWealth;
    this.prevWealth = wealthNow;

    const done = this.world.tick >= this.maxTicks || this.world.dead;
    return { rewards, globalReward, done };
  }

  // Worst tower's empty fraction (0 = all towers full / no tower) — drives
  // the proportional top-off penalty above.
  towerDeficitFrac(): number {
    let worst = 0;
    for (const s of this.world.room.structures) {
      if (s.type !== "tower") continue;
      const st = this.world.structureEnergy.get(s.id);
      if (st && st.capacity > 0) {
        worst = Math.max(worst, (st.capacity - st.energy) / st.capacity);
      }
    }
    return worst;
  }

  // Weight of the most valuable primary sink with free capacity — 0 when
  // spawn, extensions, and towers are all topped up. Drives STARVE_PENALTY.
  /** Spawn + extensions together: energy / capacity (1 when there are none). */
  primaryFill(): number {
    let e = 0, cap = 0;
    for (const s of this.world.room.structures) {
      if (s.type !== "spawn" && s.type !== "extension") continue;
      const st = this.world.structureEnergy.get(s.id);
      if (st) { e += st.energy; cap += st.capacity; }
    }
    return cap > 0 ? e / cap : 1;
  }

  starvedSinkWeight(): number {
    let w = 0;
    for (const s of this.world.room.structures) {
      if (!PRIMARY_SINKS.includes(s.type)) continue;
      const st = this.world.structureEnergy.get(s.id);
      if (st && st.capacity - st.energy > 0) w = Math.max(w, WEALTH_WEIGHTS[s.type] ?? 0);
    }
    return w;
  }

  // Consecutive idle ticks for one creep (used by the adaptive transporter
  // quota — a mostly-idle crew is oversized).
  idleTicks(id: string): number {
    return this.idleStreak.get(id) ?? 0;
  }

  worldWealth(): number {
    let w = 0;
    for (const s of this.world.room.structures) {
      const weight = WEALTH_WEIGHTS[s.type];
      if (weight === undefined) continue;
      const st = this.world.structureEnergy.get(s.id);
      if (!st) continue;
      w += weight * st.energy;
      // container curvature: integral of the need-weighted marginal value,
      // so the governor's wealth-delta reward agrees with per-creep rewards
      if (s.type === "container" && st.capacity > 0) {
        w -= CONTAINER_NEED_SPAN * st.energy * st.energy / (2 * st.capacity);
      }
    }
    // Energy embodied in the base itself (built structures + all sites'
    // funded progress) and in controller progress.
    w += CONSTRUCTION_WEIGHT * this.world.builtValue;
    w += defenseValue(this.world);           // wall/rampart strength (valued above)
    for (const site of this.world.constructionSites) {
      w += CONSTRUCTION_WEIGHT * site.progress;
    }
    w += CONTROLLER_WEIGHT * this.world.energyUpgraded;
    // Creeps as depreciating assets (and the energy they carry, at par with
    // the lowest tier so hoarding in creeps never beats banking).
    for (const c of this.world.creeps) {
      w += creepValue(c) + WEALTH_WEIGHTS.storage * c.store;
    }
    return w;
  }
}
