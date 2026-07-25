// Container-placement evolution: learn WHERE the auto-placed containers
// should go, one episode = one trial (the same shape as body evolution).
//
// Genome: a SET of (x, y) tiles -- one per container (the human started
// with one, then two; the code is count-agnostic). Fitness: the episode's
// colony wealth throughput per tick. Selection: elite pool; a new episode
// mutates ONE position of an elite by +/-2 tiles (single-gene mutation
// keeps credit assignment clean), with a fresh-random fraction. Fitness is
// a RUNNING AVERAGE across repeat visits because single episodes are noisy.
//
// Persistence is PER ROOM (spots don't transfer between room geometries):
// policies/placement.<room>.json + an append-only .history.jsonl of every
// trial -- raw data for a heat-map overlay later.
import fs from "node:fs";
import path from "node:path";

export type Pos = { x: number; y: number };
export type PlacementElite = { positions: Pos[]; fitness: number; visits: number };

const POOL_SIZE = 10;
const MUTATE_RADIUS = 2;
const FRESH_RATE = 0.15;

function stateFile(room: string): string {
  return path.resolve(process.cwd(), "policies", `placement.${room}.json`);
}

function historyFile(room: string): string {
  return path.resolve(process.cwd(), "policies", `placement.${room}.history.jsonl`);
}

const clamp = (v: number) => Math.max(1, Math.min(48, Math.round(v)));
const randPos = (): Pos => ({ x: clamp(1 + Math.random() * 47), y: clamp(1 + Math.random() * 47) });

// (A,B) and (B,A) are the same layout: normalize order before comparing.
function key(positions: Pos[]): string {
  return positions.map(p => `${p.x},${p.y}`).sort().join("|");
}

export class PlacementEvolver {
  elites: PlacementElite[] = [];
  trials = 0;

  constructor(readonly room: string) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile(room), "utf8"));
      // older single-position schema is discarded (different experiment)
      this.elites = (saved.elites ?? []).filter((e: PlacementElite) =>
        Array.isArray(e.positions));
      this.trials = saved.trials ?? 0;
    } catch {
      /* fresh room: no saved placement knowledge yet */
    }
  }

  save(): void {
    fs.mkdirSync(path.dirname(stateFile(this.room)), { recursive: true });
    fs.writeFileSync(stateFile(this.room), JSON.stringify(
      { room: this.room, trials: this.trials, elites: this.elites }, null, 1));
  }

  // The next layout to TRY (`count` containers): mutate an elite or explore.
  candidate(count: number): Pos[] {
    const usable = this.elites.filter(e => e.positions.length === count);
    if (usable.length === 0 || Math.random() < FRESH_RATE) {
      return Array.from({ length: count }, randPos);
    }
    const e = usable[Math.floor(Math.random() * usable.length)];
    const mutated = e.positions.map(p => ({ ...p }));
    const i = Math.floor(Math.random() * mutated.length);
    mutated[i] = {
      x: clamp(mutated[i].x + (Math.random() * 2 - 1) * MUTATE_RADIUS),
      y: clamp(mutated[i].y + (Math.random() * 2 - 1) * MUTATE_RADIUS),
    };
    return mutated;
  }

  report(positions: Pos[], fitness: number): void {
    this.trials++;
    const k = key(positions);
    const hit = this.elites.find(e => key(e.positions) === k);
    if (hit) {
      hit.fitness = (hit.fitness * hit.visits + fitness) / (hit.visits + 1);
      hit.visits++;
    } else {
      this.elites.push({ positions, fitness, visits: 1 });
    }
    this.elites.sort((a, b) => b.fitness - a.fitness);
    if (this.elites.length > POOL_SIZE) this.elites.length = POOL_SIZE;
    this.save();
    try {
      fs.appendFileSync(historyFile(this.room),
        JSON.stringify({ positions, fitness: Math.round(fitness * 1000) / 1000 }) + "\n");
    } catch {
      /* history is best-effort */
    }
  }

  best(): PlacementElite | null {
    return this.elites[0] ?? null;
  }
}
