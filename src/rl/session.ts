// ONE SETUP FOR EVERY COLONY RUN (Dennis, 2026-12-08: "the trainer and the server should run the same code;
// the only difference is the trainer trains policies and the server shows the result"). Training (train.ts,
// branches.ts), the test laps that pick the best tables, and the viewer (server.ts) all go through here:
//   parseRunArgs()       the shared command line: room, --ticks, --no-invaders, --invader-*, --build-priority
//   loadSaved/applySaved what a run starts from: tables, bodies, build order, defense plan (one loader)
//   configureColonySim() the sim's mode switches for colony play (one place, called by every TrainingRun)
// and trainer.ts's GreedyLap is the one way a policy PLAYS: the test lap scores it, the viewer shows it.
// Before this, each script had its own copy of these and they drifted: branches.ts ran without invaders,
// decay was never on, and the viewer replayed through the training loop instead of the test lap.
import fs from "node:fs";
import path from "node:path";
import {
  applyInvaderArgs, BUILD_PRIORITY, parseBuildPriority, setBuildPriority, setContainerDecay, setContainerPlacementMode, setContainerSpacing, setContainerTarget,
  setInvadersEnabled, setRepairSink, setTowerTarget, setUnifiedSlots,
} from "../sim/world.js";
import { BASE_STATES, SAFE_STATES, BUILDER_NUM_ACTIONS, GENERAL_NUM_ACTIONS, GENERAL_NUM_STATES, NUM_ACTIONS, NUM_STATES, TRANSPORTER_NUM_ACTIONS, UPGRADER_NUM_ACTIONS,
         setGeneralist } from "./env.js";
import { QLearner } from "./qlearn.js";
import { describeBuilderWalls, describeTowerFloor, parseBuilderWalls, parseTowerFloor, planFromJSON, setBuilderWalls, setTowerFloor, type DefensePlan } from "./defense.js";
import { workforceFromJSON, type WorkforcePlan } from "./workforce.js";
import { setWorkforcePlan } from "./governor.js";
import type { Policies } from "./trainer.js";

export const DEFAULT_TICKS = 25_000;

// ---------------------------------------------------------------- command line
export type RunArgs = { room: string; ticks: number; rest: string[] };

/** The command line every colony script shares. Applies the --invader-* flags and --no-invaders (as env vars,
 *  so child processes inherit them) and returns the room, the episode length, and the remaining args.
 *  --ticks takes "--ticks N" or "--ticks=N"; the room is the first *.json arg, else the newest rooms/*.live.json. */
export function parseRunArgs(argv: string[]): RunArgs {
  let rest = applyInvaderArgs(argv);
  // --generalist: one shared body-aware table for every creep (env.ts GENERALIST); an env var, so workers inherit it
  if (rest.includes("--generalist")) { setGeneralist(true); rest = rest.filter(a => a !== "--generalist"); }
  if (rest.includes("--no-invaders")) { process.env.INVADERS = "0"; rest = rest.filter(a => a !== "--no-invaders"); }
  let ticks = DEFAULT_TICKS;
  const i = rest.findIndex(a => a === "--ticks" || a.startsWith("--ticks="));
  if (i >= 0) {
    const inline = rest[i].includes("=");
    const v = inline ? rest[i].slice("--ticks=".length) : rest[i + 1];
    const n = Number(v);
    if (!v || !Number.isFinite(n) || n < 1) { console.error(`--ticks needs a tick count, got: ${v ?? "nothing"}`); process.exit(1); }
    ticks = Math.round(n);
    rest = rest.filter((_, j) => j !== i && (inline || j !== i + 1));
  }
  // --build-priority rampart,wall (or =...): these site types are built first, in this order; "none" clears it.
  // Not given: a --continue run / the viewer use the priority saved with the build order (applySaved).
  const b = rest.findIndex(a => a === "--build-priority" || a.startsWith("--build-priority="));
  if (b >= 0) {
    const inline = rest[b].includes("=");
    const v = inline ? rest[b].slice("--build-priority=".length) : rest[b + 1];
    const p = parseBuildPriority(v);
    if (!v || p === null) {
      console.error(`--build-priority needs site types from rampart, wall, road, extension, container, tower, storage, ` +
                    `link (comma-separated, highest first) or "none"; got: ${v ?? "nothing"}`);
      process.exit(1);
    }
    setBuildPriority(p);
    rest = rest.filter((_, j) => j !== b && (inline || j !== b + 1));
  }
  // --builder-walls off|<hits>|learn (rl/defense.ts): do builders raise ramparts/walls? Default off.
  const w = rest.findIndex(a => a === "--builder-walls" || a.startsWith("--builder-walls="));
  if (w >= 0) {
    const inline = rest[w].includes("=");
    const v = inline ? rest[w].slice("--builder-walls=".length) : rest[w + 1];
    const p = parseBuilderWalls(v);
    if (!v || p === undefined) {
      console.error(`--builder-walls needs off, a hit count (e.g. 10000), or learn; got: ${v ?? "nothing"}`);
      process.exit(1);
    }
    setBuilderWalls(p);
    rest = rest.filter((_, j) => j !== w && (inline || j !== w + 1));
  }
  // --tower-floor <hits>|learn (rl/defense.ts): the tower keeps ramparts/walls at least this high. Default 30k.
  const t = rest.findIndex(a => a === "--tower-floor" || a.startsWith("--tower-floor="));
  if (t >= 0) {
    const inline = rest[t].includes("=");
    const v = inline ? rest[t].slice("--tower-floor=".length) : rest[t + 1];
    const p = parseTowerFloor(v);
    if (!v || p === undefined) {
      console.error(`--tower-floor needs a hit count of at least 10000, or learn; got: ${v ?? "nothing"}`);
      process.exit(1);
    }
    setTowerFloor(p);
    rest = rest.filter((_, j) => j !== t && (inline || j !== t + 1));
  }
  console.log(`builders on walls/ramparts: ${describeBuilderWalls()}; tower floor: ${describeTowerFloor()}`);
  if (BUILD_PRIORITY.length) console.log(`build priority: ${BUILD_PRIORITY.join(" > ")} first, then the learned build order`);
  const room = rest.find(a => a.endsWith(".json") && !a.startsWith("--")) ?? newestLiveRoom();
  return { room, ticks, rest: rest.filter(a => a !== room) };
}

