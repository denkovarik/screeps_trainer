// Does the LEARNED hauler beat the scripted one? Greedy episodes (no
// exploration, nothing saved) of both hauler modes on one room with its
// saved knobs/bodies: the class's own need-weighted delivery per hauler-tick,
// the colony score, and how much got upgraded (the consumers the buffer is
// meant to serve).
//   npx tsx src/rl/eval_hauler.ts rooms/X.json [--episodes 10] [--ticks 20000]
import { ExtractRun } from "./extract.js";
import { BuilderPolicy } from "./builder_policy.js";
import { BuildPlanner } from "./build_planner.js";
import { HaulerPolicy, type HaulerMode } from "./hauler_policy.js";

const args = process.argv.slice(2);
const room = args.find(a => a.endsWith(".json")) ?? "rooms/W47N5.live.json";
const flag = (name: string, dflt: string) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : dflt; };
const episodes = parseInt(flag("--episodes", "10"), 10);
const maxTicks = parseInt(flag("--ticks", "20000"), 10);
const modes = flag("--modes", "store,learned").split(",") as HaulerMode[];

process.env.EXTRACT_READONLY = "1";
delete process.env.EXTRACT_PLANNER;
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const rows: { mode: string; eff: number; net: number; upg: number; tfill: number; health: number }[] = [];
for (const mode of modes) {
  process.env.EXTRACT_HAULER = mode;
  const run = new ExtractRun(room, episodes, maxTicks, { resume: true,
    builder: new BuilderPolicy(undefined, true), planner: new BuildPlanner(undefined, true), hauler: new HaulerPolicy(undefined, true) });
  const eff: number[] = [], net: number[] = [], upg: number[] = [], tfill: number[] = [], health: number[] = [];
  const picks = { load_nearest: 0, load_fullest: 0, wait: 0, dump_base: 0, dump_buffer: 0, dump_tower: 0 };
  run.onEpisodeEnd = s => {
    eff.push(s.haulerEff); net.push(s.netPerTick); upg.push(s.upgraded / s.ticks);
    if (s.towerFillAvg >= 0) tfill.push(s.towerFillAvg);
    if (s.healthAvg >= 0) health.push(s.healthAvg);
    for (const k of Object.keys(picks) as (keyof typeof picks)[]) picks[k] += s.haulerPicks[k] ?? 0;
  };
  while (eff.length < episodes) run.tick();
  const pct = (a: number[]) => a.length ? `${Math.round(mean(a) * 100)}%` : "-";
  rows.push({ mode, eff: mean(eff), net: mean(net), upg: mean(upg), tfill: tfill.length ? mean(tfill) : -1, health: health.length ? mean(health) : -1 });
  console.log(`${mode.padEnd(8)} hauler eff ${mean(eff).toFixed(3)}/t  net ${mean(net).toFixed(2)}/t  upgraded ${mean(upg).toFixed(2)}/t  ` +
              `tower-fill ${pct(tfill)}  health ${pct(health)}` +
              (mode === "learned" ? `  picks near${picks.load_nearest}/full${picks.load_fullest}/wait${picks.wait}/base${picks.dump_base}/buffer${picks.dump_buffer}/tower${picks.dump_tower}` : "") +
              `  (${episodes} greedy episodes x ${maxTicks} ticks on ${room})`);
}
const a = rows.find(r => r.mode === "learned"), b = rows.find(r => r.mode === "store");
if (a && b) console.log(`\nlearned vs store: hauler eff ${(a.eff - b.eff >= 0 ? "+" : "")}${(a.eff - b.eff).toFixed(3)}/t, ` +
                        `net ${(a.net - b.net).toFixed(2)}/t, upgraded ${(a.upg - b.upg).toFixed(2)}/t, ` +
                        `tower-fill ${a.tfill >= 0 && b.tfill >= 0 ? `${Math.round((a.tfill - b.tfill) * 100)}%` : "-"}, ` +
                        `health ${a.health >= 0 && b.health >= 0 ? `${Math.round((a.health - b.health) * 100)}%` : "-"}`);
