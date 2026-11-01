// Headless extraction training.
//   npx tsx src/rl/train_extract.ts [rooms/X.live.json ...] [episodes] [--ticks N] [--fresh]
// Several room files train ROUND-ROBIN: each room keeps its own knobs and
// bodies (policies/extract.<room>.json -- quotas are room-shaped), while the
// BUILDER TABLE is one object shared by every run (policies/builder_extract_q.json
// -- its features are relative, so one table must serve every room; that is
// the claim a held-out room then tests, see eval_builder.ts). `episodes`
// counts per room. Resumes from the saves unless --fresh.
//   EXTRACT_BUILDER=store|nearest|learned  picks the builder class (default learned)
// Prints a line every 10 episodes: net energy/tick (THE score), mined/tick,
// crew, bodies, the builder's efficiency and refuel choices.
import fs from "node:fs";
import { ExtractRun, UPGRADE_W, type EpisodeStats } from "./extract.js";
import { BuilderPolicy, builderModeFromEnv, Q_OPTIMISM } from "./builder_policy.js";
import { BuildPlanner } from "./build_planner.js";
import { HaulerPolicy, haulerModeFromEnv, HAULER_Q_OPTIMISM } from "./hauler_policy.js";
import { MinerPolicy, minerModeFromEnv, MINER_Q_OPTIMISM } from "./miner_policy.js";

const args = process.argv.slice(2);
const roomArgs = args.filter(a => a.endsWith(".json"));
const rooms = roomArgs.length ? roomArgs : ["rooms/W47N5.live.json"];
const episodes = parseInt(args.find(a => /^\d+$/.test(a)) ?? "300", 10);
const ticksFlag = args.indexOf("--ticks");
const maxTicks = ticksFlag !== -1 ? parseInt(args[ticksFlag + 1], 10) : 10000;
const fresh = args.includes("--fresh");
// --knob-eps 0: the colony knobs only EXPLOIT (nothing explored, nothing
// credited) -- for training a creep class without disturbing a production
// save, or at a horizon the investment knobs must not be scored at
const knobEpsFlag = args.indexOf("--knob-eps");
const knobEps = knobEpsFlag !== -1 ? parseFloat(args[knobEpsFlag + 1]) : undefined;

// SHOWCASE BY DEFAULT (Dennis, 2026-11-01: "when you start the trainer I should
// see showcases of the training progress"): a low-priority sidecar records a
// greedy GIF from the save every 50 episodes and opens the gallery
// (logs/gifs/index.html) once the first one lands. It reads the save, never
// writes it, and dies with this process. --no-gifs turns it off.
if (!args.includes("--no-gifs")) {
  const { spawn } = await import("node:child_process");
  // only the CURRENT run's GIFs are kept (Dennis, 2026-11-01: "we don't need to
  // keep all the gifs, that's a waste of memory")
  fs.mkdirSync("logs/gifs", { recursive: true });
  for (const f of fs.readdirSync("logs/gifs")) if (/^ep\d+\.(gif|json)$/.test(f)) fs.unlinkSync(`logs/gifs/${f}`);
  const watcher = spawn("scripts/gif_watch.sh", [String(process.pid), rooms[0], "50", String(maxTicks)],
                        { detached: true, stdio: ["ignore", fs.openSync("logs/gif_watch.log", "a"), fs.openSync("logs/gif_watch.log", "a")] });
  watcher.unref();
  console.log(`showcase: GIF every 50 episodes -> logs/gifs/index.html (opens on the first GIF; --no-gifs to disable)`);
}

// EXTRACT_FREEZE=miner,hauler,builder: those classes PLAY their learned table
// (greedy) but do not learn or save -- train one class at a time against the
// others' current policies (Dennis, 2026-11-01: "the individual classes should
// be trained separately after the main training")
const frozen = new Set((process.env.EXTRACT_FREEZE ?? "").split(",").map(t => t.trim()).filter(Boolean));
const mode = builderModeFromEnv();
const builder = new BuilderPolicy(undefined, mode !== "learned" || frozen.has("builder"));
if (fresh && mode === "learned") { builder.q.q.fill(Q_OPTIMISM); builder.visits.fill(0); builder.episodes = 0; }
// EXTRACT_PLANNER=learn: the build planner (which class to build next) learns
// every episode, one table shared by all rooms like the builder's
const plannerLearns = (process.env.EXTRACT_PLANNER ?? "").toLowerCase() === "learn";
const planner = new BuildPlanner(undefined, !plannerLearns);
if (fresh && plannerLearns) { planner.q.q.fill(0); planner.visits.fill(0); planner.episodes = 0; }
// EXTRACT_HAULER=learned|store: the hauler class (learned by default), one table shared like the builder's
const haulerMode = haulerModeFromEnv();
const hauler = new HaulerPolicy(undefined, haulerMode !== "learned" || frozen.has("hauler"));
if (fresh && haulerMode === "learned") { hauler.q.q.fill(HAULER_Q_OPTIMISM); hauler.visits.fill(0); hauler.episodes = 0; }
// EXTRACT_MINER=learned|rule: where miners put their harvest (learned by default), one shared table
const minerMode = minerModeFromEnv();
const miner = new MinerPolicy(undefined, minerMode !== "learned" || frozen.has("miner"));
if (fresh && minerMode === "learned") { miner.q.q.fill(MINER_Q_OPTIMISM); miner.visits.fill(0); miner.episodes = 0; }
const runs = rooms.map(r => new ExtractRun(r, episodes, maxTicks, { resume: !fresh, builder, planner, hauler, miner, epsilon: knobEps }));
console.log(`extraction training on ${rooms.join(", ")}: ${episodes} episodes/room x ${maxTicks} ticks  ` +
            `(resume=${!fresh}, eps0=${runs[0].epsilon.toFixed(2)}, builder=${mode}, builder eps ${builder.epsilon().toFixed(2)}, ` +
            `planner=${plannerLearns ? `learning, eps ${planner.epsilon().toFixed(2)}` : "knob arm"}, ` +
            `hauler=${haulerMode}${haulerMode === "learned" ? `, eps ${hauler.epsilon().toFixed(2)}` : ""}, ` +
            `miner=${minerMode}${minerMode === "learned" ? `, eps ${miner.epsilon().toFixed(2)}` : ""}, upgradeW=${UPGRADE_W}` +
            `${frozen.size ? `, FROZEN ${[...frozen].join("+")}` : ""})`);
