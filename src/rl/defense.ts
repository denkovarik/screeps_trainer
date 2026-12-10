// DEFENSE PLAN LEARNING (Dennis, 2026-12-08: "we want the policy to learn the optimal route, whether the tower
// repairs the ramparts or the builders repair the ramparts"). Who raises the ramparts/walls, how high, and
// whether builders do it before or after building sites is a strategy choice, so it is learned the way the build
// order is (rl/buildorder.ts): each training episode plays one plan, its fitness is that episode's reward, the
// pool keeps the best plans, and new plans are mostly one-gene mutations of the leader (leaders re-run now and
// then so one lucky episode can't hold the title). The winner goes to policies/defense.json -> bot/defense.js,
// and the real builder and tower follow it exactly as the sim does (bot/lib.js defensePlan()).
//
// A new rampart is born at 1 hit and loses 300 hits every 100 ticks, so it only defends once someone raises it.

export type DefensePlan = {
  builderRaise: number;    // builders raise ramparts/walls to this many hits (0 = builders leave them alone)
  builderFirst: boolean;   // true: before building sites; false: only when no site is open
  towerFloor: number;      // FAST phase: the tower raises ramparts/walls to this many hits with spare energy (>= TOWER_MIN)
  towerSlowEvery: number;  // SLOW phase above the floor: one repair every N ticks, only while the spawn + extensions
                           // are full and the tower is above its reserve -- a steady build-up toward full strength
};

// The choices per gene. Tower "no cap" (Infinity) is the old behavior: it levels every rampart/wall evenly.
export const BUILDER_RAISE = [0, 3_000, 10_000, 30_000, 100_000];
// The tower ALWAYS repairs defenses (Dennis, 2026-12-08: "make the tower always repair"): the learner picks how
// high, never "not at all". A plan saved with less (an older 0 = "tower only shoots") loads as TOWER_MIN.
// (Dennis, 2026-12-10: the old hard cap left every wall parked at 10k forever. Now the cap is only the end of the
// FAST phase; above it the tower keeps building up SLOWLY from surplus energy, never stopping. The learner picks
// the floor and the slow rate.)
export const TOWER_MIN = 10_000;
export const TOWER_FLOOR = [TOWER_MIN, 30_000, 100_000, Infinity];
export const TOWER_SLOW_EVERY = [1, 2, 5, 10, 20];
export const DEFAULT_SLOW_EVERY = 5;

// What every plan-less run used before 2026-12-08 (sim): builders never touch defenses, the tower levels them all.
export const DEFAULT_PLAN: DefensePlan = { builderRaise: 0, builderFirst: false, towerFloor: Infinity, towerSlowEvery: 1 };

export type PlanElite = { plan: DefensePlan; sum: number; n: number };
const MAX_POOL = 12;
const key = (p: DefensePlan) => `${p.builderRaise}|${p.builderFirst}|${p.towerFloor}|${p.towerSlowEvery}`;
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export function describePlan(p: DefensePlan): string {
  const b = p.builderRaise ? `builders raise to ${p.builderRaise / 1000}k ${p.builderFirst ? "BEFORE" : "after"} sites`
                           : "builders leave defenses";
  const t = p.towerFloor === Infinity ? "tower levels all at full speed"
                               : `tower fast to ${p.towerFloor / 1000}k, then 1 repair/${p.towerSlowEvery} ticks`;
  return `${b}, ${t}`;
}

export class DefenseEvolver {
  pool: PlanElite[] = [];
  private current: PlanElite | null = null;

  private mean(e: PlanElite) { return e.n ? e.sum / e.n : -Infinity; }

  /** The best plan so far: highest mean among the twice-tried, else highest mean. */
  best(): PlanElite | null {
    const tried = this.pool.filter(e => e.n >= 2);
    const from = tried.length ? tried : this.pool;
    return from.length ? from.reduce((a, b) => (this.mean(b) > this.mean(a) ? b : a)) : null;
  }

