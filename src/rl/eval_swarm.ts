// Measure the spawner's objective directly: run FIXED swarm sizes (no
// spawner) with the greedy harvester and report gross reward, upkeep, and
// net per size. Ground truth for "what swarm size should the spawner pick"
// under the current prices — settles tuning arguments with data.
//
//   npx tsx src/rl/eval_swarm.ts [rooms/X.json]
import fs from "node:fs";
import path from "node:path";
import { HarvesterEnv } from "./env.js";
import { QLearner } from "./qlearn.js";

const roomArg = process.argv[2] ?? "rooms/W3N4.json";
const roomPath = path.resolve(process.cwd(), roomArg);
const TICKS = 1400; // under the 1500 TTL so fixed populations stay fixed

const harv = QLearner.fromJSON(JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), "policies/harvester_q.json"), "utf8")));

console.log(`fixed-swarm objective sweep on ${roomArg} (${TICKS} ticks, greedy harvester)\n`);
console.log("creeps  delivered  upgraded   gross    upkeep      NET   net/creep");

for (const n of [1, 2, 3, 4, 6, 8, 10, 12, 16]) {
  const env = new HarvesterEnv(roomPath, TICKS);
  env.reset({ spawnStartsFull: true, creeps: n, extensions: 4, container: true, storage: true });
  let net = 0;
  let gross = 0;
  for (let i = 0; i < TICKS; i++) {
    const actions = new Map<string, number>();
    for (const c of env.world.creeps) actions.set(c.id, harv.best(env.stateOf(c)));
    const r = env.stepAll(actions);
    net += r.globalReward;
    for (const v of r.rewards.values()) gross += v + 0.01; // strip tick penalty
    if (r.done) break;
  }
  const w = env.world;
  console.log(
    `${String(n).padStart(6)}  ${String(w.energyDelivered).padStart(9)}  ` +
    `${String(w.energyUpgraded).padStart(8)}  ${gross.toFixed(0).padStart(6)}  ` +
    `${(gross - net).toFixed(0).padStart(8)}  ${net.toFixed(0).padStart(7)}  ` +
    `${(net / n).toFixed(1).padStart(9)}`
  );
}
