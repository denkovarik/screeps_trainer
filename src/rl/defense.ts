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
  towerRaise: number;      // the tower raises ramparts/walls to this many hits with spare energy (at least TOWER_MIN)
};

// The choices per gene. Tower "no cap" (Infinity) is the old behavior: it levels every rampart/wall evenly.
export const BUILDER_RAISE = [0, 3_000, 10_000, 30_000, 100_000];
// The tower ALWAYS repairs defenses (Dennis, 2026-12-08: "make the tower always repair"): the learner picks how
// high, never "not at all". A plan saved with less (an older 0 = "tower only shoots") loads as TOWER_MIN.
export const TOWER_MIN = 10_000;
export const TOWER_RAISE = [TOWER_MIN, 50_000, 200_000, Infinity];

// What every plan-less run used before 2026-12-08 (sim): builders never touch defenses, the tower levels them all.
export const DEFAULT_PLAN: DefensePlan = { builderRaise: 0, builderFirst: false, towerRaise: Infinity };

export type PlanElite = { plan: DefensePlan; sum: number; n: number };
const MAX_POOL = 12;
const key = (p: DefensePlan) => `${p.builderRaise}|${p.builderFirst}|${p.towerRaise}`;
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export function describePlan(p: DefensePlan): string {
  const b = p.builderRaise ? `builders raise to ${p.builderRaise / 1000}k ${p.builderFirst ? "BEFORE" : "after"} sites`
                           : "builders leave defenses";
  const t = p.towerRaise === Infinity ? "tower levels all"
                               : `tower raises to ${p.towerRaise / 1000}k`;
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
  return { builderRaise: pick(BUILDER_RAISE), builderFirst: Math.random() < 0.5, towerRaise: pick(TOWER_RAISE) };
}

function mutate(p: DefensePlan): DefensePlan {
  const q = { ...p };
  const g = Math.floor(Math.random() * 3);
  const step = <T>(opts: T[], v: T) => {         // move one notch up or down (or anywhere, now and then)
    if (Math.random() < 0.2) return pick(opts);
    const i = opts.indexOf(v);
    const j = Math.max(0, Math.min(opts.length - 1, (i < 0 ? 0 : i) + (Math.random() < 0.5 ? -1 : 1)));
    return opts[j === i ? (i === 0 ? 1 : i - 1) : j];
  };
  if (g === 0) q.builderRaise = step(BUILDER_RAISE, p.builderRaise);
  else if (g === 1) q.builderFirst = !p.builderFirst;
  else q.towerRaise = step(TOWER_RAISE, p.towerRaise);
  return q;
}

// Infinity is stored as null in JSON files (policies/defense.json, bot/defense.js).
export function planToJSON(p: DefensePlan): { builderRaise: number; builderFirst: boolean; towerRaise: number | null } {
  return { ...p, towerRaise: p.towerRaise === Infinity ? null : p.towerRaise };
}
export function planFromJSON(j: any): DefensePlan {
  return { builderRaise: Number(j?.builderRaise ?? 0), builderFirst: !!j?.builderFirst,
           towerRaise: j?.towerRaise === null || j?.towerRaise === undefined ? Infinity
                     : Math.max(TOWER_MIN, Number(j.towerRaise) || 0) };
}
