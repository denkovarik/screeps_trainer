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
import { writeTables } from "./tables.js";
import { ENDGAME, GreedyLap, TrainingRun } from "./trainer.js";
import { applySaved, loadSaved, parseRunArgs } from "./session.js";
import { describeInvaders } from "../sim/world.js";

// The shared command line (rl/session.ts): room (default the newest rooms/*.live.json), --ticks N (default
// 25000), --no-invaders, --invader-grace/-exits/-wave/-every. The episode count is the first bare number.
const { room: roomArg, ticks: maxTicks, rest: args } = parseRunArgs(process.argv.slice(2));
const episodes = parseInt(args.find(a => /^\d+$/.test(a)) ?? "300", 10);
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

// --continue: start from everything saved in policies/ (tables, bodies, build order, defense plan) -- the one
// loader the viewer and the branches use too
const saved = cont ? loadSaved(path.resolve(process.cwd(), "policies")) : null;
const roomPath = path.resolve(process.cwd(), roomArg);
const run = new TrainingRun(roomPath, episodes, maxTicks, saved?.policies ?? {},
                            saved?.policies.harvester ? 0.3 : 1.0, solo, freeze);
if (saved) applySaved(run, saved);
const bodiesFile = path.resolve(process.cwd(), "policies/bodies.json");
const saveBodies = () => fs.writeFileSync(bodiesFile, JSON.stringify(run.evolver.toJSON(), null, 1));

console.log(`training ${solo ? "harvester SOLO (flicker on, no spawner)" : "harvester + spawner JOINTLY (no artificial blocking)"}` +
            `${freeze ? " [harvester FROZEN]" : ""} on ${roomArg}: ${episodes} episodes x up to ${maxTicks} ticks` +
            ` (${describeInvaders()})\n`);

// CHECKPOINT QUALITY GATE (2026-07-13, after a mid-training checkpoint
// shipped an upgrader table with one flipped cell — refuel-at-controller —
// to the live server and colony throughput collapsed 100x): before a
// checkpoint may stream tables out, the CURRENT greedy policy must earn at
// least 70% of the best greedy score seen this run on a quick eval lap.
// Exploration-phase noise stays quarantined; only competent tables ship.
let bestGate = 0;

// checkpoint gate: a 3000-tick greedy lap from a 1-creep start; the score is energy upgraded
function gateScore(): number {
  const lap = new GreedyLap(run, { ticks: 3000, setup: { spawnStartsFull: true, creeps: 1 } });
  while (!lap.step());
  return run.env.world.energyUpgraded;
}

// the test lap (current tables, no exploration); the best copy is what gets saved at the end
if (!solo) run.autosaveDir = path.resolve(process.cwd(), "policies");
run.onBestCheck = (ep, t) =>
  console.log(`      test lap after ep ${ep}: ${t.score}${t.isBest ? "  << best so far" : `  (best ${t.best})`}` +
              `\n      build order so far: ${run.buildOrder.describe()}` +
              `\n      defense plan so far: ${run.defense.describe()}`);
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

// The starting tables set the bar: only a test lap that beats them is saved (trainer.ts seedBestFromStart)
if (cont && !solo) console.log(`starting tables score ${run.seedBestFromStart()} (2 test laps): the bar to beat`);

const t0 = performance.now();
while (!run.finished) run.tick();
const secs = (performance.now() - t0) / 1000;

console.log(`\nlearned policy:\n${run.policyTable()}`);

// Greedy evaluations: what the trained policy actually earns (GreedyLap, the same play as the test laps and
// the viewer; run.tick() would auto-reset at episode end and wipe the counters before we read them).
function evalRun(label: string, opts: Parameters<typeof run.env.reset>[0], useSpawner: boolean) {
  const lap = new GreedyLap(run, { ticks: maxTicks, setup: opts, hiring: useSpawner });
  while (!lap.step());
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
  run.saveFinalPolicies(path.join(path.dirname(out), "final"));
  console.log("the final tables (end of the run) are in policies/final/");
  if (cont && run.best?.episode === 0) {
    // nothing beat the starting tables: leave policies/ exactly as it was (tables, bodies, build order, defense)
    console.log(`\nNO IMPROVEMENT: no test lap beat the starting tables (${run.best.score}); policies/ left as it was` +
                `  (trained in ${secs.toFixed(1)}s)`);
  } else {
    const saved = run.saveBestPolicies(path.dirname(out));
    saveBodies();
    console.log(`\nBEST policies saved (episode ${saved.episode}, test score ${saved.score}): ` +
                `policies/{harvester,upgrader,builder,transporter}_q.json + bodies.json  (trained in ${secs.toFixed(1)}s)`);
  }
}
