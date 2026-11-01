// THE BUILD PLANNER (Dennis, 2026-10-25): learn WHAT to build next.
//
// Fixed orderings (the buildOrder knob's arms) are rigid: "containers, then
// roads, then extensions" cannot say "containers first, then extensions
// while the spawn is capped, roads once the bank overflows". Dennis's own
// hunch -- extensions before roads -- is one more rigid ordering. This is
// the state-conditioned version: a colony-level policy that, whenever the
// builders need a new target, picks the structure CLASS to work from a
// small room-agnostic state, and is rewarded by the colony's own score
// (wealth created per tick, minus upkeep) over the option it chose.
//
// Why colony-level and not per creep: an extension's value is a bigger
// spawn budget later, a road's value is every future trip -- effects no
// builder's own reward can see. Why a class, not a site: sites are placed
// by the layout RULES (one container per source, the extension ring at
// RCL2, road corridors in batches); the planner decides which of those the
// labour goes to, and -- by never picking a class -- effectively whether to
// build it at all.
//
// An option = "work class X until one structure of that class completes",
// capped; semi-MDP like the builder. Features are fractions and bits, never
// counts or coordinates, so one table serves every room; the bot mirrors
// the encoder in roles.js and codegen_extract.ts ships the table.
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";

// The planner's choices are BUCKETS: the three structure classes, with roads
// split into the swamp crossing ("road:swamp" -- sites priced 1500) and the
// rest, so "crossing first, extensions, then the other roads" is one policy
// among many it can LEARN, not an ordering anyone wrote down. (Dennis,
// 2026-10-25: "the build order really should be learnable".)
// "tower" (2026-10-25, Dennis placed one): a tower shoots invaders and
// REPAIRS decaying containers -- it does not build (only WORK creeps do).
// The sim models both (harvest-triggered raids, container decay), so the
// planner learns from the colony's wealth what a tower is worth and when.
export const PLAN_CLASSES = ["container", "extension", "road:swamp", "road", "tower"] as const;
export type PlanClass = typeof PLAN_CLASSES[number];
export const PLANNER_OPTION_CAP = 1500;          // ticks; one creep lifetime
export const PLANNER_GAMMA = parseFloat(process.env.PLANNER_GAMMA ?? "0.9995");   // per tick; ~2000-tick horizon
export const BANK_CAPPED = 0.9;                  // spawn+extensions >= 90% full = energy idling

// fraction buckets: 0 none, 1 under half, 2 half or more, 3 all (or nothing to build)
export function fractionBucket(done: number, total: number): number {
  if (total <= 0 || done >= total) return 3;
  if (done <= 0) return 0;
  return done * 2 < total ? 1 : 2;
}

export type PlannerFeatures = {
  rcl: number;          // 0: RCL1, 1: RCL2, 2: RCL3+
  containers: number;   // fraction bucket of sources with a built container
  extensions: number;   // fraction bucket of this RCL's extension allowance built
  roads: number;        // fraction bucket of planned road tiles built
  bankCapped: boolean;  // spawn+extensions >= BANK_CAPPED full
  farWork: boolean;     // some source still lacks a container (miners carry)
  // a road site on SWAMP is open: the crossing is not yet paved. Lets the
  // planner say "crossing first, then extensions, then the rest" (Dennis's
  // 2026-10-25 hypothesis) -- a swamp road costs 1500, so price = terrain.
  swampRoad: boolean;
  tower: boolean;       // a tower stands (the room is defended and repaired)
};
export const NUM_PLANNER_STATES = 3 * 4 * 4 * 4 * 2 * 2 * 2 * 2;   // 3072

export function encodePlannerState(f: PlannerFeatures): number {
  let s = f.rcl;
  s = s * 4 + f.containers;
  s = s * 4 + f.extensions;
  s = s * 4 + f.roads;
  s = s * 2 + (f.bankCapped ? 1 : 0);
  s = s * 2 + (f.farWork ? 1 : 0);
  s = s * 2 + (f.swampRoad ? 1 : 0);
  s = s * 2 + (f.tower ? 1 : 0);
  return s;
}
export function decodePlannerState(s: number): PlannerFeatures {
  const tower = s % 2 === 1; s = Math.floor(s / 2);
  const swampRoad = s % 2 === 1; s = Math.floor(s / 2);
  const farWork = s % 2 === 1; s = Math.floor(s / 2);
  const bankCapped = s % 2 === 1; s = Math.floor(s / 2);
  const roads = s % 4; s = Math.floor(s / 4);
  const extensions = s % 4; s = Math.floor(s / 4);
  const containers = s % 4; s = Math.floor(s / 4);
  return { rcl: s, containers, extensions, roads, bankCapped, farWork, swampRoad, tower };
}
const FRAC = ["none", "<half", ">=half", "all"];
export function describePlanner(f: PlannerFeatures): string {
  return `RCL${f.rcl === 2 ? "3+" : f.rcl + 1} containers ${FRAC[f.containers].padEnd(6)} extensions ${FRAC[f.extensions].padEnd(6)} ` +
    `roads ${FRAC[f.roads].padEnd(6)} ${f.bankCapped ? "bank-FULL" : "bank-ok  "} ${f.farWork ? "miners-carry" : "            "} ` +
    `${f.swampRoad ? "swamp-road-open" : "               "} ${f.tower ? "tower" : "     "}`;
}

