// Does the BOT encode the builder's world exactly as the SIM did when the
// table was learned? A table is only portable if both sides agree on every
// state index and every option mask, so this walks all states and a pile of
// random site sets through both implementations. Run after any change to
// builder_policy.ts or bot_extract/roles.js:
//   NODE_PATH=bot_extract npx tsx src/rl/verify_builder_mirror.ts
// (NODE_PATH lets roles.js's bare `require('params')` resolve outside the game.)
import { createRequire } from "node:module";
import path from "node:path";
import { NUM_BUILDER_STATES, decodeBuilderState, encodeBuilderState, validOptions, pickSite,
         BUILD_ORDERS, COST_EDGES, NEAR_EDGES, costBucket, sampleSite, siteScore, bucketClass, siteBucket } from "./builder_policy.js";
import { NUM_PLANNER_STATES, decodePlannerState, encodePlannerState, fractionBucket } from "./build_planner.js";
import { NUM_HAULER_STATES, decodeHaulerState, encodeHaulerState, validHaulerOptions, levelBucket,
         BASE_EDGES, AMOUNT_EDGES, TOWER_EDGES } from "./hauler_policy.js";

// Screeps globals roles.js touches at load time (none besides require), plus
// the few its pure helpers use.
(globalThis as any).Memory = { extract: {} };
const require = createRequire(path.resolve(process.cwd(), "bot_extract", "roles.js"));
const bot = require(path.resolve(process.cwd(), "bot_extract", "roles.js"))._builder;
const params = require(path.resolve(process.cwd(), "bot_extract", "params.js"));

let failures = 0;
const fail = (msg: string) => { failures++; if (failures <= 10) console.log("FAIL " + msg); };

if (params.builder) {
  if (JSON.stringify(params.builder.costEdges) !== JSON.stringify(COST_EDGES)) fail("params.builder.costEdges differ from builder_policy COST_EDGES");
  if (JSON.stringify(params.builder.nearEdges) !== JSON.stringify(NEAR_EDGES)) fail("params.builder.nearEdges differ");
  if (params.builder.numStates !== NUM_BUILDER_STATES) fail("params.builder.numStates differ");
} else console.log("note: params.js has no builder block yet (run codegen_extract.ts); roles.js uses its defaults");

// 1. every state index round-trips through both encoders
for (let s = 0; s < NUM_BUILDER_STATES; s++) {
  const f = decodeBuilderState(s);
  if (encodeBuilderState(f) !== s) fail(`sim encode/decode mismatch at ${s}`);
  if (bot.encodeState(f) !== s) fail(`bot encodeState(${JSON.stringify(f)}) = ${bot.encodeState(f)}, sim ${s}`);
  const vs = validOptions(f).join(","), vb = bot.validOptions(f).join(",");
  if (vs !== vb) fail(`validOptions differ at ${s}: sim ${vs} bot ${vb}`);
}
// 2. buckets agree on the edges and beyond
for (const c of [-1, 0, 5, 20, 21, 59, 60, 61, 149, 150, 151, 999, Infinity]) {
  if (costBucket(c, COST_EDGES) !== bot.bucket(c, COST_EDGES)) fail(`cost bucket differs at ${c}`);
  if (costBucket(c, NEAR_EDGES) !== bot.bucket(c, NEAR_EDGES)) fail(`near bucket differs at ${c}`);
}
// 3. build order picks the same site from random site sets
let seed = 42;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const types = ["container", "road", "extension", "tower"];
const costs: Record<string, number> = { container: 5000, road: 300, extension: 3000, tower: 5000 };
for (let trial = 0; trial < 500; trial++) {
  const n = 1 + rnd(8);
  const simSites = Array.from({ length: n }, (_, i) => {
    const type = types[rnd(types.length)];
    const cost = type === "road" && rnd(2) === 0 ? 1500 : costs[type];   // swamp roads cost 1500
    return { id: `s${i}`, type, x: rnd(50), y: rnd(50), progress: rnd(cost), cost };
  });
  const botSites = simSites.map(s => ({ id: s.id, structureType: s.type, pos: { x: s.x, y: s.y }, progress: s.progress, progressTotal: s.cost }));
  const spawn = { x: rnd(50), y: rnd(50) };
  for (const order of BUILD_ORDERS) {
    const a = pickSite(simSites, order, spawn)!.id;
    const b = bot.pickSite(botSites, order, spawn).id;
    if (a !== b) fail(`pickSite(${order}) differs: sim ${a} bot ${b} sites=${JSON.stringify(simSites)} spawn=${JSON.stringify(spawn)}`);
  }
}
// 3b. per-builder site choice: scores, buckets and the softmax sample agree
// under the same seeded random sequence (each sample consumes one rand())
let seedS = 1234, seedB = 1234;
const lcg = (st: { v: number }) => { st.v = (st.v * 1103515245 + 12345) & 0x7fffffff; return st.v / 0x7fffffff; };
const stS = { v: seedS }, stB = { v: seedB };
for (let trial = 0; trial < 500; trial++) {
  const n = 1 + rnd(8);
  const cands = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, cost: rnd(10) === 0 ? Infinity : rnd(200), progress: rnd(1500), total: 1500 }));
  const simC = cands.map(c => ({ site: c.id, cost: c.cost, progress: c.progress, total: c.total }));
  const a = sampleSite(simC, () => lcg(stS));
  const b = bot.sampleSite(simC, () => lcg(stB));
  if (a !== b) fail(`sampleSite differs on trial ${trial}: sim ${a} bot ${b}`);
  for (const c of cands) if (c.cost !== Infinity && Math.abs(siteScore(c.cost, c.progress, c.total) - bot.siteScore(c.cost, c.progress, c.total)) > 1e-9) fail("siteScore differs");
  const simSites = cands.map((c, i) => ({ id: c.id, type: types[rnd(types.length)], x: rnd(50), y: rnd(50), progress: c.progress, cost: c.total }));
  const botSites = simSites.map(s => ({ id: s.id, structureType: s.type, pos: { x: s.x, y: s.y }, progress: s.progress, progressTotal: s.cost }));
  const spawn = { x: rnd(50), y: rnd(50) };
  for (const order of BUILD_ORDERS) {
    if (bucketClass(simSites, order, spawn) !== bot.bucketClass(botSites, order, spawn)) fail(`bucketClass(${order}) differs`);
    for (let i = 0; i < simSites.length; i++) {
      if (siteBucket(simSites[i], order) !== bot.siteBucket(botSites[i], order)) fail(`siteBucket(${order}) differs`);
    }
  }
}

