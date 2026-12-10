// WORKFORCE PLAN LEARNING (Dennis, 2026-12-10: "it shouldn't be trying to spawn all the creeps it can ... there
// should be some type of reward for doing more with less", and keep energy in reserve). The adaptive quotas only
// ever climbed -- a moving transporter counts as busy -- so the live room sat at every cap (8/5/10 creeps), spending
// about half its income replacing creeps and banking nothing. The plan bounds the workforce; it is learned the way
// the defense plan is (rl/defense.ts): greedy laps score candidate plans, the pool keeps the best, new plans are
// one-gene mutations of the leader. The winner goes to policies/workforce.json -> bot/workforce.js, and the bot's
// governor follows it exactly as the sim's does (rl/governor.ts).
//
// Dennis's priorities decide the score (eval_workforce.ts): MINING is a must -- a plan that mines noticeably less
// than the baseline loses whatever else it does -- then upgrading, then buildings/defenses/reserve.

export type WorkforcePlan = {
  harvestWorkSlack: number;   // harvesters are hired only while their WORK parts < need x (1 + slack), need = the
                              // WORK that drains every source exactly (5 per 3000-energy source); Infinity = no cap
  transporterMax: number;     // transporter headcount cap (the adaptive quota still moves below it)
  upgraderMax: number;        // upgrader headcount cap
  upgradeReserveGate: number; // a 2nd+ upgrader is hired only while the containers/storage reserve is at least this
                              // full (0..1): fewer upgraders while the reserve rebuilds. One is always kept.
};

export const HARVEST_WORK_SLACK = [0, 0.2, 0.5, 1, Infinity];
export const TRANSPORTER_MAX = [2, 3, 5, 7, 10];
export const UPGRADER_MAX = [1, 2, 3, 5];
export const UPGRADE_RESERVE_GATE = [0, 0.2, 0.4, 0.6];

// What ran before 2026-12-10: no WORK cap, the old caps (transporter 10, upgrader 5), no reserve gate.
export const DEFAULT_WORKFORCE: WorkforcePlan = { harvestWorkSlack: Infinity, transporterMax: 10, upgraderMax: 5,
                                                  upgradeReserveGate: 0 };

export function describeWorkforce(p: WorkforcePlan): string {
  const h = p.harvestWorkSlack === Infinity ? "harvesters uncapped" : `harvester WORK <= need +${Math.round(p.harvestWorkSlack * 100)}%`;
  const g = p.upgradeReserveGate > 0 ? `, 2nd+ upgrader only at reserve >= ${Math.round(p.upgradeReserveGate * 100)}%` : "";
  return `${h}, transporters <= ${p.transporterMax}, upgraders <= ${p.upgraderMax}${g}`;
}

type Elite = { plan: WorkforcePlan; sum: number; n: number };
const MAX_POOL = 16;
const key = (p: WorkforcePlan) => `${p.harvestWorkSlack}|${p.transporterMax}|${p.upgraderMax}|${p.upgradeReserveGate}`;
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export class WorkforceEvolver {
  pool: Elite[] = [];
  private current: Elite | null = null;
  private mean(e: Elite) { return e.n ? e.sum / e.n : -Infinity; }

  /** Highest mean among the twice-tried, else highest mean. */
  best(): Elite | null {
    const tried = this.pool.filter(e => e.n >= 2);
    const from = tried.length ? tried : this.pool;
    return from.length ? from.reduce((a, b) => (this.mean(b) > this.mean(a) ? b : a)) : null;
  }

  choose(explore: boolean): WorkforcePlan {
    if (!explore) { this.current = null; return this.best()?.plan ?? DEFAULT_WORKFORCE; }
    const lead = this.best();
    let plan: WorkforcePlan;
    const r = Math.random();
    if (!lead || this.pool.length < 6) plan = this.pool.length === 0 ? { ...DEFAULT_WORKFORCE } : random();
    else if (r < 0.25) plan = { ...lead.plan };
    else if (r < 0.85) plan = mutate(lead.plan);
    else plan = mutate(pick(this.pool).plan);
    const k = key(plan);
    this.current = this.pool.find(e => key(e.plan) === k) ?? { plan, sum: 0, n: 0 };
    return plan;
  }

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
    return b ? `${describeWorkforce(b.plan)}  (mean ${(b.sum / b.n).toFixed(0)} over ${b.n})` : "none yet";
  }
  poolToJSON(): string { return JSON.stringify(this.pool.map(e => ({ ...e, plan: workforceToJSON(e.plan) }))); }
}

function random(): WorkforcePlan {
  return { harvestWorkSlack: pick(HARVEST_WORK_SLACK), transporterMax: pick(TRANSPORTER_MAX),
           upgraderMax: pick(UPGRADER_MAX), upgradeReserveGate: pick(UPGRADE_RESERVE_GATE) };
}

function mutate(p: WorkforcePlan): WorkforcePlan {
  const q = { ...p };
  const step = <T>(opts: T[], v: T) => {
    if (Math.random() < 0.2) return pick(opts);
    const i = opts.indexOf(v);
    const j = Math.max(0, Math.min(opts.length - 1, (i < 0 ? 0 : i) + (Math.random() < 0.5 ? -1 : 1)));
    return opts[j === i ? (i === 0 ? 1 : i - 1) : j];
  };
  const g = Math.floor(Math.random() * 4);
  if (g === 0) q.harvestWorkSlack = step(HARVEST_WORK_SLACK, p.harvestWorkSlack);
  else if (g === 1) q.transporterMax = step(TRANSPORTER_MAX, p.transporterMax);
  else if (g === 2) q.upgraderMax = step(UPGRADER_MAX, p.upgraderMax);
  else q.upgradeReserveGate = step(UPGRADE_RESERVE_GATE, p.upgradeReserveGate);
  return q;
}

// Infinity is stored as null in JSON (policies/workforce.json, bot/workforce.js).
export function workforceToJSON(p: WorkforcePlan) {
  return { ...p, harvestWorkSlack: p.harvestWorkSlack === Infinity ? null : p.harvestWorkSlack };
}
export function workforceFromJSON(j: any): WorkforcePlan {
  const num = (v: any, d: number) => (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Number(v) : d);
  return {
    harvestWorkSlack: j?.harvestWorkSlack === null || j?.harvestWorkSlack === undefined ? Infinity : num(j.harvestWorkSlack, Infinity),
    transporterMax: Math.max(1, Math.round(num(j?.transporterMax, DEFAULT_WORKFORCE.transporterMax))),
    upgraderMax: Math.max(1, Math.round(num(j?.upgraderMax, DEFAULT_WORKFORCE.upgraderMax))),
    upgradeReserveGate: Math.max(0, Math.min(1, num(j?.upgradeReserveGate, 0))),
  };
}
