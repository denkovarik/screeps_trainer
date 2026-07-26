// Sequential container-placement learning (the human's design), upgraded:
//
// SAMPLING (surrogate-guided): instead of only mutating 10 elites, ALL
// trial history feeds a smoothed fitness map over the 48x48 grid (kernel
// regression), and the next trial goes where the map is optimistic --
// high estimated fitness OR unmeasured-but-near-good (UCB). Converges in
// hundreds of trials instead of thousands.
// NOISE (variance reduction): fitness updates are exponential moving
// averages (recent colony conditions outweigh stale ones), and every ~10th
// trial RE-VALIDATES the current champion so an incumbent can't coast on
// lucky old episodes.
// ROUNDS: stage pools persist per room (policies/placement.<room>.json);
// the 3-round protocol (1 / 2 / joint) decides which stage explores.
// READ-ONLY mode: the viewer's showcase process reads this state to replay
// current placements but NEVER writes -- the headless trainer is the sole
// writer.
import fs from "node:fs";
import path from "node:path";

export type Pos = { x: number; y: number };
export type StructType = "container" | "tower";
// The genome now carries WHAT as well as WHERE (the human's unified
// decision: "which structure do I place next, and where?").
export type PlacementElite = { x: number; y: number; type?: StructType;
                               fitness: number; visits: number };
type Trial = { x: number; y: number; type?: StructType; f: number };

const POOL_SIZE = 10;
const FRESH_RATE = 0.10;
const EMA_ALPHA = 0.3;          // weight of the newest observation
const REVALIDATE_EVERY = 10;    // every Nth trial re-tests the champion
const KERNEL_SIGMA = 3;         // tiles; spatial smoothness assumption
const UCB_BETA = 1.0;           // exploration bonus for unmeasured regions
const HISTORY_TAIL = 4000;      // trials the surrogate remembers per stage

function stateFile(room: string): string {
  return path.resolve(process.cwd(), "policies", `placement.${room}.json`);
}

function historyFile(room: string): string {
  return path.resolve(process.cwd(), "policies", `placement.${room}.history.jsonl`);
}

// Live run progress (round i/3, episode e/E) -- written by the headless
// trainer every episode, read by the showcase for the human's progress bar.
export type PlacementProgress = {
  round: string; roundIndex: number; roundsTotal: number;
  episode: number; episodes: number; at: number; done?: boolean;
};

export function progressFile(room: string): string {
  return path.resolve(process.cwd(), "policies", `placement.${room}.progress.json`);
}

export function writeProgress(room: string, p: PlacementProgress): void {
  try {
    fs.writeFileSync(progressFile(room), JSON.stringify(p));
  } catch { /* best-effort */ }
}

export function readProgress(room: string): PlacementProgress | null {
  try {
    return JSON.parse(fs.readFileSync(progressFile(room), "utf8"));
  } catch {
    return null;
  }
}

const clamp = (v: number) => Math.max(1, Math.min(48, Math.round(v)));
const randPos = (): Pos => ({ x: clamp(1 + Math.random() * 47), y: clamp(1 + Math.random() * 47) });

export class PlacementEvolver {
  stages: Record<number, PlacementElite[]> = {};
  trials = 0;
  round = "";            // which protocol round produced the latest state
  readonly readonly_: boolean;
  private history: Record<number, Trial[]> = {};

  constructor(readonly room: string, opts: { readonly?: boolean } = {}) {
    this.readonly_ = !!opts.readonly;
    this.reload();
    this.loadHistory();   // readers need it too: smoothedBest uses history
  }

  // Readers refresh recent history cheaply (tail only) for latestTrial.
  reloadHistoryTail(): void {
    this.history = {};
    this.loadHistory();
  }

