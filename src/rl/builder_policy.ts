// THE LEARNABLE BUILDER (Dennis, 2026-10-25).
//
// Why: on W47N5 the far source's container site sits 24 tiles and five
// swamp tiles from the spawn. A WORK/CARRY/MOVE builder refuelling at the
// spawn needs ~132 ticks per round trip to deliver 50 energy = 10 ticks of
// building, so two builders behaved like 0.15 of one. The builder class had
// no decision to make -- its refuel source and its site order were both
// hard-coded -- so there was nothing a policy could learn. This module
// gives the class a VOCABULARY and a STATE, and a tiny Q-table picks.
//
// The contract (the Track B split of labour):
//   * humans / the hub coder define the OPTIONS a builder may take and the
//     FEATURES it may look at; the table learns WHEN to use which;
//   * every feature is RELATIVE (fatigue-weighted path costs, fill state,
//     body size) -- no coordinate, no room name -- so the same table runs
//     in any room; the bot's roles.js mirrors this encoder byte for byte
//     and codegen_extract.ts ships the table + bucket edges in params.js;
//   * the reward is PER CLASS: construction progress this creep delivered
//     per tick of its life, minus its body's upkeep. Which SITE matters is a
//     colony question (an extension's value is a bigger spawn later), so
//     build ORDER stays a colony knob (BUILD_ORDERS) credited by the whole
//     episode's score, never mixed into this creep-level reward.
//
// Options are semi-MDP: one decision commits until the creep's abstract
// state changes (full/empty flip, a distance bucket crossed), so a 25-tick
// harvest or a 90-tick swamp crossing is ONE choice, credited once with the
// discounted return it produced. Per-tick re-deciding is how the colony
// agents learned the under-fill bug.
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";

export const BUILDER_OPTIONS = ["fetch_store", "fetch_source", "build"] as const;
export type BuilderOption = typeof BUILDER_OPTIONS[number];
export const OPT_FETCH_STORE = 0, OPT_FETCH_SOURCE = 1, OPT_BUILD = 2;

// Travel cost edges in FATIGUE units (entering plain 2, swamp 10, road 1 --
// the sim's moveCostGrid and the bot's PathFinder costs agree on these).
// 20 = ten plain tiles; 60 = a long walk or a few swamp tiles; 150 = the
// W47N5 swamp crossing (88) and worse.
export const COST_EDGES = [20, 60, 150];
export const NEAR_EDGES = [20, 60];      // creep -> site: near / mid / far
export const STORE_MIN = 50;             // a store counts when it holds a load
export const SPAWN_MIN = 250;            // the spawn counts when nearly full (loadIntent's rule)
export const OPTION_TICK_CAP = 200;      // a no-progress option ends here
export const Q_OPTIMISM = 50;            // initial Q of every untried (state, option)

export function costBucket(c: number, edges: number[] = COST_EDGES): number {
  if (!(c >= 0) || c === Infinity) return edges.length;
  for (let i = 0; i < edges.length; i++) if (c <= edges[i]) return i;
  return edges.length;
}

export type BuilderFeatures = {
  loaded: boolean;        // edge-triggered dump mode (full -> true, empty -> false)
  storeToSite: number;    // cost bucket: nearest usable energy store -> target site
  sourceToSite: number;   // cost bucket: nearest usable source -> target site
  meToSite: number;       // cost bucket (NEAR_EDGES): creep -> target site
  storeOk: boolean;       // some store holds >= STORE_MIN (spawn: >= SPAWN_MIN)
  sourceOk: boolean;      // some source has energy and a free harvest tile
  bigWork: boolean;       // >= 2 WORK parts (harvests a load in <= 13 ticks)
};

const N_COST = COST_EDGES.length + 1;   // 4
const N_NEAR = NEAR_EDGES.length + 1;   // 3
export const NUM_BUILDER_STATES = 2 * N_COST * N_COST * N_NEAR * 2 * 2 * 2;   // 768

