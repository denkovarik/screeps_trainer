// The ENDURANCE run (Dennis, 2026-07-12): can the deployed colony survive
// and keep upgrading for tens of thousands of ticks WITHOUT the trainer?
// Greedy playback of the shipped policies + evolved bodies + scripted
// governor over a long horizon, with periodic health rows and collapse
// detection. This is the metric the whole system tunes against: controller
// progress per tick, sustained, unattended.
//
//   npx tsx src/rl/endurance.ts [rooms/X.json] [ticks] [--report N]
import fs from "node:fs";
import path from "node:path";
import { bestValid, HarvesterEnv, vocabFor } from "./env.js";
import { BodyEvolver } from "./evolve.js";
import { balanceError } from "../sim/macros.js";
import { debugWorkforce, scriptedBuilderAction, scriptedGovernor } from "./governor.js";
import { QLearner } from "./qlearn.js";

const roomArg = process.argv[2] ?? "rooms/W3N4.live.json";
const ticks = parseInt(process.argv[3] ?? "50000", 10);
const repFlag = process.argv.indexOf("--report");
const report = repFlag !== -1 ? parseInt(process.argv[repFlag + 1], 10) : 5000;

const load = (f: string) => QLearner.fromJSON(JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), f), "utf8")));
const harv = load("policies/harvester_q.json");
const upg = load("policies/upgrader_q.json");
const trn = load("policies/transporter_q.json");

const bodiesFile = path.resolve(process.cwd(), "policies/bodies.json");
const evolver = fs.existsSync(bodiesFile)
  ? new BodyEvolver(JSON.parse(fs.readFileSync(bodiesFile, "utf8")))
  : undefined;

// One env, one world, no resets: the whole point is a single unbroken run.
const env = new HarvesterEnv(path.resolve(process.cwd(), roomArg), ticks);
env.reset({ spawnStartsFull: true, creeps: 1 });
const filling = new Map<string, boolean>();

let lowPopSince = -1;   // collapse detector: population < 3 for > 3000 ticks
let collapsedAt = -1;
let starvedTicks = 0;   // ticks the spawn bank sat empty
let prevUpgraded = 0;
let prevMined = 0;
const rows: string[] = [];
// Travel accounting (Dennis, 2026-07-12): fraction of ticks each role
// spends MOVING — the number to minimize for harvesters and upgraders.
const prevPos = new Map<string, { x: number; y: number }>();
const travel: Record<string, { moved: number; alive: number }> = {};
function trackTravel() {
  for (const c of env.world.creeps) {
    const t = travel[c.role] ?? (travel[c.role] = { moved: 0, alive: 0 });
    t.alive++;
    const p = prevPos.get(c.id);
    if (p && (p.x !== c.x || p.y !== c.y)) t.moved++;
    prevPos.set(c.id, { x: c.x, y: c.y });
  }
}
function travelRow(): string {
  const f = (r: string) => {
    const t = travel[r];
    return t && t.alive > 0 ? (t.moved / t.alive).toFixed(2) : "-";
  };
  const row = `move H ${f("harvester")} U ${f("upgrader")} T ${f("transporter")}`;
  for (const r of Object.keys(travel)) travel[r] = { moved: 0, alive: 0 };
  return row;
}

const t0 = performance.now();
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
  env.stepAll(acts);
  trackTravel();

  const w = env.world;
  const pop = w.creeps.length;
  if (pop < 3) {
    if (lowPopSince === -1) lowPopSince = w.tick;
    else if (collapsedAt === -1 && w.tick - lowPopSince > 3000) collapsedAt = w.tick;
  } else lowPopSince = -1;

  const spawn = w.room.structures.find(s => s.type === "spawn");
  if (spawn && (w.structureEnergy.get(spawn.id)?.energy ?? 0) === 0) starvedTicks++;

  if (w.tick % report === 0 && w.tick > 0) {
    const count = (r: string) => w.creeps.filter(c => c.role === r).length;
    const rate = (w.energyUpgraded - prevUpgraded) / report;
    prevUpgraded = w.energyUpgraded;
    const mineRate = (w.energyMined - prevMined) / report;
    prevMined = w.energyMined;
    rows.push(
      `t${String(w.tick).padStart(6)}  H${count("harvester")} U${count("upgrader")} ` +
      `B${count("builder")} T${count("transporter")}  RCL${w.controllerLevel} ` +
      `prog ${String(w.controllerProgress).padStart(7)}  upg/t ${rate.toFixed(2).padStart(5)}  ` +
      `mine/t ${mineRate.toFixed(1).padStart(4)} waste/t ${(w.energyWasted / w.tick).toFixed(1)}  ` +
      `balErr ${balanceError(w).toFixed(2)}  ${travelRow()}  starved ${starvedTicks}` +
      `  quota ${JSON.stringify(debugWorkforce(env)?.quota ?? {})}`);
    console.log(rows[rows.length - 1]);
  }
}
const secs = (performance.now() - t0) / 1000;

const w = env.world;
console.log(`\n=== endurance verdict (${roomArg}, ${ticks} ticks in ${secs.toFixed(1)}s = ${Math.round(ticks / secs)} t/s) ===`);
console.log(`upgraded ${w.energyUpgraded} total (${(w.energyUpgraded / ticks).toFixed(2)}/tick)  ` +
            `delivered ${w.energyDelivered}  RCL ${w.controllerLevel} (+${w.controllerProgress})`);
console.log(`spawn-starved ${starvedTicks} ticks (${(100 * starvedTicks / ticks).toFixed(1)}%)  ` +
            `final population ${w.creeps.length}`);
console.log(collapsedAt !== -1
  ? `*** COLLAPSED at tick ${collapsedAt} (population stayed < 3 for 3000+ ticks) ***`
  : `survived: population never collapsed`);
