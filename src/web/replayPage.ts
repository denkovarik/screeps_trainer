// The replay viewer (/replay): plays a downloaded room replay (scripts/download_replay.py) through the SHARED
// renderer -- the same drawing as the trainer and the test-server views, same quality levels (Q).
import { createRenderer } from "./render/renderer.js";
import { frameFromObjects } from "./render/fromObjects.js";
import { openReplay, type Replay, type ReplayFile } from "./render/replay.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("room");
const renderer = createRenderer(canvas, { showRoutes: false });
const scrub = $<HTMLInputElement>("scrub");
const speedSel = $<HTMLSelectElement>("speed");
const playBtn = $("play");

let replay: Replay | null = null;
let tick = 0, playing = false, acc = 0, lastT = performance.now();
let frame: ReturnType<typeof frameFromObjects> | null = null;

function load(raw: ReplayFile, label: string) {
  try {
    replay = openReplay(raw);
  } catch (e) {
    $("source").textContent = `can't open ${label}: ${(e as Error).message}`;
    return;
  }
  const r = replay;
  $("title").textContent = `Room ${r.room}`;
  $("source").textContent = `${r.server === "official" ? `screeps.com ${r.shard ?? ""}` : r.server === "test" ? "test server" : r.server} · ${label}`;
  $("range").textContent = `${r.from.toLocaleString()} – ${r.to.toLocaleString()}`;
  const gapTicks = r.gaps.reduce((s, [a, b]) => s + b - a + 1, 0);
  $("gaps").textContent = r.gaps.length ? `${r.gaps.length} (${gapTicks} ticks)` : "none";
  if (!r.terrain || r.terrain.length !== 2500) $("source").textContent += " · terrain missing (drawn flat)";
  scrub.min = String(r.from); scrub.max = String(r.to);
  const bar = $("gapsBar"); bar.innerHTML = "";
  const span = Math.max(1, r.to - r.from);
  for (const [a, b] of r.gaps) {
    const d = document.createElement("div");
    d.style.left = `${((a - r.from) / span) * 100}%`;
    d.style.width = `${Math.max(0.3, ((b - a + 1) / span) * 100)}%`;
    d.title = `no data: ticks ${a}–${b}`;
    bar.appendChild(d);
  }
  seek(r.from);
}

function seek(t: number) {
  if (!replay) return;
  tick = Math.max(replay.from, Math.min(replay.to, Math.round(t)));
  scrub.value = String(tick);
  const at = replay.at(tick);
  $("tick").textContent = tick.toLocaleString();
  const st = $("state");
  st.hidden = !(at.gap || at.stale);
  st.className = "badge " + (at.gap ? "gap" : "stale");
  st.textContent = at.gap ? "gap: no data" : "tick not recorded: last known state";
  $("overlay").hidden = !at.gap;
  if (at.objects) {
    frame = frameFromObjects(at.objects, replay.terrain, tick, replay.room, replay.owner);
    const objs = Object.values(at.objects);
    const c = frame.controller;
    $("ctrl").textContent = c ? `RCL ${c.level} · ${c.progress.toLocaleString()}` : "–";
    let e = 0, cap = 0;
    for (const o of objs) if (o && (o.type === "spawn" || o.type === "extension")) {
      e += o.store?.energy ?? o.energy ?? 0; cap += o.storeCapacityResource?.energy ?? o.energyCapacity ?? 0;
    }
    $("energy").textContent = cap ? `${e} / ${cap}` : "–";
    $("creeps").textContent = String(frame.creeps.filter(x => !x.hostile).length);
    $("hostiles").textContent = String(frame.creeps.filter(x => x.hostile).length);
    $("sites").textContent = String(frame.sites.length);
  }
  // in a gap the last frame stays on screen, dimmed by the overlay
}

function setPlaying(p: boolean) {
  playing = p && !!replay;
  playBtn.textContent = playing ? "❚❚" : "▶";
  acc = 0;
}

function loop(now: number) {
  const dt = Math.min(0.25, (now - lastT) / 1000); lastT = now;
  if (playing && replay) {
    acc += dt * Number(speedSel.value);
    if (acc >= 1) {
      const n = Math.floor(acc); acc -= n;
      if (tick >= replay.to) setPlaying(false); else seek(tick + n);
    }
  }
  if (frame) renderer.draw(frame);
  $("quality").textContent = renderer.quality();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// controls
playBtn.onclick = () => setPlaying(!playing);
$("back").onclick = () => { setPlaying(false); seek(tick - 1); };
$("fwd").onclick = () => { setPlaying(false); seek(tick + 1); };
scrub.oninput = () => seek(+scrub.value);
window.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).tagName === "SELECT") return;
  if (e.key === " ") { e.preventDefault(); setPlaying(!playing); }
  else if (e.key === "ArrowRight") { setPlaying(false); seek(tick + (e.shiftKey ? 100 : 1)); }
  else if (e.key === "ArrowLeft") { setPlaying(false); seek(tick - (e.shiftKey ? 100 : 1)); }
  else if (e.key === "Home" && replay) seek(replay.from);
  else if (e.key === "End" && replay) seek(replay.to);
  else if (e.key === "+" || e.key === "=") speedSel.selectedIndex = Math.min(speedSel.options.length - 1, speedSel.selectedIndex + 1);
  else if (e.key === "-") speedSel.selectedIndex = Math.max(0, speedSel.selectedIndex - 1);
});

// files: the server's replays/ folder, a picked file, or a dropped one
async function loadFromServer(name: string) {
  $("source").textContent = `loading ${name}…`;
  try {
    const r = await fetch(`/replays/${encodeURIComponent(name)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    load(await r.json(), name);
    const t = Number(new URLSearchParams(location.search).get("t"));
    if (t) seek(t);
    history.replaceState(null, "", `?file=${encodeURIComponent(name)}${t ? `&t=${t}` : ""}`);
  } catch (e) {
    $("source").textContent = `can't load ${name}: ${(e as Error).message}`;
  }
}
async function loadLocal(f: File) {
  try { load(JSON.parse(await f.text()), f.name); }
  catch (e) { $("source").textContent = `can't read ${f.name}: ${(e as Error).message}`; }
}
const filesSel = $<HTMLSelectElement>("files");
filesSel.onchange = () => { if (filesSel.value) loadFromServer(filesSel.value); };
$<HTMLInputElement>("pick").onchange = (e) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) loadLocal(f); };
const drop = $("drop");
for (const el of [drop, canvas]) {
  el.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  el.addEventListener("dragleave", () => drop.classList.remove("over"));
  el.addEventListener("drop", (e) => {
    e.preventDefault(); drop.classList.remove("over");
    const f = (e as DragEvent).dataTransfer?.files?.[0]; if (f) loadLocal(f);
  });
}
(async () => {
  try {
    const list: { name: string; mb: number }[] = await (await fetch("/api/replays")).json();
    for (const f of list) {
      const o = document.createElement("option"); o.value = f.name; o.textContent = `${f.name} (${f.mb.toFixed(1)} MB)`;
      filesSel.appendChild(o);
    }
  } catch { /* no list: picking/dropping still works */ }
  const want = new URLSearchParams(location.search).get("file");
  if (want) { filesSel.value = want; loadFromServer(want); }
})();