export function encodeBuilderState(f: BuilderFeatures): number {
  let s = f.loaded ? 1 : 0;
  s = s * N_COST + f.storeToSite;
  s = s * N_COST + f.sourceToSite;
  s = s * N_NEAR + f.meToSite;
  s = s * 2 + (f.storeOk ? 1 : 0);
  s = s * 2 + (f.sourceOk ? 1 : 0);
  s = s * 2 + (f.bigWork ? 1 : 0);
  return s;
}

export function decodeBuilderState(s: number): BuilderFeatures {
  const bigWork = s % 2 === 1; s = Math.floor(s / 2);
  const sourceOk = s % 2 === 1; s = Math.floor(s / 2);
  const storeOk = s % 2 === 1; s = Math.floor(s / 2);
  const meToSite = s % N_NEAR; s = Math.floor(s / N_NEAR);
  const sourceToSite = s % N_COST; s = Math.floor(s / N_COST);
  const storeToSite = s % N_COST; s = Math.floor(s / N_COST);
  return { loaded: s === 1, storeToSite, sourceToSite, meToSite, storeOk, sourceOk, bigWork };
}

const COST_NAMES = ["near", "mid", "far", "remote"];
const NEAR_NAMES = ["near", "mid", "far"];
export function describeFeatures(f: BuilderFeatures): string {
  return `${f.loaded ? "LOADED" : "empty "} store->site ${COST_NAMES[f.storeToSite].padEnd(6)} ` +
    `source->site ${COST_NAMES[f.sourceToSite].padEnd(6)} me->site ${NEAR_NAMES[f.meToSite].padEnd(4)} ` +
    `${f.storeOk ? "store+" : "store-"} ${f.sourceOk ? "src+" : "src-"} ${f.bigWork ? "W2+" : "W1 "}`;
}

// Physical no-ops are unchoosable: a loaded creep can only build; an empty
// one fetches -- from a store only if one holds a load, from a source only
// if one is minable. With neither, both fetches stay open (idle is idle).
export function validOptions(f: BuilderFeatures): number[] {
  if (f.loaded) return [OPT_BUILD];
  const v: number[] = [];
  if (f.storeOk) v.push(OPT_FETCH_STORE);
  if (f.sourceOk) v.push(OPT_FETCH_SOURCE);
  return v.length ? v : [OPT_FETCH_STORE, OPT_FETCH_SOURCE];
}

// The three builder MODES selectable with EXTRACT_BUILDER (training compares
// them on a held-out room): "learned" = the Q-table; "store" = the legacy
// class (always refuel at piles/containers/spawn); "nearest" = the hand rule
// (harvest when source + site is the cheaper round trip) -- the baseline the
// table has to beat.
export type BuilderMode = "learned" | "store" | "nearest";
export function builderModeFromEnv(): BuilderMode {
  const m = (process.env.EXTRACT_BUILDER ?? "learned").toLowerCase();
  return m === "store" || m === "nearest" ? m : "learned";
}

// Raw costs the hand rule needs (the table only sees the buckets).
export type BuilderCosts = { meToStore: number; storeToSite: number; meToSource: number; sourceToSite: number };
export function handRuleOption(f: BuilderFeatures, c: BuilderCosts): number {
  if (f.loaded) return OPT_BUILD;
  if (!f.sourceOk) return OPT_FETCH_STORE;
  if (!f.storeOk) return OPT_FETCH_SOURCE;
  const viaStore = c.meToStore + c.storeToSite;
  const viaSource = c.meToSource + c.sourceToSite;
  return viaSource < viaStore ? OPT_FETCH_SOURCE : OPT_FETCH_STORE;
}

