// Write the bot's Q-table modules (bot/q.*.js) from the saved policies.
// Used by the codegen CLI and by training CHECKPOINTS (tables refresh every
// few episodes mid-run, so the live bot never waits for a full training run
// to finish before getting smarter).
import { DEFAULT_PLAN, describePlan, planFromJSON, planToJSON } from "./defense.js";
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";

const POLICIES: [string, string][] = [
  ["policies/harvester_q.json", "bot/q.harvester.js"],
  ["policies/upgrader_q.json", "bot/q.upgrader.js"],
  ["policies/transporter_q.json", "bot/q.transporter.js"],
];

// The WHOLE gene pool -> a bot module (Dennis, 2026-07-12): the server
// governor SAMPLES a body per spawn — fitter genomes proportionally more
// likely, tilted toward cheap builds when the room is poor and toward the
// expensive high-output ones when it's flush.
function writeBodies(quiet: boolean): void {
  const src = path.resolve(process.cwd(), "policies/bodies.json");
  if (!fs.existsSync(src)) return;
  const pools: Record<string, { genome: { work: number; carry: number; move: number }; fitness: number }[]> =
    JSON.parse(fs.readFileSync(src, "utf8"));
  const out: Record<string, { genome: { work: number; carry: number; move: number }; fitness: number }[]> = {};
  for (const [role, pool] of Object.entries(pools)) {
    out[role] = pool.map(e => ({ genome: e.genome, fitness: Math.round(e.fitness * 1000) / 1000 }));
  }
  const code =
    `// AUTO-GENERATED from policies/bodies.json — do not hand-edit.\n` +
    `// The evolved gene pool per role (fittest first); the governor samples\n` +
    `// one genome per spawn, weighted by fitness and the room's wealth.\n` +
    `module.exports = ${JSON.stringify(out)};\n`;
  const outPath = path.resolve(process.cwd(), "bot/bodies.js");
  fs.writeFileSync(outPath, code);
  if (!quiet) {
    const sizes = Object.entries(out).map(([r, p]) => `${r}:${p.length}`).join(" ");
    console.log(`bodies written: bot/bodies.js (pools ${sizes})`);
  }
}

export function writeTables(quiet = false): void {
  writeBodies(quiet);
  writeBuildOrder(quiet);
  writeDefense(quiet);
  for (const [policyFile, moduleFile] of POLICIES) {
    const src = path.resolve(process.cwd(), policyFile);
    if (!fs.existsSync(src)) continue;
    const q = QLearner.fromJSON(JSON.parse(fs.readFileSync(src, "utf8")));
    const values = Array.from(q.q, v => Math.round(v * 1000) / 1000);
    const code =
      `// AUTO-GENERATED from ${policyFile} — do not hand-edit.\n` +
      `// ${q.numStates} states x ${q.numActions} actions, row-major.\n` +
      `module.exports = ${JSON.stringify(values)};\n`;
    const out = path.resolve(process.cwd(), moduleFile);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, code);
    if (!quiet) console.log(`table written: ${moduleFile} (${values.length} values)`);
  }
}

// The learned build order (policies/build_order.json, saved by the trainer) -> bot/buildorder.js: a list of
// {type, x, y}; builders take the first open site in it, anything else nearest-first. No file = nearest-first.
function writeBuildOrder(quiet = false): void {
  const src = path.resolve(process.cwd(), "policies/build_order.json");
  const out = path.resolve(process.cwd(), "bot/buildorder.js");
  const order = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")).order ?? [] : [];
  fs.writeFileSync(out, `// AUTO-GENERATED from policies/build_order.json — do not hand-edit.\n` +
    `// The learned build order: builders take the first open site in this list, others nearest-first.\n` +
    `module.exports = ${JSON.stringify(order)};\n`);
  if (!quiet) console.log(`build order written: bot/buildorder.js (${order.map((o: any) => `${o.type}@${o.x},${o.y}`).join(" > ") || "nearest-first"})`);
  // the --build-priority the build order was trained with -> bot/buildpriority.js (site types built first)
  const priority = fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")).priority ?? [] : [];
  fs.writeFileSync(path.resolve(process.cwd(), "bot/buildpriority.js"),
    `// AUTO-GENERATED from policies/build_order.json — do not hand-edit.\n` +
    `// Build priority (--build-priority): builders finish sites of these types first, in this order, then follow\n` +
    `// the build order. Same rule as the trainer (src/sim/macros.ts "build").\n` +
    `module.exports = ${JSON.stringify(priority)};\n`);
  if (!quiet) console.log(`build priority written: bot/buildpriority.js (${priority.join(" > ") || "none"})`);
}

// The learned defense plan (policies/defense.json, saved by the trainer) -> bot/defense.js: who raises ramparts/
// walls and how high (rl/defense.ts). towerRaise null = no cap. No file = the default plan, the sim's old behavior.
function writeDefense(quiet = false): void {
  const src = path.resolve(process.cwd(), "policies/defense.json");
  const out = path.resolve(process.cwd(), "bot/defense.js");
  const plan = planFromJSON(fs.existsSync(src) ? JSON.parse(fs.readFileSync(src, "utf8")).plan : planToJSON(DEFAULT_PLAN));
  fs.writeFileSync(out, `// AUTO-GENERATED from policies/defense.json — do not hand-edit.\n` +
    `// The learned defense plan: builderRaise = hits builders raise ramparts/walls to (0 = never), builderFirst =\n` +
    `// before building sites, towerRaise = hits the tower raises them to (at least 10k, null = no cap).\n` +
    `module.exports = ${JSON.stringify(planToJSON(plan))};\n`);
  if (!quiet) console.log(`defense plan written: bot/defense.js (${describePlan(plan)})`);
}
