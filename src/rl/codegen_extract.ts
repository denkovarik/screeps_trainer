// Regenerate bot_extract/params.js -- the LEARNED numbers of the extraction
// module -- from a trained save (policies/extract.<room>.json), and
// bot_extract/q_builder.js -- the builder class's Q-table -- from
// policies/builder_extract_q.json. The rules live in static, hand-maintained
// bot_extract/*.js; these two are the only generated files, so a retrain
// changes nothing but numbers.
//
//   npx tsx src/rl/codegen_extract.ts [ROOM]      (default: newest save)
import fs from "node:fs";
import path from "node:path";
import { Knobs, ROAD_LAMBDA, HEAT_ARMS, HEAT_PAYBACK, HEAT_PERIOD, SPAWN_WAIT_ARMS, MINER_LINK_ARMS, LINK_SEND_ARMS, RESERVE_ARMS,
         LINK_SEND_MARGIN, UPGRADER_CAP } from "./extract.js";
import { BUILD_ORDERS, BUILDER_OPTIONS, COST_EDGES, NEAR_EDGES, NUM_BUILDER_STATES, STORE_MIN, SPAWN_MIN,
         OPTION_TICK_CAP, SITE_COST_SCALE, SITE_PROGRESS_BONUS, SITE_TEMPERATURE, SITE_CANDIDATES,
         type BuilderSave } from "./builder_policy.js";
import { PLAN_CLASSES, NUM_PLANNER_STATES, PLANNER_OPTION_CAP, BANK_CAPPED, type PlannerSave } from "./build_planner.js";
import { HAULER_OPTIONS, NUM_HAULER_STATES, HAULER_OPTION_CAP, WAIT_TICKS, BASE_EDGES, BUFFER_EDGES, AMOUNT_EDGES,
         TOWER_EDGES, REPAIR_EDGE, TOWER_FILL_W, REPAIR_W, type HaulerSave } from "./hauler_policy.js";
import { MINER_OPTIONS, NUM_MINER_STATES, MINER_OPTION_TICKS, FILL_EDGES, type MinerSave } from "./miner_policy.js";
import type { Elite } from "./evolve.js";
import { bodyCostOf, TOWER_RESERVE } from "../sim/world.js";

const KNOB_ARMS: Record<string, string[]> = {
  miners: Array.from({ length: 20 }, (_, i) => String(i + 1)),
  haulers: Array.from({ length: 7 }, (_, i) => String(i)),
  upgraders: Array.from({ length: 7 }, (_, i) => String(i)),
  builders: ["1", "2", "3"],
  extensions: ["none", "ring"],
  roads: ["none", "detour", "mixed", "straight"],
  lanes: ["1", "2"],
  buildOrder: [...BUILD_ORDERS],
  spawnWait: [...SPAWN_WAIT_ARMS],
  heatRoads: [...HEAT_ARMS],
  minerLink: [...MINER_LINK_ARMS],
  linkSend: [...LINK_SEND_ARMS],
  reserve: [...RESERVE_ARMS],
};

