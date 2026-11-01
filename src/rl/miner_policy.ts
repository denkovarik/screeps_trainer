// THE LEARNABLE MINER (Dennis, 2026-11-01): where a miner puts its harvest is
// LEARNED, not written. "The rule that the miners on the left side of the
// swamp deposit energy into the link has to be learned -- that's the whole
// point of this project."
//
// OPTIONS (each held for MINER_OPTION_TICKS, or until it cannot continue):
//   to_link       empty the store into the link beside the miner each tick
//   to_container  let the harvest land in the container under/beside it
//   carry_home    walk the load to the base (spawn / extensions / tower)
//   wait          stop mining for the option's ticks
// DROPPING IS LEARNED, NOT FORBIDDEN (Dennis, 2026-11-01: "not a hard rule --
// set up so they learn it, unless there is a reason to drop, like every
// container being full"): mining on while the link / container / store is full
// overflows onto the floor exactly as in the real game. A pile still holds
// energy (minus decay) where a waiting miner lets the source regenerate
// unmined -- energy lost for good. The reward charges a drop what the colony
// score charges (the pile's value minus DROP_W per energy): whether a drop ever
// beats waiting is then the score's verdict, not the miner's.
// FEATURES (relative, no coordinates): a link beside it and how full; whether
// that link can SEND now (another link nearer the consumers has room); the
// container's fill; whether the store is full; the base's fill; whether any
// hauler is alive.
// REWARD (per miner, per tick): energy deposited (or dropped), valued at what is left of
// it once it reaches the consumers -- minus the hauling it will still need
// (TRAVEL_W per tile x a round trip from where it was put, per HAUL_LOAD
// energy), minus the 3% link loss -- plus base deliveries at full value minus
// the miner's own walking (TRAVEL_W per tile), minus body upkeep. A deposit
// into a link that sends is worth almost a full unit; the same energy in a
// far container is worth less by the swamp crossing a hauler must make. All
// of it is measured from the room (travel costs), nothing names a tile.
import fs from "node:fs";
import path from "node:path";
import { QLearner } from "./qlearn.js";

export const MINER_OPTIONS = ["to_link", "to_container", "carry_home", "wait"] as const;
export type MinerOption = typeof MINER_OPTIONS[number];
export const M_TO_LINK = 0, M_TO_CONTAINER = 1, M_CARRY_HOME = 2, M_WAIT = 3;
export const MINER_OPTION_TICKS = 25;
export const FILL_EDGES = [0.5, 0.9];
export const HAUL_LOAD = 300;          // energy a hauler trip moves (the value scale of "hauling still needed")
export const MINER_Q_OPTIMISM = 30;
// (a drop is charged extract.ts DROP_W -- the colony score's own charge -- on top
// of the pile's value; a smaller miner-only charge taught dumping, 2026-11-01)

export function fillBucket(frac: number): number {
  for (let i = 0; i < FILL_EDGES.length; i++) if (frac < FILL_EDGES[i]) return i;
  return FILL_EDGES.length;
}

export type MinerFeatures = {
  linkAdj: boolean;     // a link within reach
  linkFill: number;     // 0 <50%, 1 <90%, 2 full or no link
  linkSends: boolean;   // that link has somewhere to send (a link nearer the consumers with room)
  contFill: number;     // container under/beside: 0 <50%, 1 <90%, 2 full or none
  storeFull: boolean;   // the next harvest would not fit in its own store
  baseFill: number;     // spawn + extensions: 0 <50%, 1 <90%, 2 full
  haulers: boolean;     // any hauler alive
};
export const NUM_MINER_STATES = 2 * 3 * 2 * 3 * 2 * 3 * 2;   // 432

export function encodeMinerState(f: MinerFeatures): number {
  let s = f.linkAdj ? 1 : 0;
  s = s * 3 + f.linkFill;
  s = s * 2 + (f.linkSends ? 1 : 0);
  s = s * 3 + f.contFill;
  s = s * 2 + (f.storeFull ? 1 : 0);
  s = s * 3 + f.baseFill;
  s = s * 2 + (f.haulers ? 1 : 0);
  return s;
}
export function decodeMinerState(s: number): MinerFeatures {
  const haulers = s % 2 === 1; s = Math.floor(s / 2);
  const baseFill = s % 3; s = Math.floor(s / 3);
  const storeFull = s % 2 === 1; s = Math.floor(s / 2);
  const contFill = s % 3; s = Math.floor(s / 3);
  const linkSends = s % 2 === 1; s = Math.floor(s / 2);
  const linkFill = s % 3; s = Math.floor(s / 3);
  return { linkAdj: s === 1, linkFill, linkSends, contFill, storeFull, baseFill, haulers };
}
const FILL_N = ["low", "half", "full"];
export function describeMiner(f: MinerFeatures): string {
  return `${f.linkAdj ? `link ${FILL_N[f.linkFill].padEnd(4)} ${f.linkSends ? "sends" : "stuck"}` : "no link        "} ` +
    `cont ${FILL_N[f.contFill].padEnd(4)} ${f.storeFull ? "FULL " : "room "} base ${FILL_N[f.baseFill].padEnd(4)} ${f.haulers ? "haulers" : "NO-HAULERS"}`;
}