/** rooms/*.live.json with the newest modification time (the room we play now). */
export function newestLiveRoom(): string {
  const dir = path.resolve(process.cwd(), "rooms");
  const live = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith(".live.json")) : [];
  if (!live.length) {
    console.error("no room given and no rooms/*.live.json found: export one with scripts/export_room.py <ROOM> --live");
    process.exit(1);
  }
  live.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return path.join("rooms", live[0]);
}

// ---------------------------------------------------------------- saved policies
export type Saved = {
  policies: Policies;
  bodies?: unknown;                                  // policies/bodies.json (the body evolver's pools)
  buildOrder?: { order: string[]; mean: number };    // policies/build_order.json
  buildPriority?: string[];                          // ... and the --build-priority it was trained with
  defense?: { plan: DefensePlan; mean: number };     // policies/defense.json
  workforce?: { plan: WorkforcePlan; mean: number }; // policies/workforce.json
  loaded: string[];                                  // what was found, for the log line
};

const TABLES: [keyof Policies, string, number, number][] = [
  ["harvester", "harvester_q.json", NUM_STATES, NUM_ACTIONS],
  ["upgrader", "upgrader_q.json", NUM_STATES, UPGRADER_NUM_ACTIONS],
  ["builder", "builder_q.json", NUM_STATES, BUILDER_NUM_ACTIONS],
  ["transporter", "transporter_q.json", NUM_STATES, TRANSPORTER_NUM_ACTIONS],
  ["general", "general_q.json", GENERAL_NUM_STATES, GENERAL_NUM_ACTIONS],
];

/** Brings an older table up to today's layout, one step at a time (2026-12-11). Rows: a 24-state table (before the
 *  haulers bit) becomes 48 -- both the no-haulers and the haulers copy start as the old row. Columns, by role:
 *  upgrader [refuel, upgrade, flee] / builder [refuel, build, deliver, upgrade, flee] -> refuel becomes stored +
 *  harvest; harvester [harvest, deliver, upgrade, flee] or [.., build, flee] -> [harvest, feed, bank, upgrade, build,
 *  flee] with feed and bank starting at deliver's value and build at upgrade's. Null when it doesn't fit any step. */
export function migrateTable(key: string, old: QLearner, states: number, actions: number): QLearner | null {
  let q = old;
  if (q.numStates * 2 === states && q.numStates === SAFE_STATES) {
    const r = new QLearner(states, q.numActions, q.alpha, q.gamma);
    const half = q.numStates / 2, n = q.numActions;
    for (let s = 0; s < states; s++) {
      const d = s >= SAFE_STATES ? 1 : 0, base = s % BASE_STATES;
      r.q.set(q.q.slice((d * half + base) * n, (d * half + base) * n + n), s * n);
    }
    q = r;
  }
  if (q.numStates !== states) return null;
  const remap = (cols: number[]) => {
    const r = new QLearner(states, cols.length, q.alpha, q.gamma);
    for (let s = 0; s < states; s++) cols.forEach((c, a) => { r.q[s * cols.length + a] = q.q[s * q.numActions + c]; });
    return r;
  };
  if ((key === "upgrader" || key === "builder") && q.numActions + 1 === actions) q = remap([0, ...Array.from({ length: q.numActions }, (_, i) => i)]);
  if (key === "harvester" && q.numActions === 4 && actions === 6) q = remap([0, 1, 1, 2, 2, 3]);
  if (key === "harvester" && q.numActions === 5 && actions === 6) q = remap([0, 1, 1, 2, 3, 4]);
  // feed/bank start tied at deliver's value; break the tie with a 1-point nudge the table can unlearn: bank where a
  // transporter is alive (it'll move the energy on), feed where none is (nobody else will)
  if (key === "harvester" && old.numActions < 6 && actions === 6) {
    for (let s = 0; s < states; s++) q.q[s * 6 + ((s % SAFE_STATES) >= BASE_STATES ? 1 : 2)] -= 1;
  }
  return q.numActions === actions ? q : null;
}

