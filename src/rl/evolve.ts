// Body evolution (Dennis, 2026-07-12): the trainer BREEDS creep bodies while
// the Q-tables train. Every creep life is one fitness trial — its role's
// RAW energy output per tick alive (Dennis's spec: "the amount they end up
// transporting/upgrading/building"). Cost discipline lives elsewhere — the
// governor's room-energy budget caps what a body may cost and the adaptive
// quotas cap headcount — so fitness stays a pure measure of who does the
// job best. (An output-per-cost metric was tried first and bred degenerate
// C1M1 transporters: maximally efficient, minimally useful.) The best
// genomes reproduce (with the occasional ±1-part mutation) into the next
// spawns; everything else goes extinct by attrition.
import type { BodySpec, CreepRole, SimCreep } from "../shared.js";
import { bodyCostOf, type World } from "../sim/world.js";

// ALL creep classes evolve (Dennis, 2026-07-12): harvesters scored on what
// they mine, upgraders on what they upgrade, builders on what they build
// (the sim has no decay, so repair credit exists only on the real server —
// builder genomes are bred whenever training snapshots carry a user site),
// transporters on what they move into structures.
export const EVOLVED_ROLES: CreepRole[] = ["harvester", "upgrader", "builder", "transporter"];

const POOL_SIZE = 10;      // elites kept per role
const MUTATE_RATE = 0.3;   // chance a spawn mutates its parent
const FRESH_RATE = 0.1;    // chance a spawn is a brand-new random genome
const MIN_LIFE = 200;      // shorter (episode-truncated) lives are noise
const MAX_PARTS = 50;

export type Genome = BodySpec;
export type Elite = { genome: Genome; fitness: number };

function output(c: SimCreep): number {
  // harvester: only energy it PUT somewhere -- containers, storage, spawn, extensions, tower -- or spent on the
  // controller / construction (Dennis, 2026-12-11: "energy should not count until it's placed in a container or
  // storage"). Scoring raw mining bred 8-WORK/4-CARRY bodies that dropped most of what they mined.
  if (c.role === "harvester") return Object.values(c.deliveredBy).reduce((a, b) => a + b, 0) + c.upgraded;
  if (c.role === "upgrader") return c.upgraded;
  if (c.role === "builder") return c.deliveredBy.construction ?? 0;
  // transporter: everything it put INTO structures, wherever they were
  return Object.values(c.deliveredBy).reduce((a, b) => a + b, 0);
}

// Extraction mode (Dennis, 2026-10-24): a static miner parked on a container
// needs no CARRY at all -- the real game drops the overflow where it stands.
// Off by default so the colony modes keep breeding haulers-that-also-mine.
export let carrylessMiners = false;
export function setCarrylessMiners(v: boolean): void { carrylessMiners = v; }

function valid(role: CreepRole, g: Genome): boolean {
  const parts = g.work + g.carry + g.move;
  const carryOk = g.carry >= 1 || (role === "harvester" && carrylessMiners && g.carry === 0);
  if (g.work < 0 || g.carry < 0 || g.move < 0) return false;
  if (parts < 2 || parts > MAX_PARTS || g.move < 1 || !carryOk) return false;
  if (role === "transporter") return g.work === 0;
  return g.work >= 1;
}

// Shrink a genome part by part until it costs <= budget, keeping one of every
// part type it had (and CARRY when required). Mirrors bot_extract/main.js.
export function shrinkToBudget(g: Genome, budget: number, requireCarry = false): Genome | null {
  const b = { work: g.work, carry: g.carry, move: g.move };
  if (requireCarry && b.carry === 0) b.carry = 1;
  const minW = g.work > 0 ? 1 : 0, minC = (g.carry > 0 || requireCarry) ? 1 : 0;
  while (bodyCostOf(b) > budget) {
    if (b.work > minW && b.work * 100 >= b.carry * 50 && b.work >= b.move) b.work--;
    else if (b.carry > minC && b.carry >= b.move) b.carry--;
    else if (b.move > 1) b.move--;
    else if (b.work > minW) b.work--;
    else if (b.carry > minC) b.carry--;
    else return null;
  }
  return b;
}

export class BodyEvolver {
  pools: Record<string, Elite[]> = {};
  private alive = new Map<string, { role: CreepRole; genome: Genome; born: number; last: SimCreep }>();

  constructor(seed?: Record<string, Elite[]>) {
    if (seed) {
      // a saved pool may predate a validity rule: never resurrect a genome
      // the current rules would refuse to breed
      this.pools = {};
      for (const [role, pool] of Object.entries(seed)) {
        this.pools[role] = pool.filter(e => valid(role as CreepRole, e.genome));
      }
    }
  }

