// Record ONE greedy extraction episode as a GIF, from whatever the training
// run has saved so far -- the window Dennis keeps on training progress
// without a live showcase viewer competing with the trainer.
//
//   npx tsx src/rl/record_extract.ts [rooms/X.live.json] [--ticks 20000] [--every 100] [--out logs/gifs/x.gif]
//
// Read-only (EXTRACT_READONLY): plays the save's best knob arms, champion
// bodies and the learned tables greedily, writes nothing but the GIF, a
// sidecar .json with the episode's stats, and logs/gifs/index.html (a
// self-refreshing gallery, newest first). Rendering is plain RGB tiles piped
// to ffmpeg as PPM -- no image libraries.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

process.env.EXTRACT_READONLY = "1";
const { ExtractRun } = await import("./extract.js");

const args = process.argv.slice(2);
const flag = (name: string, def: string) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : def; };
const roomFile = args.find(a => a.endsWith(".json")) ?? "rooms/W47N5.live.json";
const ticks = parseInt(flag("--ticks", "20000"), 10);
const every = parseInt(flag("--every", "100"), 10);
const outDir = path.resolve("logs/gifs");
fs.mkdirSync(outDir, { recursive: true });

// the save can be mid-write while training runs: retry the load
let run: InstanceType<typeof ExtractRun> | null = null;
for (let i = 0; i < 10 && !run; i++) {
  try { run = new ExtractRun(roomFile, 1, ticks); } catch { await new Promise(r => setTimeout(r, 1000)); }
}
if (!run) throw new Error("could not load the save");
const saveFile = path.resolve(`policies/extract.${run.room}.json`);
const episodesDone = JSON.parse(fs.readFileSync(saveFile, "utf8")).episodesDone ?? 0;
const out = path.resolve(flag("--out", path.join(outDir, `ep${String(episodesDone).padStart(5, "0")}.gif`)));

// ---------------------------------------------------------------- render
const PX = 10, W = 50, H = 50, BAR = 14;
const IW = W * PX, IH = H * PX + BAR;
type RGB = [number, number, number];
const C: Record<string, RGB> = {
  plain: [36, 38, 44], swamp: [40, 56, 38], wall: [12, 12, 15], road: [70, 72, 80],
  spawn: [240, 205, 70], extension: [200, 180, 90], tower: [220, 80, 70], container: [150, 110, 60],
  link: [60, 220, 240], storage: [230, 150, 60], constructedWall: [110, 110, 115], rampart: [60, 160, 90],
  ruin: [70, 60, 55], source: [250, 160, 40], sourceDry: [110, 80, 40], controller: [160, 110, 235],
  energy: [250, 225, 90], beam: [140, 245, 255], site: [90, 140, 220],
  harvester: [250, 140, 40], transporter: [80, 160, 250], upgrader: [190, 120, 250], builder: [100, 220, 120],
  hostile: [255, 40, 40], barBg: [20, 20, 24], bank: [240, 205, 70], reserve: [150, 110, 60], progress: [90, 90, 100],
};

