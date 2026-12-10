// NICHE DISCOVERY, phase 2 (Dennis, 2026-12-09: "an unsupervised learning algorithm to identify these niches ... it
// will start off as the same niche ... eventually learn there is more than one"). Plays a saved policy for a few
// greedy laps (the trainer's own GreedyLap), records every creep's life as a BEHAVIOR FINGERPRINT (env.ts
// LifeRecord: share of its ticks on each macro, how often it moved, how full it ran), and clusters the
// fingerprints with k-means for k = 1..K. The number of niches is chosen by BIC: a split is kept only when it
// explains the lives better than its extra parameters cost, so k = 1 ("one niche") is the answer until the data
// clearly says otherwise. Nobody names the niches; the report describes each by what its members did and which
// bodies they had.
//
//   npx tsx src/rl/niches.ts [ROOM.json] [--policy=DIR] [--laps N] [--kmax K] [--generalist] [--ticks N] [--invader-*]
//
// Writes runs/niches/lives.json (every life) and runs/niches/report.json (the clusters).
import fs from "node:fs";
import path from "node:path";
import { BODY_PROFILE_NAMES, bodyProfile, GENERALIST, type LifeRecord } from "./env.js";
import { applySaved, loadSaved, parseRunArgs } from "./session.js";
import { GreedyLap, TrainingRun } from "./trainer.js";

const { room, ticks, rest } = parseRunArgs(process.argv.slice(2));
const opt = (name: string, dflt: string) => {
  const i = rest.findIndex(a => a === name || a.startsWith(name + "="));
  if (i < 0) return dflt;
  return rest[i].includes("=") ? rest[i].split("=")[1] : rest[i + 1];
};
const policyDir = opt("--policy", GENERALIST ? "policies/generalist" : "policies");
const laps = Number(opt("--laps", "4"));
const kmax = Number(opt("--kmax", "8"));
const MIN_LIFE = 150;   // shorter lives (born just before the lap ended) say little about a niche

// ---------------------------------------------------------------- collect lives
process.env.PLACE_READONLY = "1";
const saved = loadSaved(path.resolve(policyDir));
const run: any = new TrainingRun(path.resolve(room), 1, ticks, saved.policies, 0, false, false);
applySaved(run, saved);
run.env.recordLives = true;
for (let i = 0; i < laps; i++) {
  const lap = new GreedyLap(run, { ticks });
  while (!lap.step()) { /* play */ }
  run.env.flushLives();
  console.log(`lap ${i + 1}/${laps}: score ${Math.round(lap.total)}, lives so far ${run.env.lives.length}`);
}
const lives: LifeRecord[] = run.env.lives.filter((l: LifeRecord) => l.ticks >= MIN_LIFE);
if (lives.length < 4) { console.log(`only ${lives.length} lives of ${MIN_LIFE}+ ticks: play more laps`); process.exit(0); }

// ---------------------------------------------------------------- fingerprints
// what a creep DID, by macro (refuel/withdraw both mean "get energy from wherever is closest"), plus movement and fill
const ACTS = ["harvest", "refuel", "loadup", "fill", "deliver", "balance", "build", "upgrade"];
const actKey = (a: string) => (a === "withdraw" ? "refuel" : a);
const FEATS = [...ACTS.map(a => `${a}%`), "moving%", "fill%"];
const raw = lives.map(l => {
  const share = ACTS.map(() => 0);
  for (const [a, n] of Object.entries(l.acts)) {
    const i = ACTS.indexOf(actKey(a));
    if (i >= 0) share[i] += n / l.ticks;
  }
  return [...share, l.moved / l.ticks, l.fillSum / l.ticks];
});
// standardize each feature (a feature nobody varies on gets scale 1, so it can't dominate or divide by zero)
const D = FEATS.length, n = raw.length;
const mean = FEATS.map((_, j) => raw.reduce((s, r) => s + r[j], 0) / n);
const sd = FEATS.map((_, j) => Math.sqrt(raw.reduce((s, r) => s + (r[j] - mean[j]) ** 2, 0) / n) || 1);
const X = raw.map(r => r.map((v, j) => (v - mean[j]) / sd[j]));

// ---------------------------------------------------------------- k-means (k-means++ seeding, best of several restarts)
const dist2 = (a: number[], b: number[]) => a.reduce((s, v, j) => s + (v - b[j]) ** 2, 0);
function kmeans(k: number, restarts = 12): { assign: number[]; centers: number[][]; sse: number } {
  let best = { assign: [] as number[], centers: [] as number[][], sse: Infinity };
  for (let r = 0; r < restarts; r++) {
    const centers = [X[Math.floor(Math.random() * n)].slice()];
    while (centers.length < k) {
      const d = X.map(x => Math.min(...centers.map(c => dist2(x, c))));
      const tot = d.reduce((a, b) => a + b, 0);
      let pick = Math.random() * tot, i = 0;
      while (i < n - 1 && (pick -= d[i]) > 0) i++;
      centers.push(X[i].slice());
    }
    let assign = X.map(() => 0);
    for (let it = 0; it < 100; it++) {
      const next = X.map(x => { let b = 0; for (let c = 1; c < k; c++) if (dist2(x, centers[c]) < dist2(x, centers[b])) b = c; return b; });
      const changed = next.some((v, i) => v !== assign[i]);
      assign = next;
      for (let c = 0; c < k; c++) {
        const members = X.filter((_, i) => assign[i] === c);
        if (members.length) centers[c] = centers[c].map((_, j) => members.reduce((s, m) => s + m[j], 0) / members.length);
      }
      if (!changed && it > 0) break;
    }
    const sse = X.reduce((s, x, i) => s + dist2(x, centers[assign[i]]), 0);
    if (sse < best.sse) best = { assign, centers, sse };
  }
  return best;
}
// BIC of a Gaussian mixture with a DIAGONAL covariance per niche, fitted to the hard assignment. Each feature's
// variance inside a niche is floored at VAR_FLOOR (standardized units): without it, a niche where everybody scores
// exactly 0 on a feature (transporters never harvest) has variance 0, an infinite likelihood, and every split
// "wins". Parameters: per niche D means + D variances, plus k-1 weights. Lower is better. A niche smaller than
// MIN_SHARE of the lives doesn't count as a niche: that k is skipped.
const VAR_FLOOR = 0.05, MIN_SHARE = 0.03;
function bic(k: number, assign: number[]): number {
  let ll = 0;
  for (let c = 0; c < k; c++) {
    const m = X.filter((_, i) => assign[i] === c);
    if (!m.length) continue;
    ll += m.length * Math.log(m.length / n);
    for (let j = 0; j < D; j++) {
      const mu = m.reduce((s, x) => s + x[j], 0) / m.length;
      const v = Math.max(VAR_FLOOR, m.reduce((s, x) => s + (x[j] - mu) ** 2, 0) / m.length);
      ll += -0.5 * m.length * (Math.log(2 * Math.PI * v) + 1);
    }
  }
  return -2 * ll + (k * 2 * D + (k - 1)) * Math.log(n);
}