// `buildOrderOverride`: ship a buildOrder arm other than the knob's best --
// the human's explicit call (2026-10-25: "learned" once the planner tied the
// best fixed ordering in eval_order.ts). Recorded in params as such.
export function writeExtractParams(room?: string, buildOrderOverride?: string, minerModeOverride?: string): string {
  const dir = path.resolve(process.cwd(), "policies");
  let file: string;
  if (room) file = path.join(dir, `extract.${room}.json`);
  else {
    const saves = fs.readdirSync(dir).filter(f => /^extract\.[^.]+\.json$/.test(f))
      .map(f => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.m - a.m);
    if (saves.length === 0) throw new Error("no policies/extract.<room>.json save found");
    file = path.join(dir, saves[0].f);
  }
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const knobs = new Knobs();
  for (const [name, arms] of Object.entries(KNOB_ARMS)) knobs.add(name, arms);
  knobs.load(saved.knobs);
  const best = (name: string) => knobs.best(knobs.knobs.find(k => k.name === name)!).key;
  const roads = best("roads");
  const bodies: Record<string, { work: number; carry: number; move: number; cost: number; fitness: number }[]> = {};
  for (const [role, pool] of Object.entries(saved.bodies as Record<string, Elite[]>)) {
    bodies[role] = pool
      .filter(e => e.genome.work >= 0 && e.genome.carry >= 0 && e.genome.move >= 1)
      .filter(e => role !== "harvester" || e.genome.carry >= 1)   // miners always carry (2026-11-01)
      .sort((a, b) => b.fitness - a.fitness)
      .map(e => ({ ...e.genome, cost: bodyCostOf(e.genome), fitness: Math.round(e.fitness * 1000) / 1000 }));
  }
  const params = {
    trainedOn: saved.room, episodes: saved.episodesDone, savedAt: saved.savedAt,
    quotas: {
      harvester: parseInt(best("miners"), 10), transporter: parseInt(best("haulers"), 10),
      upgrader: parseInt(best("upgraders"), 10), builder: parseInt(best("builders"), 10),
    },
    extensions: best("extensions"),
    roads, roadLambda: ROAD_LAMBDA[roads] ?? 0,
    lanes: parseInt(best("lanes"), 10),
    buildOrder: buildOrderOverride ?? best("buildOrder"),
    buildOrderSource: buildOrderOverride ? "human override" : "knob best arm",
    knobBuildOrder: best("buildOrder"),
    // heat-map roads: payback horizon in ticks (0 = off) and the counter's decay period
    heatRoads: HEAT_PAYBACK[best("heatRoads")] ?? 0,
    // bank fill required before a non-emergency spawn (main.js spawnDecision)
    spawnWait: parseFloat(best("spawnWait")),
    heat: { period: HEAT_PERIOD },
    // links (2026-11-01): what a miner beside a link does, how full a link gets
    // before it fires, the firing rule's margin; the upgraders' reserve
    minerLink: best("minerLink"),
    linkSend: parseInt(best("linkSend"), 10),
    link: { sendMargin: LINK_SEND_MARGIN },
    reserve: parseFloat(best("reserve")),
    // the learned miner (miner_policy.ts): 'learned' when a table ships (q_miner.js),
    // else the link-first rule
    minerMode: minerModeOverride ?? (fs.existsSync(path.resolve(process.cwd(), "policies/miner_extract_q.json")) ? "learned" : "rule"),
    upgraderCap: UPGRADER_CAP,   // hard cap for now (2026-11-01, CLAUDE.md open issue)
    miner: { options: [...MINER_OPTIONS], optionTicks: MINER_OPTION_TICKS, fillEdges: FILL_EDGES, numStates: NUM_MINER_STATES },
    // the builder class's encoder constants: roles.js must bucket exactly as
    // builder_policy.ts did when the table in q_builder.js was learned
    builder: { options: [...BUILDER_OPTIONS], costEdges: COST_EDGES, nearEdges: NEAR_EDGES,
               storeMin: STORE_MIN, spawnMin: SPAWN_MIN, optionTickCap: OPTION_TICK_CAP, numStates: NUM_BUILDER_STATES,
               // per-builder site choice inside the colony's class (builder_policy.ts)
               siteCostScale: SITE_COST_SCALE, siteProgressBonus: SITE_PROGRESS_BONUS, siteTemperature: SITE_TEMPERATURE,
               siteCandidates: SITE_CANDIDATES },
    // the build planner's encoder constants (roles.js mirrors build_planner.ts)
    planner: { classes: [...PLAN_CLASSES], bankCapped: BANK_CAPPED, optionTickCap: PLANNER_OPTION_CAP, numStates: NUM_PLANNER_STATES },
    // the tower rule (main.js defend / deliveryTarget): energy kept for shooting, never repaired away
    tower: { reserve: TOWER_RESERVE },
    // the hauler class's encoder constants (roles.js mirrors hauler_policy.ts)
    hauler: { options: [...HAULER_OPTIONS], costEdges: COST_EDGES, baseEdges: BASE_EDGES, bufferEdges: BUFFER_EDGES,
              amountEdges: AMOUNT_EDGES, towerEdges: TOWER_EDGES, repairEdge: REPAIR_EDGE, storeMin: STORE_MIN,
              optionTickCap: HAULER_OPTION_CAP, waitTicks: WAIT_TICKS, numStates: NUM_HAULER_STATES,
              // the maintenance shaping the table was trained under (documentation; the bot does not compute rewards)
              towerFillW: TOWER_FILL_W, repairW: REPAIR_W },
    bodies,
  };
  const out = path.resolve(process.cwd(), "bot_extract", "params.js");
  fs.writeFileSync(out,
    "// GENERATED by src/rl/codegen_extract.ts from " + path.basename(file) + " -- do not edit.\n" +
    "// The learned numbers of the extraction module (quotas, layout arms, build order,\n" +
    "// body pools sorted by fitness). Everything else in bot_extract/ is static rule code.\n" +
    "module.exports = " + JSON.stringify(params, null, 2) + ";\n");
  return out;
}