// What exists right now (masking physical no-ops).
export type MinerContext = { link: boolean; container: boolean; carries: boolean; hasEnergy: boolean };
export function validMinerOptions(ctx: MinerContext): number[] {
  const v: number[] = [];
  if (ctx.link) v.push(M_TO_LINK);
  if (ctx.container) v.push(M_TO_CONTAINER);
  if (ctx.carries && ctx.hasEnergy) v.push(M_CARRY_HOME);
  v.push(M_WAIT);
  return v;
}

export type MinerMode = "learned" | "rule";
export function minerModeFromEnv(): MinerMode {
  return (process.env.EXTRACT_MINER ?? "learned").toLowerCase() === "rule" ? "rule" : "learned";
}

export type MinerSave = { version: 1; episodes: number; savedAt: string; q: ReturnType<QLearner["toJSON"]>; visits: number[] };

export class MinerPolicy {
  readonly q: QLearner;
  visits = new Uint32Array(NUM_MINER_STATES);
  episodes = 0;
  readonly file: string;
  readonly readonly: boolean;
  picks: Record<MinerOption, number> = { to_link: 0, to_container: 0, carry_home: 0, wait: 0 };

  constructor(file = path.resolve(process.cwd(), "policies/miner_extract_q.json"), readonly = false) {
    this.file = file;
    this.readonly = readonly;
    this.q = new QLearner(NUM_MINER_STATES, MINER_OPTIONS.length, 0.1, 0.99, MINER_Q_OPTIMISM);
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

  resetPicks(): void { this.picks = { to_link: 0, to_container: 0, carry_home: 0, wait: 0 }; }
  notePick(a: number): void { this.picks[MINER_OPTIONS[a]]++; }

  table(limit = 16): string {
    const rows: { s: number; n: number }[] = [];
    for (let s = 0; s < NUM_MINER_STATES; s++) if (this.visits[s] > 0) rows.push({ s, n: this.visits[s] });
    rows.sort((a, b) => b.n - a.n);
    const lines = rows.slice(0, limit).map(({ s, n }) => {
      const f = decodeMinerState(s);
      const vals = this.q.valuesFor(s);
      const valid = validMinerOptions({ link: f.linkAdj, container: true, carries: true, hasEnergy: true });
      const best = valid.reduce((b, a) => vals[a] > vals[b] ? a : b);
      return `  ${describeMiner(f)}  -> ${MINER_OPTIONS[best].padEnd(12)} q[${vals.map(v => v.toFixed(0).padStart(5)).join(",")}]  n${n}`;
    });
    return `miner table (${rows.length} states visited, ${this.episodes} episodes):\n` + lines.join("\n");
  }

  // The question Dennis asked: beside a link that can send, with haulers alive
  // and a container half full -- link or container?
  verdict(): string {
    const pick = (f: MinerFeatures, valid: number[]) => {
      const s = encodeMinerState(f);
      return this.visits[s] === 0 ? "?" : MINER_OPTIONS[this.choose(s, valid, 0)];
    };
    const all = [M_TO_LINK, M_TO_CONTAINER, M_CARRY_HOME, M_WAIT];
    const a = pick({ linkAdj: true, linkFill: 0, linkSends: true, contFill: 1, storeFull: false, baseFill: 1, haulers: true }, all);
    const b = pick({ linkAdj: true, linkFill: 2, linkSends: false, contFill: 1, storeFull: true, baseFill: 1, haulers: true }, all);
    const c = pick({ linkAdj: false, linkFill: 2, linkSends: false, contFill: 0, storeFull: false, baseFill: 1, haulers: true }, [M_TO_CONTAINER, M_CARRY_HOME, M_WAIT]);
    const d = pick({ linkAdj: true, linkFill: 0, linkSends: true, contFill: 1, storeFull: true, baseFill: 0, haulers: false }, all);
    return `beside a sending link: ${a}  |  link full and stuck: ${b}  |  no link: ${c}  |  no haulers, base hungry: ${d}`;
  }

  save(): void {
    if (this.readonly) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const out: MinerSave = { version: 1, episodes: this.episodes, savedAt: new Date().toISOString(),
                             q: this.q.toJSON(), visits: Array.from(this.visits) };
    fs.writeFileSync(this.file, JSON.stringify(out));
  }

  load(): void {
    if (!fs.existsSync(this.file)) return;
    const saved = JSON.parse(fs.readFileSync(this.file, "utf8")) as MinerSave;
    if (saved.q.numStates !== NUM_MINER_STATES || saved.q.numActions !== MINER_OPTIONS.length) return;
    this.q.q = Float64Array.from(saved.q.q);
    this.visits = Uint32Array.from(saved.visits ?? []);
    if (this.visits.length !== NUM_MINER_STATES) this.visits = new Uint32Array(NUM_MINER_STATES);
    this.episodes = saved.episodes ?? 0;
  }
}
