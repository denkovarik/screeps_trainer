// COLONY-SCORE SEARCH (Dennis, 2026-12-11): train the role tables by searching directly on the colony's score.
// Per-creep Q-learning kept making the tables WORSE: what matters (a starving spawn, a dead colony at the next raid)
// shows up thousands of ticks later and hits every creep, so no single creep's update sees it, and one bad stretch at
// learning rate 0.2 overwrote good values. Here a change is kept only if THE WHOLE COLONY scores better over whole
// games, raids included.
//
//   npx tsx src/rl/search.ts [room] [--ticks 30000] [--workers 30] [--cands 7] [--laps 4] [--confirm 8]
//                            [--gens 1000] [--minutes 0] [--from policies] [--out policies]
//
// A POLICY is the four role tables, read greedily (as the bot plays them). A CHANGE forces one choice in one
// situation ("transporter, full, spawn low -> fill"): that action's value is raised just above the row's best.
// Situations are drawn by how often they come up in play (sqrt of visits), so the search works where it matters.
// Builders can only change their fill choice (the rest is scripted); "flee" only where an invader is in range.
//
// Each generation plays the current tables and --cands candidates (1-2 changes each) on the SAME --laps seeds:
// Math.random is seeded per lap, so both sides see the same raids and the same tie-breaks, and the paired difference
// cancels most of the lap-to-lap noise. The best candidate, if it won clearly, must win again on --confirm FRESH
// seeds before it is kept (no lucky laps). Kept tables go to --out at once (tables only; bodies, build order and
// defense plan are left alone); every kept change is logged as a readable line.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { TrainingRun, GreedyLap } from "./trainer.js";
import { loadSaved, parseRunArgs } from "./session.js";
import { SAFE_STATES, stateNames, vocabFor } from "./env.js";
import { QLearner } from "./qlearn.js";

const ROLES = ["harvester", "upgrader", "builder", "transporter"] as const;
type Role = typeof ROLES[number];
type Tables = Record<Role, number[]>;
type Job = { id: number; tables: Tables; seed: number; visits: boolean };
type Result = { id: number; score: number; visits?: Record<Role, number[]>; secs: number };

const { room, ticks: T, rest: args } = parseRunArgs(process.argv.slice(2));
const flag = (name: string, dflt: number) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : dflt; };
const sflag = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };

function mulberry32(a: number): () => number {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

if (args[0] === "--worker") await worker();
else await coordinator();

// ---------------------------------------------------------------- worker: plays laps on request (child process)
async function worker(): Promise<void> {
  const from = sflag("--from", "policies");
  const base = loadSaved(path.resolve(process.cwd(), from), false);
  const realRandom = Math.random;
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const job = JSON.parse(line) as Job;
    const t0 = performance.now();
    const policies = { ...base.policies };
    for (const role of ROLES) {
      const q = base.policies[role]!;
      const l = new QLearner(q.numStates, q.numActions, q.alpha, q.gamma);
      l.q = Float64Array.from(job.tables[role]);
      policies[role] = l;
    }
    Math.random = mulberry32(job.seed);
    let score = 0;
    let visits: Record<Role, number[]> | undefined;
    try {
      const run = TrainingRun.forReplay(path.resolve(process.cwd(), room), T, { ...base, policies });
      const lap = new GreedyLap(run);
      if (job.visits) visits = Object.fromEntries(ROLES.map(r => [r, new Array(policies[r]!.numStates).fill(0)])) as Record<Role, number[]>;
      while (!lap.step()) {
        if (visits && lap.ticks % 5 === 0) {
          for (const c of run.env.world.creeps) {
            const v = visits[c.role as Role];
            if (v) v[run.env.stateOf(c)]++;
          }
        }
      }
      score = lap.total;
    } finally {
      Math.random = realRandom;
    }
    process.stdout.write("@@" + JSON.stringify({ id: job.id, score, visits, secs: (performance.now() - t0) / 1000 }) + "\n");
  }
}

