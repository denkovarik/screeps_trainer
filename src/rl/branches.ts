// BRANCHES: population-based training (Dennis, 2026-12-07: "keep the best five and work off those ... it will
// add some more variety"). One line of training drifts off its best habit and wanders (the best was set at
// episode 40 and never beaten); several branches explore different habits at once, and copying winners keeps
// the good ones alive.
//
//   npx tsx src/rl/branches.ts rooms/W29S44.live.json [--branches 5] [--rounds 20] [--episodes 20]
//                              [--ticks 25000] [--no-invaders] [--continue]
//
// Each round, every branch trains --episodes episodes IN PARALLEL (one process per branch, separate cores),
// then plays one greedy test lap of the full episode length. Then the weakest 40% are replaced by copies of the
// strongest, with a nudge (learning rate x0.8 or x1.25, a bit more exploration) so copies don't stay identical.
// Whenever a branch beats the best so far, its tables + build order + bodies go to policies/ at once (ready to
// deploy); at the end the best branch's latest tables also go to policies/final/.
// Exploration follows one schedule across the whole run (1.0 -> 0.05 by two thirds of the rounds; 0.3 with
// --continue), each branch with its own jitter. Branch state lives in runs/branches/b<N>/.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name: string, dflt: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const TABLES = ["harvester_q.json", "upgrader_q.json", "builder_q.json", "transporter_q.json"];

if (args[0] === "--worker") await worker();
else await coordinator();

// ---------------------------------------------------------------- one branch, one round (child process)
async function worker(): Promise<void> {
  const [, dir, room] = args;
  const episodes = flag("--episodes", 20), ticks = flag("--ticks", 25000);
  process.env.PLACE_READONLY = "1";            // branches never write the shared placement pools
  const { TrainingRun } = await import("./trainer.js");
  const { QLearner } = await import("./qlearn.js");
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const policies: Record<string, InstanceType<typeof QLearner>> = {};
  for (const [i, key] of ["harvester", "upgrader", "builder", "transporter"].entries()) {
    const f = path.join(dir, TABLES[i]);
    if (fs.existsSync(f)) policies[key] = QLearner.fromJSON(JSON.parse(fs.readFileSync(f, "utf8")));
  }
  const run: any = new TrainingRun(room, episodes, ticks, policies, state.epsStart, false, false);
  run.bestEvery = 0;                           // the coordinator runs the test lap
  run.epsilonDecay = Math.pow(Math.max(0.05, state.epsEnd) / Math.max(0.05, state.epsStart), 1 / Math.max(1, episodes));
  for (const q of [run.agent, run.upgrader, run.builder, run.transporter]) q.alpha = state.alpha;
  const pool = path.join(dir, "build_pool.json");
  if (fs.existsSync(pool)) run.buildOrder.pool = JSON.parse(fs.readFileSync(pool, "utf8"));
  const bodies = path.join(dir, "bodies.json");
  if (fs.existsSync(bodies)) run.evolver.pools = JSON.parse(fs.readFileSync(bodies, "utf8"));
  while (!run.finished) run.tick();
  const score = run.greedyScore(ticks);
  run.saveFinalPolicies(dir);                  // the branch's current tables
  const order = run.buildOrder.best();
  if (order) fs.writeFileSync(path.join(dir, "build_order.json"), JSON.stringify({
    order: order.order.map((k: string) => { const m = k.match(/^(\w+)@(\d+),(\d+)$/)!; return { type: m[1], x: +m[2], y: +m[3] }; }),
    meanReward: Math.round(order.sum / order.n), episodes: order.n }, null, 1));
  fs.writeFileSync(pool, JSON.stringify(run.buildOrder.pool));
  fs.writeFileSync(bodies, JSON.stringify(run.evolver.toJSON()));
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ score, epsilon: run.epsilon }));
}

