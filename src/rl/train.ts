// Headless training CLI: full speed, prints per-episode progress and the
// learned policy table, saves the Q-table for the live server to replay.
//
//   npx tsx src/rl/train.ts [rooms/X.json] [episodes] [--ticks N] [--solo]
//   (defaults: rooms/W3N4.json, 300 episodes, 1600 ticks/episode, joint)
//   joint (default): harvester + spawner trained together, congestion comes
//     from the swarm itself (no artificial source blocking).
//   --solo: harvester class only, 1 creep, artificial source flicker for
//     congestion robustness; the spawner policy file is left untouched.
//   --continue: start from the saved policy tables instead of blank ones
//     (mild exploration, 0.3). The intended pipeline: train solo first (the
//     upgrade fallback needs sinks-full experience a spawner-drained spawn
//     rarely provides), then joint --continue to add the swarm economics.
import fs from "node:fs";
import path from "node:path";
import { NUM_STATES, TRANSPORTER_NUM_ACTIONS, UPGRADER_NUM_ACTIONS, bestValid, vocabFor } from "./env.js";
import { scriptedBuilderAction, scriptedGovernor } from "./governor.js";
import { writeTables } from "./tables.js";
import { QLearner } from "./qlearn.js";
import { ENDGAME, TrainingRun, type Policies } from "./trainer.js";
import { applyInvaderGraceArg, INVADER_GRACE } from "../sim/world.js";

// --no-invaders: no raids in this run (sets INVADERS=0 before anything reads it)
if (process.argv.includes("--no-invaders")) process.env.INVADERS = "0";

// --invader-grace N: first raid at tick N instead of 5000
const args = applyInvaderGraceArg(process.argv.slice(2));
const roomArg = args.find(a => a.endsWith(".json")) ?? "rooms/W3N4.json";
const episodes = parseInt(args.find(a => /^\d+$/.test(a)) ?? "300", 10);
const ticksFlag = args.indexOf("--ticks");
const maxTicks = ticksFlag !== -1 ? parseInt(args[ticksFlag + 1], 10) : 1600;
const solo = args.includes("--solo");
const cont = args.includes("--continue");
// --freeze: harvesters play greedily and don't learn — the joint stage
// trains only the spawner against the stable, solo-trained workforce.
const freeze = args.includes("--freeze");
// --checkpoint N: save policies + regenerate the bot's q.*.js every N
// episodes DURING training, so a watcher can stream fresh tables to the
// live server without waiting for the run to finish.
const cpFlag = args.indexOf("--checkpoint");
const checkpoint = cpFlag !== -1 ? parseInt(args[cpFlag + 1], 10) : 0;

const policies: Policies = {};
if (cont) {
  const load = (file: string, states: number, actions: number): QLearner | undefined => {
    const p = path.resolve(process.cwd(), file);
    if (!fs.existsSync(p)) return undefined;
    const q = QLearner.fromJSON(JSON.parse(fs.readFileSync(p, "utf8")));
    if (q.numStates !== states || q.numActions !== actions) {
      console.log(`ignoring ${file}: stale table shape`);
      return undefined;
    }
    console.log(`continuing from ${file}`);
    return q;
  };
  policies.harvester = load("policies/harvester_q.json", NUM_STATES, 3);
  policies.upgrader = load("policies/upgrader_q.json", NUM_STATES, UPGRADER_NUM_ACTIONS);
  policies.transporter = load("policies/transporter_q.json", NUM_STATES, TRANSPORTER_NUM_ACTIONS);
}

const roomPath = path.resolve(process.cwd(), roomArg);
const run = new TrainingRun(roomPath, episodes, maxTicks, policies,
                            policies.harvester ? 0.3 : 1.0, solo, freeze);

// Gene pool continuity: seed from the last run's pool so evolution keeps
// climbing instead of rediscovering the wheel every training run.
const bodiesFile = path.resolve(process.cwd(), "policies/bodies.json");
if (cont && fs.existsSync(bodiesFile)) {
  run.evolver.pools = JSON.parse(fs.readFileSync(bodiesFile, "utf8"));
  console.log("continuing gene pool from policies/bodies.json");
}
const saveBodies = () => fs.writeFileSync(bodiesFile, JSON.stringify(run.evolver.toJSON(), null, 1));