// ------------------------------------------------------------ build order
// Colony-level knob: which site the builders work. Arms are ORDERINGS, not
// sites, so they mean the same thing in every room.
// "container-ext-road" is Dennis's hypothesis (2026-10-25: extensions before
// roads); "learned" hands the class choice to the BuildPlanner
// (build_planner.ts), so the knob measures the learned planner against every
// fixed ordering on equal terms.
// "container-swamproad-ext-road" is Dennis's second hypothesis (2026-10-25
// afternoon): containers, then the swamp CROSSING (road sites on swamp tiles:
// a swamp road costs 1500, a plain one 300, so the price tells the terrain
// without a map), then extensions, then the remaining roads.
// "tower-first" (2026-10-25): Dennis's hypothesis once he placed a tower --
// a benchmark arm like the others; the planner ("learned") is the product.
export const BUILD_ORDERS = ["container-road-ext", "container-ext-road", "container-swamproad-ext-road", "ext-first", "tower-first",
                             "nearest-spawn", "cheapest", "learned"] as const;
export type BuildOrder = typeof BUILD_ORDERS[number];
export const SWAMP_ROAD_COST = 1500;
export const isSwampRoad = (s: SiteLike) => s.type === "road" && s.cost >= SWAMP_ROAD_COST;

// A site's BUCKET under an ordering: its class, except that the swamp-road
// ordering splits roads into "road:swamp" and "road". Buckets are what the
// colony names and what a builder samples inside (see per-builder choice).
export function siteBucket(s: SiteLike, order: BuildOrder): string {
  // the swamp-road ordering and the LEARNED planner both see roads as two buckets
  if ((order === "container-swamproad-ext-road" || order === "learned") && s.type === "road") return isSwampRoad(s) ? "road:swamp" : "road";
  return s.type;
}

const CLASS_RANK: Record<BuildOrder, Record<string, number>> = {
  "container-road-ext": { container: 0, road: 1, extension: 2, tower: 3 },
  "container-ext-road": { container: 0, extension: 1, road: 2, tower: 3 },
  "container-swamproad-ext-road": { container: 0, "road:swamp": 1, extension: 2, road: 3, tower: 4 },
  "ext-first": { extension: 0, container: 1, road: 2, tower: 3 },
  "tower-first": { tower: 0, container: 1, extension: 2, road: 3 },
  "nearest-spawn": {},
  "cheapest": {},
  "learned": {},
};

// Within one class (the planner's pick): nearest the spawn, then most finished.
export function pickSiteInClass<T extends SiteLike>(sites: T[], cls: string, spawn: { x: number; y: number }): T | null {
  return pickSite(sites.filter(s => s.type === cls), "nearest-spawn", spawn);
}

// PER-BUILDER SITE CHOICE (Dennis, 2026-10-25). The colony decides the CLASS
// (a bucket: the planner's pick, or the top class of a class ordering); each
// builder then picks its own site inside the bucket, scored by ITS travel
// cost to the site plus a bonus for progress already made, and sampled
// softmax-style so two builders spread instead of stacking. A deterministic
// colony-wide tie-break ("nearest the spawn") sent builders refuelling at
// the far container across the swamp to the spawn-side end of a road while
// the far-side end sat half built; with this rule a road grows from the
// energy side outward on its own -- the cheapest unbuilt tile is the one
// next to the last finished one, and the finished road is the way there.
export const SITE_COST_SCALE = 20;      // fatigue units per e-fold of preference (10 plain tiles)
export const SITE_PROGRESS_BONUS = 2;   // a finished site is e^2 more attractive than an untouched one
export const SITE_TEMPERATURE = 1;      // softmax temperature; 0 -> greedy
export const SITE_CANDIDATES = 8;       // nearest (chebyshev) candidates scored, bounds PathFinder work in the bot
const CLASS_ORDERS = new Set<string>(["container-road-ext", "container-ext-road", "container-swamproad-ext-road", "ext-first", "tower-first"]);

export function siteScore(cost: number, progress: number, total: number): number {
  return -(cost / SITE_COST_SCALE) + SITE_PROGRESS_BONUS * (total > 0 ? progress / total : 0);
}

