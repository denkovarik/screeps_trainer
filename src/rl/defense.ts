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

// BUILDERS AND WALLS (Dennis, 2026-12-11: "the builders should just build the other structures first and leave the
// walls to the tower ... building up the walls to 30k is a bit overkill"). Live, builderRaise 30k BEFORE sites turned
// into a treadmill: ramparts decay 300 hits / 100 ticks, so they kept dipping just under 30k and every builder went
// back to them while 52 road sites and 8 extensions waited. So the builder genes are a TOGGLE, not learned by default:
//   --builder-walls off     (default) builders never raise ramparts/walls; the tower does
//   --builder-walls 10000   builders raise them to 10k hits, only when no construction site is open
//   --builder-walls learn   the old behavior: the plan search picks builderRaise and builderFirst
// An env var (BUILDER_WALLS) so branch workers inherit it. bot/defense.js is written with the same pin.
export function parseBuilderWalls(v: string | undefined): number | null | undefined {
  if (v === undefined || v === "" || v === "off" || v === "0") return 0;
  if (v === "learn") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}
export let BUILDER_WALLS: number | null = parseBuilderWalls(process.env.BUILDER_WALLS) ?? 0;
export function setBuilderWalls(v: number | null): void {
  BUILDER_WALLS = v;
  process.env.BUILDER_WALLS = v === null ? "learn" : String(v);
}
// TOWER FLOOR (Dennis, 2026-12-11: "why isn't the tower repairing these ramparts to keep them all at 30k"): the
// learned floor was 10k, and above it the tower only repairs slowly (spawn + extensions full, reserve high).
// Pinned too:  --tower-floor 30000 (default)  |  --tower-floor <hits>  |  --tower-floor learn. Env: TOWER_FLOOR.
export const DEFAULT_TOWER_FLOOR = 30_000;
export function parseTowerFloor(v: string | undefined): number | null | undefined {
  if (v === undefined || v === "") return DEFAULT_TOWER_FLOOR;
  if (v === "learn") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= TOWER_MIN ? Math.round(n) : undefined;
}
export let TOWER_FLOOR_PIN: number | null = parseTowerFloor(process.env.TOWER_FLOOR) ?? DEFAULT_TOWER_FLOOR;
export function setTowerFloor(v: number | null): void {
  TOWER_FLOOR_PIN = v;
  process.env.TOWER_FLOOR = v === null ? "learn" : String(v);
}
/** The plan with the builder genes pinned by --builder-walls and the tower floor by --tower-floor ("learn" leaves
 *  a gene to the plan search). Builders never go before sites. */
export function pinBuilder(p: DefensePlan): DefensePlan {
  const q = BUILDER_WALLS === null ? { ...p } : { ...p, builderRaise: BUILDER_WALLS, builderFirst: false };
  if (TOWER_FLOOR_PIN !== null) q.towerFloor = TOWER_FLOOR_PIN;
  return q;
}
export function describeBuilderWalls(): string {
  return BUILDER_WALLS === null ? "learned" : BUILDER_WALLS === 0 ? "off (the tower does walls)"
       : `raise to ${BUILDER_WALLS / 1000}k after sites`;
}
export function describeTowerFloor(): string {
  return TOWER_FLOOR_PIN === null ? "learned" : `${TOWER_FLOOR_PIN / 1000}k at full speed`;
}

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
    const b = from.length ? from.reduce((a, b) => (this.mean(b) > this.mean(a) ? b : a)) : null;
    return b && { ...b, plan: pinBuilder(b.plan) };
  }

  /** The plan for the next episode (remembered for score()). Replay (no exploring): the best, else the default. */
  choose(explore: boolean): DefensePlan {
    if (!explore) { this.current = null; return this.best()?.plan ?? pinBuilder(DEFAULT_PLAN); }
    const lead = this.best();
    let plan: DefensePlan;
    const r = Math.random();
    if (!lead || this.pool.length < 6) plan = this.pool.length === 0 ? { ...DEFAULT_PLAN } : random();
    else if (r < 0.25) plan = { ...lead.plan };                              // re-run the leader
    else if (r < 0.85) plan = mutate(lead.plan);
    else plan = mutate(pick(this.pool).plan);
    plan = pinBuilder(plan);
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
