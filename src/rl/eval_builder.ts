// Does the LEARNED builder beat the hand rule -- on a room it never trained
// on? Greedy episodes (no exploration, nothing saved) of the three builder
// modes on the same room, same knobs/bodies, reporting the class's own
// efficiency (construction progress per builder-tick) AND the colony score
// (net energy/tick), since a builder that farms its own metric at the
// colony's expense is not a win.
//   npx tsx src/rl/eval_builder.ts rooms/X.json [--episodes 5] [--ticks 20000] [--modes store,nearest,learned]
import { ExtractRun } from "./extract.js";
import { BuilderPolicy, type BuilderMode } from "./builder_policy.js";

const args = process.argv.slice(2);
const room = args.find(a => a.endsWith(".json")) ?? "rooms/W3N4.json";
const flag = (name: string, dflt: string) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : dflt; };
const episodes = parseInt(flag("--episodes", "5"), 10);
const maxTicks = parseInt(flag("--ticks", "20000"), 10);
const modes = flag("--modes", "store,nearest,learned").split(",") as BuilderMode[];

type Row = { mode: string; eff: number[]; net: number[]; built: number[]; src: number[]; store: number[] };
const rows: Row[] = [];
for (const mode of modes) {
  process.env.EXTRACT_BUILDER = mode;
  process.env.EXTRACT_READONLY = "1";   // never write the saves from an evaluation
  const builder = new BuilderPolicy(undefined, true);
  const run = new ExtractRun(room, episodes, maxTicks, { resume: true, builder });
  const row: Row = { mode, eff: [], net: [], built: [], src: [], store: [] };
  run.onEpisodeEnd = s => {
    row.eff.push(s.builderEff); row.net.push(s.netPerTick);
    row.built.push(s.built.container + s.built.road + s.built.extension);
    row.src.push(s.builderPicks.fetch_source); row.store.push(s.builderPicks.fetch_store);
  };
  while (row.eff.length < episodes) run.tick();
  rows.push(row);
  const m = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  console.log(`${mode.padEnd(8)} builder eff ${m(row.eff).toFixed(3)}/t  net ${m(row.net).toFixed(2)}/t  ` +
              `built ${m(row.built).toFixed(1)} structures  refuels store ${m(row.store).toFixed(0)} / source ${m(row.src).toFixed(0)}  ` +
              `(${episodes} greedy episodes x ${maxTicks} ticks on ${room})`);
}
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const base = rows.find(r => r.mode === "nearest") ?? rows[0];
const learned = rows.find(r => r.mode === "learned");
if (learned && base !== learned) {
  const d = mean(learned.eff) - mean(base.eff);
  console.log(`\nlearned vs ${base.mode}: builder eff ${d >= 0 ? "+" : ""}${d.toFixed(3)}/t, ` +
              `net ${(mean(learned.net) - mean(base.net)).toFixed(2)}/t`);
}
