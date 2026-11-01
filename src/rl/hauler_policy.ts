// THE LEARNABLE HAULER (Dennis, 2026-10-25): the second learned class, same
// shape as the builder (builder_policy.ts).
//
// Why: on W47N5 both containers sat near empty while six upgraders crossed
// the swamp for 50-energy loads, and the one hauler shuttled 50 energy a
// trip from the far container to the spawn. The scripted hauler knows one
// trip -- nearest worthwhile store to the nearest base sink -- and never
// asks whether a load is worth the walk, nor whether the energy should go
// to the spawn or to a buffer beside the consumers. Those are the decisions
// this table learns.
//
// OPTIONS (whole trips):
//   load_nearest  the best amount/(1+distance) store (the legacy rule)
//   load_fullest  the store holding the most energy, however far
//   wait          stay put; a 30-energy pile across the swamp is not worth 130 ticks
//   dump_base     spawn / extension with free capacity (nearest)
//   dump_buffer   the BUFFER: the container nearest the controller, where
//                 upgraders and builders refuel without a trek
//   dump_tower    the TOWER holding the least energy: the room's repairer
//                 and defender. Until 2026-10-26 the tower was only reachable
//                 through the scripted base rule, which tops it up above its
//                 500 reserve ONLY when nothing else wants energy -- on the
//                 starved live room it sat at exactly 500 for a day, so it
//                 never repaired the half-decayed containers beside it.
// FEATURES (relative, no coordinates): fill state; how full the base is;
// how full the buffer is; the fullest store's amount and travel cost from
// the creep; a big-CARRY bit.
// REWARD (per class, per tick): energy delivered where it was NEEDED --
// base deliveries capped at the base's free capacity (the sim's spawn is a
// bottomless sink; the real one is not), container deposits weighted by
// (1 - fill before), container withdrawals charged at (1 - fill after) --
// minus body upkeep. A deposit+withdraw cycle nets zero, so the table cannot
// farm its own metric by shuttling energy in circles (that arbitrage bred
// every time hand prices were tried). Piles and ruins are free to take:
// ground energy decays, moving it is pure gain.
// MAINTENANCE SHAPING (Dennis, 2026-10-26: "reward the system when the tower
// is full consistently, penalize it when it's lacking; reward keeping all the
// structures repaired, penalize letting them decay too much"): every tick an
// open option also earns TOWER_FILL_W x (tower fill - TOWER_EDGES[1]) and
// REPAIR_W x (mean structure health - REPAIR_EDGE): positive while the tower
// is full and the structures sound, negative below. The state carries the
// tower's fill bucket and a repair-needed bit, so trading the tower off
// against base and buffer deliveries is learned, not written.
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";
import { COST_EDGES, costBucket, STORE_MIN } from "./builder_policy.js";

//   dump_link     (2026-11-01) the nearest LINK with room: a link teleports energy
//                 to another link (the link rule in extract.ts decides when and
//                 where), so a load dropped into the far-side link can be home
//                 a few ticks later without the walk
//   load_link     (2026-11-01) empty the RECEIVING link -- the one nearest the
//                 consumers, where the source links' energy arrives -- Dennis's
//                 design: miners fill the far link, haulers work the base side
export const HAULER_OPTIONS = ["load_nearest", "load_fullest", "wait", "dump_base", "dump_buffer", "dump_tower", "dump_link", "load_link"] as const;
export type HaulerOption = typeof HAULER_OPTIONS[number];
export const H_LOAD_NEAREST = 0, H_LOAD_FULLEST = 1, H_WAIT = 2, H_DUMP_BASE = 3, H_DUMP_BUFFER = 4, H_DUMP_TOWER = 5, H_DUMP_LINK = 6, H_LOAD_LINK = 7;
export const HAULER_OPTION_CAP = 200;
export const WAIT_TICKS = 50;              // a wait option lasts this long
export const BASE_EDGES = [0.5, 0.9];      // bank fill: hungry / topping up / full
export const BUFFER_EDGES = [0.25, 0.75];  // buffer fill: empty / partial / full
export const AMOUNT_EDGES = [STORE_MIN, 300];   // fullest store: nothing / a load / a haul
export const HAULER_Q_OPTIMISM = 30;
export const TOWER_EDGES = [0.5, 0.9];     // tower fill: low (under its 500 reserve) / partial / full-or-none
export const REPAIR_EDGE = 0.5;            // a decaying structure under half its hits "needs repair"
export const TOWER_FILL_W = 2;             // per-tick shaping weight on (tower fill - TOWER_EDGES[1])
export const REPAIR_W = 1;                 // per-tick shaping weight on (mean structure health - REPAIR_EDGE)