  // Watch the world each tick: adopt newborns, finalize the vanished (TTL
  // death) into the gene pool. No world.ts hooks needed.
  tick(world: World): void {
    const seen = new Set<string>();
    for (const c of world.creeps) {
      seen.add(c.id);
      const rec = this.alive.get(c.id);
      if (!rec) {
        if (EVOLVED_ROLES.includes(c.role)) {
          this.alive.set(c.id, { role: c.role, genome: { ...c.body }, born: world.tick, last: c });
        }
      } else {
        rec.last = c;
      }
    }
    for (const [id, rec] of this.alive) {
      if (!seen.has(id)) {
        this.finalize(rec, world.tick);
        this.alive.delete(id);
      }
    }
  }

  // Episode over: score whoever's still standing, then forget them.
  flush(world: World): void {
    for (const rec of this.alive.values()) this.finalize(rec, world.tick);
    this.alive.clear();
  }

  private finalize(rec: { role: CreepRole; genome: Genome; born: number; last: SimCreep }, now: number): void {
    const ticks = now - rec.born;
    if (ticks < MIN_LIFE) return;
    const out = output(rec.last);
    // A builder that never saw a construction site built nothing through no
    // fault of its genome — an uninformative life, not a failed one.
    if (rec.role === "builder" && out === 0) return;
    const fitness = out / ticks; // raw energy output per tick alive
    const pool = this.pools[rec.role] ?? (this.pools[rec.role] = []);
    // DISTINCT genomes only: a repeat life refines its genome's score
    // (running average) instead of flooding the pool with copies of the
    // winner. Distinctness keeps a ladder of cheap-to-expensive bodies
    // alive — the server's wealth-biased sampler needs the variety.
    const same = pool.find(e => e.genome.work === rec.genome.work &&
      e.genome.carry === rec.genome.carry && e.genome.move === rec.genome.move);
    if (same) same.fitness = 0.7 * same.fitness + 0.3 * fitness;
    else pool.push({ genome: { ...rec.genome }, fitness });
    pool.sort((a, b) => b.fitness - a.fitness);
    if (pool.length > POOL_SIZE) pool.length = POOL_SIZE;
  }

  champion(role: CreepRole): Elite | null {
    const pool = this.pools[role];
    return pool && pool.length > 0 ? pool[0] : null;
  }

  // Next body for a spawn of this role, within `budget` energy.
  // greedy=true (evals, the live server) always plays the champion.
  // requireCarry: a miner whose source has no container yet must be able to
  // carry its harvest home -- a carry-less one just drops it to decay on the
  // ground (Dennis, 2026-10-24: "why are the harvesters dropping energy").
  proposeBody(role: CreepRole, budget: number, greedy = false, requireCarry = false): Genome {
    const ok = (g: Genome) => bodyCostOf(g) <= budget && (!requireCarry || g.carry > 0);
    const pool = (this.pools[role] ?? []).filter(e => ok(e.genome));
    if (greedy && pool.length > 0) return { ...pool[0].genome };
    // greedy with nothing affordable (pools bred at 550, room capped at 300):
    // shrink the champion to the budget, exactly as the bot's bodyFor does
    // (2026-10-25) -- random fallbacks are for training, not for playback
    if (greedy) {
      const champ = this.pools[role]?.[0]?.genome;
      const shrunk = champ ? shrinkToBudget(champ, budget, requireCarry) : null;
      if (shrunk) return shrunk;
    }
    if (pool.length === 0 || Math.random() < FRESH_RATE) return this.random(role, budget, requireCarry);
    const parent = pool[Math.floor(Math.random() * pool.length)].genome;
    const child = Math.random() < MUTATE_RATE ? this.mutate(role, parent, budget) : { ...parent };
    return ok(child) ? child : this.random(role, budget, requireCarry);
  }

  private random(role: CreepRole, budget: number, requireCarry = false): Genome {
    for (let i = 0; i < 50; i++) {
      const g: Genome = role === "transporter"
        ? { work: 0, carry: 1 + Math.floor(Math.random() * 8), move: 1 + Math.floor(Math.random() * 8) }
        : { work: 1 + Math.floor(Math.random() * 5),
            carry: (role === "harvester" && carrylessMiners && !requireCarry ? 0 : 1) + Math.floor(Math.random() * 5),
            move: 1 + Math.floor(Math.random() * 4) };
      if (valid(role, g) && bodyCostOf(g) <= budget) return g;
    }
    // budget too tight for anything fancy: survival build
    return role === "transporter" ? { work: 0, carry: 1, move: 1 } : { work: 1, carry: 1, move: 1 };
  }

  private mutate(role: CreepRole, parent: Genome, budget: number): Genome {
    const slots: (keyof Genome)[] = role === "transporter" ? ["carry", "move"] : ["work", "carry", "move"];
    for (let i = 0; i < 20; i++) {
      const g = { ...parent };
      const slot = slots[Math.floor(Math.random() * slots.length)];
      g[slot] += Math.random() < 0.5 ? 1 : -1;
      if (valid(role, g) && bodyCostOf(g) <= budget) return g;
    }
    return { ...parent };
  }

  toJSON(): Record<string, Elite[]> {
    return this.pools;
  }
}
