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

// ---- continuous walls / ramparts (Dennis, 2026-12-10: "one continuous long block") ----
// Each 8-connected group of walls (or ramparts) is ONE shape: every tile's square, the gaps between side-by-side
// neighbors closed, and diagonal neighbors joined by a bridge -- built as a single path and filled once (separate
// fills leave hairline seams at fractional scales). The outline is drawn only on sides that face open ground.
type Tile = { x: number; y: number; strength: number };
function groupsOf(tiles: Tile[]): Tile[][] {
  const at = new Map(tiles.map(t => [t.y * W + t.x, t]));
  const seen = new Set<number>(), out: Tile[][] = [];
  for (const t of tiles) {
    const k0 = t.y * W + t.x;
    if (seen.has(k0)) continue;
    const g: Tile[] = [], stack = [t]; seen.add(k0);
    while (stack.length) {
      const c = stack.pop()!; g.push(c);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {   // side by side only: no diagonal joins
        const k = (c.y + dy) * W + c.x + dx, n = at.get(k);
        if (n && !seen.has(k)) { seen.add(k); stack.push(n); }
      }
    }
    out.push(g);
  }
  return out;
}
/** Which of a tile's corners are OUTSIDE corners of the block (both sides meeting there face open ground):
 *  [nw, ne, se, sw] -- the ones a rounded block rounds. */
function outerCorners(x: number, y: number, has: (x: number, y: number) => boolean): boolean[] {
  const n = has(x, y - 1), e = has(x + 1, y), s = has(x, y + 1), w = has(x - 1, y);
  return [!n && !w, !n && !e, !s && !e, !s && !w];
}
// NO DIAGONAL JOINS (Dennis, 2026-12-10): in Screeps a creep steps diagonally between two walls (or ramparts) that
// only touch at a corner, so they are NOT one barrier and are drawn apart. `has` here means "joined on this side":
// for walls that includes natural rock, so a wall built against the terrain runs flush into it.
function blockPath(tile: number, g: Tile[], has: (x: number, y: number) => boolean, m: number, r = 0): Path2D {
  const p = new Path2D();
  for (const { x, y } of g) {
    const px = x * tile, py = y * tile;
    const x0 = px + (has(x - 1, y) ? 0 : m), y0 = py + (has(x, y - 1) ? 0 : m);
    const x1 = px + tile - (has(x + 1, y) ? 0 : m), y1 = py + tile - (has(x, y + 1) ? 0 : m);
    if (r > 0) p.roundRect(x0, y0, x1 - x0, y1 - y0, outerCorners(x, y, has).map(c => c ? r : 0));
    else p.rect(x0, y0, x1 - x0, y1 - y0);
  }
  return p;
}
function openEdges(ctx: CanvasRenderingContext2D, tile: number, g: Tile[], has: (x: number, y: number) => boolean, m: number, r = 0) {
  ctx.beginPath();
  for (const { x, y } of g) {
    const px = x * tile, py = y * tile;
    const x0 = px + (has(x - 1, y) ? 0 : m), y0 = py + (has(x, y - 1) ? 0 : m);
    const x1 = px + tile - (has(x + 1, y) ? 0 : m), y1 = py + tile - (has(x, y + 1) ? 0 : m);
    const [nw, ne, se, sw] = r > 0 ? outerCorners(x, y, has) : [false, false, false, false];
    const k = (c: boolean) => (c ? r : 0);
    // each open side, shortened where it meets a rounded corner; then the corner arcs
    if (!has(x, y - 1)) { ctx.moveTo(x0 + k(nw), y0); ctx.lineTo(x1 - k(ne), y0); }
    if (!has(x, y + 1)) { ctx.moveTo(x0 + k(sw), y1); ctx.lineTo(x1 - k(se), y1); }
    if (!has(x - 1, y)) { ctx.moveTo(x0, y0 + k(nw)); ctx.lineTo(x0, y1 - k(sw)); }
    if (!has(x + 1, y)) { ctx.moveTo(x1, y0 + k(ne)); ctx.lineTo(x1, y1 - k(se)); }
    if (nw) { ctx.moveTo(x0, y0 + r); ctx.arcTo(x0, y0, x0 + r, y0, r); }
    if (ne) { ctx.moveTo(x1 - r, y0); ctx.arcTo(x1, y0, x1, y0 + r, r); }
    if (se) { ctx.moveTo(x1, y1 - r); ctx.arcTo(x1, y1, x1 - r, y1, r); }
    if (sw) { ctx.moveTo(x0 + r, y1); ctx.arcTo(x0, y1, x0, y1 - r, r); }
  }
  ctx.stroke();
}