// The per-tick maintenance term (see the header). null = no tower / nothing
// that decays in the room, which neither earns nor costs anything.
export function maintenanceShaping(towerFrac: number | null, healthFrac: number | null): number {
  return (towerFrac === null ? 0 : TOWER_FILL_W * (towerFrac - TOWER_EDGES[1])) +
         (healthFrac === null ? 0 : REPAIR_W * (healthFrac - REPAIR_EDGE));
}
export { STORE_MIN };

export function levelBucket(frac: number, edges: number[]): number {
  for (let i = 0; i < edges.length; i++) if (frac < edges[i]) return i;
  return edges.length;
}

export type HaulerFeatures = {
  loaded: boolean;
  baseFill: number;      // 0 <50%, 1 <90%, 2 full  (spawn + extensions)
  bufferFill: number;    // 0 <25%, 1 <75%, 2 full or no buffer
  fullestAmount: number; // 0 < STORE_MIN, 1 < 300, 2 >= 300
  fullestCost: number;   // COST_EDGES bucket, creep -> fullest store
  bigCarry: boolean;     // >= 3 CARRY
  towerFill: number;     // 0 low (<50%), 1 partial (<90%), 2 full or no tower
  repairNeeded: boolean; // some decaying structure is under REPAIR_EDGE of its hits
  linkReady?: boolean;   // the receiving link holds a load (STORE_MIN+); absent = false
};
export const NUM_HAULER_STATES = 2 * 3 * 3 * 3 * (COST_EDGES.length + 1) * 2 * 3 * 2 * 2;   // 5184

export function encodeHaulerState(f: HaulerFeatures): number {
  let s = f.loaded ? 1 : 0;
  s = s * 3 + f.baseFill;
  s = s * 3 + f.bufferFill;
  s = s * 3 + f.fullestAmount;
  s = s * (COST_EDGES.length + 1) + f.fullestCost;
  s = s * 2 + (f.bigCarry ? 1 : 0);
  s = s * 3 + f.towerFill;
  s = s * 2 + (f.repairNeeded ? 1 : 0);
  s = s * 2 + (f.linkReady ? 1 : 0);
  return s;
}
export function decodeHaulerState(s: number): HaulerFeatures {
  const linkReady = s % 2 === 1; s = Math.floor(s / 2);
  const repairNeeded = s % 2 === 1; s = Math.floor(s / 2);
  const towerFill = s % 3; s = Math.floor(s / 3);
  const bigCarry = s % 2 === 1; s = Math.floor(s / 2);
  const n = COST_EDGES.length + 1;
  const fullestCost = s % n; s = Math.floor(s / n);
  const fullestAmount = s % 3; s = Math.floor(s / 3);
  const bufferFill = s % 3; s = Math.floor(s / 3);
  const baseFill = s % 3; s = Math.floor(s / 3);
  return { loaded: s === 1, baseFill, bufferFill, fullestAmount, fullestCost, bigCarry, towerFill, repairNeeded, linkReady };
}
const BASE_N = ["hungry", "topping", "full"], BUF_N = ["empty", "partial", "full/none"], AMT_N = ["nothing", "a load", "a haul"];
const COST_N = ["near", "mid", "far", "remote"], TOWER_N = ["low", "partial", "full/none"];
export function describeHauler(f: HaulerFeatures): string {
  return `${f.loaded ? "LOADED" : "empty "} base ${BASE_N[f.baseFill].padEnd(7)} buffer ${BUF_N[f.bufferFill].padEnd(9)} ` +
    `fullest ${AMT_N[f.fullestAmount].padEnd(7)} at ${COST_N[f.fullestCost].padEnd(6)} ${f.bigCarry ? "C3+" : "C<3"} ` +
    `tower ${TOWER_N[f.towerFill].padEnd(9)} ${f.repairNeeded ? "REPAIR" : "sound "} ${f.linkReady ? "LINK" : "link-"}`;
}

