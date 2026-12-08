// THE HIGH-QUALITY LOOK (Dennis, 2026-12-08: "I think we can get ours to look way better" -- our own style, not
// the game's). Drawing helpers the renderer's "high" quality uses; "low" keeps the flat classic look. Every
// function takes the context and the tile size, so this file holds no state.
import type { BodyCounts } from "./frame.js";

const W = 50;

// deterministic per-tile noise in [-1, 1] (no flicker between frames)
function hash2(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (((h ^ (h >>> 16)) >>> 0) / 4294967295) * 2 - 1;
}

const tAt = (t: string, x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= W ? 1 : (t.charCodeAt(y * W + x) - 48) & 3);
const isWall = (t: string, x: number, y: number) => (tAt(t, x, y) & 1) === 1;

/** The terrain, drawn once into an offscreen canvas (size px = 50 tiles x tile x scale): floor with a faint
 *  texture, swamps with specks, rock with lit rims, soft shadows where the floor meets rock, glowing exits. */
export function paintTerrainHigh(terrain: string, tile: number, scale: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = c.height = Math.round(W * tile * scale);
  const g = c.getContext("2d")!;
  g.setTransform(scale, 0, 0, scale, 0, 0);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const v = tAt(terrain, x, y), n = hash2(x, y);
    if (v & 1) g.fillStyle = `rgb(${13 + n * 2}, ${16 + n * 2}, ${21 + n * 2})`;
    else if (v === 2) g.fillStyle = `rgb(${31 + n * 4}, ${60 + n * 5}, ${50 + n * 4})`;
    else g.fillStyle = `rgb(${45 + n * 1.5}, ${54 + n * 1.5}, ${69 + n * 1.5})`;   // quiet texture, clear of rock
    g.fillRect(x * tile, y * tile, tile, tile);
    if (v === 2) {                                   // swamp specks
      g.fillStyle = "rgba(10, 30, 22, 0.55)";
      for (let k = 0; k < 2; k++) {
        const sx = (hash2(x * 7 + k, y * 3) + 1) / 2, sy = (hash2(x * 5, y * 11 + k) + 1) / 2;
        g.beginPath(); g.arc(x * tile + tile * (0.2 + 0.6 * sx), y * tile + tile * (0.2 + 0.6 * sy), tile * 0.07, 0, Math.PI * 2); g.fill();
      }
    }
  }
  // the faintest grid on the floor
  g.strokeStyle = "rgba(255, 255, 255, 0.025)"; g.lineWidth = 1;
  g.beginPath();
  for (let i = 1; i < W; i++) { g.moveTo(i * tile, 0); g.lineTo(i * tile, W * tile); g.moveTo(0, i * tile); g.lineTo(W * tile, i * tile); }
  g.stroke();
  // floor next to rock: a soft shadow off the rock; rock next to floor: a lit rim
  const sides: [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const px = x * tile, py = y * tile;
    if (!isWall(terrain, x, y)) {
      for (const [dx, dy] of sides) {
        if (!isWall(terrain, x + dx, y + dy) || x + dx < 0 || y + dy < 0 || x + dx >= W || y + dy >= W) continue;
        const d = tile * 0.42;
        const x0 = dx > 0 ? px + tile : px, y0 = dy > 0 ? py + tile : py;
        const grad = g.createLinearGradient(x0, y0, x0 - dx * d, y0 - dy * d);
        grad.addColorStop(0, "rgba(0, 0, 0, 0.38)"); grad.addColorStop(1, "rgba(0, 0, 0, 0)");
        g.fillStyle = grad;
        if (dx) g.fillRect(dx > 0 ? px + tile - d : px, py, d, tile);
        else g.fillRect(px, dy > 0 ? py + tile - d : py, tile, d);
      }
    } else {
      g.strokeStyle = "rgba(128, 144, 170, 0.32)"; g.lineWidth = Math.max(1, tile * 0.07);
      g.beginPath();
      for (const [dx, dy] of sides) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= W || isWall(terrain, nx, ny)) continue;
        const i = g.lineWidth / 2;
        if (dy === -1) { g.moveTo(px, py + i); g.lineTo(px + tile, py + i); }
        if (dy === 1) { g.moveTo(px, py + tile - i); g.lineTo(px + tile, py + tile - i); }
        if (dx === -1) { g.moveTo(px + i, py); g.lineTo(px + i, py + tile); }
        if (dx === 1) { g.moveTo(px + tile - i, py); g.lineTo(px + tile - i, py + tile); }
      }
      g.stroke();
    }
  }
  // exits: a teal glow on edge floor tiles with a small outward chevron
  for (let i = 0; i < W; i++) {
    const edges: [number, number, number, number][] = [[i, 0, 0, -1], [i, W - 1, 0, 1], [0, i, -1, 0], [W - 1, i, 1, 0]];
    for (const [x, y, dx, dy] of edges) {
      if (isWall(terrain, x, y)) continue;
      const px = x * tile, py = y * tile, cx = px + tile / 2, cy = py + tile / 2;
      g.fillStyle = "rgba(56, 214, 180, 0.16)"; g.fillRect(px, py, tile, tile);
      g.strokeStyle = "rgba(56, 214, 180, 0.7)"; g.lineWidth = Math.max(1, tile * 0.09);
      const a = tile * 0.22, bx = -dy * a, by = dx * a;
      g.beginPath();
      g.moveTo(cx + bx - dx * a * 0.4, cy + by - dy * a * 0.4); g.lineTo(cx + dx * a * 0.6, cy + dy * a * 0.6);
      g.lineTo(cx - bx - dx * a * 0.4, cy - by - dy * a * 0.4);
      g.stroke();
    }
  }
  return c;
}

