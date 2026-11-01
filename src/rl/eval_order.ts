// Which build order wins -- the fixed arms or the learned planner? Greedy
// episodes (no exploration, nothing saved) of every buildOrder arm on one
// room with its saved knobs/bodies, at the INVESTMENT horizon (60k ticks by
// default: roads and extensions repay slowly). Reports the colony score and
// what got built.
//   npx tsx src/rl/eval_order.ts rooms/X.json [--episodes 6] [--ticks 60000] [--arms a,b,c]
import { ExtractRun } from "./extract.js";
import { BuilderPolicy, BUILD_ORDERS } from "./builder_policy.js";
import { BuildPlanner } from "./build_planner.js";

const args = process.argv.slice(2);
const room = args.find(a => a.endsWith(".json")) ?? "rooms/W47N5.live.json";
const flag = (name: string, dflt: string) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : dflt; };
const episodes = parseInt(flag("--episodes", "6"), 10);
const maxTicks = parseInt(flag("--ticks", "60000"), 10);
const arms = flag("--arms", BUILD_ORDERS.join(",")).split(",");

process.env.EXTRACT_READONLY = "1";
delete process.env.EXTRACT_PLANNER;
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const results: { arm: string; net: number; rcl: number; built: string }[] = [];
for (const arm of arms) {
  const run = new ExtractRun(room, episodes, maxTicks,
    { resume: true, builder: new BuilderPolicy(undefined, true), planner: new BuildPlanner(undefined, true) });
  // pin the knob: every episode plays this arm, the other knobs their best
  // (run.pins survives the save reloads a readonly run does each episode)
  run.pins.set("buildOrder", arm);
  const knob = run.knobs.knobs.find(k => k.name === "buildOrder")!;
  for (const a of knob.arms) { a.n = a.key === arm ? 1 : 0; a.mean = a.key === arm ? 1 : 0; }
  const net: number[] = [], rcl: number[] = [], c: number[] = [], e: number[] = [], r: number[] = [], tw: number[] = [], dmg: number[] = [], lost: number[] = [];
  const picks: Record<string, number> = { container: 0, extension: 0, "road:swamp": 0, road: 0, tower: 0 };
  run.onEpisodeEnd = s => {
    net.push(s.netPerTick); rcl.push(s.rcl);
    c.push(s.built.container); e.push(s.built.extension); r.push(s.built.road); tw.push(s.built.tower); dmg.push(s.hostileDamage); lost.push(s.containersLost);
    for (const k of Object.keys(picks)) picks[k] += s.plannerPicks[k] ?? 0;
  };
  // the first startEpisode ran in the constructor with the unpinned knob: skip it
  while (net.length < episodes + 1) run.tick();
  net.shift(); rcl.shift(); c.shift(); e.shift(); r.shift(); tw.shift(); dmg.shift(); lost.shift();
  const built = `c${mean(c).toFixed(1)}/e${mean(e).toFixed(1)}/r${mean(r).toFixed(1)}/T${mean(tw).toFixed(1)} raid-dmg ${mean(dmg).toFixed(0)} lostC ${mean(lost).toFixed(1)}`;
  results.push({ arm, net: mean(net), rcl: mean(rcl), built });
  console.log(`${arm.padEnd(20)} net ${mean(net).toFixed(2)}/t  RCL ${mean(rcl).toFixed(1)}  built ${built}` +
              (arm === "learned" ? `  planner picks c${picks.container}/e${picks.extension}/x${picks["road:swamp"]}/r${picks.road}/T${picks.tower}` : "") +
              `  (${episodes} greedy episodes x ${maxTicks} ticks on ${room})`);
}
results.sort((a, b) => b.net - a.net);
console.log("\nranking: " + results.map(r => `${r.arm} ${r.net.toFixed(2)}`).join("  >  "));