console.log(`training ${solo ? "harvester SOLO (flicker on, no spawner)" : "harvester + spawner JOINTLY (no artificial blocking)"}` +
            `${freeze ? " [harvester FROZEN]" : ""} on ${roomArg}: ${episodes} episodes x up to ${maxTicks} ticks` +
            `${process.env.INVADERS === "0" ? " (no invaders)" : ` (first raid ~tick ${INVADER_GRACE})`}\n`);

// CHECKPOINT QUALITY GATE (2026-07-13, after a mid-training checkpoint
// shipped an upgrader table with one flipped cell — refuel-at-controller —
// to the live server and colony throughput collapsed 100x): before a
// checkpoint may stream tables out, the CURRENT greedy policy must earn at
// least 70% of the best greedy score seen this run on a quick eval lap.
// Exploration-phase noise stays quarantined; only competent tables ship.
let bestGate = 0;

function gateScore(): number {
  const saveEpsilon = run.epsilon;
  run.env.reset({ spawnStartsFull: true, creeps: 1 });
  const filling = new Map<string, boolean>();
  for (let i = 0; i < 3000; i++) {
    if (run.env.world.tick % 25 === 0) {
      const order = scriptedGovernor(run.env, run.evolver, true);
      if (order) run.env.trySpawnWithFallback(order.body ?? order.buildIdx, order.role);
    }
    const acts = new Map<string, number>();
    for (const c of run.env.world.creeps) {
      if (c.role === "builder") {
        acts.set(c.id, scriptedBuilderAction(run.env, c, run.agent, filling));
        continue;
      }
      const agent = c.role === "harvester" ? run.agent
        : c.role === "transporter" ? run.transporter
        : run.upgrader;
      acts.set(c.id, bestValid(agent, run.env.stateOf(c), c, vocabFor(c.role)));
    }
    if (run.env.stepAll(acts).done) break;
  }
  run.epsilon = saveEpsilon;
  return run.env.world.energyUpgraded;
}

// the test lap (current tables, no exploration); the best copy is what gets saved at the end
if (!solo) run.autosaveDir = path.resolve(process.cwd(), "policies");
run.onBestCheck = (ep, t) =>
  console.log(`      test lap after ep ${ep}: ${t.score}${t.isBest ? "  << best so far" : `  (best ${t.best})`}` +
              `\n      build order so far: ${run.buildOrder.describe()}`);
run.onEpisodeEnd = (s) => {
  if (s.episode % 10 === 0 || s.episode === 1) {
    console.log(
      `ep ${String(s.episode).padStart(4)}  eps ${s.epsilon.toFixed(2)}  ` +
      `H ${s.harvesters} U ${s.upgraders} B ${s.builders}  reward ${s.reward.toFixed(1).padStart(7)}  ` +
      `delivered ${String(s.delivered).padStart(4)}  upgraded ${String(s.upgraded).padStart(4)}`
    );
  }
  if (checkpoint > 0 && !solo && s.episode % checkpoint === 0) {
    const score = gateScore();
    if (score >= 0.7 * bestGate) {
      if (score > bestGate) bestGate = score;
      run.savePolicies(
        path.resolve(process.cwd(), "policies/harvester_q.json"),
        path.resolve(process.cwd(), "policies/upgrader_q.json"),
        path.resolve(process.cwd(), "policies/builder_q.json"),
        path.resolve(process.cwd(), "policies/transporter_q.json"));
      saveBodies();
      writeTables(true);
      console.log(`[checkpoint] gate ${score} (best ${bestGate}) — tables refreshed at episode ${s.episode}`);
    } else {
      console.log(`[checkpoint] gate ${score} < 70% of best ${bestGate} — tables NOT shipped (episode ${s.episode})`);
    }
  }
};