const fits = [];
for (let k = 1; k <= Math.min(kmax, n - 1); k++) {
  const f = kmeans(k);
  const smallest = Math.min(...Array.from({ length: k }, (_, c) => f.assign.filter(a => a === c).length));
  fits.push({ k, ...f, bic: bic(k, f.assign), tooSmall: smallest < MIN_SHARE * n });
}
const chosen = fits.filter(f => !f.tooSmall).reduce((a, b) => (b.bic < a.bic ? b : a));

// ---------------------------------------------------------------- describe the niches
const pct = (v: number) => `${Math.round(v * 100)}%`;
console.log(`\n${lives.length} lives of ${MIN_LIFE}+ ticks from ${policyDir} (${GENERALIST ? "generalist" : "per-role"} play), ` +
            `${laps} lap(s) of ${ticks} ticks`);
console.log("BIC by number of niches (lower is better): " + fits.map(f => `k=${f.k} ${Math.round(f.bic)}${f.tooSmall ? "(a niche <3%)" : ""}`).join("  "));
console.log(`=> ${chosen.k} niche${chosen.k > 1 ? "s" : ""}\n`);
const report = [];
for (let c = 0; c < chosen.k; c++) {
  const idx = lives.map((_, i) => i).filter(i => chosen.assign[i] === c);
  if (!idx.length) continue;
  const avg = (f: (i: number) => number) => idx.reduce((s, i) => s + f(i), 0) / idx.length;
  const feat = FEATS.map((_, j) => avg(i => raw[i][j]));
  const body = { work: avg(i => lives[i].body.work), carry: avg(i => lives[i].body.carry), move: avg(i => lives[i].body.move) };
  const roles: Record<string, number> = {}, profiles: Record<string, number> = {};
  for (const i of idx) {
    roles[lives[i].role] = (roles[lives[i].role] ?? 0) + 1;
    const p = BODY_PROFILE_NAMES[bodyProfile(lives[i].body)];
    profiles[p] = (profiles[p] ?? 0) + 1;
  }
  const perTick = (f: (l: LifeRecord) => number) => avg(i => f(lives[i]) / lives[i].ticks);
  const out = {
    niche: c + 1, lives: idx.length,
    did: Object.fromEntries(FEATS.map((f, j) => [f, +feat[j].toFixed(3)])),
    body: { work: +body.work.toFixed(1), carry: +body.carry.toFixed(1), move: +body.move.toFixed(1) },
    bodyProfiles: profiles, spawnedAs: roles,
    perTick: { mined: +perTick(l => l.mined).toFixed(2), upgraded: +perTick(l => l.upgraded).toFixed(2),
               built: +perTick(l => l.built).toFixed(2),
               delivered: +perTick(l => Object.entries(l.delivered).filter(([k]) => k !== "construction").reduce((s, [, v]) => s + v, 0)).toFixed(2) },
  };
  report.push(out);
  const top = FEATS.slice(0, ACTS.length).map((f, j) => [f, feat[j]] as [string, number])
    .filter(([, v]) => v >= 0.05).sort((a, b) => b[1] - a[1]).map(([f, v]) => `${f.replace("%", "")} ${pct(v)}`).join(", ");
  console.log(`niche ${c + 1}: ${idx.length} lives | did: ${top || "(mostly idle)"} | moving ${pct(feat[ACTS.length])}, ` +
              `fill ${pct(feat[ACTS.length + 1])}`);
  console.log(`   body ~W${out.body.work} C${out.body.carry} M${out.body.move} ` +
              `(${Object.entries(profiles).map(([p, k]) => `${p} ${k}`).join(", ")}) | spawned as ` +
              `${Object.entries(roles).map(([r, k]) => `${r} ${k}`).join(", ")}`);
  console.log(`   per tick alive: mined ${out.perTick.mined}, delivered ${out.perTick.delivered}, ` +
              `upgraded ${out.perTick.upgraded}, built ${out.perTick.built}`);
}
fs.mkdirSync("runs/niches", { recursive: true });
fs.writeFileSync("runs/niches/lives.json", JSON.stringify(lives));
fs.writeFileSync("runs/niches/report.json", JSON.stringify({ policyDir, generalist: GENERALIST, laps, ticks,
  bic: fits.map(f => ({ k: f.k, bic: f.bic })), niches: report }, null, 1));
console.log(`\nwrote runs/niches/lives.json and runs/niches/report.json`);