function frame(world: any, beams: { ax: number; ay: number; bx: number; by: number }[]): Buffer {
  const px = Buffer.alloc(IW * IH * 3);
  const put = (x: number, y: number, c: RGB) => {
    if (x < 0 || y < 0 || x >= IW || y >= IH) return;
    const o = (y * IW + x) * 3; px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2];
  };
  const rect = (x: number, y: number, w: number, h: number, c: RGB) => {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) put(x + i, y + j, c);
  };
  const tile = (tx: number, ty: number, c: RGB, pad = 0) => rect(tx * PX + pad, ty * PX + pad, PX - 2 * pad, PX - 2 * pad, c);
  const disc = (tx: number, ty: number, r: number, c: RGB) => {
    const cx = tx * PX + PX / 2 - 0.5, cy = ty * PX + PX / 2 - 0.5;
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r + r) put(Math.round(cx + i), Math.round(cy + j), c);
  };
  const line = (ax: number, ay: number, bx: number, by: number, c: RGB) => {
    const x0 = ax * PX + PX / 2, y0 = ay * PX + PX / 2, x1 = bx * PX + PX / 2, y1 = by * PX + PX / 2;
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let k = 0; k <= n; k++) {
      const x = Math.round(x0 + (x1 - x0) * k / n), y = Math.round(y0 + (y1 - y0) * k / n);
      put(x, y, c); put(x + 1, y, c); put(x, y + 1, c);
    }
  };
  const fillBar = (tx: number, ty: number, frac: number) => {   // energy gauge along a tile's bottom edge
    const w = Math.round((PX - 2) * Math.max(0, Math.min(1, frac)));
    rect(tx * PX + 1, ty * PX + PX - 3, PX - 2, 2, [0, 0, 0]);
    rect(tx * PX + 1, ty * PX + PX - 3, w, 2, C.energy);
  };
  // terrain
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = world.terrain[y * W + x];
    tile(x, y, t === 1 ? C.wall : t === 2 ? C.swamp : C.plain);
  }
  // structures (roads first, then the rest on top)
  const structs = [...world.room.structures].sort((a: any, b: any) => (a.type === "road" ? 0 : 1) - (b.type === "road" ? 0 : 1));
  for (const s of structs) {
    const se = world.structureEnergy.get(s.id);
    switch (s.type) {
      case "road": tile(s.x, s.y, C.road, 3); break;
      case "extension": disc(s.x, s.y, 3, C.extension); break;
      case "link": {
        // a diamond, so links stand out from everything square
        for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) if (Math.abs(i) + Math.abs(j) <= 4) put(s.x * PX + 5 + i, s.y * PX + 5 + j, C.link);
        if (se) fillBar(s.x, s.y, se.energy / se.capacity);
        break;
      }
      case "container": tile(s.x, s.y, C.container, 2); if (se) fillBar(s.x, s.y, se.energy / se.capacity); break;
      case "tower": tile(s.x, s.y, C.tower, 1); if (se) fillBar(s.x, s.y, se.energy / se.capacity); break;
      case "ruin": tile(s.x, s.y, C.ruin, 3); break;
      default: tile(s.x, s.y, C[s.type] ?? [200, 200, 200], s.type === "spawn" ? 0 : 1);
        if (s.type === "spawn" && se) fillBar(s.x, s.y, se.energy / se.capacity);
    }
  }
  for (const site of world.constructionSites) {
    const x0 = site.x * PX, y0 = site.y * PX;
    for (let i = 1; i < PX - 1; i++) { put(x0 + i, y0 + 1, C.site); put(x0 + i, y0 + PX - 2, C.site); put(x0 + 1, y0 + i, C.site); put(x0 + PX - 2, y0 + i, C.site); }
  }
  for (const src of world.room.sources) {
    const st = world.sourceEnergy.get(src.id);
    tile(src.x, src.y, st && st.energy > 0 ? C.source : C.sourceDry, 1);
  }
  const ctrl = world.room.controller;
  tile(ctrl.x, ctrl.y, C.controller, 0);
  for (const d of world.dropped) if (d.amount >= 10) disc(d.x, d.y, 1, C.energy);
  // link transfers since the last frame
  for (const b of beams) line(b.ax, b.ay, b.bx, b.by, C.beam);
  // creeps: role colour, energy dot when carrying
  for (const c of world.creeps) {
    disc(c.x, c.y, 3, C[c.role] ?? [255, 255, 255]);
    if (c.store > 0) disc(c.x, c.y, 1, C.energy);
  }
  for (const h of world.hostiles) disc(h.x, h.y, 3, C.hostile);
  // bottom strip: episode progress, bank fill, store (reserve) fill
  const y0 = H * PX;
  rect(0, y0, IW, BAR, C.barBg);
  rect(0, y0 + 1, Math.round(IW * world.tick / ticks), 3, C.progress);
  let bank = 0, bankCap = 0, store = 0, storeCap = 0;
  for (const s of world.room.structures) {
    const se = world.structureEnergy.get(s.id);
    if (!se) continue;
    if (s.type === "spawn" || s.type === "extension") { bank += se.energy; bankCap += se.capacity; }
    if (s.type === "container" || s.type === "link") { store += se.energy; storeCap += se.capacity; }
  }
  rect(0, y0 + 5, Math.round(IW * (bankCap ? bank / bankCap : 0)), 4, C.bank);
  rect(0, y0 + 10, Math.round(IW * (storeCap ? store / storeCap : 0)), 3, C.reserve);
  return Buffer.concat([Buffer.from(`P6\n${IW} ${IH}\n255\n`), px]);
}

