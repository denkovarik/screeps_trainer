// Build order LEARNING (Dennis, 2026-12-06: "make it so the builders can learn the optimal build order").
// Builders stay scripted in HOW they build (fill up, walk, build -- governor.ts); what is learned is WHICH
// construction site comes first. A genome is an ordering of the room's open sites ("container@23,22", ...);
// each training episode runs one ordering and its fitness is that episode's total reward, so an order wins
// when building those sites first pays off later in the episode (a container by a source makes every
// harvest trip shorter). Like the body evolver: random orders first, then mostly small mutations of the
// best (swap two, move one up), with the leaders re-run now and then so one lucky episode can't hold the
// title. Sites the order doesn't know (placed later) fall back to nearest-first.
import { BUILD_PRIORITY, type World } from "../sim/world.js";

/** The order with --build-priority applied: sites of the listed types first (in the listed order), the rest
 *  after; the learned order is kept within each group (a stable sort). Every order the evolver tries, prints and
 *  saves goes through this, so build_order.json and the log show the order builders actually follow (Dennis,
 *  2026-12-08: the log printed the raw learned order, road first, while builders were doing ramparts first). */
export function withPriority(order: string[]): string[] {
  if (!BUILD_PRIORITY.length) return order;
  const rank = (k: string) => { const i = BUILD_PRIORITY.indexOf(k.slice(0, k.indexOf("@"))); return i < 0 ? BUILD_PRIORITY.length : i; };
  return order.map((k, i) => ({ k, i })).sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i).map(e => e.k);
}

export type OrderElite = { order: string[]; sum: number; n: number };

export const siteKey = (s: { type: string; x: number; y: number }) => `${s.type}@${s.x},${s.y}`;

const MAX_POOL = 12;

export class BuildOrderEvolver {
  pool: OrderElite[] = [];
  private current: OrderElite | null = null;
  private keysSig = "";

  /** The open sites YOU placed (they came in with the room export), as keys (sorted). The sim's own learned
   *  placements (container/tower slots it drops as sites) are left out: the real bot never places them, so an
   *  order over them can't be followed in the game (they showed up as 5 containers, 2026-12-06). They still
   *  get built, nearest-first, after the ordered ones. */
  static keysOf(world: World): string[] {
    return world.constructionSites.filter(s => s.progress < s.cost && s.id.startsWith("site-live-"))
      .map(siteKey).sort();
  }

  private mean(e: OrderElite) { return e.n ? e.sum / e.n : -Infinity; }

  /** The best order so far: highest mean among the twice-tried, else highest mean. */
  best(): OrderElite | null {
    const tried = this.pool.filter(e => e.n >= 2);
    const from = tried.length ? tried : this.pool;
    return from.length ? from.reduce((a, b) => (this.mean(b) > this.mean(a) ? b : a)) : null;
  }

  /** Pick the order for an episode starting in this world (and remember it for score()). */
  choose(world: World, explore: boolean): string[] | undefined {
    const keys = BuildOrderEvolver.keysOf(world);
    // replay (no exploring): the best order as saved; entries for sites that aren't there are skipped by
    // orderedSite, sites it doesn't list go nearest-first -- an export redone after training still works
    if (!explore) { this.current = null; const b = this.best(); return b ? withPriority(b.order) : undefined; }
    if (keys.length < 2) { this.current = null; return undefined; }
    const sig = keys.join("|");
    if (sig !== this.keysSig) {           // different set of sites: keep only orders over these keys
      this.keysSig = sig;
      this.pool = this.pool.filter(e => e.order.slice().sort().join("|") === sig);
    }
    const lead = this.best();
    let order: string[];
    const fresh = this.pool.length < Math.min(6, factorial(keys.length));
    const r = Math.random();
    if (!lead || fresh) order = shuffle(keys);
    else if (r < 0.25) order = lead.order.slice();                       // re-run the leader
    else if (r < 0.8) order = mutate(lead.order);
    else order = mutate(this.pool[Math.floor(Math.random() * this.pool.length)].order);
    order = withPriority(order);
    const k = order.join("|");
    this.current = this.pool.find(e => e.order.join("|") === k) ?? { order, sum: 0, n: 0 };
    return order;
  }

  /** The episode that used the chosen order ended with this fitness. */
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
    return b ? `${withPriority(b.order).join(" > ")}  (mean reward ${(b.sum / b.n).toFixed(0)} over ${b.n} episodes)` : "none";
  }
}

function factorial(n: number): number { return n <= 1 ? 1 : n * factorial(n - 1); }

function shuffle<T>(a: T[]): T[] {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

function mutate(order: string[]): string[] {
  const b = order.slice();
  const i = Math.floor(Math.random() * b.length);
  let j = Math.floor(Math.random() * b.length);
  if (j === i) j = (i + 1) % b.length;
  if (Math.random() < 0.5) [b[i], b[j]] = [b[j], b[i]];        // swap two
  else b.splice(Math.min(i, j), 0, b.splice(Math.max(i, j), 1)[0]);  // move one up
  return b;
}

/** The site a builder should work: the first open one in the order, else the nearest. */
export function orderedSite<T extends { type: string; x: number; y: number }>(open: T[], order?: string[]): T | null {
  if (!order || !order.length) return null;
  let best: T | null = null, rank = Infinity;
  for (const s of open) {
    const r = order.indexOf(siteKey(s));
    if (r >= 0 && r < rank) { rank = r; best = s; }
  }
  return best;
}
