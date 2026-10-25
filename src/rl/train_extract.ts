// Headless extraction training.
//   npx tsx src/rl/train_extract.ts [rooms/X.live.json] [episodes] [--ticks N] [--fresh]
// Resumes from policies/extract.<room>.json unless --fresh. Prints a line
// every 10 episodes: net energy/tick (THE score), mined/tick, crew, bodies.
import { ExtractRun } from "./extract.js";

const args = process.argv.slice(2);
const roomArg = args.find(a => a.endsWith(".json")) ?? "rooms/W47N5.live.json";
const episodes = parseInt(args.find(a => /^\d+$/.test(a)) ?? "300", 10);
const ticksFlag = args.indexOf("--ticks");
const maxTicks = ticksFlag !== -1 ? parseInt(args[ticksFlag + 1], 10) : 10000;
const fresh = args.includes("--fresh");

const run = new ExtractRun(roomArg, episodes, maxTicks, { resume: !fresh });
console.log(`extraction training on ${roomArg}: ${episodes} episodes x ${maxTicks} ticks  ` +
            `(resume=${!fresh}, eps0=${run.epsilon.toFixed(2)})`);
let best = -Infinity;
const t0 = Date.now();
run.onEpisodeEnd = (s) => {
  best = Math.max(best, s.netPerTick);
  if (s.episode % 10 === 0 || s.episode === 1) {
    const champ = run.evolver.champion("harvester");
    const hch = run.evolver.champion("transporter");
    console.log(`ep ${String(s.episode).padStart(4)}  eps ${s.epsilon.toFixed(2)}  ` +
                `net/t ${s.netPerTick.toFixed(2).padStart(6)} (best ${best.toFixed(2)})  ` +
                `mined/t ${s.minedPerTick.toFixed(1).padStart(5)}  ` +
                `M${s.harvesters} H${s.haulers} B${s.builders} U${s.upgraders} avg${s.avgCreeps.toFixed(1)}  ` +
                `RCL${s.rcl} built c${s.built.container}/r${s.built.road}/e${s.built.extension}${s.built.tower ? "/T" + s.built.tower : ""}  ` +
                `blk/kt ${(s.roadBlocks / s.ticks * 1000).toFixed(1)}  [${s.explored ?? "exploit"}]  ` +
                `miner ${champ ? `W${champ.genome.work}C${champ.genome.carry}M${champ.genome.move}` : "-"}  ` +
                `hauler ${hch ? `W${hch.genome.work}C${hch.genome.carry}M${hch.genome.move}` : "-"}`);
  }
};
while (!run.finished) run.tick();
const secs = (Date.now() - t0) / 1000;
console.log(`\ndone: ${episodes} episodes in ${secs.toFixed(0)}s  ` +
            `(${Math.round(episodes * maxTicks / secs).toLocaleString()} ticks/s)`);
console.log(run.policyTable());
console.log(`saved: ${run.saveFile}`);