export type PlannerSave = { version: 1; episodes: number; savedAt: string; q: ReturnType<QLearner["toJSON"]>; visits: number[] };

export class BuildPlanner {
  readonly q: QLearner;
  visits = new Uint32Array(NUM_PLANNER_STATES);
  episodes = 0;
  readonly file: string;
  readonly readonly: boolean;
  picks: Record<PlanClass, number> = { container: 0, extension: 0, "road:swamp": 0, road: 0, tower: 0 };

  constructor(file = path.resolve(process.cwd(), "policies/build_planner_q.json"), readonly = false) {
    this.file = file;
    this.readonly = readonly;
    // optimism 0: option returns are wealth sums over ~2000 effective ticks
    // (thousands), room-dependent -- no fixed optimistic value fits, so
    // exploration is epsilon's job here
    this.q = new QLearner(NUM_PLANNER_STATES, PLAN_CLASSES.length, 0.1, PLANNER_GAMMA, 0);
    this.load();
  }

  epsilon(): number { return this.readonly ? 0 : Math.max(0.05, 0.3 * Math.exp(-this.episodes / 100)); }

  // valid = classes with an open site
  choose(s: number, valid: number[], epsilon: number): number {
    if (Math.random() < epsilon) return valid[Math.floor(Math.random() * valid.length)];
    const vals = this.q.valuesFor(s);
    return valid.reduce((b, a) => vals[a] > vals[b] ? a : b);
  }

  update(s: number, a: number, reward: number, s2: number, done: boolean, gammaPow: number): void {
    if (this.readonly) return;
    this.visits[s]++;
    this.q.update(s, a, reward, s2, done, gammaPow);
  }

  resetPicks(): void { this.picks = { container: 0, extension: 0, "road:swamp": 0, road: 0, tower: 0 }; }
  notePick(a: number): void { this.picks[PLAN_CLASSES[a]]++; }

  table(limit = 20): string {
    const rows: { s: number; n: number }[] = [];
    for (let s = 0; s < NUM_PLANNER_STATES; s++) if (this.visits[s] > 0) rows.push({ s, n: this.visits[s] });
    rows.sort((a, b) => b.n - a.n);
    const lines = rows.slice(0, limit).map(({ s, n }) => {
      const vals = this.q.valuesFor(s);
      const best = vals.indexOf(Math.max(...vals));
      return `  ${describePlanner(decodePlannerState(s))}  -> ${PLAN_CLASSES[best].padEnd(9)} ` +
        `q[${vals.map(v => v.toFixed(0).padStart(6)).join(",")}]  n${n}`;
    });
    return `planner table (${rows.length} states visited, ${this.episodes} episodes):\n` + lines.join("\n");
  }

  // The question Dennis asked, answered from the table: at RCL2 with all
  // containers up, nothing else built and the bank full -- extensions or roads?
  verdict(): string {
    const probe = (f: PlannerFeatures, label: string) => {
      const s = encodePlannerState(f);
      if (this.visits[s] === 0) return `${label}: unvisited`;
      const vals = this.q.valuesFor(s);
      return `${label}: ${PLAN_CLASSES[vals.indexOf(Math.max(...vals))]} (ext ${vals[1].toFixed(0)} vs crossing ${vals[2].toFixed(0)} vs road ${vals[3].toFixed(0)} vs tower ${vals[4].toFixed(0)}, n${this.visits[s]})`;
    };
    const base: PlannerFeatures = { rcl: 1, containers: 3, extensions: 0, roads: 0, bankCapped: true, farWork: false, swampRoad: true, tower: false };
    // the live room when Dennis placed the tower: RCL3, containers up, half the
    // extensions and the crossing open, no tower yet
    const live: PlannerFeatures = { rcl: 2, containers: 3, extensions: 1, roads: 1, bankCapped: false, farWork: false, swampRoad: true, tower: false };
    return probe(base, "RCL2, containers done, bank full, swamp crossing open") + "  |  " +
      probe({ ...base, swampRoad: false, roads: 1 }, "same, crossing paved") + "  |  " +
      probe(live, "RCL3, extensions <half, crossing open, tower site open") + "  |  " +
      probe({ ...live, bankCapped: true }, "same, bank full");
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const out: PlannerSave = { version: 1, episodes: this.episodes, savedAt: new Date().toISOString(),
                               q: this.q.toJSON(), visits: Array.from(this.visits) };
    fs.writeFileSync(this.file, JSON.stringify(out));
  }

  load(): void {
    if (!fs.existsSync(this.file)) return;
    const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as PlannerSave;
    if (saved.q.numStates !== NUM_PLANNER_STATES || saved.q.numActions !== PLAN_CLASSES.length) return;
    this.q.q = Float64Array.from(saved.q.q);
    this.visits = Uint32Array.from(saved.visits ?? []);
    if (this.visits.length !== NUM_PLANNER_STATES) this.visits = new Uint32Array(NUM_PLANNER_STATES);
    this.episodes = saved.episodes ?? 0;
  }
}