// WALL CONDITION (Dennis, 2026-12-10: "10 different graphics representing 10 different states of the wall"):
// every wall tile draws at one of 10 levels picked from its ABSOLUTE hits, so a level means the same thing in
// every room and every frame. The run still reads as one solid wall: one shadow, one outline, one brick
// pattern across the whole block -- only each block's stone and wear change.
//   0 rubble        < 900    crumbling: holes, deep cracks, loose rubble
//   1 ruined        < 4.5k   big chunks missing, many cracks
//   2 battered      < 9k     chipped corners, several cracks
//   3 worn          < 22.5k  a couple of cracks
//   4 weathered     < 45k    one crack, dull stone
//   5 sound         < 90k    a hairline crack
//   6 solid         < 270k   clean masonry
//   7 strong        < 900k   clean, lighter dressed stone
//   8 reinforced    < 9M     steel bands along the outline, riveted
//   9 fortified     >= 9M    armored plating, rivets, a bright edge
// The boundaries sit at 90% of round numbers: walls get built TO round numbers (1M, 10M...), and a boundary right
// there flipped a wall's look on the first scratch (Dennis saw 999,581-hit walls drawn a level below their
// 1,000,481-hit neighbors). A wall built to 1M keeps its level until it loses 10%.
export const WALL_LEVEL_HITS = [900, 4_500, 9_000, 22_500, 45_000, 90_000, 270_000, 900_000, 9_000_000];
export const WALL_LEVEL_NAMES = ["rubble", "ruined", "battered", "worn", "weathered", "sound", "solid", "strong",
                                 "reinforced", "fortified"];
export function wallLevel(hits: number): number {
  let l = 0;
  while (l < WALL_LEVEL_HITS.length && hits >= WALL_LEVEL_HITS[l]) l++;
  return l;
}
// stone color per level: dark, dusty brown-grey rubble up to clean light stone, then cool steel-grey armor
const WALL_STONE: [number, number, number][] = [
  [62, 56, 52], [74, 68, 63], [86, 81, 77], [98, 95, 93], [110, 109, 110],
  [122, 123, 127], [136, 138, 144], [152, 155, 162], [128, 138, 152], [140, 154, 172]];

type WallTile = { x: number; y: number; hits: number };

type Open = { n: boolean; e: boolean; s: boolean; w: boolean };   // sides facing open ground (the wall's faces)

/** The wall's outside faces, on every level: a dark edge along each side that faces open ground (never between
 *  two wall blocks), so a run reads as one wall whichever way it runs. */
