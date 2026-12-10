// BRANCHES: population-based training (Dennis, 2026-12-07: "keep the best five and work off those ... it will
// add some more variety"). One line of training drifts off its best habit and wanders (the best was set at
// episode 40 and never beaten); several branches explore different habits at once, and copying winners keeps
// the good ones alive.
//
//   npx tsx src/rl/branches.ts rooms/W29S44.live.json [--branches 5] [--rounds 20] [--episodes 20]
//                              [--ticks 25000] [--no-invaders] [--invader-grace 5000]
//                              [--invader-exits left] [--invader-wave 8] [--invader-every 200] [--continue]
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
import { describeInvaders } from "../sim/world.js";
import { describePlan, planFromJSON } from "./defense.js";
import { applySaved, loadSaved, parseRunArgs } from "./session.js";

// The shared command line (rl/session.ts): room (default the newest rooms/*.live.json), --ticks N (default
// 25000), --no-invaders, --invader-grace/-exits/-wave/-every -- applied as env vars, so the workers inherit them
const { room, ticks: T, rest: args } = parseRunArgs(process.argv.slice(2));
const flag = (name: string, dflt: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
// --generalist (parseRunArgs above sets GENERALIST=1): the shared table too, and everything goes to
// policies/generalist/ -- policies/ stays what the deployed per-role bot is generated from
const GEN = process.env.GENERALIST === "1";
const TABLES = ["harvester_q.json", "upgrader_q.json", "builder_q.json", "transporter_q.json", ...(GEN ? ["general_q.json"] : [])];
const POL = GEN ? "policies/generalist" : "policies";

if (args[0] === "--worker") await worker();
else await coordinator();

// ---------------------------------------------------------------- one branch, one round (child process)
async function worker(): Promise<void> {
  const dir = args[1];
  const episodes = flag("--episodes", 20), ticks = T;
  process.env.PLACE_READONLY = "1";            // branches never write the shared placement pools
  const { TrainingRun } = await import("./trainer.js");
  const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  // the branch's saved tables, bodies, build order and defense plan -- the one loader (rl/session.ts)
  const saved = loadSaved(dir, false);
  const run: any = new TrainingRun(room, episodes, ticks, saved.policies, state.epsStart, false, false);
  applySaved(run, saved);
  run.bestEvery = 0;                           // the coordinator runs the test lap
  run.epsilonDecay = Math.pow(Math.max(0.05, state.epsEnd) / Math.max(0.05, state.epsStart), 1 / Math.max(1, episodes));
  for (const q of [run.agent, run.upgrader, run.builder, run.transporter, run.general]) q.alpha = state.alpha;
  const pool = path.join(dir, "build_pool.json");
  if (fs.existsSync(pool)) run.buildOrder.pool = JSON.parse(fs.readFileSync(pool, "utf8"));
  const dpool = path.join(dir, "defense_pool.json");
  if (fs.existsSync(dpool)) run.defense.loadPool(fs.readFileSync(dpool, "utf8"));
  const bodies = path.join(dir, "bodies.json");
  // progress for the coordinator's bar: "@@P <world ticks simulated this round>" on stdout
  let done = 0;
  const report = (n: number) => process.stdout.write(`@@P ${n}\n`);
  // the trainer's greedy defense-plan laps run inside tick(): count their ticks too
  const lap = run.greedyScore.bind(run);
  run.greedyScore = (t: number, cb?: (i: number) => void, plan?: unknown) => {
    const base = done; const r = lap(t, (i: number) => report(base + i), plan); done += t; report(done); return r;
  };
  while (!run.finished) { run.tick(); if (++done % 2000 === 0) report(done); }
  run.greedyScore = lap;
  report(done);
  const score = run.greedyScore(ticks, (i: number) => report(done + i));
  run.saveFinalPolicies(dir);                  // the branch's current tables
  run.saveStrategy(dir);                       // build order (+ priority) and defense plan, the trainer's writer
  fs.writeFileSync(pool, JSON.stringify(run.buildOrder.pool));
  fs.writeFileSync(dpool, run.defense.poolToJSON());
  fs.writeFileSync(bodies, JSON.stringify(run.evolver.toJSON()));
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ score, epsilon: run.epsilon }));
}