// ---------------------------------------------------------------- the population
async function coordinator(): Promise<void> {
  const room = args.find(a => a.endsWith(".json")) ?? "rooms/W29S44.live.json";
  const N = flag("--branches", 5), R = flag("--rounds", 20), E = flag("--episodes", 20), T = flag("--ticks", 25000);
  const cont = args.includes("--continue");
  const extra = args.includes("--no-invaders") ? ["--no-invaders"] : [];
  if (extra.length) process.env.INVADERS = "0";
  const root = path.resolve("runs/branches");
  fs.rmSync(root, { recursive: true, force: true });
  const dirs = Array.from({ length: N }, (_, i) => path.join(root, `b${i + 1}`));
  const eps0 = cont ? 0.3 : 1.0;
  const schedule = (r: number) => Math.max(0.05, eps0 * Math.pow(0.05 / eps0, Math.min(1, r / Math.max(1, R * 0.66))));
  dirs.forEach((d, i) => {
    fs.mkdirSync(d, { recursive: true });
    if (cont) for (const t of [...TABLES, "bodies.json"]) {
      if (fs.existsSync(path.join("policies", t))) fs.copyFileSync(path.join("policies", t), path.join(d, t));
    }
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({
      alpha: +(0.1 + 0.2 * i / Math.max(1, N - 1)).toFixed(3), jitter: 0.7 + 0.6 * Math.random(), lineage: `b${i + 1}` }));
  });
  console.log(`branches: ${N} x ${R} rounds x ${E} episodes x ${T} ticks on ${room}${extra.length ? " (no invaders)" : ""}` +
              `${cont ? " (from policies/)" : ""}\n`);
  let best = -Infinity;
  const t0 = Date.now();
  for (let r = 0; r < R; r++) {
    for (const d of dirs) {
      const s = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
      s.epsStart = Math.min(1, schedule(r) * s.jitter); s.epsEnd = Math.min(1, schedule(r + 1) * s.jitter);
      fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(s));
    }
    await Promise.all(dirs.map(d => new Promise<void>((resolve, reject) => {
      const p = spawn("npx", ["tsx", "src/rl/branches.ts", "--worker", d, room, "--episodes", String(E), "--ticks", String(T), ...extra],
                      { stdio: ["ignore", "ignore", "pipe"], env: process.env });
      let err = "";
      p.stderr.on("data", c => { err += c; });
      p.on("exit", code => code === 0 ? resolve() : reject(new Error(`branch ${path.basename(d)} failed: ${err.slice(-500)}`)));
    })));
    const res = dirs.map(d => ({ d, ...JSON.parse(fs.readFileSync(path.join(d, "result.json"), "utf8")),
                                 ...JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")) }))
                    .sort((a, b) => b.score - a.score);
    const top = res[0];
    let note = "";
    if (top.score > best) {
      best = top.score;
      for (const f of [...TABLES, "build_order.json", "bodies.json"]) {
        if (fs.existsSync(path.join(top.d, f))) fs.copyFileSync(path.join(top.d, f), path.join("policies", f));
      }
      note = `  << new best (${path.basename(top.d)}) saved to policies/`;
    }
    const mins = ((Date.now() - t0) / 60000).toFixed(1);
    console.log(`round ${r + 1}/${R} (${mins} min): ` + res.map(x => `${path.basename(x.d)} ${Math.round(x.score)}`).join("  ") +
                `  | best ${Math.round(best)}${note}`);
    // exploit + explore: the weakest 40% become copies of the strongest, nudged
    const k = Math.max(1, Math.floor(N * 0.4));
    if (r < R - 1) for (let i = 0; i < k; i++) {
      const loser = res[res.length - 1 - i], winner = res[i];
      for (const f of [...TABLES, "build_order.json", "build_pool.json", "bodies.json"]) {
        if (fs.existsSync(path.join(winner.d, f))) fs.copyFileSync(path.join(winner.d, f), path.join(loser.d, f));
      }
      const alpha = Math.min(0.5, Math.max(0.05, winner.alpha * (Math.random() < 0.5 ? 0.8 : 1.25)));
      const jitter = Math.min(2, winner.jitter * 1.2 + 0.05);
      fs.writeFileSync(path.join(loser.d, "state.json"), JSON.stringify({
        alpha: +alpha.toFixed(3), jitter, lineage: `${winner.lineage}>${path.basename(loser.d)}` }));
      console.log(`    ${path.basename(loser.d)} <- copy of ${path.basename(winner.d)} (alpha ${alpha.toFixed(2)})`);
    }
  }
  const last = dirs.map(d => ({ d, ...JSON.parse(fs.readFileSync(path.join(d, "result.json"), "utf8")) }))
                   .sort((a, b) => b.score - a.score)[0];
  fs.mkdirSync("policies/final", { recursive: true });
  for (const f of TABLES) fs.copyFileSync(path.join(last.d, f), path.join("policies/final", f));
  console.log(`\ndone in ${((Date.now() - t0) / 60000).toFixed(1)} min: best ${Math.round(best)} is in policies/ (deploy with ` +
              `python3 scripts/deploy_bot.py test); the strongest branch's latest tables are in policies/final/`);
}