/** Everything a run can start from in `dir` (policies/, policies/final/, a branch dir). Tables of a stale
 *  shape (an older state layout) are skipped: they would silently misbehave. Missing files are fine. */
export function loadSaved(dir: string, log = true): Saved {
  const out: Saved = { policies: {}, loaded: [] };
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  for (const [key, file, states, actions] of TABLES) {
    if (!has(file)) continue;
    let q: QLearner = QLearner.fromJSON(read(file));
    if (q.numStates !== states || q.numActions !== actions) {
      const m = migrateTable(key, q, states, actions);
      if (m) { if (log) console.log(`${file}: carried over to the current layout (${q.numStates}x${q.numActions} -> ${states}x${actions})`); q = m; }
    }
    if (q.numStates !== states || q.numActions !== actions) {
      if (log) console.log(`ignoring ${path.join(dir, file)}: stale table shape`);
      continue;
    }
    out.policies[key] = q;
    out.loaded.push(key);
  }
  if (has("bodies.json")) { out.bodies = read("bodies.json"); out.loaded.push("bodies"); }
  if (has("build_order.json")) {
    const b = read("build_order.json");
    const order = (b.order ?? []).map((o: { type: string; x: number; y: number }) => `${o.type}@${o.x},${o.y}`);
    if (order.length) { out.buildOrder = { order, mean: b.meanReward ?? 0 }; out.loaded.push("build order"); }
    if (Array.isArray(b.priority) && b.priority.length) { out.buildPriority = b.priority; out.loaded.push("build priority"); }
  }
  if (has("defense.json")) {
    const d = read("defense.json");
    out.defense = { plan: planFromJSON(d.plan), mean: d.meanReward ?? 0 };
    out.loaded.push("defense plan");
  }
  if (has("workforce.json")) {
    const d = read("workforce.json");
    out.workforce = { plan: workforceFromJSON(d.plan), mean: d.meanReward ?? 0 };
    out.loaded.push("workforce plan");
  }
  if (log) console.log(`loaded from ${dir}: ${out.loaded.join(", ") || "nothing"}`);
  return out;
}

/** Seeds a run with the saved bodies, build order and defense plan (the tables go in through the constructor). */
export function applySaved(run: {
  evolver: { pools: unknown };
  buildOrder: { pool: { order: string[]; sum: number; n: number }[] };
  defense: { pool: { plan: DefensePlan; sum: number; n: number }[] };
}, s: Saved): void {
  if (s.bodies) run.evolver.pools = s.bodies;
  if (s.buildOrder) run.buildOrder.pool = [{ order: s.buildOrder.order, sum: s.buildOrder.mean, n: 1 }];
  if (s.defense) run.defense.pool = [{ plan: s.defense.plan, sum: s.defense.mean, n: 1 }];
  if (s.workforce) setWorkforcePlan(s.workforce.plan);   // the governor's caps (sim and bot follow the same plan)
  // the saved build priority applies unless this command line set one (--build-priority, "none" included)
  if (s.buildPriority?.length && process.env.BUILD_PRIORITY === undefined) {
    setBuildPriority(s.buildPriority);
    console.log(`build priority (saved with the build order): ${s.buildPriority.join(" > ")} first`);
  }
}

// ---------------------------------------------------------------- the sim's mode for colony play
/** The sim's switches for COLONY PLAY: training, test laps and the viewer all run with these (placement-
 *  learning rounds, PLACE_LEARN=1, set their own). What they mean:
 *  - only the construction sites YOU placed exist (from the export); the sim's learned container/tower slots
 *    are dropped as sites only with PLACE_REPLAY=1 (the real bot never places them; 2026-12-06)
 *  - structures decay like the real game (roads, containers, ramparts) and get repaired (2026-12-06)
 *  - invaders on (--no-invaders / INVADERS=0 turns them off; --invader-* tunes them)
 *  - no repair-sink wall (a placement-training device) unless a replayed learned layout has a tower */
export function configureColonySim(learned: { slots: number; hasTower: boolean }): void {
  const replay = process.env.PLACE_REPLAY === "1";
  setUnifiedSlots(replay ? Math.min(6, learned.slots) : 0);
  setContainerTarget(0);
  setTowerTarget(0);
  setContainerSpacing(0);
  setContainerPlacementMode("site");
  setContainerDecay(true);
  setInvadersEnabled(true);
  setRepairSink(replay && learned.hasTower);
}