/** Roads as one connected network: a line between every pair of neighboring road tiles (a diagonal only where
 *  no right-angle path covers it), over a darker casing, with a node at each tile. */
export function drawRoadNetwork(ctx: CanvasRenderingContext2D, tile: number, roads: { x: number; y: number }[]) {
  if (!roads.length) return;
  const has = new Set(roads.map(r => r.y * W + r.x));
  const road = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < W && has.has(y * W + x);
  const segs: [number, number, number, number][] = [];
  for (const { x, y } of roads) {
    if (road(x + 1, y)) segs.push([x, y, x + 1, y]);
    if (road(x, y + 1)) segs.push([x, y, x, y + 1]);
    if (road(x + 1, y + 1) && !(road(x + 1, y) || road(x, y + 1))) segs.push([x, y, x + 1, y + 1]);
    if (road(x - 1, y + 1) && !(road(x - 1, y) || road(x, y + 1))) segs.push([x, y, x - 1, y + 1]);
  }
  const c = (v: number) => v * tile + tile / 2;
  ctx.save();
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  // PLATFORMS (Dennis, 2026-12-08): where roads pave a whole area, draw one solid concrete slab instead of a
  // grid of lines -- every 2x2 block of road tiles fills the square between their centers
  const blocks: [number, number][] = [];
  for (const { x, y } of roads) if (road(x + 1, y) && road(x, y + 1) && road(x + 1, y + 1)) blocks.push([x, y]);
  const layers: [number, string][] = [[0.44, "rgb(27, 32, 41)"], [0.26, "rgb(84, 94, 112)"]];   // casing, surface (opaque)
  for (const [w, col] of layers) {
    ctx.strokeStyle = col; ctx.lineWidth = tile * w;
    ctx.beginPath();
    for (const [x1, y1, x2, y2] of segs) { ctx.moveTo(c(x1), c(y1)); ctx.lineTo(c(x2), c(y2)); }
    ctx.stroke();
    ctx.fillStyle = col;
    for (const { x, y } of roads) { ctx.beginPath(); ctx.arc(c(x), c(y), tile * w / 2, 0, Math.PI * 2); ctx.fill(); }
    const e = (tile * w) / 2;
    for (const [x, y] of blocks) ctx.fillRect(c(x) - e, c(y) - e, tile + 2 * e, tile + 2 * e);
  }
  // concrete seams on the slabs: faint lines on the tile borders inside each block
  if (blocks.length) {
    ctx.strokeStyle = "rgba(20, 24, 31, 0.35)"; ctx.lineWidth = Math.max(1, tile * 0.04);
    ctx.beginPath();
    for (const [x, y] of blocks) {
      const bx = (x + 1) * tile, by = (y + 1) * tile;
      ctx.moveTo(bx, c(y)); ctx.lineTo(bx, c(y + 1));
      ctx.moveTo(c(x), by); ctx.lineTo(c(x + 1), by);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/** A source: a warm glow that dims as it empties, a faceted core whose fill shows the energy left. */
export function drawSourceHigh(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number, ratio: number, blocked: boolean) {
  const cx = x * tile + tile / 2, cy = y * tile + tile / 2, r = tile * 0.36;
  ctx.save();
  const glow = ctx.createRadialGradient(cx, cy, r * 0.3, cx, cy, tile * 1.1);
  glow.addColorStop(0, `rgba(255, 205, 70, ${0.15 + 0.35 * ratio})`); glow.addColorStop(1, "rgba(255, 205, 70, 0)");
  ctx.fillStyle = glow; ctx.fillRect(cx - tile * 1.1, cy - tile * 1.1, tile * 2.2, tile * 2.2);
  const gem = (rr: number) => { ctx.beginPath(); for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + k * Math.PI / 3; const px = cx + Math.cos(a) * rr, py = cy + Math.sin(a) * rr; if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py); } ctx.closePath(); };
  gem(r); ctx.fillStyle = "#2a2412"; ctx.fill();
  ctx.strokeStyle = "rgba(255, 214, 102, 0.85)"; ctx.lineWidth = Math.max(1, tile * 0.07); ctx.stroke();
  if (ratio > 0.01) { gem(r * 0.82 * Math.sqrt(ratio)); ctx.fillStyle = "#ffd24a"; ctx.fill(); }
  if (blocked) {
    ctx.strokeStyle = "#ff5a4f"; ctx.lineWidth = Math.max(1.5, tile * 0.1);
    ctx.beginPath(); ctx.arc(cx, cy, r + tile * 0.12, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
}

// body part colors (our palette)
export const PART_COLORS: [keyof BodyCounts, string][] = [
  ["work", "#f0a73b"], ["carry", "#d9dfe8"], ["move", "#5fb4f0"], ["attack", "#ef5350"], ["ranged", "#ff8a65"],
  ["heal", "#66d17a"], ["tough", "#9aa3ae"], ["claim", "#b388ff"],
];
const ROLE_COLORS: Record<string, string> = {
  harvester: "#f1c40f", upgrader: "#b07cc6", builder: "#e67e22", transporter: "#1abc9c",
};

/** A creep: a ring split by body parts (work amber, carry pale, move sky, attack red, heal green, ...), a dark
 *  core that fills with energy, a role notch on top; invaders get a red halo; a hurt creep a red health arc. */
export function drawCreepHigh(ctx: CanvasRenderingContext2D, tile: number, cx: number, cy: number,
                              c: { body?: BodyCounts; store: number; cap: number; role?: string; hostile?: boolean; hp?: number }) {
  const parts = PART_COLORS.map(([k, col]) => [c.body?.[k] ?? 0, col] as [number, string]).filter(([n]) => n > 0);
  const total = parts.reduce((s, [n]) => s + n, 0);
  const size = Math.min(1.12, 0.82 + total * 0.025);
  const R = tile * 0.46 * size, ringW = Math.max(2, tile * 0.16);
  ctx.save();
  if (c.hostile) {
    const halo = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 1.9);
    halo.addColorStop(0, "rgba(255, 60, 50, 0.55)"); halo.addColorStop(1, "rgba(255, 60, 50, 0)");
    ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(cx, cy, R * 1.9, 0, Math.PI * 2); ctx.fill();
  }
  // drop shadow
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.beginPath(); ctx.ellipse(cx + tile * 0.06, cy + tile * 0.1, R, R * 0.9, 0, 0, Math.PI * 2); ctx.fill();
  // body ring
  ctx.lineWidth = ringW;
  if (total > 0) {
    let a = -Math.PI / 2;
    const gap = total > 1 ? 0.06 : 0;
    for (const [n, col] of parts) {
      const span = (n / total) * Math.PI * 2;
      ctx.strokeStyle = col;
      ctx.beginPath(); ctx.arc(cx, cy, R - ringW / 2, a + gap / 2, a + span - gap / 2); ctx.stroke();
      a += span;
    }
  } else {
    ctx.strokeStyle = c.hostile ? "#ef5350" : "#8a94a3";
    ctx.beginPath(); ctx.arc(cx, cy, R - ringW / 2, 0, Math.PI * 2); ctx.stroke();
  }
  // core + energy
  const rc = R - ringW;
  ctx.fillStyle = c.hostile ? "#3a1214" : "#11161d";
  ctx.beginPath(); ctx.arc(cx, cy, rc, 0, Math.PI * 2); ctx.fill();
  const ratio = c.cap > 0 ? Math.max(0, Math.min(1, c.store / c.cap)) : 0;
  if (ratio > 0) {
    ctx.fillStyle = "#ffd34d";
    ctx.beginPath(); ctx.arc(cx, cy, Math.max(1, rc * 0.9 * Math.sqrt(ratio)), 0, Math.PI * 2); ctx.fill();
  }
  // role notch
  const rcol = c.hostile ? "#ff5a4f" : ROLE_COLORS[c.role ?? ""];
  if (rcol) {
    ctx.fillStyle = rcol;
    ctx.beginPath(); ctx.arc(cx, cy - R - tile * 0.02, Math.max(1.5, tile * 0.1), 0, Math.PI * 2); ctx.fill();
  }
  // health
  if (c.hp !== undefined && c.hp < 0.999) {
    ctx.strokeStyle = "#ff4d4d"; ctx.lineWidth = Math.max(1.5, tile * 0.08);
    ctx.beginPath(); ctx.arc(cx, cy, R + tile * 0.1, Math.PI / 2 - Math.PI * c.hp, Math.PI / 2 + Math.PI * c.hp); ctx.stroke();
  }
  ctx.restore();
}

/** A rampart, drawn OVER what stands on it: a translucent green shield tile whose border brightens with its
 *  strength (hits against the room's strongest defense). */
export function drawRampartOverlay(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number, strength: number) {
  const px = x * tile, py = y * tile, m = Math.max(1, tile * 0.06), r = tile * 0.22;
  const s = Math.max(0, Math.min(1, strength));
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(px + m, py + m, tile - 2 * m, tile - 2 * m, r);
  ctx.fillStyle = `rgba(46, 204, 113, ${0.1 + 0.16 * s})`; ctx.fill();
  ctx.strokeStyle = `rgba(90, 235, 150, ${0.45 + 0.5 * s})`; ctx.lineWidth = Math.max(1, tile * (0.06 + 0.06 * s)); ctx.stroke();
  ctx.restore();
}