// ---------------------------------------------------------------- the population
async function coordinator(): Promise<void> {
  const N = flag("--branches", 5), R = flag("--rounds", 20), E = flag("--episodes", 20);
  const cont = args.includes("--continue");
  const root = path.resolve("runs/branches");
  fs.rmSync(root, { recursive: true, force: true });
  const dirs = Array.from({ length: N }, (_, i) => path.join(root, `b${i + 1}`));
  // --eps0 X: the exploration the schedule starts from (default 0.3 with --continue, else 1.0). Trained tables
  // lose their habits fast at 0.3 (2026-12-09: a 131k colony fell to 2k-90k in round 1), so continue gently.
  const eps0 = args.includes("--eps0") ? flag("--eps0", 0.3) : cont ? 0.3 : 1.0;
  const schedule = (r: number) => Math.max(0.05, eps0 * Math.pow(0.05 / eps0, Math.min(1, r / Math.max(1, R * 0.66))));
  dirs.forEach((d, i) => {
    fs.mkdirSync(d, { recursive: true });
    // --continue starts from POL; a first generalist run takes bodies, build order and defense plan from policies/
    if (cont) for (const t of [...TABLES, "bodies.json", "build_order.json", "defense.json"]) {
      const src = [POL, "policies"].map(p => path.join(p, t)).find(f => fs.existsSync(f));
      if (src) fs.copyFileSync(src, path.join(d, t));
    }
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({
      alpha: +(0.1 + 0.2 * i / Math.max(1, N - 1)).toFixed(3), jitter: 0.7 + 0.6 * Math.random(), lineage: `b${i + 1}` }));
  });
  console.log(`branches: ${N} x ${R} rounds x ${E} episodes x ${T} ticks on ${room} (${describeInvaders()})` +
              `${cont ? " (from policies/)" : ""}\n`);
  // --continue: the tables we start from set the bar. Without this, round 1's winner overwrote policies/ even
  // when it was worse than what was there (2026-12-09: 90.9k replaced a 131k colony).
  let best = -Infinity;
  if (cont && (!GEN || fs.existsSync(path.join(POL, "general_q.json")))) {
    process.env.PLACE_READONLY = "1";
    const { TrainingRun } = await import("./trainer.js");
    const saved = loadSaved(path.resolve(POL), false);
    const base: any = new TrainingRun(room, 1, T, saved.policies, 0, false, false);
    applySaved(base, saved);
    best = base.greedyScore(T);
    console.log(`starting tables (${POL}/) score ${Math.round(best)} on a greedy lap -- only a better branch replaces them`);
  }
  const t0 = Date.now();
  // PROGRESS BAR + ETA. Work = world ticks simulated. Per branch per round: E training episodes (the trainer's
  // curriculum ramps each one from min(10k, T) up by 100 ticks per episode, capped at T) + one greedy test lap of T.
  const startLen = Math.min(10_000, T);
  let perRound = T;
  for (let e = 1; e <= E; e++) perRound += Math.min(T, startLen + 100 * (e - 1));
  // + the greedy defense-plan laps (trainer.ts DEFENSE_EVAL_EVERY, default every 3rd episode), full length each
  const evalEvery = Math.max(0, Number(process.env.DEFENSE_EVAL_EVERY || 3) || 0);
  if (evalEvery > 0) perRound += Math.floor(E / evalEvery) * T;
  const total = perRound * N * R;
  const tty = process.stdout.isTTY;
  const live = new Map<string, number>();       // this round's ticks per branch
  let roundsDone = 0, lastPlain = 0;
  const fmt = (ms: number) => {
    const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(s % 60).padStart(2, "0")}s`;
  };
  const barLine = () => {
    let cur = 0;
    for (const v of live.values()) cur += Math.min(perRound, v);
    const f = Math.min(1, (roundsDone * N * perRound + cur) / total), el = Date.now() - t0, W = 30;
    const fill = Math.round(f * W);
    const eta = f > 0.002 ? fmt(el * (1 - f) / f) : "--";
    const finish = f > 0.002 ? new Date(t0 + el / f).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--";
    return `[${"#".repeat(fill)}${"-".repeat(W - fill)}] ${(f * 100).toFixed(1)}%  round ${Math.min(R, roundsDone + 1)}/${R}` +
           `  elapsed ${fmt(el)}  ETA ${eta} (~${finish})`;
  };
  const drawBar = () => {
    if (tty) process.stdout.write(`\r\x1b[K${barLine()}`);
    else if (Date.now() - lastPlain > 60_000) { lastPlain = Date.now(); console.log(`  ${barLine()}`); }
  };
  const log = (msg: string) => { if (tty) process.stdout.write("\r\x1b[K"); console.log(msg); if (tty) drawBar(); };
  const timer = setInterval(drawBar, 1000);
  for (let r = 0; r < R; r++) {
    for (const d of dirs) {
      const s = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
      s.epsStart = Math.min(1, schedule(r) * s.jitter); s.epsEnd = Math.min(1, schedule(r + 1) * s.jitter);
      fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(s));
    }
    await Promise.all(dirs.map(d => new Promise<void>((resolve, reject) => {
      const p = spawn("npx", ["tsx", "src/rl/branches.ts", "--worker", d, room, "--episodes", String(E), "--ticks", String(T)],
                      { stdio: ["ignore", "pipe", "pipe"], env: process.env });
      let err = "", buf = "";
      p.stdout.on("data", c => {
        buf += c;
        const lines = buf.split("\n"); buf = lines.pop()!;
        for (const l of lines) if (l.startsWith("@@P ")) live.set(d, Number(l.slice(4)));
      });
      p.stderr.on("data", c => { err += c; });
      p.on("exit", code => code === 0 ? resolve() : reject(new Error(`branch ${path.basename(d)} failed: ${err.slice(-500)}`)));
    })));
    roundsDone++; live.clear();
    const res = dirs.map(d => ({ d, ...JSON.parse(fs.readFileSync(path.join(d, "result.json"), "utf8")),
                                 ...JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")) }))
                    .sort((a, b) => b.score - a.score);
    const top = res[0];
    let note = "";
    if (top.score > best) {
      best = top.score;
      for (const f of [...TABLES, "build_order.json", "defense.json", "bodies.json"]) {
        fs.mkdirSync(POL, { recursive: true });
        if (fs.existsSync(path.join(top.d, f))) fs.copyFileSync(path.join(top.d, f), path.join(POL, f));
      }
      note = `  << new best (${path.basename(top.d)}) saved to ${POL}/`;
      const dj = path.join(top.d, "defense.json");
      if (fs.existsSync(dj)) note += `\n    defense: ${describePlan(planFromJSON(JSON.parse(fs.readFileSync(dj, "utf8")).plan))}`;
    }
    const mins = ((Date.now() - t0) / 60000).toFixed(1);
    log(`round ${r + 1}/${R} (${mins} min): ` + res.map(x => `${path.basename(x.d)} ${Math.round(x.score)}`).join("  ") +
                `  | best ${Math.round(best)}${note}`);
    // exploit + explore: the weakest 40% become copies of the strongest, nudged
    const k = Math.max(1, Math.floor(N * 0.4));
    if (r < R - 1) for (let i = 0; i < k; i++) {
      const loser = res[res.length - 1 - i], winner = res[i];
      for (const f of [...TABLES, "build_order.json", "build_pool.json", "defense.json", "defense_pool.json", "bodies.json"]) {
        if (fs.existsSync(path.join(winner.d, f))) fs.copyFileSync(path.join(winner.d, f), path.join(loser.d, f));
      }
      const alpha = Math.min(0.5, Math.max(0.05, winner.alpha * (Math.random() < 0.5 ? 0.8 : 1.25)));
      const jitter = Math.min(2, winner.jitter * 1.2 + 0.05);
      fs.writeFileSync(path.join(loser.d, "state.json"), JSON.stringify({
        alpha: +alpha.toFixed(3), jitter, lineage: `${winner.lineage}>${path.basename(loser.d)}` }));
      log(`    ${path.basename(loser.d)} <- copy of ${path.basename(winner.d)} (alpha ${alpha.toFixed(2)})`);
    }
  }
  clearInterval(timer);
  if (tty) process.stdout.write("\r\x1b[K");
  const last = dirs.map(d => ({ d, ...JSON.parse(fs.readFileSync(path.join(d, "result.json"), "utf8")) }))
                   .sort((a, b) => b.score - a.score)[0];
  fs.mkdirSync(`${POL}/final`, { recursive: true });
  for (const f of TABLES) if (fs.existsSync(path.join(last.d, f))) fs.copyFileSync(path.join(last.d, f), path.join(`${POL}/final`, f));
  console.log(`\ndone in ${((Date.now() - t0) / 60000).toFixed(1)} min: best ${Math.round(best)} is in ${POL}/` +
              (GEN ? " (generalist: the bot can't run it yet -- view with src/server.ts --generalist --policy=" + POL + ")"
                   : " (deploy with python3 scripts/deploy_bot.py test)") +
              `; the strongest branch's latest tables are in ${POL}/final/`);
}