  reload(): void {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile(this.room), "utf8"));
      this.stages = saved.stages ?? {};
      this.trials = saved.trials ?? 0;
      if (saved.round) this.round = saved.round;
    } catch {
      /* fresh room */
    }
  }

  // The most recent trial for a stage -- lets the showcase replay what the
  // trainer JUST tried, not only the reigning best.
  latestTrial(stage: number): (Pos & { type?: StructType }) | null {
    const h = this.history[stage];
    if (!h || !h.length) return null;
    const t = h[h.length - 1];
    return { x: t.x, y: t.y, type: t.type };
  }

  private loadHistory(): void {
    try {
      const lines = fs.readFileSync(historyFile(this.room), "utf8")
        .trim().split("\n").slice(-HISTORY_TAIL * 2);
      for (const line of lines) {
        try {
          const t = JSON.parse(line);
          if (t.stage !== undefined && t.x !== undefined) {
            (this.history[t.stage] ??= []).push(
              { x: t.x, y: t.y, type: t.type, f: t.fitness });
          }
        } catch { /* torn line */ }
      }
    } catch { /* no history yet */ }
  }

  save(): void {
    if (this.readonly_) return;
    fs.mkdirSync(path.dirname(stateFile(this.room)), { recursive: true });
    fs.writeFileSync(stateFile(this.room), JSON.stringify(
      { room: this.room, round: this.round, trials: this.trials,
        stages: this.stages }, null, 1));
  }

  // Surrogate: kernel-smoothed fitness estimate + uncertainty over the grid.
  private surrogatePick(stage: number): Pos {
    const trials = (this.history[stage] ?? []).slice(-HISTORY_TAIL);
    if (trials.length < 8) return randPos();
    let bestScore = -Infinity;
    let best: Pos = randPos();
    // candidate set: coarse grid + jitters around good trials (keeps the
    // argmax cheap while covering the space)
    const cands: Pos[] = [];
    for (let x = 2; x <= 47; x += 3) for (let y = 2; y <= 47; y += 3) cands.push({ x, y });
    const sorted = [...trials].sort((a, b) => b.f - a.f).slice(0, 25);
    for (const t of sorted) {
      for (let k = 0; k < 4; k++) {
        cands.push({ x: clamp(t.x + Math.floor(Math.random() * 5) - 2),
                     y: clamp(t.y + Math.floor(Math.random() * 5) - 2) });
      }
    }
    const inv2s2 = 1 / (2 * KERNEL_SIGMA * KERNEL_SIGMA);
    for (const c of cands) {
      let wsum = 0, fsum = 0;
      for (const t of trials) {
        const d2 = (c.x - t.x) ** 2 + (c.y - t.y) ** 2;
        if (d2 > 9 * KERNEL_SIGMA * KERNEL_SIGMA) continue;
        const w = Math.exp(-d2 * inv2s2);
        wsum += w;
        fsum += w * t.f;
      }
      const mean = wsum > 0 ? fsum / wsum : 0;
      const ucb = mean + UCB_BETA / Math.sqrt(1 + wsum);
      if (ucb > bestScore) {
        bestScore = ucb;
        best = c;
      }
    }
    return best;
  }

  // What to TRY at the stage-th slot -- type AND position: champion
  // re-validation every Nth trial, a fresh-random floor (random type too,
  // container-leaning), elite mutation with an occasional TYPE FLIP,
  // otherwise surrogate-guided position under the pool's favored type.
  candidate(stage: number): { type: StructType; x: number; y: number } {
    const b = this.best(stage);
    if (b && this.trials % REVALIDATE_EVERY === REVALIDATE_EVERY - 1) {
      return { type: b.type ?? "container", x: b.x, y: b.y };
    }
    if (Math.random() < FRESH_RATE || !b) {
      const type: StructType = Math.random() < 0.3 ? "tower" : "container";
      const p = randPos();
      return { type, x: p.x, y: p.y };
    }
    const baseType: StructType = b.type ?? "container";
    const type: StructType = Math.random() < 0.10
      ? (baseType === "container" ? "tower" : "container")
      : baseType;
    const p = this.surrogatePick(stage);
    return { type, x: p.x, y: p.y };
  }

  report(stage: number, pos: Pos & { type?: StructType }, fitness: number): void {
    if (this.readonly_) return;
    this.trials++;
    (this.history[stage] ??= []).push(
      { x: pos.x, y: pos.y, type: pos.type, f: fitness });
    const pool = (this.stages[stage] ??= []);
    const hit = pool.find(e => e.x === pos.x && e.y === pos.y
                          && (e.type ?? "container") === (pos.type ?? "container"));
    if (hit) {
      // EMA, not all-time mean: colony conditions drift, recent evidence wins
      hit.fitness = hit.fitness * (1 - EMA_ALPHA) + fitness * EMA_ALPHA;
      hit.visits++;
    } else {
      pool.push({ x: pos.x, y: pos.y, type: pos.type ?? "container",
                  fitness, visits: 1 });
    }
    // Rank by a visit-penalized score (LCB): a lucky single-visit fluke
    // cannot outrank a repeatedly-validated position (winner's curse fix --
    // observed live: v1 newcomers kept leapfrogging the champion).
    const lcb = (e: PlacementElite) => e.fitness - 8 / Math.sqrt(e.visits);
    pool.sort((a, b) => lcb(b) - lcb(a));
    if (pool.length > POOL_SIZE) pool.length = POOL_SIZE;
    this.save();
    try {
      fs.appendFileSync(historyFile(this.room),
        JSON.stringify({ stage, x: pos.x, y: pos.y, type: pos.type,
                         fitness: Math.round(fitness * 1000) / 1000 }) + "\n");
    } catch { /* best-effort */ }
  }

  best(stage: number): PlacementElite | null {
    return (this.stages[stage] ?? [])[0] ?? null;
  }

  // Kernel-smoothed fitness estimate at every evidenced cell.
  private meanGrid(stage: number): { x: number; y: number; mean: number }[] {
    const trials = (this.history[stage] ?? []).slice(-HISTORY_TAIL);
    if (trials.length < 12) return [];
    const inv2s2 = 1 / (2 * KERNEL_SIGMA * KERNEL_SIGMA);
    const cells: { x: number; y: number; mean: number }[] = [];
    for (let x = 1; x <= 48; x++) {
      for (let y = 1; y <= 48; y++) {
        let wsum = 0, fsum = 0;
        for (const t of trials) {
          const d2 = (x - t.x) ** 2 + (y - t.y) ** 2;
          if (d2 > 9 * KERNEL_SIGMA * KERNEL_SIGMA) continue;
          const w = Math.exp(-d2 * inv2s2);
          wsum += w;
          fsum += w * t.f;
        }
        if (wsum < 2.5) continue;    // demand real evidence
        cells.push({ x, y, mean: fsum / wsum });
      }
    }
    return cells;
  }

  // The LEARNED ANSWER: argmax of the smoothed map -- far more noise-robust
  // than any single elite entry.
  smoothedBest(stage: number): { x: number; y: number; mean: number } | null {
    let best: { x: number; y: number; mean: number } | null = null;
    for (const c of this.meanGrid(stage)) {
      if (!best || c.mean > best.mean) best = c;
    }
    return best;
  }

  // DISTINCT high-fitness basins (greedy peak picking with a separation
  // constraint) -- the antidote to greedy lock-in: joint rounds seed
  // hypothesis layouts from combinations of these instead of only
  // polishing the greedy-built answer's neighborhood.
  topPeaks(stage: number, k = 3, minDist = 8): Pos[] {
    const cells = this.meanGrid(stage).sort((a, b) => b.mean - a.mean);
    const peaks: Pos[] = [];
    for (const c of cells) {
      if (peaks.length >= k) break;
      if (peaks.every(p => (p.x - c.x) ** 2 + (p.y - c.y) ** 2 >= minDist * minDist)) {
        peaks.push({ x: c.x, y: c.y });
      }
    }
    return peaks;
  }
}