// The builder table: row-major Q values, rounded. Missing save -> an empty
// module (roles.js then falls back to the legacy refuel-at-store class).
export function writeBuilderTable(): string {
  const src = path.resolve(process.cwd(), "policies/builder_extract_q.json");
  const out = path.resolve(process.cwd(), "bot_extract", "q_builder.js");
  if (!fs.existsSync(src)) {
    fs.writeFileSync(out, "// GENERATED by src/rl/codegen_extract.ts -- no builder table trained yet.\nmodule.exports = null;\n");
    return out;
  }
  const saved = JSON.parse(fs.readFileSync(src, "utf8")) as BuilderSave;
  const q = saved.q.q.map(v => Math.round(v * 100) / 100);
  const visited = saved.visits.filter(n => n > 0).length;
  fs.writeFileSync(out,
    "// GENERATED by src/rl/codegen_extract.ts from policies/builder_extract_q.json -- do not edit.\n" +
    `// The builder class's Q-table: ${saved.q.numStates} states x ${saved.q.numActions} options ` +
    `(${BUILDER_OPTIONS.join("/")}), row-major; ${visited} states visited over ${saved.episodes} episodes.\n` +
    "module.exports = { episodes: " + saved.episodes + ", numStates: " + saved.q.numStates +
    ", numActions: " + saved.q.numActions + ", q: " + JSON.stringify(q) + " };\n");
  return out;
}

// The build planner's table (policies/build_planner_q.json -> bot_extract/q_planner.js).
// Missing save -> null module; roles.js then treats buildOrder "learned" as
// the container-ext-road ordering.
export function writePlannerTable(): string {
  const src = path.resolve(process.cwd(), "policies/build_planner_q.json");
  const out = path.resolve(process.cwd(), "bot_extract", "q_planner.js");
  if (!fs.existsSync(src)) {
    fs.writeFileSync(out, "// GENERATED by src/rl/codegen_extract.ts -- no build planner trained yet.\nmodule.exports = null;\n");
    return out;
  }
  const saved = JSON.parse(fs.readFileSync(src, "utf8")) as PlannerSave;
  const q = saved.q.q.map(v => Math.round(v));
  const visited = saved.visits.filter(n => n > 0).length;
  fs.writeFileSync(out,
    "// GENERATED by src/rl/codegen_extract.ts from policies/build_planner_q.json -- do not edit.\n" +
    `// The build planner's Q-table: ${saved.q.numStates} states x ${saved.q.numActions} classes ` +
    `(${PLAN_CLASSES.join("/")}), row-major; ${visited} states visited over ${saved.episodes} episodes.\n` +
    "module.exports = { episodes: " + saved.episodes + ", numStates: " + saved.q.numStates +
    ", numActions: " + saved.q.numActions + ", q: " + JSON.stringify(q) + " };\n");
  return out;
}

