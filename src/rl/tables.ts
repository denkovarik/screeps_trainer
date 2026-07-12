// Write the bot's Q-table modules (bot/q.*.js) from the saved policies.
// Used by the codegen CLI and by training CHECKPOINTS (tables refresh every
// few episodes mid-run, so the live bot never waits for a full training run
// to finish before getting smarter).
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";

const POLICIES: [string, string][] = [
  ["policies/harvester_q.json", "bot/q.harvester.js"],
  ["policies/upgrader_q.json", "bot/q.upgrader.js"],
  ["policies/transporter_q.json", "bot/q.transporter.js"],
];

export function writeTables(quiet = false): void {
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