// 4. the build planner's encoder and fraction buckets
const planner = require(path.resolve(process.cwd(), "bot_extract", "roles.js"))._planner;
for (let s = 0; s < NUM_PLANNER_STATES; s++) {
  const f = decodePlannerState(s);
  if (encodePlannerState(f) !== s) fail(`planner encode/decode mismatch at ${s}`);
  if (planner.encodePlannerState(f) !== s) fail(`bot planner encode differs at ${s}`);
}
for (const [done, total] of [[0, 0], [0, 5], [1, 5], [2, 5], [3, 5], [5, 5], [7, 5], [0, 2], [1, 2], [2, 2]]) {
  if (fractionBucket(done, total) !== planner.fractionBucket(done, total)) fail(`fractionBucket differs at ${done}/${total}`);
}
// 5. the hauler's encoder, option masks and level buckets
const hauler = require(path.resolve(process.cwd(), "bot_extract", "roles.js"))._hauler;
const ctxs = [{ anyStore: true, baseFree: true, bufferFree: true, towerFree: true }, { anyStore: false, baseFree: true, bufferFree: false, towerFree: false },
              { anyStore: true, baseFree: false, bufferFree: true, towerFree: false }, { anyStore: true, baseFree: false, bufferFree: false, towerFree: false },
              { anyStore: true, baseFree: false, bufferFree: false, towerFree: true }, { anyStore: false, baseFree: true, bufferFree: true, towerFree: true }];
for (let s = 0; s < NUM_HAULER_STATES; s++) {
  const f = decodeHaulerState(s);
  if (encodeHaulerState(f) !== s) fail(`hauler encode/decode mismatch at ${s}`);
  if (hauler.encodeHaulerState(f) !== s) fail(`bot hauler encode differs at ${s}`);
  for (const ctx of ctxs) {
    const a = validHaulerOptions(f, ctx).join(","), b = hauler.validHaulerOptions(f, ctx).join(",");
    if (a !== b) fail(`validHaulerOptions differ at ${s} ${JSON.stringify(ctx)}: sim ${a} bot ${b}`);
  }
}
for (const v of [0, 0.1, 0.5, 0.89, 0.9, 1, 49, 50, 299, 300, 5000]) {
  if (levelBucket(v, BASE_EDGES) !== hauler.levelBucket(v, BASE_EDGES)) fail(`levelBucket(base) differs at ${v}`);
  if (levelBucket(v, AMOUNT_EDGES) !== hauler.levelBucket(v, AMOUNT_EDGES)) fail(`levelBucket(amount) differs at ${v}`);
  if (levelBucket(v, TOWER_EDGES) !== hauler.levelBucket(v, TOWER_EDGES)) fail(`levelBucket(tower) differs at ${v}`);
}
// 6. the miner's encoder and option masks (miner_policy.ts <-> roles.js _miner)
{
  const { NUM_MINER_STATES, decodeMinerState, encodeMinerState, validMinerOptions, fillBucket } = await import("./miner_policy.js");
  const mb = require(path.resolve(process.cwd(), "bot_extract", "roles.js"))._miner;
  for (let st = 0; st < NUM_MINER_STATES; st++) {
    const f = decodeMinerState(st);
    if (encodeMinerState(f) !== st) fail(`miner encode/decode mismatch at ${st}`);
    if (mb.encodeMinerState(f) !== st) fail(`bot miner encode differs at ${st}`);
  }
  for (const link of [false, true]) for (const container of [false, true]) for (const carries of [false, true]) for (const hasEnergy of [false, true]) {
    const ctx = { link, container, carries, hasEnergy };
    if (validMinerOptions(ctx).join(",") !== mb.validMinerOptions(ctx).join(",")) fail(`validMinerOptions differ ${JSON.stringify(ctx)}`);
  }
  for (const v of [0, 0.49, 0.5, 0.89, 0.9, 1]) if (fillBucket(v) !== mb.minerFill(v)) fail(`miner fill bucket differs at ${v}`);
}
console.log(failures === 0 ? `mirror OK: ${NUM_BUILDER_STATES} builder states, ${BUILD_ORDERS.length} orders x 500 site sets, ` +
  `${NUM_PLANNER_STATES} planner states, ${NUM_HAULER_STATES} hauler states agree` : `${failures} failures`);
process.exit(failures ? 1 : 0);
