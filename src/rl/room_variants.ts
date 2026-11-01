// Room VARIANTS for cross-room training (2026-10-25). A table that only ever
// saw W47N5 can fit W47N5; the builder's claim is "general", so it trains on
// several geometries and is judged on one it never saw. Real captures are
// few (W47N5, W3N4, E15S48), so this makes more: the SAME terrain with the
// spawn (and controller) relocated to another reachable plain tile. Every
// distance, every swamp crossing, every container tile changes; the terrain
// stays a real Screeps room. Mirrors/rotations would be useless here -- the
// builder's features are relative, so a mirrored room is the same room.
//
//   npx tsx src/rl/room_variants.ts rooms/W47N5.live.json [count] [--seed N]
// writes rooms/variants/<room>.v<k>.json (static exports: no creeps, no
// sites, no ruins -- a bare start, like a fresh claim). Deterministic per seed.
import fs from "node:fs";
import path from "node:path";
import type { RoomExport } from "../shared.js";
import { bfsDistanceField, idx } from "../sim/path.js";

const args = process.argv.slice(2);
const src = args.find(a => a.endsWith(".json")) ?? "rooms/W47N5.live.json";
const count = parseInt(args.find(a => /^\d+$/.test(a)) ?? "4", 10);
const seedFlag = args.indexOf("--seed");
let seed = seedFlag !== -1 ? parseInt(args[seedFlag + 1], 10) : 7;
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

const room = JSON.parse(fs.readFileSync(src, "utf8")) as RoomExport;
const base = path.basename(src).replace(/\.live\.json$|\.json$/, "");
const terrain = Uint8Array.from(room.terrain, ch => Number(ch));
const nav = Uint8Array.from(terrain, t => (t === 1 ? 1 : 0));
for (const s of room.sources) nav[idx(s.x, s.y)] = 1;

// candidate spawn tiles: plain, interior, reachable from every source, not
// hugging a source (>= 6 tiles) and not absurdly far (<= 30 from the nearest)
const fields = room.sources.map(s => bfsDistanceField(nav, s.x, s.y));
const cands: { x: number; y: number }[] = [];
for (let y = 3; y < 47; y++) for (let x = 3; x < 47; x++) {
  if (terrain[idx(x, y)] !== 0) continue;
  const ds = fields.map(f => f[idx(x, y)]);
  if (ds.some(d => d < 0)) continue;
  const nearest = Math.min(...ds);
  if (nearest < 6 || nearest > 30) continue;
  cands.push({ x, y });
}
if (cands.length === 0) throw new Error("no candidate spawn tiles");

const outDir = path.resolve(process.cwd(), "rooms", "variants");
fs.mkdirSync(outDir, { recursive: true });
const spawnDist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const orig = room.structures.find(s => s.type === "spawn")!;
for (let k = 1; k <= count; k++) {
  // far from the original spawn and from earlier variants, so the set spans the room
  let pick = cands[Math.floor(rand() * cands.length)];
  for (let tries = 0; tries < 40 && spawnDist(pick, orig) < 10; tries++) pick = cands[Math.floor(rand() * cands.length)];
  // the controller goes 4-7 tiles from the new spawn on a plain tile
  const ctrlCands = cands.filter(c => { const d = spawnDist(c, pick); return d >= 4 && d <= 7; });
  const ctrl = ctrlCands.length ? ctrlCands[Math.floor(rand() * ctrlCands.length)] : pick;
  const variant: RoomExport = {
    roomName: `${base}.v${k}`,
    time: room.time,
    terrain: room.terrain,
    sources: room.sources,
    controller: { ...room.controller, x: ctrl.x, y: ctrl.y, level: 1, progress: 0 },
    structures: [{ id: `spawn-v${k}`, type: "spawn", x: pick.x, y: pick.y, hits: 5000 }],
  };
  const out = path.join(outDir, `${base}.v${k}.json`);
  fs.writeFileSync(out, JSON.stringify(variant));
  const dSrc = room.sources.map(s => fields[room.sources.indexOf(s)][idx(pick.x, pick.y)]).join("/");
  console.log(`${out}: spawn ${pick.x},${pick.y} (source distances ${dSrc}), controller ${ctrl.x},${ctrl.y}`);
}