const t0 = performance.now();
while (!run.finished) run.tick();
const secs = (performance.now() - t0) / 1000;

console.log(`\nlearned policy:\n${run.policyTable()}`);

// Greedy evaluations: what the trained policy actually earns.
// (Drive env+agent directly -- run.tick() auto-resets at episode end,
// which would wipe the world's counters before we can read them.)
function evalRun(label: string, opts: Parameters<typeof run.env.reset>[0], useSpawner: boolean) {
  run.env.reset(opts);
  const filling = new Map<string, boolean>();
  for (let i = 0; i < maxTicks; i++) {
    if (useSpawner && run.env.world.tick % 25 === 0) {
      const order = scriptedGovernor(run.env, run.evolver, true); // champions only
      if (order) run.env.trySpawnWithFallback(order.body ?? order.buildIdx, order.role);
    }
    const actions = new Map<string, number>();
    for (const c of run.env.world.creeps) {
      if (c.role === "builder") {
        actions.set(c.id, scriptedBuilderAction(run.env, c, run.agent, filling));
        continue;
      }
      const agent = c.role === "harvester" ? run.agent
        : c.role === "transporter" ? run.transporter
        : run.upgrader;
      actions.set(c.id, bestValid(agent, run.env.stateOf(c), c, vocabFor(c.role)));
    }
    if (run.env.stepAll(actions).done) break;
  }
  const w = run.env.world;
  const h = w.creeps.filter(c => c.role === "harvester").length;
  const u = w.creeps.filter(c => c.role === "upgrader").length;
  const b = w.creeps.filter(c => c.role === "builder").length;
  console.log(
    `${label.padEnd(36)} H ${h} U ${u} B ${b}  ` +
    `delivered ${String(w.energyDelivered).padStart(4)}, ` +
    `upgraded ${String(w.energyUpgraded).padStart(4)}, ` +
    `controller progress ${w.controllerProgress}, ` +
    `structures ${w.room.structures.length}`
  );
}

if (!solo) console.log(`\nupgrader policy:\n${run.upgraderTable()}`);
if (!solo) console.log(`\ntransporter policy:\n${run.transporterTable()}`);
if (!solo) {
  console.log("\nevolved bodies (champion per role):");
  for (const role of ["harvester", "upgrader", "builder", "transporter"] as const) {
    const c = run.evolver.champion(role);
    console.log(`  ${role.padEnd(12)} ${c
      ? `W${c.genome.work} C${c.genome.carry} M${c.genome.move}  fitness ${c.fitness.toFixed(3)}`
      : "(no completed lives yet)"}`);
  }
}
// governor is scripted now (rl/governor.ts) — nothing to print
console.log("");
evalRun("greedy eval (solo, no spawner):", { spawnStartsFull: false, creeps: 1 }, false);
evalRun("greedy eval (solo + flicker):", { spawnStartsFull: false, creeps: 1, flicker: true }, false);
if (!solo) evalRun("greedy eval (endgame + spawner):", ENDGAME, true);

const out = path.resolve(process.cwd(), "policies/harvester_q.json");
const outUpgrader = path.resolve(process.cwd(), "policies/upgrader_q.json");
const outBuilder = path.resolve(process.cwd(), "policies/builder_q.json");
const outTransporter = path.resolve(process.cwd(), "policies/transporter_q.json");
if (solo) {
  // Solo runs never touched the other tables — don't clobber trained
  // ones with this run's blanks.
  run.saveHarvesterPolicy(out);
  console.log(`\npolicy saved: ${out}  (trained in ${secs.toFixed(1)}s; other policy files untouched)`);
} else {
  const saved = run.saveBestPolicies(path.dirname(out));
  run.saveFinalPolicies(path.join(path.dirname(out), "final"));
  console.log("the final tables (end of the run) are in policies/final/");
  saveBodies();
  console.log(`\nBEST policies saved (episode ${saved.episode}, test score ${saved.score}): ` +
              `policies/{harvester,upgrader,builder,transporter}_q.json + bodies.json  (trained in ${secs.toFixed(1)}s)`);
}