// Masking (physical no-ops unchoosable). `ctx` says what exists right now.
export type HaulerContext = { anyStore: boolean; baseFree: boolean; bufferFree: boolean; towerFree: boolean; linkFree?: boolean; linkLoad?: boolean };
export function validHaulerOptions(f: HaulerFeatures, ctx: HaulerContext): number[] {
  if (!f.loaded) {
    const v: number[] = [];
    if (ctx.anyStore) v.push(H_LOAD_NEAREST, H_LOAD_FULLEST);
    if (ctx.linkLoad) v.push(H_LOAD_LINK);
    v.push(H_WAIT);
    return v;
  }
  const v: number[] = [];
  if (ctx.baseFree) v.push(H_DUMP_BASE);
  if (ctx.bufferFree) v.push(H_DUMP_BUFFER);
  if (ctx.towerFree) v.push(H_DUMP_TOWER);
  if (ctx.linkFree) v.push(H_DUMP_LINK);
  return v.length ? v : [H_DUMP_BASE];
}

export type HaulerMode = "learned" | "store";
export function haulerModeFromEnv(): HaulerMode {
  return (process.env.EXTRACT_HAULER ?? "learned").toLowerCase() === "store" ? "store" : "learned";
}

export type HaulerSave = { version: 1; episodes: number; savedAt: string; q: ReturnType<QLearner["toJSON"]>; visits: number[] };

export class HaulerPolicy {
  readonly q: QLearner;
  visits = new Uint32Array(NUM_HAULER_STATES);
  episodes = 0;
  readonly file: string;
  readonly readonly: boolean;
  picks: Record<HaulerOption, number> = { load_nearest: 0, load_fullest: 0, wait: 0, dump_base: 0, dump_buffer: 0, dump_tower: 0, dump_link: 0, load_link: 0 };

  // EXTRACT_HAULER_Q: load a different table (evals compare an old one against the new)
  constructor(file = path.resolve(process.cwd(), process.env.EXTRACT_HAULER_Q ?? "policies/hauler_extract_q.json"), readonly = false) {
    this.file = file;
    this.readonly = readonly;
    this.q = new QLearner(NUM_HAULER_STATES, HAULER_OPTIONS.length, 0.1, 0.99, HAULER_Q_OPTIMISM);
    this.load();
  }

  epsilon(): number { return this.readonly ? 0 : Math.max(0.05, 0.4 * Math.exp(-this.episodes / 150)); }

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

  resetPicks(): void { this.picks = { load_nearest: 0, load_fullest: 0, wait: 0, dump_base: 0, dump_buffer: 0, dump_tower: 0, dump_link: 0, load_link: 0 }; }
  notePick(a: number): void { this.picks[HAULER_OPTIONS[a]]++; }

