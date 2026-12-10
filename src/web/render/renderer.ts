// THE SHARED ROOM RENDERER (Dennis, 2026-12-08): every room viewer -- the trainer's (client.ts), the test
// server's live view, replays -- draws through this one module, from a RoomFrame (frame.ts). Change the look
// here and it changes everywhere.
//
// QUALITY LEVELS (Dennis, 2026-12-08: "an efficient low resolution viewer, then a high resolution viewer"):
//   low   the flat classic look, cheap: terrain painted once, no glow, redrawn at most ~4x/s between new frames
//   high  our new look (look.ts): textured terrain with lit rock rims and shadows, a connected road network,
//         body-part rings, ramparts as shields over what stands on them, creeps GLIDING between frames, and
//         drawn at the screen's full pixel density (sharp on high-DPI screens)
// Pick with ?quality=low|high in the URL or the Q key (remembered per browser); default high.
import { CONTROLLER_NEXT, normalizeFrame, type ActionKind, type RoomFrame } from "./frame.js";
import { drawCreepHigh, drawRampartsHigh, drawRoadNetwork, drawSourceHigh, drawWallsHigh, paintTerrainHigh } from "./look.js";

export const ROOM_W = 50;
export const ROOM_H = 50;

export type Quality = "low" | "high";
export const QUALITIES: Quality[] = ["low", "high"];

export type RenderOptions = {
  showRoutes?: boolean;    // transporters' dashed route to their target (default on)
  quality?: Quality;       // default: the URL's ?quality=, else the browser's last choice, else "high"
  keys?: boolean;          // Q toggles the quality (default on)
};

export type RoomRenderer = {
  readonly tile: number;   // pixels per tile (CSS pixels of the canvas's original size)
  readonly ctx: CanvasRenderingContext2D;
  draw(f: RoomFrame): void;
  quality(): Quality;
  setQuality(q: Quality): void;
  /** The tile under a mouse position (clientX/clientY), or null off the room. */
  tileAt(clientX: number, clientY: number): { x: number; y: number } | null;
};

const QUALITY_KEY = "roomviewer.quality";
function initialQuality(): Quality {
  const fromUrl = new URLSearchParams(location.search).get("quality");
  if (fromUrl === "low" || fromUrl === "high") return fromUrl;
  try { const q = localStorage.getItem(QUALITY_KEY); if (q === "low" || q === "high") return q; } catch { /* private mode */ }
  return "high";
}

// beam color (r, g, b) per action
const ACTION_RGB: Record<ActionKind, string> = {
  upgrade: "241, 196, 15", build: "52, 152, 219", repair: "46, 204, 113",
  harvest: "241, 196, 15", attack: "231, 76, 60", heal: "125, 255, 154",
};

export function terrainAt(terrain: string, x: number, y: number): number {
  return terrain.charCodeAt(y * ROOM_W + x) - 48;
}

