// Container-placement evolution: learn WHERE the auto-placed container
// should go, one episode = one trial (the same shape as body evolution).
//
// Genome: an (x, y) tile. Fitness: the episode's colony wealth throughput
// (energy delivered + controller progress, per tick) -- wealth-deltas, not
// hand-tiered bonuses, per the reward-hacking lessons in the README.
// Selection: a small elite pool; new episodes mutate an elite +/-2 tiles,
// with a fresh-random fraction so the search never tunnels. Fitness is a
// RUNNING AVERAGE across repeat visits because single episodes are noisy.
//
// Persistence is PER ROOM (the human's requirement: good spots in W3N4 mean
// nothing in another room): policies/placement.<room>.json, plus an
// append-only .history.jsonl of every (x, y, fitness) trial -- the raw data
// for a future heat-map overlay in the viewer.
import fs from "node:fs";
import path from "node:path";

export type PlacementElite = { x: number; y: number; fitness: number; visits: number };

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

export class PlacementEvolver {
  elites: PlacementElite[] = [];
  trials = 0;

  constructor(readonly room: string) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile(room), "utf8"));
      this.elites = saved.elites ?? [];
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

  // The next position to TRY: mutate an elite, or explore fresh.
  candidate(): { x: number; y: number } {
    if (this.elites.length === 0 || Math.random() < FRESH_RATE) {
      return { x: clamp(1 + Math.random() * 47), y: clamp(1 + Math.random() * 47) };
    }
    const e = this.elites[Math.floor(Math.random() * this.elites.length)];
    return {
      x: clamp(e.x + (Math.random() * 2 - 1) * MUTATE_RADIUS),
      y: clamp(e.y + (Math.random() * 2 - 1) * MUTATE_RADIUS),
    };
  }

  report(x: number, y: number, fitness: number): void {
    this.trials++;
    const hit = this.elites.find(e => e.x === x && e.y === y);
    if (hit) {
      hit.fitness = (hit.fitness * hit.visits + fitness) / (hit.visits + 1);
      hit.visits++;
    } else {
      this.elites.push({ x, y, fitness, visits: 1 });
    }
    this.elites.sort((a, b) => b.fitness - a.fitness);
    if (this.elites.length > POOL_SIZE) this.elites.length = POOL_SIZE;
    this.save();
    try {
      fs.appendFileSync(historyFile(this.room),
        JSON.stringify({ x, y, fitness: Math.round(fitness * 1000) / 1000 }) + "\n");
    } catch {
      /* history is best-effort */
    }
  }

  best(): PlacementElite | null {
    return this.elites[0] ?? null;
  }
}