// The hauler's table (policies/hauler_extract_q.json -> bot_extract/q_hauler.js).
export function writeHaulerTable(): string {
  const src = path.resolve(process.cwd(), "policies/hauler_extract_q.json");
  const out = path.resolve(process.cwd(), "bot_extract", "q_hauler.js");
  if (!fs.existsSync(src)) {
    fs.writeFileSync(out, "// GENERATED by src/rl/codegen_extract.ts -- no hauler table trained yet.\nmodule.exports = null;\n");
    return out;
  }
  const saved = JSON.parse(fs.readFileSync(src, "utf8")) as HaulerSave;
  const q = saved.q.q.map(v => Math.round(v * 100) / 100);
  const visited = saved.visits.filter(n => n > 0).length;
  fs.writeFileSync(out,
    "// GENERATED by src/rl/codegen_extract.ts from policies/hauler_extract_q.json -- do not edit.\n" +
    `// The hauler class's Q-table: ${saved.q.numStates} states x ${saved.q.numActions} options ` +
    `(${HAULER_OPTIONS.join("/")}), row-major; ${visited} states visited over ${saved.episodes} episodes.\n` +
    "module.exports = { episodes: " + saved.episodes + ", numStates: " + saved.q.numStates +
    ", numActions: " + saved.q.numActions + ", q: " + JSON.stringify(q) + " };\n");
  return out;
}

// The miner's table (policies/miner_extract_q.json -> bot_extract/q_miner.js).
export function writeMinerTable(): string {
  const src = path.resolve(process.cwd(), "policies/miner_extract_q.json");
  const out = path.resolve(process.cwd(), "bot_extract", "q_miner.js");
  if (!fs.existsSync(src)) {
    fs.writeFileSync(out, "// GENERATED by src/rl/codegen_extract.ts -- no miner table trained yet.\nmodule.exports = null;\n");
    return out;
  }
  const saved = JSON.parse(fs.readFileSync(src, "utf8")) as MinerSave;
  const q = saved.q.q.map(v => Math.round(v * 100) / 100);
  const visited = saved.visits.filter(n => n > 0).length;
  fs.writeFileSync(out,
    "// GENERATED by src/rl/codegen_extract.ts from policies/miner_extract_q.json -- do not edit.\n" +
    `// The miner class's Q-table: ${saved.q.numStates} states x ${saved.q.numActions} options ` +
    `(${MINER_OPTIONS.join("/")}), row-major; ${visited} states visited over ${saved.episodes} episodes.\n` +
    "module.exports = { episodes: " + saved.episodes + ", numStates: " + saved.q.numStates +
    ", numActions: " + saved.q.numActions + ", q: " + JSON.stringify(q) + " };\n");
  return out;
}

if (process.argv[1] && /codegen_extract\.ts$/.test(process.argv[1])) {
  // npx tsx src/rl/codegen_extract.ts [ROOM] [--build-order ARM]
  const argv = process.argv.slice(2);
  const boIdx = argv.indexOf("--build-order");
  const override = boIdx !== -1 ? argv[boIdx + 1] : undefined;
  const mmIdx = argv.indexOf("--miner-mode");   // rule | learned (human override)
  const minerMode = mmIdx !== -1 ? argv[mmIdx + 1] : undefined;
  const roomArg = argv.find((a, i) => !a.startsWith("--") && i !== boIdx + 1 && i !== mmIdx + 1);
  const out = writeExtractParams(roomArg, override, minerMode);
  console.log("wrote " + out);
  console.log(fs.readFileSync(out, "utf8").split("\n").slice(3, 20).join("\n"));
  for (const w of [writeBuilderTable, writePlannerTable, writeHaulerTable, writeMinerTable]) {
    const f = w();
    console.log("wrote " + f + ": " + fs.readFileSync(f, "utf8").split("\n")[1]);
  }
}
