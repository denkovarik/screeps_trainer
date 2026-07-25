// Sequential container-placement evolution (the human's design): place ONE
// container, let the colony adapt, then choose the next -- "given what
// already exists, where is the best NEXT container?" Each stage (1st
// container, 2nd container, ...) has its OWN elite pool, and each placement
// is judged only by the wealth-throughput window it created (from its
// placement until the next placement or episode end) -- clean credit
// assignment instead of blaming a pair jointly.
//
// Persistence is PER ROOM: policies/placement.<room>.json holds the stage
// pools; .history.jsonl records every trial (heat-map fuel).
import fs from "node:fs";
import path from "node:path";

export type Pos = { x: number; y: number };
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
const randPos = (): Pos => ({ x: clamp(1 + Math.random() * 47), y: clamp(1 + Math.random() * 47) });

export class PlacementEvolver {
  stages: Record<number, PlacementElite[]> = {};
  trials = 0;

  constructor(readonly room: string) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile(room), "utf8"));
      this.stages = saved.stages ?? {};
      this.trials = saved.trials ?? 0;
    } catch {
      /* fresh room */
    }
  }

  save(): void {
    fs.mkdirSync(path.dirname(stateFile(this.room)), { recursive: true });
    fs.writeFileSync(stateFile(this.room), JSON.stringify(
      { room: this.room, trials: this.trials, stages: this.stages }, null, 1));
  }

  // Where to TRY the stage-th container (1-based): mutate that stage's
  // elite, or explore fresh.
  candidate(stage: number): Pos {
    const pool = this.stages[stage] ?? [];
    if (pool.length === 0 || Math.random() < FRESH_RATE) return randPos();
    const e = pool[Math.floor(Math.random() * pool.length)];
    return {
      x: clamp(e.x + (Math.random() * 2 - 1) * MUTATE_RADIUS),
      y: clamp(e.y + (Math.random() * 2 - 1) * MUTATE_RADIUS),
    };
  }

  report(stage: number, pos: Pos, fitness: number): void {
    this.trials++;
    const pool = (this.stages[stage] ??= []);
    const hit = pool.find(e => e.x === pos.x && e.y === pos.y);
    if (hit) {
      hit.fitness = (hit.fitness * hit.visits + fitness) / (hit.visits + 1);
      hit.visits++;
    } else {
      pool.push({ x: pos.x, y: pos.y, fitness, visits: 1 });
    }
    pool.sort((a, b) => b.fitness - a.fitness);
    if (pool.length > POOL_SIZE) pool.length = POOL_SIZE;
    this.save();
    try {
      fs.appendFileSync(historyFile(this.room),
        JSON.stringify({ stage, x: pos.x, y: pos.y,
                         fitness: Math.round(fitness * 1000) / 1000 }) + "\n");
    } catch {
      /* history is best-effort */
    }
  }

  best(stage: number): PlacementElite | null {
    return (this.stages[stage] ?? [])[0] ?? null;
  }

  // Curriculum staging (the human's design): train stage 1 FIRST; once a
  // stage has enough judged trials it FREEZES at its best and the next
  // stage starts exploring -- "where is the best second container, GIVEN
  // the learned first one."
  static STAGE_TRIALS_TO_FREEZE = 60;

  stageTrials(stage: number): number {
    return (this.stages[stage] ?? []).reduce((a, e) => a + e.visits, 0);
  }

  exploreStage(maxStages: number): number {
    for (let s = 1; s <= maxStages; s++) {
      if (this.stageTrials(s) < PlacementEvolver.STAGE_TRIALS_TO_FREEZE) return s;
    }
    return maxStages;
  }

  // Frozen stages exploit their best; the exploring stage searches.
  placementFor(stage: number, maxStages: number): Pos {
    const exploring = this.exploreStage(maxStages);
    if (stage < exploring) {
      const b = this.best(stage);
      if (b) return { x: b.x, y: b.y };
    }
    return this.candidate(stage);
  }
}
