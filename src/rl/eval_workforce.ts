// Learn / compare WORKFORCE PLANS (rl/workforce.ts) on greedy laps with the saved policies.
//
//   npx tsx src/rl/eval_workforce.ts [room] [--ticks N] --search N [--laps K]
//        K baseline laps with the old behavior (no caps) set the MINING BAR, then N laps through the
//        WorkforceEvolver; the winner goes to policies/workforce.json + bot/workforce.js
//   npx tsx src/rl/eval_workforce.ts [room] [--ticks N] [--laps K]      saved plan vs the old behavior
//
// Dennis's priorities (2026-12-10) are the fitness: MINING is a must -- a plan mining less than MINING_BAR of the
// baseline is charged MINING_PENALTY per missing energy, which no saving can pay back -- and then the lap score:
// upgrading, building, defenses, the reserve bonus, minus spawning (rl/trainer.ts GreedyLap).
import fs from "node:fs";
import path from "node:path";
import { TrainingRun, GreedyLap } from "./trainer.js";
import { applySaved, loadSaved, parseRunArgs } from "./session.js";
import { setWorkforcePlan, WORKFORCE } from "./governor.js";
import { reserveFrac, DEFENSE_TYPES } from "../sim/world.js";
import { DEFAULT_WORKFORCE, describeWorkforce, WorkforceEvolver, workforceToJSON, type WorkforcePlan } from "./workforce.js";
import { writeWorkforce } from "./tables.js";

const MINING_BAR = 0.98;
const MINING_PENALTY = 20;

const { room, ticks, rest } = parseRunArgs(process.argv.slice(2));
const arg = (name: string, d: number) => { const i = rest.indexOf(name); return i >= 0 ? Math.max(1, parseInt(rest[i + 1], 10) || d) : d; };
const laps = arg("--laps", 3);

const saved = loadSaved(path.resolve(process.cwd(), "policies"), false);
const run = new TrainingRun(path.resolve(process.cwd(), room), 1, ticks, saved.policies, 0, false, false);
applySaved(run, saved);
const savedPlan = { ...WORKFORCE };

type Lap = { score: number; mined: number; upgraded: number; spawnSpent: number; creeps: number; reserve: number;
             wallMin: number };
function lap(plan: WorkforcePlan): Lap {
  setWorkforcePlan(plan);
  const g = new GreedyLap(run, { ticks });
  let creeps = 0, reserve = 0;
  while (!g.step()) { creeps += run.env.world.creeps.length; reserve += reserveFrac(run.env.world); }
  const w = run.env.world;
  const hits = w.room.structures.filter(s => DEFENSE_TYPES.has(s.type)).map(s => w.structureHits.get(s.id)?.hits ?? 0)
    .filter(h => h > 0);
  return { score: g.total, mined: w.energyMined, upgraded: w.energyUpgraded, spawnSpent: w.energySpentSpawning,
           creeps: creeps / Math.max(1, g.ticks), reserve: reserve / Math.max(1, g.ticks),
           wallMin: hits.length ? Math.min(...hits) : 0 };
}
function avg(plan: WorkforcePlan, k: number): Lap {
  const all = Array.from({ length: k }, () => lap(plan));
  const m = (f: (l: Lap) => number) => all.reduce((a, l) => a + f(l), 0) / k;
  return { score: m(l => l.score), mined: m(l => l.mined), upgraded: m(l => l.upgraded), spawnSpent: m(l => l.spawnSpent),
           creeps: m(l => l.creeps), reserve: m(l => l.reserve), wallMin: m(l => l.wallMin) };
}
const fmt = (name: string, l: Lap) =>
  `${name.padEnd(10)} score ${Math.round(l.score).toLocaleString().padStart(8)}  mined ${Math.round(l.mined).toLocaleString().padStart(8)}` +
  `  upgraded ${Math.round(l.upgraded).toLocaleString().padStart(7)}  spawning ${Math.round(l.spawnSpent).toLocaleString().padStart(7)}` +
  `  creeps ${l.creeps.toFixed(1).padStart(4)}  reserve ${(l.reserve * 100).toFixed(0).padStart(3)}%  walls min ${Math.round(l.wallMin).toLocaleString()}`;

console.log(`${room}, ${ticks} ticks per lap\n`);
const base = avg(DEFAULT_WORKFORCE, laps);
console.log(fmt("old (none)", base) + `   (${describeWorkforce(DEFAULT_WORKFORCE)})`);
const bar = base.mined * MINING_BAR;

const si = rest.indexOf("--search");
if (si >= 0) {
  const n = arg("--search", 40);
  const evo = new WorkforceEvolver();
  const t0 = Date.now();
  for (let i = 1; i <= n; i++) {
    const plan = evo.choose(true);
    const l = lap(plan);
    const fit = l.score - MINING_PENALTY * Math.max(0, bar - l.mined);
    evo.score(fit);
    console.log(`${String(i).padStart(3)}/${n} fit ${Math.round(fit).toLocaleString().padStart(9)}  ` +
                `${fmt("", l).trim()}  ${l.mined < bar ? "[MINED TOO LITTLE] " : ""}${describeWorkforce(plan)}` +
                `  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  const best = evo.best()!;
  console.log(`\nbest: ${evo.describe()}`);
  fs.writeFileSync(path.resolve(process.cwd(), "policies/workforce.json"), JSON.stringify(
    { plan: workforceToJSON(best.plan), meanReward: Math.round(best.sum / best.n), episodes: best.n,
      miningBar: Math.round(bar) }, null, 1));
  fs.writeFileSync(path.resolve(process.cwd(), "policies/workforce_pool.json"), evo.poolToJSON());
  writeWorkforce();
  console.log("\nconfirming the winner against the old behavior:");
  console.log(fmt("learned", avg(best.plan, laps)) + `   (${describeWorkforce(best.plan)})`);
  process.exit(0);
}
console.log(fmt("saved", avg(savedPlan, laps)) + `   (${describeWorkforce(savedPlan)})`);