// The bucket a fixed ordering implies: the class of its top site. Site-level
// orderings (nearest-spawn, cheapest) and "learned" (the planner) have none.
export function bucketClass<T extends SiteLike>(sites: T[], order: BuildOrder, spawn: { x: number; y: number }): string | null {
  if (!CLASS_ORDERS.has(order)) return null;
  const top = pickSite(sites, order, spawn);
  return top ? siteBucket(top, order) : null;
}

// Softmax sample over scored candidates; consumes exactly one rand() so the
// bot and the sim can be checked against each other with a seeded sequence.
export function sampleSite<T>(cands: { site: T; cost: number; progress: number; total: number }[],
                              rand: () => number = Math.random): T | null {
  const reachable = cands.filter(c => c.cost !== Infinity && c.cost >= 0);
  const pool = reachable.length ? reachable : cands;
  if (pool.length === 0) return null;
  const scores = pool.map(c => siteScore(c.cost, c.progress, c.total));
  const max = Math.max(...scores);
  if (SITE_TEMPERATURE <= 0) return pool[scores.indexOf(max)].site;
  const weights = scores.map(s => Math.exp((s - max) / SITE_TEMPERATURE));
  let r = rand() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < pool.length; i++) { r -= weights[i]; if (r <= 0) return pool[i].site; }
  return pool[pool.length - 1].site;
}

// The SITE_CANDIDATES nearest sites of a bucket to a position (chebyshev).
// `order` decides how sites fall into buckets ("learned" = plain classes).
export function nearestCandidates<T extends SiteLike>(sites: T[], bucket: string, pos: { x: number; y: number },
                                                      order: BuildOrder = "learned"): T[] {
  return sites.filter(s => siteBucket(s, order) === bucket)
    .map(s => ({ s, d: Math.max(Math.abs(s.x - pos.x), Math.abs(s.y - pos.y)) }))
    .sort((a, b) => a.d - b.d).slice(0, SITE_CANDIDATES).map(x => x.s);
}

export type SiteLike = { type: string; x: number; y: number; progress: number; cost: number };

// Pure: the one site the colony works next under `order`. Ties fall to the
// site nearest the spawn, then to the most-finished one.
export function pickSite<T extends SiteLike>(sites: T[], order: BuildOrder, spawn: { x: number; y: number }): T | null {
  if (sites.length === 0) return null;
  const rank = CLASS_RANK[order] ?? {};
  const cheb = (s: SiteLike) => Math.max(Math.abs(s.x - spawn.x), Math.abs(s.y - spawn.y));
  const key = (s: SiteLike): number[] => {
    const cls = rank[siteBucket(s, order)] ?? 9;
    const remaining = s.cost - s.progress;
    if (order === "nearest-spawn") return [cheb(s), remaining];
    if (order === "cheapest") return [remaining, cheb(s)];
    return [cls, cheb(s), remaining];
  };
  return sites.reduce((best, s) => {
    const a = key(s), b = key(best);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? s : best;
    return best;
  });
}

// ------------------------------------------------------------- the table
export type BuilderSave = {
  version: 1; episodes: number; savedAt: string;
  q: ReturnType<QLearner["toJSON"]>; visits: number[];
  costEdges: number[]; nearEdges: number[];
};

export class BuilderPolicy {
  readonly q: QLearner;
  visits = new Uint32Array(NUM_BUILDER_STATES);
  episodes = 0;               // episodes this table has trained through
  readonly file: string;
  readonly readonly: boolean;
  // this episode's option counts, for the research log
  picks: Record<BuilderOption, number> = { fetch_store: 0, fetch_source: 0, build: 0 };

  constructor(file = path.resolve(process.cwd(), "policies/builder_extract_q.json"), readonly = false) {
    this.file = file;
    this.readonly = readonly;
    // alpha 0.1: options are long and their returns noisy-ish; gamma 0.99:
    // a 130-tick swamp round trip must still see the build reward at its end
    // (0.99^130 = 0.27), while a 35-tick harvest-and-build sees 0.70 of it.
    // optimism 50: learned option values run 70-140 (smoke run 2026-10-25), so
    // untried options must start in that range or greed never probes them
    this.q = new QLearner(NUM_BUILDER_STATES, BUILDER_OPTIONS.length, 0.1, 0.99, Q_OPTIMISM);
    this.load();
  }