  table(limit = 24): string {
    const rows: { s: number; n: number }[] = [];
    for (let s = 0; s < NUM_HAULER_STATES; s++) if (this.visits[s] > 0) rows.push({ s, n: this.visits[s] });
    rows.sort((a, b) => b.n - a.n);
    const lines = rows.slice(0, limit).map(({ s, n }) => {
      const f = decodeHaulerState(s);
      const vals = this.q.valuesFor(s);
      const valid = f.loaded ? [H_DUMP_BASE, H_DUMP_BUFFER, H_DUMP_TOWER, H_DUMP_LINK] : [H_LOAD_NEAREST, H_LOAD_FULLEST, H_WAIT, H_LOAD_LINK];
      const best = valid.reduce((b, a) => vals[a] > vals[b] ? a : b);
      return `  ${describeHauler(f)}  -> ${HAULER_OPTIONS[best].padEnd(12)} q[${vals.map(v => v.toFixed(0).padStart(5)).join(",")}]  n${n}`;
    });
    return `hauler table (${rows.length} states visited, ${this.episodes} episodes):\n` + lines.join("\n");
  }

  // Dennis's two questions, answered from the table: loaded with the base
  // full and the buffer empty -- buffer or base? Empty with only a small
  // remote pile -- walk or wait?
  verdict(): string {
    const pick = (f: HaulerFeatures, valid: number[]) => {
      const s = encodeHaulerState(f);
      return this.visits[s] === 0 ? "?" : HAULER_OPTIONS[this.choose(s, valid, 0)];
    };
    const sound = { towerFill: 2, repairNeeded: false };
    const a = pick({ loaded: true, baseFill: 2, bufferFill: 0, fullestAmount: 1, fullestCost: 1, bigCarry: false, ...sound }, [H_DUMP_BASE, H_DUMP_BUFFER]);
    const b = pick({ loaded: true, baseFill: 0, bufferFill: 0, fullestAmount: 1, fullestCost: 1, bigCarry: false, ...sound }, [H_DUMP_BASE, H_DUMP_BUFFER]);
    const c = pick({ loaded: false, baseFill: 1, bufferFill: 1, fullestAmount: 0, fullestCost: 3, bigCarry: false, ...sound }, [H_LOAD_NEAREST, H_LOAD_FULLEST, H_WAIT]);
    const d = pick({ loaded: false, baseFill: 1, bufferFill: 1, fullestAmount: 2, fullestCost: 3, bigCarry: false, ...sound }, [H_LOAD_NEAREST, H_LOAD_FULLEST, H_WAIT]);
    // the live deadlock of 2026-10-26: base hungry, tower at its reserve, containers half-decayed
    const e = pick({ loaded: true, baseFill: 0, bufferFill: 0, fullestAmount: 1, fullestCost: 1, bigCarry: true, towerFill: 0, repairNeeded: true },
                   [H_DUMP_BASE, H_DUMP_BUFFER, H_DUMP_TOWER]);
    const g = pick({ loaded: true, baseFill: 0, bufferFill: 1, fullestAmount: 1, fullestCost: 1, bigCarry: true, towerFill: 1, repairNeeded: false },
                   [H_DUMP_BASE, H_DUMP_BUFFER, H_DUMP_TOWER]);
    return `loaded, base full, buffer empty: ${a}  |  loaded, base hungry, buffer empty: ${b}  |  ` +
      `empty, remote pile <50: ${c}  |  empty, remote haul >=300: ${d}  |  ` +
      `loaded, base hungry, tower LOW, repair needed: ${e}  |  loaded, base hungry, tower partial, sound: ${g}`;
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const out: HaulerSave = { version: 1, episodes: this.episodes, savedAt: new Date().toISOString(),
                              q: this.q.toJSON(), visits: Array.from(this.visits) };
    fs.writeFileSync(this.file, JSON.stringify(out));
  }

  load(): void {
    if (!fs.existsSync(this.file)) return;
    const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as HaulerSave;
    if (saved.q.numStates !== NUM_HAULER_STATES) return;
    if (saved.q.numActions === HAULER_OPTIONS.length) this.q.q = Float64Array.from(saved.q.q);
    else return;   // a different option set: train fresh (the link-aware table of 2026-11-01 started from zero)
    this.visits = Uint32Array.from(saved.visits ?? []);
    if (this.visits.length !== NUM_HAULER_STATES) this.visits = new Uint32Array(NUM_HAULER_STATES);
    this.episodes = saved.episodes ?? 0;
  }
}