function drawWallFaces(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number, open: Open, alpha: number) {
  const px = x * tile, py = y * tile, d = tile * 0.14;
  const band = (x0: number, y0: number, x1: number, y1: number) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(10, 12, 16, ${alpha})`); g.addColorStop(1, "rgba(10, 12, 16, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(Math.min(x0, x1) - 0.5, Math.min(y0, y1) - 0.5, Math.abs(x1 - x0) || tile + 1, Math.abs(y1 - y0) || tile + 1);
  };
  if (open.n) band(px, py, px, py + d);
  if (open.s) band(px, py + tile, px, py + tile - d);
  if (open.w) band(px, py, px + d, py);
  if (open.e) band(px + tile, py, px + tile - d, py);
}

/** One wall block's look at its level, inside the already-clipped block shape. */
function drawWallBlock(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number, level: number, open: Open) {
  const px = x * tile, py = y * tile, t = tile;
  const [r, g, b] = WALL_STONE[level];
  const n1 = hash2(x, y), n2 = hash2(x + 17, y - 9), n3 = hash2(x - 31, y + 5);
  // the stone, lit from the top-left; overlaps its neighbors by a hair so no seam shows between blocks. Along a
  // straight run the light falls ACROSS the wall only, so neighboring blocks don't step light-dark-light.
  const lit = (): CanvasGradient => {
    if (open.w && open.e && !(open.n && open.s)) return ctx.createLinearGradient(px, py, px + t, py);   // vertical run (+ its ends)
    if (open.n && open.s && !(open.w && open.e)) return ctx.createLinearGradient(px, py, px, py + t);   // horizontal run (+ its ends)
    return ctx.createLinearGradient(px, py, px + t, py + t);
  };
  const grad = lit();
  grad.addColorStop(0, `rgb(${r + 22}, ${g + 22}, ${b + 24})`);
  grad.addColorStop(1, `rgb(${r - 8}, ${g - 8}, ${b - 6})`);
  ctx.fillStyle = grad;
  ctx.fillRect(px - 0.5, py - 0.5, t + 1, t + 1);
  const L = (pts: number[][], w: number, col: string) => {
    ctx.strokeStyle = col; ctx.lineWidth = Math.max(0.7, t * w); ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(px + pts[0][0] * t, py + pts[0][1] * t);
    for (const p of pts.slice(1)) ctx.lineTo(px + p[0] * t, py + p[1] * t);
    ctx.stroke();
  };
  const hole = (cx: number, cy: number, rr: number) => {
    ctx.fillStyle = "rgba(14, 13, 14, 0.85)";
    ctx.beginPath();
    for (let k = 0; k < 7; k++) {
      const a = (k / 7) * Math.PI * 2, rad = rr * (0.7 + 0.3 * hash2(x * 7 + k, y * 3 - k));
      const hx = px + cx * t + Math.cos(a) * rad * t, hy = py + cy * t + Math.sin(a) * rad * t;
      if (k) ctx.lineTo(hx, hy); else ctx.moveTo(hx, hy);
    }
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = `rgba(${r + 40}, ${g + 40}, ${b + 40}, 0.35)`; ctx.lineWidth = Math.max(0.6, t * 0.03); ctx.stroke();
  };
  const crack = (w: number, k: number) => {
    const sx = 0.2 + 0.25 * (hash2(x + k, y) + 1), sy = 0.12 + 0.1 * (hash2(x, y + k) + 1);
    const mx = sx + 0.15 * hash2(x - k, y + 2), my = 0.5 + 0.1 * hash2(x + 3, y - k);
    const ex = mx + 0.2 * hash2(x + k * 5, y), ey = 0.85;
    L([[sx, sy], [mx, my], [ex, ey]], w, "rgba(18, 17, 20, 0.75)");
    if (w > 0.05) L([[mx, my], [mx + 0.22 * (n2 > 0 ? 1 : -1), my + 0.12]], w * 0.7, "rgba(18, 17, 20, 0.7)");
  };
  const chip = (cx: number, cy: number) => {   // a chipped corner: a dark wedge
    ctx.fillStyle = "rgba(20, 19, 21, 0.7)";
    ctx.beginPath();
    ctx.moveTo(px + cx * t, py + cy * t);
    ctx.lineTo(px + (cx ? cx - 0.22 : 0.22) * t, py + cy * t);
    ctx.lineTo(px + cx * t, py + (cy ? cy - 0.22 : 0.22) * t);
    ctx.closePath(); ctx.fill();
  };
  const rubble = (count: number) => {
    for (let k = 0; k < count; k++) {
      const rx = 0.15 + 0.7 * (hash2(x * 13 + k, y * 7) + 1) / 2, ry = 0.15 + 0.7 * (hash2(x * 5, y * 11 + k) + 1) / 2;
      ctx.fillStyle = k % 2 ? `rgb(${r + 25}, ${g + 22}, ${b + 18})` : "rgba(25, 23, 22, 0.8)";
      ctx.beginPath(); ctx.arc(px + rx * t, py + ry * t, t * (0.035 + 0.025 * ((k * 7) % 3)), 0, Math.PI * 2); ctx.fill();
    }
  };
  const rivets = (spots: number[][]) => {
    for (const [rx, ry] of spots) {
      ctx.fillStyle = "rgb(205, 214, 228)";
      ctx.beginPath(); ctx.arc(px + rx * t, py + ry * t, t * 0.045, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "rgba(30, 34, 44, 0.6)";
      ctx.beginPath(); ctx.arc(px + rx * t + t * 0.015, py + ry * t + t * 0.015, t * 0.03, 0, Math.PI * 2); ctx.fill();
    }
  };
  switch (level) {
    case 0: hole(0.35 + 0.1 * n1, 0.4, 0.2); hole(0.7, 0.72 + 0.06 * n2, 0.13); crack(0.07, 1); crack(0.05, 2); rubble(6); break;
    case 1: hole(0.6 + 0.1 * n3, 0.35, 0.15); crack(0.06, 1); crack(0.05, 3); chip(0, 1); rubble(3); break;
    case 2: crack(0.055, 1); crack(0.04, 4); chip(n1 > 0 ? 1 : 0, 0); rubble(1); break;
    case 3: crack(0.045, 1); crack(0.035, 5); break;
    case 4: crack(0.04, 2); break;
    case 5: L([[0.3 + 0.2 * n1, 0.25], [0.45, 0.55], [0.4 + 0.15 * n2, 0.75]], 0.022, "rgba(20, 20, 24, 0.5)"); break;
    case 6: break;
    case 7: // dressed stone: a soft sheen across the top half
      ctx.fillStyle = "rgba(255, 255, 255, 0.07)"; ctx.fillRect(px - 0.5, py - 0.5, t + 1, t * 0.45); break;
    case 8: break;   // the steel band runs along the wall's whole outline: drawWallsHigh (steelBand)
    case 9: { // armored plating that runs with the wall: inset only on the open sides, so a run is one plate;
              // a bright edge on its open top/left, rivets along the open sides
      const m = t * 0.1;
      const x0 = px + (open.w ? m : -0.5), y0 = py + (open.n ? m : -0.5);
      const x1 = px + t - (open.e ? m : -0.5), y1 = py + t - (open.s ? m : -0.5);
      const rr = t * 0.08;
      const pg = lit();
      pg.addColorStop(0, "rgb(176, 192, 214)"); pg.addColorStop(1, "rgb(96, 110, 132)");
      ctx.fillStyle = pg; ctx.beginPath();
      ctx.roundRect(x0, y0, x1 - x0, y1 - y0, [open.n && open.w ? rr : 0, open.n && open.e ? rr : 0,
                                             open.s && open.e ? rr : 0, open.s && open.w ? rr : 0]);
      ctx.fill();
      ctx.strokeStyle = "rgba(235, 242, 255, 0.55)"; ctx.lineWidth = Math.max(0.8, t * 0.035);
      ctx.beginPath();
      if (open.n) { ctx.moveTo(x0, y0); ctx.lineTo(x1, y0); }
      if (open.w) { ctx.moveTo(x0, y0); ctx.lineTo(x0, y1); }
      ctx.stroke();
      const spots: number[][] = [];
      if (open.n) spots.push([0.25, 0.22], [0.75, 0.22]);
      if (open.s) spots.push([0.25, 0.78], [0.75, 0.78]);
      if (open.w) spots.push([0.22, 0.25], [0.22, 0.75]);
      if (open.e) spots.push([0.78, 0.25], [0.78, 0.75]);
      rivets(spots.filter((p, i) => spots.findIndex(q => Math.abs(q[0] - p[0]) < 0.1 && Math.abs(q[1] - p[1]) < 0.1) === i));
      break;
    }
  }
}

// LEVEL-8 STEEL BAND (Dennis, 2026-12-10: "have the steel band run on the outer edge of the wall", diagonals
// included): a band just inside the wall's REAL outline -- straight sides, L corners and diagonal joins alike --
// shown over the level-8 blocks only. Built as masks: the run's shape eroded by the band's inner and outer
// offsets, one minus the other, clipped to the level-8 blocks. Cached: the wall layout rarely changes.
const BAND_IN = 0.12, BAND_W = 0.14;   // the band's offset from the outline and its width, in tiles
type Band = { canvas: HTMLCanvasElement; ox: number; oy: number; w: number; h: number; s: number; alpha: Uint8ClampedArray };
const bandCache = new Map<string, Band | null>();
function erodeMask(mask: HTMLCanvasElement, r: number): HTMLCanvasElement {
  const e = document.createElement("canvas"); e.width = mask.width; e.height = mask.height;
  const g = e.getContext("2d")!;
  g.drawImage(mask, 0, 0);
  g.globalCompositeOperation = "destination-in";
  const steps = 16;
  for (let k = 0; k < steps; k++) {
    const a = (k / steps) * Math.PI * 2;
    g.drawImage(mask, Math.cos(a) * r, Math.sin(a) * r);
  }
  return e;
}
function steelBand(ctx: CanvasRenderingContext2D, tile: number, g: Tile[], has: (x: number, y: number) => boolean,
                   m: number, levels: Map<number, number>): Band | null {
  const s = Math.max(1, ctx.getTransform().a);   // device pixels per unit, so the mask stays sharp
  const key = `${tile}|${s}|` + g.map(t => `${t.x},${t.y},${levels.get(t.y * W + t.x)}`).join(";");
  if (bandCache.has(key)) return bandCache.get(key)!;
  const steel = g.filter(t => levels.get(t.y * W + t.x) === 8);
  let band: Band | null = null;
  if (steel.length) {
    let minX = W, minY = W, maxX = 0, maxY = 0;
    for (const t of g) { minX = Math.min(minX, t.x); minY = Math.min(minY, t.y); maxX = Math.max(maxX, t.x); maxY = Math.max(maxY, t.y); }
    const ox = (minX - 1) * tile, oy = (minY - 1) * tile, w = (maxX - minX + 3) * tile, h = (maxY - minY + 3) * tile;
    const mk = () => { const c = document.createElement("canvas"); c.width = Math.ceil(w * s); c.height = Math.ceil(h * s); return c; };
    const shape = mk(), sg = shape.getContext("2d")!;
    sg.setTransform(s, 0, 0, s, -ox * s, -oy * s);
    sg.fillStyle = "#fff"; sg.fill(blockPath(tile, g, has, m));
    // ...and the rock a wall runs into, so the band doesn't wrap around that end
    for (const t of g) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = t.x + dx, y = t.y + dy;
      if (has(x, y) && !g.some(o => o.x === x && o.y === y)) sg.fillRect(x * tile, y * tile, tile, tile);
    }
    const outer = erodeMask(shape, BAND_IN * tile * s), inner = erodeMask(shape, (BAND_IN + BAND_W) * tile * s);
    const c = mk(), cg = c.getContext("2d")!;
    cg.drawImage(outer, 0, 0);
    cg.globalCompositeOperation = "destination-out"; cg.drawImage(inner, 0, 0);
    // only over level-8 blocks (and the diagonal joins between two of them)
    const region = new Path2D();
    for (const t of steel) region.rect(t.x * tile - 0.5, t.y * tile - 0.5, tile + 1, tile + 1);
    cg.globalCompositeOperation = "destination-in";
    cg.setTransform(s, 0, 0, s, -ox * s, -oy * s);
    cg.fillStyle = "#fff"; cg.fill(region);
    cg.globalCompositeOperation = "source-in";
    cg.setTransform(1, 0, 0, 1, 0, 0);
    cg.fillStyle = "rgba(70, 82, 100, 0.94)"; cg.fillRect(0, 0, c.width, c.height);
    band = { canvas: c, ox, oy, w, h, s, alpha: cg.getImageData(0, 0, c.width, c.height).data };
  }
  if (bandCache.size > 200) bandCache.clear();
  bandCache.set(key, band);
  return band;
}
function drawRivet(ctx: CanvasRenderingContext2D, tile: number, x: number, y: number) {
  ctx.fillStyle = "rgb(205, 214, 228)";
  ctx.beginPath(); ctx.arc(x, y, tile * 0.045, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "rgba(30, 34, 44, 0.6)";
  ctx.beginPath(); ctx.arc(x + tile * 0.015, y + tile * 0.015, tile * 0.03, 0, Math.PI * 2); ctx.fill();
}

/** All built walls (high), each connected run as one continuous wall: one shadow and one outline for the run,
 *  every block drawn at its own condition level (wallLevel), and one brick pattern running across the whole
 *  block (hidden under the armor of levels 8-9). */
export function drawWallsHigh(ctx: CanvasRenderingContext2D, tile: number, walls: WallTile[],
                              rock: (x: number, y: number) => boolean = () => false) {
  const asTiles = walls.map(w => ({ x: w.x, y: w.y, strength: 0, hits: w.hits }));
  const set = new Set(walls.map(t => t.y * W + t.x));
  const wallAt = (x: number, y: number) => set.has(y * W + x);
  // joined on a side: another wall, or natural rock (the wall is built into the terrain there)
  const has = (x: number, y: number) => wallAt(x, y) || (x >= 0 && y >= 0 && x < W && y < W && rock(x, y));
  const m = tile * 0.06;
  for (const g of groupsOf(asTiles)) {
    const path = blockPath(tile, g, has, m);
    // one shadow for the whole run
    ctx.save();
    ctx.translate(tile * 0.07, tile * 0.09);
    ctx.fillStyle = "rgba(0, 0, 0, 0.35)"; ctx.fill(path);
    ctx.restore();
    ctx.save();
    ctx.fillStyle = "rgb(90, 88, 88)"; ctx.fill(path);   // a base under the blocks (fills the diagonal bridges)
    ctx.clip(path);
    let minX = W, minY = W, maxX = 0, maxY = 0;
    for (const t of g) { minX = Math.min(minX, t.x); minY = Math.min(minY, t.y); maxX = Math.max(maxX, t.x); maxY = Math.max(maxY, t.y); }
    const levels = new Map<number, number>();
    for (const t of g) levels.set(t.y * W + t.x, wallLevel((t as unknown as WallTile).hits));
    const openOf = (t: { x: number; y: number }): Open =>
      ({ n: !has(t.x, t.y - 1), e: !has(t.x + 1, t.y), s: !has(t.x, t.y + 1), w: !has(t.x - 1, t.y) });
    for (const t of g) drawWallBlock(ctx, tile, t.x, t.y, levels.get(t.y * W + t.x)!, openOf(t));
    // brick courses: every half tile, joints offset row to row, continuous across blocks; armor (8+) covers them
    ctx.strokeStyle = "rgba(25, 28, 34, 0.33)"; ctx.lineWidth = Math.max(0.8, tile * 0.04);
    ctx.beginPath();
    const half = tile / 2;
    for (const t of g) {
      if ((levels.get(t.y * W + t.x) ?? 0) >= 8) continue;
      const px = t.x * tile, py = t.y * tile;
      for (let row = 0; row < 2; row++) {
        const yy = py + row * half, r = t.y * 2 + row;
        ctx.moveTo(px, yy); ctx.lineTo(px + tile, yy);
        // two joints per block per course, staggered course to course (0 / 0.5, then 0.25 / 0.75)
        for (const f of r % 2 ? [0.25, 0.75] : [0, 0.5]) { ctx.moveTo(px + f * tile, yy); ctx.lineTo(px + f * tile, yy + half); }
      }
    }
    ctx.stroke();
    // level 8: the steel band along the outline, riveted where the band runs (every quarter tile it covers)
    const band = steelBand(ctx, tile, g, has, m, levels);
    if (band) {
      ctx.drawImage(band.canvas, band.ox, band.oy, band.w, band.h);
      const on = (x: number, y: number) => {
        const i = Math.round((y - band.oy) * band.s), j = Math.round((x - band.ox) * band.s);
        return i >= 0 && j >= 0 && i < band.canvas.height && j < band.canvas.width && band.alpha[(i * band.canvas.width + j) * 4 + 3] > 128;
      };
      const bc = (BAND_IN + BAND_W / 2) * tile;
      for (const t of g) {
        if (levels.get(t.y * W + t.x) !== 8) continue;
        const px = t.x * tile, py = t.y * tile;
        for (const [rx, ry] of [[0.25, 0], [0.75, 0], [0.25, 1], [0.75, 1], [0, 0.25], [0, 0.75], [1, 0.25], [1, 0.75]]) {
          const x = px + rx * tile + (rx === 0 ? bc : rx === 1 ? -bc : 0), y = py + ry * tile + (ry === 0 ? bc : ry === 1 ? -bc : 0);
          if (on(x, y)) drawRivet(ctx, tile, x, y);
        }
      }
    }
    // every level shows the wall's outside faces (dark edges on the open sides only)
    for (const t of g) drawWallFaces(ctx, tile, t.x, t.y, openOf(t), 0.42);
    ctx.restore();
    // a lit rim on the faces that look out, brighter for a stronger run
    const mean = g.reduce((a, t) => a + (levels.get(t.y * W + t.x) ?? 0), 0) / g.length / 9;
    ctx.save();
    ctx.strokeStyle = `rgba(230, 235, 245, ${0.12 + 0.22 * mean})`; ctx.lineWidth = Math.max(0.8, tile * 0.04);
    openEdges(ctx, tile, g, has, m);
    ctx.restore();
  }
}

/** All ramparts (high), drawn OVER what stands on them: each connected run is one translucent green shield
 *  (filled once, so overlaps don't double up), outlined only along its outside; brighter when stronger. */
export function drawRampartsHigh(ctx: CanvasRenderingContext2D, tile: number, ramparts: Tile[]) {
  const set = new Set(ramparts.map(t => t.y * W + t.x));
  const has = (x: number, y: number) => set.has(y * W + x);
  const m = Math.max(1, tile * 0.06), r = tile * 0.3;   // rounded outside corners (Dennis, 2026-12-10)
  for (const g of groupsOf(ramparts)) {
    const s = Math.max(0, Math.min(1, g.reduce((a, t) => a + t.strength, 0) / g.length));
    ctx.save();
    ctx.fillStyle = `rgba(46, 204, 113, ${0.1 + 0.16 * s})`; ctx.fill(blockPath(tile, g, has, m, r));
    ctx.strokeStyle = `rgba(90, 235, 150, ${0.45 + 0.5 * s})`; ctx.lineWidth = Math.max(1, tile * (0.06 + 0.06 * s));
    ctx.lineCap = "round";
    openEdges(ctx, tile, g, has, m, r);
    ctx.restore();
  }
}

/** Roads as one connected network: a line between every pair of neighboring road tiles, diagonals included, over
 *  a darker casing, with a node at each tile. Where three roads form an L, the triangle between them is paved
 *  too (Dennis, 2026-12-10), so a corner reads as one filled bend instead of a hollow one. */
export function drawRoadNetwork(ctx: CanvasRenderingContext2D, tile: number, roads: { x: number; y: number }[]) {
  if (!roads.length) return;
  const has = new Set(roads.map(r => r.y * W + r.x));
  const road = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < W && has.has(y * W + x);
  const segs: [number, number, number, number][] = [];
  for (const { x, y } of roads) {
    if (road(x + 1, y)) segs.push([x, y, x + 1, y]);
    if (road(x, y + 1)) segs.push([x, y, x, y + 1]);
    if (road(x + 1, y + 1)) segs.push([x, y, x + 1, y + 1]);
    if (road(x - 1, y + 1)) segs.push([x, y, x - 1, y + 1]);
  }
  // L corners: any three road tiles of a 2x2 block (all four make a slab, below) pave the triangle between them
  const tris: [number, number][][] = [];
  for (let y = 0; y < W - 1; y++) for (let x = 0; x < W - 1; x++) {
    const q: [number, number][] = [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
    const on = q.filter(([a, b]) => road(a, b));
    if (on.length === 3) tris.push(on);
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
    // the L-corner triangles (their edges sit under the strokes above, so no seam shows)
    ctx.beginPath();
    for (const t of tris) { ctx.moveTo(c(t[0][0]), c(t[0][1])); ctx.lineTo(c(t[1][0]), c(t[1][1])); ctx.lineTo(c(t[2][0]), c(t[2][1])); ctx.closePath(); }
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

