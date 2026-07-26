// Headless placement training at FULL sim speed -- the real learning loop.
// The viewer never slows this down: it runs separately in PLACE_READONLY
// showcase mode, replaying whatever this process has learned so far.
//
//   PLACE_ROUND=1 npx tsx src/rl/train_place.ts rooms/W3N4.live.json --episodes=400
//
// Colony behavior is held STABLE during placement training (the human's
// non-stationarity concern): creep Q-tables load from policies/ and train
// with near-zero exploration, and NOTHING but placement state is saved --
// so fitness differences between episodes mean placement differences.
import fs from "node:fs";
import { TrainingRun, type Policies } from "./trainer.js";
import { QLearner } from "./qlearn.js";
import {
  NUM_STATES, NUM_ACTIONS, UPGRADER_NUM_ACTIONS, BUILDER_NUM_ACTIONS,
  TRANSPORTER_NUM_ACTIONS,
} from "./env.js";

const argv = process.argv.slice(2);
const roomArg = argv.find(a => !a.startsWith("--")) ?? "rooms/W3N4.live.json";
const episodes = parseInt(
  argv.find(a => a.startsWith("--episodes="))?.split("=")[1] ?? "400", 10);
const maxTicks = parseInt(
  argv.find(a => a.startsWith("--ticks="))?.split("=")[1] ?? "3200", 10);

function loadPolicy(file: string, states: number, actions: number): QLearner {
  const q = new QLearner(states, actions);
  try {
    const saved = JSON.parse(fs.readFileSync(`policies/${file}`, "utf8"));
    Object.assign(q, saved);
  } catch { /* untrained role: starts fresh but epsilon is tiny anyway */ }
  return q;
}

const policies: Policies = {
  harvester: loadPolicy("harvester_q.json", NUM_STATES, NUM_ACTIONS),
  upgrader: loadPolicy("upgrader_q.json", NUM_STATES, UPGRADER_NUM_ACTIONS),
  builder: loadPolicy("builder_q.json", NUM_STATES, BUILDER_NUM_ACTIONS),
  transporter: loadPolicy("transporter_q.json", NUM_STATES, TRANSPORTER_NUM_ACTIONS),
};

// epsilon ~0: creeps act greedily on their trained tables; freezeHarvester
// keeps the flagship policy from drifting mid-experiment.
const evalMode = argv.includes("--eval");
// this is THE placement learner: only here does placement explore/report
if (!evalMode) process.env.PLACE_LEARN = "1";

const run = new TrainingRun(roomArg, episodes, maxTicks, policies, 0.05,
                            false, true);
if (!evalMode) {
  run.placeEvolver.round = process.env.PLACE_ROUND ?? "1";
  run.placeEvolver.save(); // the showcase's progress line shows the round live
}

import { writeProgress } from "./place.js";
// ladder order: 1, 2, joint2, 3, joint3, 4, joint4, 5, joint5  (9 rounds)
const LADDER = ["slot1", "slot2", "sjoint2", "slot3", "sjoint3",
                "slot4", "sjoint4", "slot5", "sjoint5", "slot6", "sjoint6"];
const ROUND_INDEX: Record<string, number> = Object.fromEntries(
  LADDER.map((r, i) => [r, i + 1]));
ROUND_INDEX["joint"] = ROUND_INDEX["joint2"];
const roundName = process.env.PLACE_ROUND ?? "1";
const progress = (done = false) => writeProgress(run.placeEvolver.room, {
  round: roundName, roundIndex: ROUND_INDEX[roundName] ?? 1,
  roundsTotal: LADDER.length,
  // the round advances on SURVIVING episodes only (the human's rule)
  episode: Math.min(run.survivedEpisodes, episodes), episodes,
  at: Date.now(), done,
});
progress();
const t0 = Date.now();
let lastLog = 0;
// --eval: measure the CURRENT learned layout (run with PLACE_READONLY=1
// PLACE_EVAL=1) -- N greedy episodes, report mean +/- sd of wealth/tick.
const evalFits: number[] = [];

run.onEpisodeEnd = () => {
  if (evalMode) {
    const w = run.env.world;
    evalFits.push((w.energyDelivered + w.energyUpgraded + w.builtValue
                   - w.hostileDamage) / Math.max(1, run.env.maxTicks));
    return;
  }
  progress();
  const ep = run.episode;
  if (ep - lastLog >= 25 || ep >= episodes) {
    lastLog = ep;
    const secs = (Date.now() - t0) / 1000;
    const s1 = run.placeEvolver.best(1);
    const s2 = run.placeEvolver.best(2);
    console.log(
      `ep ${ep} alive=${run.survivedEpisodes}/${episodes} ` +
      `(${(ep / secs).toFixed(1)}/s) ` +
      `trials=${run.placeEvolver.trials} ` +
      `best1=${s1 ? `(${s1.x},${s1.y}) f=${s1.fitness.toFixed(2)} v${s1.visits}` : "-"} ` +
      `best2=${s2 ? `(${s2.x},${s2.y}) f=${s2.fitness.toFixed(2)} v${s2.visits}` : "-"}`);
  }
};
while (!run.finished) run.tick();
if (evalMode) {
  const n = evalFits.length;
  const mean = evalFits.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const sd = Math.sqrt(evalFits.reduce((a, b) => a + (b - mean) ** 2, 0)
                       / Math.max(1, n - 1));
  console.log(`EVAL n=${n} mean=${mean.toFixed(3)} sd=${sd.toFixed(3)}`);
} else {
  progress(true);
  console.log(`done: ${episodes} episodes in ${((Date.now() - t0) / 1000).toFixed(0)}s; ` +
              `placement state saved for room (creep policies NOT saved -- by design)`);
}
