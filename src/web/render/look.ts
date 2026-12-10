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

// smooth value noise in about [-1, 1]: hash2 on the integer lattice, smoothstep-interpolated between
function vnoise(x: number, y: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}
function fbm(x: number, y: number, oct = 3): number {
  let v = 0, amp = 0.5, f = 1, norm = 0;
  for (let i = 0; i < oct; i++) { v += amp * vnoise(x * f, y * f); norm += amp; amp *= 0.5; f *= 2.03; }
  return v / norm;
}
const smooth = (e0: number, e1: number, v: number) => { const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** The terrain, painted ONCE per room into an offscreen canvas, pixel by pixel (Dennis, 2026-12-09: "more
 *  realistic", "get rid of the checkerboard", "round the edges"): no per-tile colors and no grid -- every pixel
 *  reads a smooth field interpolated between tile centers (plus a little noise), so rock and swamp get rounded,
 *  natural outlines while every walkable tile center stays floor. Rock is lit from the top-left (slopes from the
 *  field's gradient), casts a soft shadow to the bottom-right and darkens the floor at its foot; floor and swamp
 *  carry continuous texture. Exits glow on top. */
export function paintTerrainHigh(terrain: string, tile: number, scale: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  const N = Math.round(W * tile * scale);
  c.width = c.height = N;
  const g = c.getContext("2d")!;
  const rock = new Float32Array(W * W), swamp = new Float32Array(W * W);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const v = tAt(terrain, x, y);
    rock[y * W + x] = v & 1 ? 1 : 0;
    swamp[y * W + x] = v === 2 ? 1 : 0;
  }
  // bilinear between tile centers; outside the room counts as rock
  const field = (m: Float32Array, out: number, u: number, v: number) => {
    const tx = u - 0.5, ty = v - 0.5, ix = Math.floor(tx), iy = Math.floor(ty), fx = tx - ix, fy = ty - iy;
    const at = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= W ? out : m[y * W + x]);
    const a = at(ix, iy), b = at(ix + 1, iy), cc = at(ix, iy + 1), d = at(ix + 1, iy + 1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy;
  };
  const rockF = (u: number, v: number) => field(rock, 1, u, v) + 0.11 * fbm(u * 1.1, v * 1.1, 2);
  const img = g.createImageData(N, N), px = img.data;
  const per = 1 / (tile * scale);                 // tiles per pixel
  const aa = per * 1.2;                           // edge antialias width in field units (about a pixel)
  const L = [-0.55, -0.65, 0.52], Ln = Math.hypot(L[0], L[1], L[2]);
  const lx = L[0] / Ln, ly = L[1] / Ln, lz = L[2] / Ln;
  for (let j = 0; j < N; j++) {
    const v = (j + 0.5) * per;
    for (let i = 0; i < N; i++) {
      const u = (i + 0.5) * per;
      const r = rockF(u, v);
      const grain = vnoise(u * 9, v * 9) * 0.5 + vnoise(u * 23, v * 23) * 0.25;
      // FLOOR: dusty slate, low-frequency mottling + fine grain
      const mott = fbm(u * 0.35 + 11, v * 0.35 + 7, 3);
      let fr = 50 + mott * 7 + grain * 4, fg = 58 + mott * 7 + grain * 4, fb = 71 + mott * 8 + grain * 4;
      // SWAMP: murky water with soft banks and slow ripples
      const sw = smooth(0.42, 0.62, field(swamp, 0, u, v) + 0.12 * fbm(u * 1.3 + 5, v * 1.3 + 3, 2));
      if (sw > 0) {
        const rip = vnoise(u * 3 + 40, v * 6) * 0.5 + 0.5;
        const sr = 28 + rip * 8 + grain * 3, sg = 58 + rip * 12 + grain * 4, sb = 47 + rip * 7 + grain * 3;
        fr += (sr - fr) * sw; fg += (sg - fg) * sw; fb += (sb - fb) * sw;
      }
      // shade at the foot of rock (ambient occlusion) and its cast shadow toward the bottom-right
      const ao = smooth(0.12, 0.5, r) * 0.42;
      const cast = smooth(0.35, 0.6, rockF(u - 0.28, v - 0.33)) * 0.28;
      const dark = 1 - Math.min(0.6, ao + cast);
      fr *= dark; fg *= dark; fb *= dark;
      // ROCK: lit slopes near the rim, dark granite inside
      const k = smooth(0.5 - aa, 0.5 + aa, r);
      let R = fr, G = fg, B = fb;
      if (k > 0) {
        const e = 0.06;
        const dx = (rockF(u + e, v) - rockF(u - e, v)) / (2 * e), dy = (rockF(u, v + e) - rockF(u, v - e)) / (2 * e);
        const s = 0.9, nx = -dx * s, ny = -dy * s, nl = Math.hypot(nx, ny, 1);
        const lam = (nx * lx + ny * ly + lz) / nl;            // 0..1, lit faces toward the top-left
        const rim = 1 - smooth(0.5, 0.85, r);                 // slopes near the edge, flat plateau inside
        const base = 24 + grain * 7 + fbm(u * 0.8 + 3, v * 0.8, 2) * 5;
        const shade = base + rim * (lam - lz / 1.6) * 120;
        const cr = Math.max(8, shade), cg = Math.max(9, shade + 2), cb = Math.max(11, shade + 6);
        R = fr + (cr - fr) * k; G = fg + (cg - fg) * k; B = fb + (cb - fb) * k;
      }
      const o = (j * N + i) * 4;
      px[o] = R; px[o + 1] = G; px[o + 2] = B; px[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  g.setTransform(scale, 0, 0, scale, 0, 0);
  // exits: a soft teal glow on edge floor tiles with a small outward chevron
  for (let i = 0; i < W; i++) {
    const edges: [number, number, number, number][] = [[i, 0, 0, -1], [i, W - 1, 0, 1], [0, i, -1, 0], [W - 1, i, 1, 0]];
    for (const [x, y, dx, dy] of edges) {
      if (isWall(terrain, x, y)) continue;
      const px0 = x * tile, py0 = y * tile, cx = px0 + tile / 2, cy = py0 + tile / 2;
      g.fillStyle = "rgba(56, 214, 180, 0.12)"; g.fillRect(px0, py0, tile, tile);
      g.strokeStyle = "rgba(56, 214, 180, 0.55)"; g.lineWidth = Math.max(1, tile * 0.08); g.lineCap = "round";
      const a = tile * 0.2, bx = -dy * a, by = dx * a;
      g.beginPath();
      g.moveTo(cx + bx - dx * a * 0.4, cy + by - dy * a * 0.4); g.lineTo(cx + dx * a * 0.6, cy + dy * a * 0.6);
      g.lineTo(cx - bx - dx * a * 0.4, cy - by - dy * a * 0.4);
      g.stroke();
    }
  }
  return c;
}

/** A built wall (high): a rounded stone block lit from the top-left, mortar seams, a soft shadow; its strength
 *  (against the room's strongest defense) shows as how solid and bright the stone is -- no number on the tile. */
export function drawWallHigh(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number, strength: number,
                             neighbors: { n: boolean; e: boolean; s: boolean; w: boolean }) {
  const s = Math.max(0, Math.min(1, strength));
  const px = x * tile, py = y * tile, m = tile * 0.06;
  // joined to wall neighbors: no gap or rounding on the shared sides
  const x0 = px + (neighbors.w ? 0 : m), y0 = py + (neighbors.n ? 0 : m);
  const x1 = px + tile - (neighbors.e ? 0 : m), y1 = py + tile - (neighbors.s ? 0 : m);
  const r = tile * 0.22;
  const radii = [neighbors.n || neighbors.w ? 0 : r, neighbors.n || neighbors.e ? 0 : r,
                 neighbors.s || neighbors.e ? 0 : r, neighbors.s || neighbors.w ? 0 : r];
  ctx.save();
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.beginPath(); ctx.roundRect(x0 + tile * 0.07, y0 + tile * 0.09, x1 - x0, y1 - y0, radii); ctx.fill();
  const lo = 70 + 45 * s, hi = 110 + 60 * s;
  const grad = ctx.createLinearGradient(px, py, px + tile, py + tile);
  grad.addColorStop(0, `rgb(${hi}, ${hi + 3}, ${hi + 10})`); grad.addColorStop(1, `rgb(${lo}, ${lo + 2}, ${lo + 8})`);
  ctx.fillStyle = grad;
  ctx.beginPath(); ctx.roundRect(x0, y0, x1 - x0, y1 - y0, radii); ctx.fill();
  // mortar: offset courses so a run of walls reads as one masonry wall
  ctx.strokeStyle = "rgba(25, 28, 34, 0.45)"; ctx.lineWidth = Math.max(0.8, tile * 0.045);
  ctx.beginPath();
  const mid = py + tile / 2, off = (x + y) % 2 ? tile / 2 : 0;
  ctx.moveTo(x0, mid); ctx.lineTo(x1, mid);
  const v1 = px + ((tile / 2 + off) % tile) || px + tile / 2, v2 = px + ((off + tile * 0.25) % tile) + tile * 0.25;
  if (v1 > x0 && v1 < x1) { ctx.moveTo(v1, y0); ctx.lineTo(v1, mid); }
  if (v2 > x0 && v2 < x1) { ctx.moveTo(v2, mid); ctx.lineTo(v2, y1); }
  ctx.stroke();
  // a weak (freshly built) wall shows cracks
  if (s < 0.25) {
    ctx.strokeStyle = "rgba(20, 20, 24, 0.7)"; ctx.lineWidth = Math.max(0.8, tile * 0.05);
    ctx.beginPath();
    ctx.moveTo(px + tile * 0.3, py + tile * 0.2); ctx.lineTo(px + tile * 0.45, py + tile * 0.45); ctx.lineTo(px + tile * 0.38, py + tile * 0.7);
    ctx.moveTo(px + tile * 0.45, py + tile * 0.45); ctx.lineTo(px + tile * 0.7, py + tile * 0.55);
    ctx.stroke();
  }
  ctx.restore();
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
    // nodes + slabs as ONE path, filled once: separate rects left hairline seams at fractional scales
    ctx.fillStyle = col;
    const e = (tile * w) / 2;
    ctx.beginPath();
    for (const { x, y } of roads) { ctx.moveTo(c(x) + e, c(y)); ctx.arc(c(x), c(y), e, 0, Math.PI * 2); }
    for (const [x, y] of blocks) ctx.rect(c(x) - e, c(y) - e, tile + 2 * e, tile + 2 * e);
    ctx.fill("nonzero");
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
                              c: { body?: BodyCounts; store: number; cap: number; role?: string; hostile?: boolean; hp?: number },
                              facing = Math.PI / 2) {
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
  // FACING (Dennis, 2026-12-09: "you can't tell which direction the creeps are facing"): a pointed prow on the
  // side it last moved toward, drawn under the ring so the ring caps it
  const fx = Math.cos(facing), fy = Math.sin(facing), side = R * 0.62;
  ctx.fillStyle = c.hostile ? "#ef5350" : "#e9edf3";
  ctx.beginPath();
  ctx.moveTo(cx + fx * (R + tile * 0.2), cy + fy * (R + tile * 0.2));
  ctx.lineTo(cx + fx * R * 0.55 - fy * side, cy + fy * R * 0.55 + fx * side);
  ctx.lineTo(cx + fx * R * 0.55 + fy * side, cy + fy * R * 0.55 - fx * side);
  ctx.closePath(); ctx.fill();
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
  // role: a colored band around the core (was a tiny notch nobody could see)
  const rcol = c.hostile ? "#ff5a4f" : ROLE_COLORS[c.role ?? ""];
  if (rcol) {
    ctx.strokeStyle = rcol; ctx.lineWidth = Math.max(1, tile * 0.07);
    ctx.beginPath(); ctx.arc(cx, cy, rc - ctx.lineWidth / 2, 0, Math.PI * 2); ctx.stroke();
  }
  // eyes looking the way it faces
  const er = Math.max(1, tile * 0.065), eo = rc * 0.48, es = rc * 0.36;
  for (const sgn of [-1, 1]) {
    const ex = cx + fx * eo - fy * es * sgn, ey = cy + fy * eo + fx * es * sgn;
    ctx.fillStyle = c.hostile ? "#ffb3ad" : "#f4f7fb";
    ctx.beginPath(); ctx.arc(ex, ey, er, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#0b0e13";
    ctx.beginPath(); ctx.arc(ex + fx * er * 0.4, ey + fy * er * 0.4, er * 0.5, 0, Math.PI * 2); ctx.fill();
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
