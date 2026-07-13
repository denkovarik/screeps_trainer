// Play the full trained colony greedily (governor + both creep classes) on
// the bare captured room and report what it actually built and earned.
//
//   npx tsx src/rl/eval_colony.ts [rooms/X.json] [ticks]
import fs from "node:fs";
import path from "node:path";
import { bestValid, HarvesterEnv, vocabFor } from "./env.js";
import { BodyEvolver } from "./evolve.js";
import { scriptedBuilderAction, scriptedGovernor } from "./governor.js";
import { QLearner } from "./qlearn.js";

const roomArg = process.argv[2] ?? "rooms/W3N4.json";
const ticks = parseInt(process.argv[3] ?? "3200", 10);

const load = (f: string) => QLearner.fromJSON(JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), f), "utf8")));
const harv = load("policies/harvester_q.json");
const upg = load("policies/upgrader_q.json");
const trn = load("policies/transporter_q.json");

const bodiesFile = path.resolve(process.cwd(), "policies/bodies.json");
const evolver = fs.existsSync(bodiesFile)
  ? new BodyEvolver(JSON.parse(fs.readFileSync(bodiesFile, "utf8")))
  : undefined;

const env = new HarvesterEnv(path.resolve(process.cwd(), roomArg), ticks);
env.reset({ spawnStartsFull: true, creeps: 1 });
const filling = new Map<string, boolean>();

for (let i = 0; i < ticks; i++) {
  if (env.world.tick % 25 === 0) {
    const order = scriptedGovernor(env, evolver, true);
    if (order) env.trySpawnWithFallback(order.body ?? order.buildIdx, order.role);
  }
  const acts = new Map<string, number>();
  for (const c of env.world.creeps) {
    if (c.role === "builder") {
      acts.set(c.id, scriptedBuilderAction(env, c, harv, filling));
      continue;
    }
    const agent = c.role === "harvester" ? harv
      : c.role === "transporter" ? trn
      : upg;
    acts.set(c.id, bestValid(agent, env.stateOf(c), c, vocabFor(c.role)));
  }
  if (env.stepAll(acts).done) break;
}

const w = env.world;
const counts: Record<string, number> = {};
for (const s of w.room.structures) counts[s.type] = (counts[s.type] ?? 0) + 1;
const h = w.creeps.filter(c => c.role === "harvester").length;
const u = w.creeps.filter(c => c.role === "upgrader").length;
const b = w.creeps.filter(c => c.role === "builder").length;
const t = w.creeps.filter(c => c.role === "transporter").length;
console.log(`after ${w.tick} ticks on ${roomArg}:`);
console.log(`  creeps: H ${h} U ${u} B ${b} T ${t}`);
console.log(`  structures: ${JSON.stringify(counts)}`);
console.log(`  active sites: ${w.constructionSites.length > 0
  ? w.constructionSites.map(st => `${st.type} ${st.progress}/${st.cost}`).join(", ")
  : "none"}`);
console.log(`  delivered ${w.energyDelivered}, upgraded ${w.energyUpgraded}, ` +
            `RCL ${w.controllerLevel} (+${w.controllerProgress} progress)`);