// ------------------------------------------------------------------ play
const frames: Buffer[] = [];
let beams: { ax: number; ay: number; bx: number; by: number }[] = [];
const pos = (id: string) => run!.env.world.room.structures.find((s: any) => s.id === id);
while (!run.lastEpisode) {
  const world = run.env.world;
  run.tick();
  if (run.lastEpisode) break;
  for (const e of world.linkEvents ?? []) {
    const a = pos(e.from), b = pos(e.to);
    if (a && b) beams.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y });
  }
  if (world.tick % every === 0) { frames.push(frame(world, beams)); beams = []; }
}
const s = run.lastEpisode!;

// ---------------------------------------------------------------- encode
const caption = `ep ${episodesDone}  net ${s.netPerTick.toFixed(2)}/t  M${s.harvesters} H${s.haulers} U${s.upgraders} B${s.builders}  ` +
  `links sent ${s.linkSent}  hauler->link ${s.haulerPicks.dump_link ?? 0}`;
const font = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf";
const esc = (t: string) => t.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "");
const vf = `drawtext=fontfile=${font}:text='${esc(caption)}':x=4:y=4:fontsize=12:fontcolor=white:box=1:boxcolor=black@0.6,` +
  `drawtext=fontfile=${font}:text='tick %{eif\\:(n+1)*${every}\\:d}':x=4:y=20:fontsize=12:fontcolor=white:box=1:boxcolor=black@0.6,` +
  `split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none`;
await new Promise<void>((resolve, reject) => {
  const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-vcodec", "ppm", "-framerate", "12", "-i", "-",
                             "-vf", vf, "-loop", "0", out], { stdio: ["pipe", "inherit", "inherit"] });
  ff.on("error", reject);
  ff.on("close", code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)));
  for (const f of frames) ff.stdin.write(f);
  ff.stdin.end();
});
fs.writeFileSync(out.replace(/\.gif$/, ".json"), JSON.stringify({ episodesDone, recordedAt: new Date().toISOString(), ticks, stats: s }, null, 1));

// ---------------------------------------------------------------- gallery
const entries = fs.readdirSync(outDir).filter(f => f.endsWith(".gif")).sort().reverse().map(f => {
  let st: any = null;
  try { st = JSON.parse(fs.readFileSync(path.join(outDir, f.replace(/\.gif$/, ".json")), "utf8")); } catch { /* no sidecar */ }
  const x = st?.stats;
  const knobs = x ? `M${x.harvesters} H${x.haulers} U${x.upgraders} B${x.builders}` : "";
  const line = x ? `net <b>${x.netPerTick.toFixed(2)}</b>/tick · ${knobs} · links sent ${x.linkSent} (lost ${x.linkLost}) · ` +
    `miners→link ${x.linkFedMiners} · haulers→link ${x.linkFedHaulers} · taken from links ${x.linkTaken} · ` +
    `reserve ${x.reserveAvg >= 0 ? Math.round(x.reserveAvg * 100) + "%" : "-"} · tower ${x.towerFillAvg >= 0 ? Math.round(x.towerFillAvg * 100) + "%" : "-"}` : "";
  return `<figure><img src="${f}" loading="lazy"><figcaption><b>episode ${st?.episodesDone ?? "?"}</b> · ${st?.recordedAt?.slice(11, 16) ?? ""}<br>${line}</figcaption></figure>`;
}).join("\n");
fs.writeFileSync(path.join(outDir, "index.html"), `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="60">
<title>Training GIFs</title>
<style>body{background:#16171b;color:#ddd;font:14px system-ui,sans-serif;margin:16px}figure{display:inline-block;margin:0 16px 24px 0;vertical-align:top;max-width:500px}
img{width:100%;image-rendering:pixelated;border:1px solid #333}figcaption{font-size:12px;line-height:1.5;margin-top:4px}
.key span{display:inline-block;margin-right:12px}.key i{display:inline-block;width:10px;height:10px;margin-right:4px;vertical-align:middle}</style>
<h2>Extraction training · greedy episode recorded from the save (newest first, refreshes every minute)</h2>
<p class="key"><span><i style="background:#3cdcf0"></i>link (diamond) + beam = transfer</span><span><i style="background:#fa8c28"></i>miner</span><span><i style="background:#50a0fa"></i>hauler</span>
<span><i style="background:#be78fa"></i>upgrader</span><span><i style="background:#64dc78"></i>builder</span><span><i style="background:#966e3c"></i>container</span>
<span>yellow bars = energy · bottom strip: tick, bank fill, container+link fill</span></p>
${entries}
`);
console.log(`recorded ${out} (${frames.length} frames) -- ${caption}`);