export function createRenderer(canvas: HTMLCanvasElement, opts: RenderOptions = {}): RoomRenderer {
  const ctx = canvas.getContext("2d")!;
  const W = ROOM_W, H = ROOM_H;
  // the canvas's original size is the drawing space (CSS pixels); high quality multiplies the backing store
  const logicalW = canvas.width, logicalH = canvas.height;
  const tile = Math.floor(Math.min(logicalW / W, logicalH / H));
  const showRoutes = opts.showRoutes ?? true;
  let quality: Quality = opts.quality ?? initialQuality();
  let scale = 1;

  // a canvas not sized by CSS would grow with its backing store: pin its displayed size first
  if (getComputedStyle(canvas).width === `${logicalW}px`) {
    canvas.style.width = `${logicalW}px`; canvas.style.height = `${logicalH}px`;
  }
  function applyScale() {
    // high: as many backing pixels as the canvas covers on screen (a 750-wide canvas stretched to 1100 CSS px
    // on a 2x screen draws at ~2.9x), so it stays sharp when a page scales it up
    const shownW = canvas.getBoundingClientRect().width || logicalW;
    scale = quality === "high" ? Math.min(4, Math.max(1, (window.devicePixelRatio || 1) * shownW / logicalW)) : 1;
    const bw = Math.round(logicalW * scale), bh = Math.round(logicalH * scale);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
  }

  // LOW: glow (shadowBlur) is the costliest canvas effect -- the classic helpers set it everywhere; in low it
  // is simply ignored on this context
  const blur = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, "shadowBlur")!;
  Object.defineProperty(ctx, "shadowBlur", {
    get() { return blur.get!.call(this); },
    set(v: number) { blur.set!.call(this, quality === "low" ? 0 : v); },
  });

  function setQuality(q: Quality) {
    quality = q;
    try { localStorage.setItem(QUALITY_KEY, q); } catch { /* private mode */ }
    applyScale();
    terrainCache = null;
    lastDrawAt = 0;
  }
  applyScale();
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => { const before = scale; applyScale(); if (scale !== before) { terrainCache = null; lastDrawAt = 0; } }, 200);
  });
  if (opts.keys ?? true) {
    window.addEventListener("keydown", (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if ((e.key === "q" || e.key === "Q") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setQuality(quality === "high" ? "low" : "high");
        console.log(`room viewer quality: ${quality}`);
      }
    });
  }

  function tileAt(clientX: number, clientY: number) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor(((clientX - rect.left) / rect.width) * logicalW / tile);
    const y = Math.floor(((clientY - rect.top) / rect.height) * logicalH / tile);
    return x < 0 || y < 0 || x >= W || y >= H ? null : { x, y };
  }

  // TERRAIN is painted once per room/quality into an offscreen canvas and copied each frame
  let terrainCache: { key: string; img: HTMLCanvasElement } | null = null;
  function terrainImage(terrain: string): HTMLCanvasElement {
    const key = `${quality}|${scale}|${terrain}`;
    if (terrainCache?.key === key) return terrainCache.img;
    let img: HTMLCanvasElement;
    if (quality === "high") img = paintTerrainHigh(terrain, tile, scale);
    else {
      img = document.createElement("canvas");
      img.width = img.height = W * tile;
      const g = img.getContext("2d")!;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = terrainAt(terrain, x, y);
        g.fillStyle = v & 1 ? "#000000" : v === 2 ? "#2e5540" : "#3a4a63";
        g.fillRect(x * tile, y * tile, tile, tile);
      }
    }
    terrainCache = { key, img };
    return img;
  }

  // GLIDE (high): creeps move smoothly from where they were drawn to their new tile over the time between frames
  let lastTick = -1, frameAt = 0, interval = 500;
  let from = new Map<string, { x: number; y: number }>();
  const shown = new Map<string, { x: number; y: number }>();
  const facing = new Map<string, number>();   // radians, the way each creep last moved (default: down)
  function glidePos(id: string, x: number, y: number, now: number) {
    const p = from.get(id);
    if (quality !== "high" || !p) return { x, y };
    if (Math.max(Math.abs(p.x - x), Math.abs(p.y - y)) > 4) return { x, y };   // teleports/respawns: snap
    const a = Math.min(1, (now - frameAt) / interval);
    const e = a < 0.5 ? 2 * a * a : 1 - Math.pow(-2 * a + 2, 2) / 2;       // ease in-out
    return { x: p.x + (x - p.x) * e, y: p.y + (y - p.y) * e };
  }

  // LOW redraws at most ~4x/s while the frame is unchanged (effects animate slower; idle CPU drops)
  let lastDrawAt = 0, lastFrame: RoomFrame | null = null;

  // A ruin: a broken grey square whose yellow core shrinks as creeps empty it.
  function drawRuin(px: number, py: number, energy: number, cap: number) {
    const m = tile * 0.18;
    ctx.save();
    ctx.strokeStyle = "rgba(170, 170, 170, 0.55)";
    ctx.lineWidth = Math.max(1, tile * 0.08);
    ctx.setLineDash([tile * 0.18, tile * 0.12]);
    ctx.strokeRect(px + m, py + m, tile - 2 * m, tile - 2 * m);
    ctx.setLineDash([]);
    const f = cap > 0 ? Math.max(0, Math.min(1, energy / cap)) : 0;
    if (f > 0) {
      const r = tile * 0.08 + tile * 0.2 * Math.sqrt(f);
      ctx.fillStyle = "#f1c40f";
      ctx.beginPath();
      ctx.arc(px + tile / 2, py + tile / 2, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }


  /**
   * =========
   * Drawing Primitives
   * =========
   */
  function drawCircle(
    x: number,
    y: number,
    r: number,
    fill?: string,
    stroke?: string,
    lineWidth = 2
  ) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }

  /**
   * =========
   * Entity Drawing
   * =========
   */
  function drawCreep(px: number, py: number, energy: number, capacity: number, scale = 1,
                     role = "harvester") {
    const cx = px + tile / 2;
    const cy = py + tile / 2;
    // Role colors: harvesters yellow, upgraders the controller's purple,
    // builders construction-orange.
    const accent = role === "upgrader" ? "#b07cc6"
      : role === "builder" ? "#e67e22"
      : role === "transporter" ? "#1abc9c"
      : "#f1c40f";
    const ringed = role !== "harvester";

    const rOuter = tile * 0.5 * scale;

    const rim = Math.max(3, tile * 0.3);
    const rFillMax = Math.max(0, rOuter - rim);

    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;

    ctx.beginPath();
    ctx.arc(cx, cy, rOuter, 0, Math.PI * 2);
    ctx.fillStyle = "#000";
    ctx.fill();
    if (ringed) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    const rFill = rFillMax * ratio;
    if (rFill > 0.5) {
      ctx.beginPath();
      ctx.arc(cx, cy, rFill, 0, Math.PI * 2);
      ctx.fillStyle = "#f1c40f";
      ctx.fill();
    }

    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy - rOuter);
    ctx.lineTo(cx, cy - rOuter * 0.85);
    ctx.stroke();

    ctx.strokeStyle = "#2ecc71";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy + rOuter * 0.9);
    ctx.lineTo(cx, cy + rOuter * 0.82);
    ctx.stroke();
  }

  function drawSpawn(px: number, py: number, energy = 0, capacity = 300) {
    const cx = px + tile / 2;
    const cy = py + tile / 2;

    const rOuter = tile * 0.42;
    const rFillMax = rOuter * 0.78;

    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;

    drawCircle(cx, cy, rOuter, "#000000", "#2ecc71", 2);

    const rFill = rFillMax * ratio;

    if (rFill > 0.5) {
      ctx.shadowColor = "#f1c40f";
      ctx.shadowBlur = tile * 0.45;

      drawCircle(cx, cy, rFill, "#f1c40f");

      ctx.shadowBlur = 0;
    } else {
      drawCircle(cx, cy, rOuter * 0.22, "#111");
    }

    ctx.strokeStyle = "#2ecc71";
    ctx.lineWidth = 2;
    const rInner = rOuter * 0.3;
    for (let i = 0; i < 3; i++) {
      const a = (i * (Math.PI * 2)) / 3 - Math.PI / 2;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * rInner, cy + Math.sin(a) * rInner);
      ctx.lineTo(cx + Math.cos(a) * (rOuter * 0.95), cy + Math.sin(a) * (rOuter * 0.95));
      ctx.stroke();
    }
  }

  function drawExtension(px: number, py: number, energy = 0, capacity = 50) {
    const cx = px + tile / 2;
    const cy = py + tile / 2;

    const rOuter = tile * 0.28;
    const rFillMax = rOuter * 0.82;

    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;

    drawCircle(cx, cy, rOuter, "#000000", "#444", 2);

    const rFill = rFillMax * ratio;

    if (rFill > 0.5) {
      // Always yellow fill; fullness is shown by how big the fill circle is.
      drawCircle(cx, cy, rFill, "#f1c40f");
    } else {
      drawCircle(cx, cy, rOuter * 0.28, "#111");
    }
  }

  // Turret tracking: towerAimTarget is where the tower WANTS to point
  // (updated by its attack/repair actions); towerAim is the displayed angle,
  // eased toward the target every frame so the head visibly SWIVELS.
  const towerAim = new Map<string, number>();
  const towerAimTarget = new Map<string, number>();

  function drawTower(px: number, py: number, energy = 0, capacity = 1000) {
    // Just the BASE PAD -- the turret head (barrel + cap) is drawn by the
    // caller and swivels; the old static body/gun read as a second, frozen
    // turret (the human's complaint).
    const cx = px + tile / 2;
    const cy = py + tile / 2;
    ctx.save();
    const r = tile * 0.42;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.strokeStyle = "#2ecc71";
    ctx.lineWidth = 1;
    ctx.stroke();
    // energy = amber ring filling clockwise from 12 o'clock
    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;
    if (ratio > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.8, -Math.PI / 2, -Math.PI / 2 + ratio * Math.PI * 2);
      ctx.strokeStyle = "#f1c40f";
      ctx.lineWidth = tile * 0.13;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawContainer(px: number, py: number, energy = 0, capacity = 2000) {
    const cx = px + tile / 2;

    const w = tile * 0.45;
    const h = tile * 0.8;

    const x = cx - w / 2;
    const y = py + tile * 0.1;

    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;

    ctx.save();

    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, w, h);

    if (ratio > 0) {
      const fh = h * ratio;
      ctx.shadowColor = "#f1c40f";
      ctx.shadowBlur = tile * 0.25;

      ctx.fillStyle = "#f1c40f";
      ctx.fillRect(x, y + h - fh, w, fh);
    }

    ctx.shadowBlur = 0;

    ctx.strokeStyle = "#888";
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);

    ctx.restore();
  }

  function drawRoad(px: number, py: number) {
    const cx = px + tile / 2;
    const cy = py + tile / 2;

    ctx.strokeStyle = "#2c3e50";
    ctx.lineWidth = Math.max(1, Math.floor(tile * 0.12));
    ctx.beginPath();
    ctx.moveTo(cx - tile * 0.35, cy);
    ctx.lineTo(cx + tile * 0.35, cy);
    ctx.moveTo(cx, cy - tile * 0.35);
    ctx.lineTo(cx, cy + tile * 0.35);
    ctx.stroke();
  }

  // A built RAMPART: a solid bright-green slab (well above the swamp's dim
  // green) with a pale border and a dark SHIELD glyph in the middle; the
  // shield fills from the bottom with the rampart's hits against the
  // maintained target, so a fresh 1-hit rampart shows an empty shield.
  function drawRampart(px: number, py: number, hits?: number, hitsMax?: number) {
    const frac = hits !== undefined && hitsMax ? Math.max(0, Math.min(1, hits / hitsMax)) : 1;
    const cx = px + tile / 2;
    ctx.save();
    ctx.fillStyle = "#27ae60";
    ctx.fillRect(px, py, tile, tile);
    ctx.strokeStyle = "#d5f5e3";
    ctx.lineWidth = Math.max(1, tile * 0.07);
    ctx.strokeRect(px + 1, py + 1, tile - 2, tile - 2);
    // shield outline
    const top = py + tile * 0.18, bot = py + tile * 0.86, w = tile * 0.3;
    const shield = () => {
      ctx.beginPath();
      ctx.moveTo(cx - w, top);
      ctx.lineTo(cx + w, top);
      ctx.lineTo(cx + w, py + tile * 0.52);
      ctx.quadraticCurveTo(cx + w, bot - tile * 0.1, cx, bot);
      ctx.quadraticCurveTo(cx - w, bot - tile * 0.1, cx - w, py + tile * 0.52);
      ctx.closePath();
    };
    shield();
    ctx.fillStyle = "rgba(10, 50, 30, 0.55)";
    ctx.fill();
    // a BUILT rampart always draws whole (Dennis, 2026-12-08: a shield filling up with hits read as construction
    // progress -- a rampart is finished by one build hit; everything after is repair). Hits show as a number.
    void frac;
    shield();
    ctx.fillStyle = "#eafff1";
    ctx.fill();
    ctx.strokeStyle = "#0b3d22";
    ctx.lineWidth = Math.max(1, tile * 0.06);
    ctx.stroke();
    if (hits !== undefined) drawHitsLabel(px, py, hits);
    ctx.restore();
  }

  // A built WALL (the player's, not terrain): grey masonry -- a lighter slab
  // with a bevelled edge and a brick seam, so it never reads as the terrain's
  // flat black. Hits bar = hits / maintained target.
  function drawBuiltWall(px: number, py: number, hits?: number, hitsMax?: number) {
    const frac = hits !== undefined && hitsMax ? Math.max(0, Math.min(1, hits / hitsMax)) : 1;
    ctx.save();
    ctx.fillStyle = "#6b6f7a";
    ctx.fillRect(px, py, tile, tile);
    ctx.strokeStyle = "#a3a8b5";
    ctx.lineWidth = Math.max(1, tile * 0.06);
    ctx.strokeRect(px + 1, py + 1, tile - 2, tile - 2);
    // brick seams
    ctx.strokeStyle = "rgba(20, 22, 28, 0.7)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, py + tile / 2); ctx.lineTo(px + tile, py + tile / 2);
    ctx.moveTo(px + tile / 2, py); ctx.lineTo(px + tile / 2, py + tile / 2);
    ctx.moveTo(px + tile / 4, py + tile / 2); ctx.lineTo(px + tile / 4, py + tile);
    ctx.moveTo(px + 3 * tile / 4, py + tile / 2); ctx.lineTo(px + 3 * tile / 4, py + tile);
    ctx.stroke();
    // no filling bar (it read as a build-progress bar while the wall was being REPAIRED up from 1 hit): a built
    // wall always draws whole, its hits as a number
    void frac;
    if (hits !== undefined) drawHitsLabel(px, py, hits);
    ctx.restore();
  }

  // A built wall/rampart's hits as a compact number on its tile: 281, 4.6k, 30k, 1.2M.
  function drawHitsLabel(px: number, py: number, hits: number) {
    const text = hits < 1000 ? String(Math.round(hits))
      : hits < 10_000 ? `${(hits / 1000).toFixed(1)}k`
      : hits < 1_000_000 ? `${Math.round(hits / 1000)}k`
      : `${(hits / 1_000_000).toFixed(1)}M`;
    ctx.save();
    ctx.font = `bold ${Math.max(7, Math.round(tile * 0.36))}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
    ctx.strokeText(text, px + tile / 2, py + tile - 1);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(text, px + tile / 2, py + tile - 1);
    ctx.restore();
  }

  // The game's own novice-zone wall (exported without hits; it expires on its
  // own): terrain-black with a faint diagonal hatch so it is tellable from
  // natural rock on a close look, and never mistaken for a built wall.
  function drawNoviceWall(px: number, py: number) {
    ctx.save();
    ctx.fillStyle = "#000000";
    ctx.fillRect(px, py, tile, tile);
    ctx.strokeStyle = "rgba(120, 120, 130, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, py + tile); ctx.lineTo(px + tile, py);
    ctx.moveTo(px, py + tile / 2); ctx.lineTo(px + tile / 2, py);
    ctx.moveTo(px + tile / 2, py + tile); ctx.lineTo(px + tile, py + tile / 2);
    ctx.stroke();
    ctx.restore();
  }

  // Thin bar along the tile's bottom edge: how close the structure is to the
  // hits the colony maintains it at (green full, red when nearly gone).
  function drawHitsBar(px: number, py: number, frac: number) {
    if (frac >= 0.999) return;
    const h = Math.max(2, tile * 0.12);
    ctx.fillStyle = "rgba(0, 0, 0, 0.6)";
    ctx.fillRect(px + 2, py + tile - h - 2, tile - 4, h);
    ctx.fillStyle = frac < 0.3 ? "#e74c3c" : frac < 0.7 ? "#f1c40f" : "#2ecc71";
    ctx.fillRect(px + 2, py + tile - h - 2, (tile - 4) * frac, h);
  }

  // The one construction-site symbol (every structure type): hollow dashed
  // blue box, blue X, and -- when the site costs more than a touch -- a blue
  // arc sweeping clockwise from 12 o'clock as it is funded. No fill ever, so
  // a site can never be mistaken for the built structure.
  function drawSiteSymbol(px: number, py: number, ratio: number, showProgress: boolean) {
    const cx = px + tile / 2, cy = py + tile / 2;
    ctx.save();
    ctx.setLineDash([Math.max(2, tile * 0.18), Math.max(2, tile * 0.12)]);
    ctx.strokeStyle = "#3498db";
    ctx.lineWidth = Math.max(1.5, tile * 0.08);
    ctx.strokeRect(px + 2, py + 2, tile - 4, tile - 4);
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(52, 152, 219, 0.9)";
    ctx.lineWidth = Math.max(1, tile * 0.07);
    ctx.beginPath();
    ctx.moveTo(px + tile * 0.28, py + tile * 0.28); ctx.lineTo(px + tile * 0.72, py + tile * 0.72);
    ctx.moveTo(px + tile * 0.72, py + tile * 0.28); ctx.lineTo(px + tile * 0.28, py + tile * 0.72);
    ctx.stroke();
    if (showProgress && ratio > 0) {
      ctx.strokeStyle = "#5dade2";
      ctx.lineWidth = Math.max(1.5, tile * 0.1);
      ctx.beginPath();
      ctx.arc(cx, cy, tile * 0.3, -Math.PI / 2, -Math.PI / 2 + ratio * Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawStorage(px: number, py: number, energy = 0, capacity = 100000) {
    const size = tile * 1.6;

    const x = px + tile / 2 - size / 2;
    const y = py + tile / 2 - size / 2;

    const clamped = Math.max(0, Math.min(energy, capacity));
    const ratio = capacity > 0 ? clamped / capacity : 0;

    ctx.save();

    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, size, size);

    if (ratio > 0) {
      const fh = size * ratio;

      ctx.shadowColor = "#f1c40f";
      ctx.shadowBlur = tile * 0.4;

      ctx.fillStyle = "#f1c40f";
      ctx.fillRect(x, y + size - fh, size, fh);
    }

    ctx.shadowBlur = 0;

    ctx.strokeStyle = "#bbb";
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, size, size);

    const hatch = size * 0.18;
    ctx.fillStyle = "#222";
    ctx.fillRect(x + size / 2 - hatch / 2, y + size / 2 - hatch / 2, hatch, hatch);

    ctx.restore();
  }

  function drawLink(px: number, py: number) {
    const cx = px + tile / 2;
    const cy = py + tile / 2;

    const rOuter = tile * 0.4;
    const rMid = tile * 0.32;
    const rInner = tile * 0.22;

    ctx.save();

    function diamond(r: number, fill: string) {
      ctx.beginPath();
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }

    ctx.shadowColor = "#2ecc71";
    ctx.shadowBlur = tile * 0.2;

    diamond(rOuter, "#2ecc71");

    ctx.shadowBlur = 0;

    diamond(rMid, "#000000");
    diamond(rInner, "#999");

    ctx.restore();
  }

  // Work beam: the "shooting at it" effect from the real game — a pulsing
  // energy line from the creep to its work target with bright motes streaming
  // along it (time-driven, so it animates every rAF frame even between sim
  // snapshots). Yellow for upgrading; construction blue for building.
  // Transporter route preview (Dennis, 2026-07-12): a quiet dashed line from
  // the transporter to its CLAIMED target, dashes drifting toward the
  // destination — "where is it going", readable at a glance. Deliberately
  // dimmer and thinner than the work beams: it's a plan, not an action.
  function drawHaulLine(cx: number, cy: number, tx: number, ty: number) {
    const x1 = cx * tile + tile / 2;
    const y1 = cy * tile + tile / 2;
    const x2 = tx * tile + tile / 2;
    const y2 = ty * tile + tile / 2;
    const now = performance.now();

    ctx.save();
    ctx.strokeStyle = "rgba(26, 188, 156, 0.45)"; // transporter teal, quiet
    ctx.lineWidth = Math.max(1, tile * 0.07);
    ctx.setLineDash([tile * 0.3, tile * 0.3]);
    ctx.lineDashOffset = -(now / 45) % (tile * 0.6); // drift toward the target
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);
    // small hollow ring on the destination tile
    ctx.strokeStyle = "rgba(26, 188, 156, 0.6)";
    ctx.lineWidth = Math.max(1, tile * 0.06);
    ctx.beginPath();
    ctx.arc(x2, y2, tile * 0.32, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // MINING (Dennis, 2026-12-10: "a harvesting animation, or at least face the source"): a strike flash on the
  // source's face toward the miner, pulsing like a pick swing, and energy sparks arcing back to the creep.
  // Each creep has its own phase so a crew doesn't swing in unison.
  function drawMining(cx: number, cy: number, sx: number, sy: number, id: string, now: number) {
    const ax = cx * tile + tile / 2, ay = cy * tile + tile / 2;
    const bx = sx * tile + tile / 2, by = sy * tile + tile / 2;
    const dx = ax - bx, dy = ay - by, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
    let seed = 0; for (let i = 0; i < id.length; i++) seed = (seed * 31 + id.charCodeAt(i)) | 0;
    const phase = ((seed >>> 0) % 1000) / 1000;
    const period = 520;
    const t = ((now / period) + phase) % 1;                // 0 = the strike
    const hx = bx + ux * tile * 0.38, hy = by + uy * tile * 0.38;   // the struck face of the source
    ctx.save();
    // strike flash: bright right after the hit, fading over the swing
    const flash = Math.max(0, 1 - t * 3.2);
    if (flash > 0) {
      const g = ctx.createRadialGradient(hx, hy, 0, hx, hy, tile * 0.32);
      g.addColorStop(0, `rgba(255, 244, 190, ${0.85 * flash})`); g.addColorStop(1, "rgba(255, 220, 90, 0)");
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(hx, hy, tile * 0.32, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = `rgba(255, 250, 220, ${flash})`; ctx.lineWidth = Math.max(1, tile * 0.04); ctx.lineCap = "round";
      ctx.beginPath();
      for (let k = 0; k < 4; k++) {
        const a = Math.atan2(uy, ux) + (k - 1.5) * 0.55, r0 = tile * 0.06, r1 = tile * (0.16 + 0.1 * flash);
        ctx.moveTo(hx + Math.cos(a) * r0, hy + Math.sin(a) * r0); ctx.lineTo(hx + Math.cos(a) * r1, hy + Math.sin(a) * r1);
      }
      ctx.stroke();
    }
    // sparks: three bits of energy per swing, arcing from the struck face into the creep
    for (let k = 0; k < 3; k++) {
      const s = (t + k * 0.22) % 1;
      if (s > 0.8) continue;
      const f = s / 0.8, side = (k - 1) * tile * 0.22;
      const px = hx + (ax - hx) * f - uy * side * Math.sin(Math.PI * f);
      const py = hy + (ay - hy) * f + ux * side * Math.sin(Math.PI * f) - tile * 0.18 * Math.sin(Math.PI * f);
      ctx.fillStyle = `rgba(255, 214, 60, ${0.9 * (1 - f * 0.6)})`;
      ctx.beginPath(); ctx.arc(px, py, tile * (0.07 - 0.03 * f), 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }

  function drawUpgradeBeam(cx: number, cy: number, tx: number, ty: number,
                           rgb = "241, 196, 15") {
    const x1 = cx * tile + tile / 2;
    const y1 = cy * tile + tile / 2;
    const x2 = tx * tile + tile / 2;
    const y2 = ty * tile + tile / 2;

    const now = performance.now();
    const pulse = 0.55 + 0.35 * Math.sin(now / 120);

    ctx.save();

    ctx.shadowColor = `rgb(${rgb})`;
    ctx.shadowBlur = tile * 0.4;
    ctx.strokeStyle = `rgba(${rgb}, ${pulse})`;
    ctx.lineWidth = Math.max(1.5, tile * 0.12);
    ctx.setLineDash([tile * 0.35, tile * 0.25]);
    ctx.lineDashOffset = -(now / 30) % (tile * 0.6); // dashes flow toward the controller
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Motes: three bright sparks travelling creep -> target.
    for (let i = 0; i < 3; i++) {
      const t = ((now / 500) + i / 3) % 1;
      const mx = x1 + (x2 - x1) * t;
      const my = y1 + (y2 - y1) * t;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(mx, my, Math.max(1.5, tile * 0.09), 0, Math.PI * 2);
      ctx.fill();
    }

    // Impact glow on the target.
    const g = 0.35 + 0.25 * Math.sin(now / 90);
    ctx.fillStyle = `rgba(${rgb}, ${g})`;
    ctx.beginPath();
    ctx.arc(x2, y2, tile * 0.45, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  /**
   * =========
   * Overlays
   * =========
   */

  // Exit tiles: any non-wall tile on the room's outer edge is a doorway to the
  // neighboring room (that's the actual game rule). Tint it and point an arrow
  // outward, like the exit highlights on the real Screeps map.
  function drawExitTile(tx: number, ty: number, dx: number, dy: number) {
    const px = tx * tile;
    const py = ty * tile;

    ctx.fillStyle = "rgba(46, 204, 113, 0.22)";
    ctx.fillRect(px, py, tile, tile);

    const cx = px + tile / 2;
    const cy = py + tile / 2;
    const a = tile * 0.3;      // arrow length from center to tip
    const w = tile * 0.28;     // half-width of the arrow base
    const bx = -dy, by = dx;   // perpendicular to the outward direction

    ctx.fillStyle = "#2ecc71";
    ctx.beginPath();
    ctx.moveTo(cx + dx * a, cy + dy * a);                          // tip (outward)
    ctx.lineTo(cx - dx * a * 0.4 + bx * w, cy - dy * a * 0.4 + by * w);
    ctx.lineTo(cx - dx * a * 0.4 - bx * w, cy - dy * a * 0.4 - by * w);
    ctx.closePath();
    ctx.fill();
  }

  function drawExits(terrain: string) {
    for (let i = 0; i < W; i++) {
      if (terrainAt(terrain, i, 0) !== 1) drawExitTile(i, 0, 0, -1);
      if (terrainAt(terrain, i, H - 1) !== 1) drawExitTile(i, H - 1, 0, 1);
      if (terrainAt(terrain, 0, i) !== 1) drawExitTile(0, i, -1, 0);
      if (terrainAt(terrain, W - 1, i) !== 1) drawExitTile(W - 1, i, 1, 0);
    }
  }


  // Every frame goes through normalizeFrame (frame.ts): a replay with missing data draws what it has. A frame
  // that still throws mid-draw is reported once and leaves the canvas as it was, never a dead viewer.
  let drawErrorShown = false;
  function draw(raw: RoomFrame) {
    const now = performance.now();
    if (quality === "low" && raw === lastFrame && now - lastDrawAt < 250) return;
    lastFrame = raw; lastDrawAt = now;
    try {
      drawFrame(normalizeFrame(raw), now);
    } catch (e) {
      if (!drawErrorShown) { drawErrorShown = true; console.error("room renderer: a frame failed to draw", e, raw); }
    }
  }

  function drawFrame(f: ReturnType<typeof normalizeFrame>, now: number) {
    const high = quality === "high";
    // a new tick: creeps glide from where they're shown now
    if (f.tick !== lastTick) {
      if (lastTick >= 0) interval = Math.max(50, Math.min(2500, now - frameAt));
      from = new Map(shown);
      lastTick = f.tick; frameAt = now;
    }
    shown.clear();
    for (const c of f.creeps) {
      shown.set(c.id, glidePos(c.id, c.x, c.y, now));
      const p = from.get(c.id);
      if (p && (p.x !== c.x || p.y !== c.y) && Math.max(Math.abs(p.x - c.x), Math.abs(p.y - c.y)) <= 4) {
        const want = Math.atan2(c.y - p.y, c.x - p.x);
        if (Math.abs(c.x - p.x) + Math.abs(c.y - p.y) > 0.3) facing.set(c.id, want);
      } else if (c.action && (c.action.x !== c.x || c.action.y !== c.y)) {
        // standing and working (mining, upgrading, building, repairing): face the work
        facing.set(c.id, Math.atan2(c.action.y - c.y, c.action.x - c.x));
      }
    }
    const pos = (c: { id: string; x: number; y: number }) => shown.get(c.id) ?? c;

    // terrain (cached), then exits (part of the high terrain)
    ctx.drawImage(terrainImage(f.terrain), 0, 0, W * tile, H * tile);
    if (!high) drawExits(f.terrain);
    if (high) drawRoadNetwork(ctx, tile, f.structures.filter(s => s.type === "road"));

    // dropped energy piles: small yellow specks, sized by amount
    for (const d of f.dropped) {
      const r = Math.max(2, tile * 0.15 * Math.min(1.6, Math.sqrt(d.amount / 50)));
      ctx.fillStyle = "rgba(241, 196, 15, 0.85)";
      ctx.beginPath();
      ctx.arc(d.x * tile + tile / 2, d.y * tile + tile / 2, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // construction sites: ONE generic symbol for every type -- a hollow dashed construction-blue box with a
    // blue X (nothing stands here yet), plus a blue progress arc for sites that take more than a touch to fund.
    for (const s of f.sites) {
      const ratio = s.total > 0 ? Math.min(1, s.progress / s.total) : 0;
      drawSiteSymbol(s.x * tile, s.y * tile, ratio, s.total > 1);
    }

    if (high) {
      for (const s of f.sources) drawSourceHigh(ctx, tile, s.x, s.y, s.cap > 0 ? s.energy / s.cap : 1, !!s.blocked);
    } else {
      // sources: outline shows full size, filled circle shrinks as the source
      // depletes (area proportional to remaining energy)
      for (const s of f.sources) {
        const cx = s.x * tile + tile / 2;
        const cy = s.y * tile + tile / 2;
        const rMax = tile * 0.35;

        const ratio = s.cap > 0 ? s.energy / s.cap : 1;

        ctx.strokeStyle = "rgba(241,196,15,0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, rMax, 0, Math.PI * 2);
        ctx.stroke();

        const rFill = rMax * Math.sqrt(ratio);
        if (rFill > 0.5) {
          ctx.fillStyle = "#f1c40f";
          ctx.beginPath();
          ctx.arc(cx, cy, rFill, 0, Math.PI * 2);
          ctx.fill();
        }

        // Blocked (crowded) source: red ring + slash, "no entry".
        if (s.blocked) {
          ctx.strokeStyle = "#e74c3c";
          ctx.lineWidth = Math.max(1.5, tile * 0.12);
          ctx.beginPath();
          ctx.arc(cx, cy, rMax + tile * 0.12, 0, Math.PI * 2);
          ctx.stroke();
          const r = rMax + tile * 0.12;
          const d = r * Math.SQRT1_2;
          ctx.beginPath();
          ctx.moveTo(cx - d, cy - d);
          ctx.lineTo(cx + d, cy + d);
          ctx.stroke();
        }
      }

    }

    // controller: Screeps-style octagonal gem (matches the main-server
    // viewer) -- dark body, purple core, glow, RCL number, progress ring.
    if (f.controller) {
      const c = f.controller;
      const ccx = c.x * tile + tile / 2;
      const ccy = c.y * tile + tile / 2;
      const rot = Math.PI / 8;
      const poly = (r: number, fill: string, stroke?: string) => {
        ctx.beginPath();
        for (let k = 0; k < 8; k++) {
          const a = rot + (k * Math.PI) / 4;
          const x = ccx + Math.cos(a) * r;
          const y = ccy + Math.sin(a) * r;
          if (k) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
        if (stroke) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      };
      ctx.save();
      ctx.shadowColor = "#9b59b6";
      ctx.shadowBlur = tile * 0.5;
      poly(tile * 0.48, "#2b2436", "#5d6472");
      ctx.shadowBlur = 0;
      poly(tile * 0.35, "#8e44ad");
      poly(tile * 0.2, "#c9a0dc");
      const lvl = c.level;
      const prog = c.progress;
      const need = CONTROLLER_NEXT[lvl];
      if (need) {
        const frac = Math.max(0, Math.min(1, prog / need));
        ctx.beginPath();
        ctx.strokeStyle = "rgba(155,89,182,0.35)";
        ctx.lineWidth = Math.max(2, tile * 0.08);
        ctx.arc(ccx, ccy, tile * 0.58, 0, Math.PI * 2);
        ctx.stroke();
        if (frac > 0) {
          ctx.beginPath();
          ctx.strokeStyle = "#e4b7ff";
          ctx.arc(ccx, ccy, tile * 0.58, -Math.PI / 2,
                  -Math.PI / 2 + frac * Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.fillStyle = "#fff";
      ctx.font = `bold ${tile * 0.42}px ui-monospace, monospace`;
      ctx.textAlign = "center";
      ctx.strokeStyle = "#2b2436";
      ctx.lineWidth = 3;
      ctx.strokeText(String(lvl), ccx, ccy + tile * 0.15);
      ctx.fillText(String(lvl), ccx, ccy + tile * 0.15);
      ctx.restore();
    }

    // walls/ramparts are drawn against the room's STRONGEST one
    let defenseMax = 1;
    for (const st of f.structures) {
      if (st.type !== "constructedWall" && st.type !== "rampart") continue;
      if (st.hits !== undefined && st.hits > defenseMax) defenseMax = st.hits;
    }

    // high quality: every built wall in one pass, each connected run as one continuous block
    if (high) drawWallsHigh(ctx, tile, f.structures
      .filter(st => st.type === "constructedWall" && st.hits !== undefined)
      .map(st => ({ x: st.x, y: st.y, hits: st.hits! })),
      // natural rock, plus the novice-zone walls (no hits, not ours): a wall built against either runs into it
      (x, y) => (terrainAt(f.terrain, x, y) & 1) === 1 ||
        f.structures.some(st => st.type === "constructedWall" && st.hits === undefined && st.x === x && st.y === y));

    // structures (energy/hits from the frame)
    for (const st of f.structures) {
      if (high && (st.type === "road" || st.type === "rampart")) continue;   // the road network / shield overlay
      const px = st.x * tile;
      const py = st.y * tile;

      const energy = st.energy ?? 0;
      const cap = st.cap ?? 0;

      switch (st.type) {
        case "spawn":
          drawSpawn(px, py, energy, cap || 300);
          // Pulsing white ring while a creep is being spawned.
          if (f.spawnBusy) {
            const pulse = 0.4 + 0.4 * Math.sin(performance.now() / 100);
            ctx.strokeStyle = `rgba(255, 255, 255, ${pulse})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(px + tile / 2, py + tile / 2, tile * 0.55, 0, Math.PI * 2);
            ctx.stroke();
          }
          break;

        case "extension":
          drawExtension(px, py, energy, cap || 50);
          break;

        case "tower": {
          drawTower(px, py, energy, cap || 1000);
          const want = towerAimTarget.get(st.id) ?? -Math.PI / 2;
          {
            // ease toward the target along the shortest arc: the head
            // visibly swivels instead of snapping
            let cur = towerAim.get(st.id) ?? want;
            let diff = want - cur;
            while (diff > Math.PI) diff -= 2 * Math.PI;
            while (diff < -Math.PI) diff += 2 * Math.PI;
            cur += diff * 0.25;
            towerAim.set(st.id, cur);
            const tcx = px + tile / 2, tcy = py + tile / 2;
            ctx.save();
            ctx.translate(tcx, tcy);
            ctx.rotate(cur);
            // barrel
            ctx.fillStyle = "#222";
            ctx.strokeStyle = "#999";
            ctx.lineWidth = 1;
            ctx.fillRect(0, -tile * 0.1, tile * 0.72, tile * 0.2);
            ctx.strokeRect(0, -tile * 0.1, tile * 0.72, tile * 0.2);
            // muzzle tip
            ctx.fillStyle = "#555";
            ctx.fillRect(tile * 0.58, -tile * 0.13, tile * 0.14, tile * 0.26);
            // turret head cap over the barrel base
            ctx.beginPath();
            ctx.arc(0, 0, tile * 0.27, 0, Math.PI * 2);
            ctx.fillStyle = "#3a3a3a";
            ctx.fill();
            ctx.strokeStyle = "#bbb";
            ctx.stroke();
            ctx.restore();
          }
          break;
        }

        case "container":
          drawContainer(px, py, energy, cap || 2000);
          break;

        case "storage":
          drawStorage(px, py, energy, cap || 100000);
          break;

        case "road":
          drawRoad(px, py);
          break;

        case "constructedWall":
          // the game's novice-zone walls export without hits -- not the
          // player's; they read as terrain with a faint hatch
          if (st.hits === undefined) drawNoviceWall(px, py);
          else if (high) { /* drawn above, as continuous blocks */ }
          else drawBuiltWall(px, py, st.hits, defenseMax);
          break;

        case "rampart":
          drawRampart(px, py, st.hits, defenseMax);
          break;

        case "link":
          drawLink(px, py);
          break;

        case "ruin":
          drawRuin(px, py, energy, cap || 1);
          break;

        default:
          break;
      }
    }

    // creeps: work beam first (so the creep draws over its base), then the route, then the body
    for (const c of f.creeps) {
      if (c.hostile && !high) continue;
      const p = pos(c);
      if (c.action && high && c.action.kind === "harvest") drawMining(p.x, p.y, c.action.x, c.action.y, c.id, now);
      else if (c.action) drawUpgradeBeam(p.x, p.y, c.action.x, c.action.y, ACTION_RGB[c.action.kind] ?? "220, 220, 220");
      if (showRoutes && c.route) drawHaulLine(p.x, p.y, c.route.x, c.route.y);
      if (high) { drawCreepHigh(ctx, tile, p.x * tile + tile / 2, p.y * tile + tile / 2, c, facing.get(c.id) ?? (c.hostile ? -Math.PI / 2 : Math.PI / 2)); continue; }
      const b = c.body;
      const parts = b ? (b.work ?? 0) + (b.carry ?? 0) + (b.move ?? 0) : 3;
      const scale = Math.min(1.15, 0.85 + parts * 0.05);
      drawCreep(c.x * tile, c.y * tile, c.store, c.cap || 50, scale, c.role ?? "harvester");
    }

    // ramparts over whatever stands on them (high)
    if (high) {
      drawRampartsHigh(ctx, tile, f.structures.filter(st => st.type === "rampart")
        .map(st => ({ x: st.x, y: st.y, strength: st.hits !== undefined ? Math.sqrt(st.hits / defenseMax) : 1 })));
    }

    // hostiles: invaders render red with a health bar (tower training rounds); high draws them with the creeps
    if (!high) {
      for (const h of f.creeps) {
        if (!h.hostile) continue;
        const hx = h.x * tile + tile / 2, hy = h.y * tile + tile / 2;
        ctx.save();
        ctx.shadowColor = "#e74c3c";
        ctx.shadowBlur = tile * 0.5;
        ctx.beginPath();
        ctx.arc(hx, hy, tile * 0.42, 0, Math.PI * 2);
        ctx.fillStyle = "#7a1f1f";
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "#e74c3c";
        ctx.lineWidth = 2;
        ctx.stroke();
        const hfrac = h.hp ?? 1;
        ctx.fillStyle = "#2b0d0d";
        ctx.fillRect(h.x * tile, h.y * tile - 4, tile, 3);
        ctx.fillStyle = "#e74c3c";
        ctx.fillRect(h.x * tile, h.y * tile - 4, tile * hfrac, 3);
        ctx.restore();
      }
    }

    // tower actions: swivel the barrel and draw the beam -- red flash for
    // attacks, green repair beam (the human asked to SEE the tower work)
    if (f.towerActions?.length) {
      for (const a of f.towerActions) {
        const ang = Math.atan2(a.ty - a.y, a.tx - a.x);
        towerAimTarget.set(a.id, ang);
        // the beam leaves from the BARREL TIP, not the tower's center
        const shown = towerAim.get(a.id) ?? ang;
        const sx = a.x * tile + tile / 2 + Math.cos(shown) * tile * 0.7;
        const sy = a.y * tile + tile / 2 + Math.sin(shown) * tile * 0.7;
        const ex = a.tx * tile + tile / 2, ey = a.ty * tile + tile / 2;
        ctx.save();
        if (a.kind === "attack") {
          const flick = 0.55 + 0.45 * Math.sin(performance.now() / 30);
          ctx.strokeStyle = `rgba(231, 76, 60, ${flick})`;
          ctx.lineWidth = 3;
          ctx.shadowColor = "#e74c3c";
          ctx.shadowBlur = 8;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(ex, ey);
          ctx.stroke();
          ctx.shadowBlur = 0;
          ctx.fillStyle = `rgba(255, 200, 80, ${flick})`;
          ctx.beginPath(); ctx.arc(sx, sy, tile * 0.18, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.arc(ex, ey, tile * 0.28, 0, Math.PI * 2); ctx.fill();
        } else {
          ctx.strokeStyle = "rgba(46, 204, 113, 0.8)";
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 4]);
          ctx.lineDashOffset = -(performance.now() / 40) % 8;
          ctx.shadowColor = "#2ecc71";
          ctx.shadowBlur = 6;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(ex, ey);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.shadowBlur = 0;
          ctx.fillStyle = "rgba(46, 204, 113, 0.6)";
          ctx.beginPath(); ctx.arc(ex, ey, tile * 0.2, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
    }

  }

  return { tile, ctx, draw, quality: () => quality, setQuality, tileAt };
}