  /** The plan for the next episode (remembered for score()). Replay (no exploring): the best, else the default. */
  choose(explore: boolean): DefensePlan {
    if (!explore) { this.current = null; return this.best()?.plan ?? DEFAULT_PLAN; }
    const lead = this.best();
    let plan: DefensePlan;
    const r = Math.random();
    if (!lead || this.pool.length < 6) plan = this.pool.length === 0 ? { ...DEFAULT_PLAN } : random();
    else if (r < 0.25) plan = { ...lead.plan };                              // re-run the leader
    else if (r < 0.85) plan = mutate(lead.plan);
    else plan = mutate(pick(this.pool).plan);
    const k = key(plan);
    this.current = this.pool.find(e => key(e.plan) === k) ?? { plan, sum: 0, n: 0 };
    return plan;
  }

  /** The episode that used the chosen plan ended with this fitness. */
  score(fitness: number): void {
    const e = this.current;
    this.current = null;
    if (!e) return;
    e.sum += fitness;
    e.n += 1;
    if (!this.pool.includes(e)) this.pool.push(e);
    if (this.pool.length > MAX_POOL) {
      this.pool.sort((a, b) => this.mean(b) - this.mean(a));
      this.pool.length = MAX_POOL;
    }
  }

  describe(): string {
    const b = this.best();
    return b ? `${describePlan(b.plan)}  (mean reward ${(b.sum / b.n).toFixed(0)} over ${b.n} episodes)` : "none yet";
  }

  /** JSON-safe pool (Infinity doesn't survive JSON). */
  poolToJSON(): string { return JSON.stringify(this.pool.map(e => ({ ...e, plan: planToJSON(e.plan) }))); }
  loadPool(json: string): void { this.pool = JSON.parse(json).map((e: any) => ({ ...e, plan: planFromJSON(e.plan) })); }
}

function random(): DefensePlan {
  return { builderRaise: pick(BUILDER_RAISE), builderFirst: Math.random() < 0.5, towerFloor: pick(TOWER_FLOOR),
           towerSlowEvery: pick(TOWER_SLOW_EVERY) };
}

function mutate(p: DefensePlan): DefensePlan {
  const q = { ...p };
  const g = Math.floor(Math.random() * 4);
  const step = <T>(opts: T[], v: T) => {         // move one notch up or down (or anywhere, now and then)
    if (Math.random() < 0.2) return pick(opts);
    const i = opts.indexOf(v);
    const j = Math.max(0, Math.min(opts.length - 1, (i < 0 ? 0 : i) + (Math.random() < 0.5 ? -1 : 1)));
    return opts[j === i ? (i === 0 ? 1 : i - 1) : j];
  };
  if (g === 0) q.builderRaise = step(BUILDER_RAISE, p.builderRaise);
  else if (g === 1) q.builderFirst = !p.builderFirst;
  else if (g === 2) q.towerFloor = step(TOWER_FLOOR, p.towerFloor);
  else q.towerSlowEvery = step(TOWER_SLOW_EVERY, p.towerSlowEvery);
  return q;
}

// Infinity is stored as null in JSON files (policies/defense.json, bot/defense.js). Plans saved before 2026-12-10
// have towerRaise (a hard cap): it loads as the floor, with the default slow rate above it.
export function planToJSON(p: DefensePlan): { builderRaise: number; builderFirst: boolean; towerFloor: number | null;
                                              towerSlowEvery: number } {
  return { ...p, towerFloor: p.towerFloor === Infinity ? null : p.towerFloor };
}
export function planFromJSON(j: any): DefensePlan {
  const floor = j?.towerFloor !== undefined ? j.towerFloor : j?.towerRaise;
  const every = Math.round(Number(j?.towerSlowEvery));
  return { builderRaise: Number(j?.builderRaise ?? 0), builderFirst: !!j?.builderFirst,
           towerFloor: floor === null || floor === undefined ? Infinity : Math.max(TOWER_MIN, Number(floor) || 0),
           towerSlowEvery: every >= 1 ? every : DEFAULT_SLOW_EVERY };
}
