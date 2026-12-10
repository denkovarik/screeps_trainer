// Compare defense plans head to head on greedy laps with the saved policies: what each one costs in mining and
// upgrading, and how strong the walls/ramparts end up. Several seeds per plan (laps are noisy).
//
//   npx tsx src/rl/eval_defense.ts [room] [--ticks N] [--laps K] [--no-invaders]
//   npx tsx src/rl/eval_defense.ts [room] [--ticks N] --search N   learn the plan: N greedy laps through the
//        DefenseEvolver (the same learner training uses); the winner goes to policies/defense.json + bot/defense.js
import path from "node:path";
import { TrainingRun, GreedyLap } from "./trainer.js";
import { applySaved, loadSaved, parseRunArgs } from "./session.js";
import { defenseValue } from "./env.js";
import { DEFENSE_TYPES } from "../sim/world.js";
import fs from "node:fs";
import { describePlan, planToJSON, type DefensePlan } from "./defense.js";
import { writeDefense } from "./tables.js";

const { room, ticks, rest } = parseRunArgs(process.argv.slice(2));
const li = rest.indexOf("--laps");
const laps = li >= 0 ? Math.max(1, parseInt(rest[li + 1], 10) || 3) : 3;

const saved = loadSaved(path.resolve(process.cwd(), "policies"), false);
const run = new TrainingRun(path.resolve(process.cwd(), room), 1, ticks, saved.policies, 0, false, false);
applySaved(run, saved);

const si = rest.indexOf("--search");
if (si >= 0) {
  const n = Math.max(1, parseInt(rest[si + 1], 10) || 40);
  const t0 = Date.now();
  for (let i = 1; i <= n; i++) {
    const plan = run.defense.choose(true);
    const score = run.greedyScore(ticks, undefined, plan);
    run.defense.score(score);
    console.log(`${String(i).padStart(3)}/${n}  ${score.toFixed(0).padStart(8)}  ${describePlan(plan)}` +
                `   | best: ${run.defense.describe()}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
  const best = run.defense.best()!;
  fs.writeFileSync(path.resolve(process.cwd(), "policies/defense.json"), JSON.stringify(
    { plan: planToJSON(best.plan), meanReward: Math.round(best.sum / best.n), episodes: best.n }, null, 1));
  fs.writeFileSync(path.resolve(process.cwd(), "policies/defense_pool.json"), run.defense.poolToJSON());
  writeDefense();
  process.exit(0);
}

const base = saved.defense?.plan ?? { builderRaise: 10_000, builderFirst: false, towerFloor: 10_000, towerSlowEvery: 5 };
const plans: { name: string; plan: DefensePlan }[] = [
  { name: "old hard cap", plan: { ...base, towerFloor: 10_000, towerSlowEvery: 1e9 } },
  { name: "slow /20", plan: { ...base, towerFloor: 10_000, towerSlowEvery: 20 } },
  { name: "slow /5", plan: { ...base, towerFloor: 10_000, towerSlowEvery: 5 } },
  { name: "slow /1", plan: { ...base, towerFloor: 10_000, towerSlowEvery: 1 } },
  { name: "no cap", plan: { ...base, towerFloor: Infinity, towerSlowEvery: 1 } },
];

console.log(`${room}, ${ticks} ticks x ${laps} laps per plan\n`);
for (const { name, plan } of plans) {
  const acc = { score: 0, mined: 0, upgraded: 0, built: 0, minHits: 0, avgHits: 0, dv: 0, dmg: 0 };
  for (let k = 0; k < laps; k++) {
    const lap = new GreedyLap(run, { ticks, plan });
    while (!lap.step()) { /* play */ }
    const w = run.env.world;
    const hits = w.room.structures.filter(s => DEFENSE_TYPES.has(s.type))
      .map(s => w.structureHits.get(s.id)?.hits ?? 0).filter(h => h > 0);
    acc.score += lap.total; acc.mined += w.energyMined; acc.upgraded += w.energyUpgraded; acc.built += w.builtValue;
    acc.minHits += hits.length ? Math.min(...hits) : 0;
    acc.avgHits += hits.length ? hits.reduce((a, b) => a + b, 0) / hits.length : 0;
    acc.dv += defenseValue(w); acc.dmg += w.hostileDamage;
  }
  const f = (v: number) => Math.round(v / laps).toLocaleString();
  console.log(`${name.padEnd(13)} score ${f(acc.score).padStart(8)}  mined ${f(acc.mined).padStart(8)}  ` +
              `upgraded ${f(acc.upgraded).padStart(8)}  built ${f(acc.built).padStart(6)}  ` +
              `walls min ${f(acc.minHits).padStart(7)} avg ${f(acc.avgHits).padStart(7)}  hostile dmg ${f(acc.dmg)}` +
              `   (${describePlan(plan)})`);
}