// ---------------------------------------------------------------- coordinator
async function coordinator(): Promise<void> {
  const nWorkers = flag("--workers", 30), nCands = flag("--cands", 7), laps = flag("--laps", 4);
  const confirmLaps = flag("--confirm", 8), gens = flag("--gens", 1000), minutes = flag("--minutes", 0);
  const from = sflag("--from", "policies"), out = sflag("--out", "policies");
  const fromDir = path.resolve(process.cwd(), from), outDir = path.resolve(process.cwd(), out);
  const saved = loadSaved(fromDir, false);
  const files: Record<Role, string> = { harvester: "harvester_q.json", upgrader: "upgrader_q.json", builder: "builder_q.json", transporter: "transporter_q.json" };
  const shapes = Object.fromEntries(ROLES.map(r => [r, saved.policies[r]!])) as Record<Role, QLearner>;
  let inc: Tables = Object.fromEntries(ROLES.map(r => [r, Array.from(saved.policies[r]!.q)])) as Tables;
  const names = stateNames();
  const t0 = Date.now();
  console.log(`colony-score search: ${room}, ${T} ticks/lap, ${nWorkers} workers, ${nCands} candidates x ${laps} paired laps, ` +
              `confirm on ${confirmLaps} fresh seeds; from ${from}/, kept tables -> ${out}/`);

  // worker pool
  const pending = new Map<number, (r: Result) => void>();
  const idle: ChildProcess[] = [];
  const queue: Job[] = [];
  const workers: ChildProcess[] = [];
  const pump = () => { while (idle.length && queue.length) idle.pop()!.stdin!.write(JSON.stringify(queue.shift()) + "\n"); };
  for (let i = 0; i < nWorkers; i++) {
    const p = spawn("npx", ["tsx", "src/rl/search.ts", "--worker", room, "--ticks", String(T), "--from", from],
                    { stdio: ["pipe", "pipe", "inherit"], env: process.env });
    workers.push(p);
    const rl = readline.createInterface({ input: p.stdout! });
    rl.on("line", line => {
      if (!line.startsWith("@@")) return;
      const r = JSON.parse(line.slice(2)) as Result;
      const done = pending.get(r.id);
      pending.delete(r.id);
      idle.push(p);
      pump();
      done?.(r);
    });
    p.on("exit", code => { if (code) console.error(`worker exited with ${code}`); });
    idle.push(p);
  }
  let nextId = 1, nextSeed = 1000 + Math.floor(Math.random() * 1e6);
  const play = (tables: Tables, seed: number, visits = false) => new Promise<Result>(res => {
    const id = nextId++;
    pending.set(id, res);
    queue.push({ id, tables, seed, visits });
    pump();
  });
  const seedsFresh = (n: number) => Array.from({ length: n }, () => nextSeed++);
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const sd = (a: number[]) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
  const greedy = (t: Tables, role: Role, s: number) => {
    const A = shapes[role].numActions; let b = 0;
    for (let a = 1; a < A; a++) if (t[role][s * A + a] > t[role][s * A + b]) b = a;
    return b;
  };
  const allowed = (role: Role, s: number): number[] => {
    const vocab = vocabFor(role);
    return vocab.map((a, i) => i).filter(i =>
      (role !== "builder" || i <= 1) && (vocab[i] !== "flee" || s >= SAFE_STATES));
  };
  type Change = { role: Role; s: number; from: number; to: number };
  const describe = (c: Change) => `${c.role} in ${names[c.s]}: ${vocabFor(c.role)[c.from]} -> ${vocabFor(c.role)[c.to]}`;
  const apply = (t: Tables, c: Change): Tables => {
    const n = { ...t, [c.role]: t[c.role].slice() } as Tables;
    const A = shapes[c.role].numActions, row = n[c.role].slice(c.s * A, (c.s + 1) * A);
    n[c.role][c.s * A + c.to] = Math.max(...row) + 1;
    return n;
  };
  const save = (t: Tables) => {
    fs.mkdirSync(outDir, { recursive: true });
    for (const r of ROLES) {
      const q = shapes[r];
      fs.writeFileSync(path.join(outDir, files[r]),
        JSON.stringify({ numStates: q.numStates, numActions: q.numActions, alpha: q.alpha, gamma: q.gamma, q: t[r] }));
    }
  };

  let visits: Record<Role, number[]> | null = null;
  let kept = 0, tried = 0;
  for (let g = 1; g <= gens; g++) {
    if (minutes > 0 && Date.now() - t0 > minutes * 60000) break;
    const seeds = seedsFresh(laps);
    // candidates: 1-2 changes each, situations drawn by sqrt(visits) (uniform until the first lap reports)
    const cands: { tables: Tables; changes: Change[] }[] = [];
    const pickers = ROLES.flatMap(role => {
      const v = visits?.[role];
      return Array.from({ length: shapes[role].numStates }, (_, s) => ({ role, s, w: v ? Math.sqrt(v[s]) : 1 }))
        .filter(x => x.w > 0 && allowed(x.role, x.s).length > 1);
    });
    const totalW = pickers.reduce((a, x) => a + x.w, 0);
    for (let c = 0; c < nCands; c++) {
      let t = inc; const changes: Change[] = [];
      const k = Math.random() < 0.6 ? 1 : 2;
      for (let j = 0; j < k; j++) {
        let r = Math.random() * totalW, p = pickers[0];
        for (const x of pickers) { r -= x.w; if (r <= 0) { p = x; break; } }
        const cur = greedy(t, p.role, p.s);
        const opts = allowed(p.role, p.s).filter(a => a !== cur);
        if (!opts.length) continue;
        const ch: Change = { role: p.role, s: p.s, from: cur, to: opts[Math.floor(Math.random() * opts.length)] };
        t = apply(t, ch); changes.push(ch);
      }
      if (changes.length) cands.push({ tables: t, changes });
    }
    tried += cands.length;
    const [incRes, ...candRes] = await Promise.all([
      Promise.all(seeds.map((s, i) => play(inc, s, i === 0))),
      ...cands.map(c => Promise.all(seeds.map(s => play(c.tables, s)))),
    ]);
    if (incRes[0].visits) visits = incRes[0].visits;
    const incScores = incRes.map(r => r.score);
    let best = -1, bestDiff = -Infinity, bestT = 0;
    candRes.forEach((rs, i) => {
      const d = rs.map((r, k) => r.score - incScores[k]);
      const m = mean(d), se = sd(d) / Math.sqrt(d.length) || 1;
      if (m > bestDiff) { bestDiff = m; best = i; bestT = m / se; }
    });
    const mins = ((Date.now() - t0) / 60000).toFixed(1);
    let line = `gen ${g}  (${mins} min)  current ${Math.round(mean(incScores))}  best candidate ${bestDiff >= 0 ? "+" : ""}${Math.round(bestDiff)}`;
    if (best >= 0 && bestDiff > 0 && bestT > 1) {
      // must win again on fresh seeds
      const cs = seedsFresh(confirmLaps);
      const [a, b] = await Promise.all([Promise.all(cs.map(s => play(inc, s))), Promise.all(cs.map(s => play(cands[best].tables, s)))]);
      const d = b.map((r, k) => r.score - a[k].score), m = mean(d), se = sd(d) / Math.sqrt(d.length) || 1;
      if (m > 0 && m / se > 1) {
        inc = cands[best].tables; kept++;
        save(inc);
        line += `  -> confirmed +${Math.round(m)} (t ${(m / se).toFixed(1)}), KEPT #${kept}: ${cands[best].changes.map(describe).join("; ")}` +
                `  [now ~${Math.round(mean(b.map(r => r.score)))}]`;
      } else {
        line += `  -> not confirmed (${m >= 0 ? "+" : ""}${Math.round(m)} on fresh seeds)`;
      }
    }
    console.log(line);
  }
  console.log(`\ndone: ${kept} changes kept out of ${tried} tried; tables in ${out}/`);
  for (const w of workers) w.kill();
  process.exit(0);
}