  // exploration decays with experience; the floor keeps rare states probed
  epsilon(): number { return this.readonly ? 0 : Math.max(0.05, 0.4 * Math.exp(-this.episodes / 150)); }

  choose(s: number, f: BuilderFeatures, epsilon: number): number {
    const valid = validOptions(f);
    if (Math.random() < epsilon) return valid[Math.floor(Math.random() * valid.length)];
    const vals = this.q.valuesFor(s);
    return valid.reduce((b, a) => vals[a] > vals[b] ? a : b);
  }

  update(s: number, a: number, reward: number, s2: number, done: boolean, gammaPow: number): void {
    if (this.readonly) return;
    this.visits[s]++;
    this.q.update(s, a, reward, s2, done, gammaPow);
  }

  resetPicks(): void { this.picks = { fetch_store: 0, fetch_source: 0, build: 0 }; }
  notePick(a: number): void { this.picks[BUILDER_OPTIONS[a]]++; }

  // Human-readable: every visited state, its best option and the Q row.
  table(limit = 24): string {
    const rows: { s: number; n: number }[] = [];
    for (let s = 0; s < NUM_BUILDER_STATES; s++) if (this.visits[s] > 0) rows.push({ s, n: this.visits[s] });
    rows.sort((a, b) => b.n - a.n);
    const lines = rows.slice(0, limit).map(({ s, n }) => {
      const f = decodeBuilderState(s);
      const vals = this.q.valuesFor(s);
      const valid = validOptions(f);
      const best = valid.reduce((b, a) => vals[a] > vals[b] ? a : b);
      return `  ${describeFeatures(f)}  -> ${BUILDER_OPTIONS[best].padEnd(12)} ` +
        `q[${vals.map(v => v.toFixed(1).padStart(6)).join(",")}]  n${n}`;
    });
    return `builder table (${rows.length} states visited, ${this.episodes} episodes):\n` + lines.join("\n");
  }

  // Which option the greedy table takes in the EMPTY states that matter:
  // the swamp dilemma in one line, for the training log.
  verdict(): string {
    const probe = (storeToSite: number, sourceToSite: number) => {
      const f: BuilderFeatures = { loaded: false, storeToSite, sourceToSite, meToSite: 0,
                                   storeOk: true, sourceOk: true, bigWork: false };
      const s = encodeBuilderState(f);
      if (this.visits[s] === 0) return "?";
      return BUILDER_OPTIONS[this.choose(s, f, 0)] === "fetch_source" ? "SRC" : "store";
    };
    return `empty@site: store-near/src-near ${probe(0, 0)}  store-far/src-near ${probe(2, 0)}  ` +
      `store-remote/src-near ${probe(3, 0)}  store-near/src-far ${probe(0, 2)}`;
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const out: BuilderSave = {
      version: 1, episodes: this.episodes, savedAt: new Date().toISOString(),
      q: this.q.toJSON(), visits: Array.from(this.visits), costEdges: COST_EDGES, nearEdges: NEAR_EDGES,
    };
    fs.writeFileSync(this.file, JSON.stringify(out));
  }

  load(): void {
    if (!fs.existsSync(this.file)) return;
    const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as BuilderSave;
    if (saved.q.numStates !== NUM_BUILDER_STATES || saved.q.numActions !== BUILDER_OPTIONS.length) return;   // encoder changed: start over
    this.q.q = Float64Array.from(saved.q.q);
    this.visits = Uint32Array.from(saved.visits ?? []);
    if (this.visits.length !== NUM_BUILDER_STATES) this.visits = new Uint32Array(NUM_BUILDER_STATES);
    this.episodes = saved.episodes ?? 0;
  }
}