let best = -Infinity;
const t0 = Date.now();
for (const run of runs) {
  run.onEpisodeEnd = (s: EpisodeStats) => {
    best = Math.max(best, s.netPerTick);
    if (s.episode % 10 === 0 || s.episode === 1) {
      const champ = run.evolver.champion("harvester");
      const bch = run.evolver.champion("builder");
      console.log(`${run.room.slice(0, 14).padEnd(14)} ep ${String(s.episode).padStart(4)}  eps ${s.epsilon.toFixed(2)}  ` +
                  `net/t ${s.netPerTick.toFixed(2).padStart(6)} (best ${best.toFixed(2)})  ` +
                  `mined/t ${s.minedPerTick.toFixed(1).padStart(5)} idle${(100 * s.minerIdle).toFixed(0)}%  ` +
                  `M${s.harvesters} H${s.haulers} B${s.builders} U${s.upgraders} avg${s.avgCreeps.toFixed(1)}  ` +
                  `RCL${s.rcl} built c${s.built.container}/r${s.built.road}/e${s.built.extension}${s.built.tower ? "/T" + s.built.tower : ""}  ` +
                  `[${s.explored ?? "exploit"}]  ` +
                  `miner ${champ ? `W${champ.genome.work}C${champ.genome.carry}M${champ.genome.move}` : "-"}  ` +
                  `builder ${bch ? `W${bch.genome.work}C${bch.genome.carry}M${bch.genome.move}` : "-"} ` +
                  `eff ${s.builderEff.toFixed(2)}/t store${s.builderPicks.fetch_store}/src${s.builderPicks.fetch_source} ` +
                  `order=${s.buildOrder} planner c${s.plannerPicks.container}/e${s.plannerPicks.extension}/x${s.plannerPicks["road:swamp"] ?? 0}/r${s.plannerPicks.road}/T${s.plannerPicks.tower ?? 0} ` +
                  `raids ${s.raids} shot ${s.invadersKilled} dmg ${Math.round(s.hostileDamage)} lostC ${s.containersLost} ` +
                  `hauler eff ${s.haulerEff.toFixed(2)}/t buf${s.haulerPicks.dump_buffer}/base${s.haulerPicks.dump_base}/tower${s.haulerPicks.dump_tower ?? 0}/link${s.haulerPicks.dump_link ?? 0}/wait${s.haulerPicks.wait} ` +
                  `tower-fill ${s.towerFillAvg >= 0 ? Math.round(s.towerFillAvg * 100) + "%" : "-"} health ${s.healthAvg >= 0 ? Math.round(s.healthAvg * 100) + "%" : "-"}  ` +
                  `links sent ${s.linkSent} lost ${s.linkLost} fed m${s.linkFedMiners}/h${s.linkFedHaulers} taken ${s.linkTaken} ` +
                  `reserve ${s.reserveAvg >= 0 ? Math.round(s.reserveAvg * 100) + "%" : "-"} dropped ${s.dropped} hauler-tiles ${s.haulerTiles} ` +
                  `tiles/load ${s.haulerTrips ? (s.haulerTiles / s.haulerTrips).toFixed(1) : "-"} loads ${s.haulerTrips} ` +
                  `deliv/hauler-tick ${s.haulerCreepTicks ? (s.haulerDelivered / s.haulerCreepTicks).toFixed(2) : "-"} picks link-load ${s.haulerPicks.load_link ?? 0}  ` +
                  `miner picks link${s.minerPicks.to_link ?? 0}/cont${s.minerPicks.to_container ?? 0}/home${s.minerPicks.carry_home ?? 0}/wait${s.minerPicks.wait ?? 0}`);
    }
  };
}
// round-robin: one episode per room in turn, so the shared builder table
// never overfits a streak of one geometry
while (runs.some(r => !r.finished)) {
  for (const run of runs) {
    if (run.finished) continue;
    const ep = run.episode;
    while (!run.finished && run.episode === ep) run.tick();
  }
}
const secs = (Date.now() - t0) / 1000;
console.log(`\ndone: ${episodes} episodes x ${rooms.length} rooms in ${secs.toFixed(0)}s  ` +
            `(${Math.round(episodes * rooms.length * maxTicks / secs).toLocaleString()} ticks/s)`);
for (const run of runs) {
  console.log(`\n== ${run.room}`);
  console.log(run.policyTable());
  console.log(`saved: ${run.saveFile}`);
}
if (mode === "learned") console.log(`builder table saved: ${builder.file}`);
