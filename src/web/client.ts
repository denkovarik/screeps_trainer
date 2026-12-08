import type { RoomExport, SimSnapshot } from "../shared.js";
import { createRenderer } from "./render/renderer.js";
import { frameFromSim } from "./render/fromSim.js";

/**
 * =========
 * DOM / Canvas
 * =========
 */
const canvas = document.getElementById("room") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const statusEl = document.getElementById("status")!;
const tickEl = document.getElementById("tick")!;
const deliveredEl = document.getElementById("delivered")!;
const upgradedEl = document.getElementById("upgraded")!;
const trainEl = document.getElementById("train") as HTMLDivElement;
const toggleBtn = document.getElementById("toggle") as HTMLButtonElement;

const tileXEl = document.getElementById("tileX")!;
const tileYEl = document.getElementById("tileY")!;
const tileTerrainEl = document.getElementById("tileTerrain")!;

// Right panel structure section
const structureSectionEl = document.getElementById("structureSection") as HTMLDivElement;
const structureTypeEl = document.getElementById("structureType")!;
const structurePosEl = document.getElementById("structurePos")!;
const structureHitsEl = document.getElementById("structureHits")!;
const structureDecayEl = document.getElementById("structureDecay")!;

// Right panel creep section
const creepSectionEl = document.getElementById("creepSection") as HTMLDivElement;
const creepIdEl = document.getElementById("creepId")!;
const creepRoleEl = document.getElementById("creepRole")!;
const creepPosEl = document.getElementById("creepPos")!;
const statsTableEl = document.getElementById("statsTable") as HTMLTableElement;
const creepStateEl = document.getElementById("creepState")!;
const creepStoreEl = document.getElementById("creepStore")!;
const creepBodyEl = document.getElementById("creepBody")!;
const creepTtlEl = document.getElementById("creepTtl")!;
const creepTargetEl = document.getElementById("creepTarget")!;

// Tooltip picker
const pickTooltipEl = document.getElementById("pickTooltip") as HTMLDivElement;

// Build palette: arm a structure type, click a tile to place its
// construction site (the sim validates RCL limits and terrain).
let armedSiteType: string | null = null;
const buildBtns = Array.from(document.querySelectorAll<HTMLButtonElement>(".buildBtn"));
for (const btn of buildBtns) {
  btn.addEventListener("click", () => {
    const type = btn.dataset.type!;
    armedSiteType = armedSiteType === type ? null : type;
    for (const b of buildBtns) b.classList.toggle("armed", b.dataset.type === armedSiteType);
  });
}

// Right panel collapse (on phones the panel covers the room)
const rightPanelEl = document.getElementById("rightPanel") as HTMLDivElement;
const panelToggleEl = document.getElementById("panelToggle") as HTMLButtonElement;

function setPanelCollapsed(collapsed: boolean) {
  rightPanelEl.classList.toggle("collapsed", collapsed);
  panelToggleEl.classList.toggle("collapsed", collapsed);
  panelToggleEl.textContent = collapsed ? "❮" : "❯";
}

panelToggleEl.addEventListener("click", () => {
  setPanelCollapsed(!rightPanelEl.classList.contains("collapsed"));
});

// Start collapsed everywhere; the ❮ arrow brings it back when wanted.
setPanelCollapsed(true);

/**
 * =========
 * Constants / Types
 * =========
 */
const W = 50;
const H = 50;

type TilePos = { x: number; y: number };
type RoomStructure = RoomExport["structures"][number];

/**
 * =========
 * State
 * =========
 */
let paused = false;

let room: RoomExport | null = null;
let snapshot: SimSnapshot | null = null;

let hovered: TilePos | null = null;

// click-selected tile (optional; useful if you later want an overlay)
let selected: TilePos | null = null;

// Lookup: "x,y" -> structures[]
const structuresByPos = new Map<string, RoomStructure[]>();

// Lookup: structureId -> { energy, cap } (from simulation snapshot)
const structureEnergyById = new Map<string, { energy: number; cap: number; hits?: number; hitsMax?: number }>();

function rebuildStructureEnergyIndex() {
  structureEnergyById.clear();
  if (!snapshot) return;
  for (const s of snapshot.structures) {
    structureEnergyById.set(s.id, { energy: s.energy, cap: s.energyCapacity, hits: s.hits, hitsMax: s.hitsMax });
  }
}

// Lookup: sourceId -> { energy, cap, blocked } (from simulation snapshot)
const sourceEnergyById = new Map<string, { energy: number; cap: number; blocked: boolean }>();

function rebuildSourceEnergyIndex() {
  sourceEnergyById.clear();
  if (!snapshot || !snapshot.sources) return;
  for (const s of snapshot.sources) {
    sourceEnergyById.set(s.id, { energy: s.energy, cap: s.energyCapacity, blocked: s.blocked ?? false });
  }
}

/**
 * Simple scale: pixels per tile.
 * NOTE: if you later support zoom/pan, this becomes dynamic.
 */
const tile = Math.floor(Math.min(canvas.width / W, canvas.height / H));

/**
 * =========
 * Coordinate Helpers
 * =========
 */
function key(x: number, y: number) {
  return `${x},${y}`;
}

function terrainAt(terrainStr: string, x: number, y: number): number {
  return terrainStr.charCodeAt(y * W + x) - 48;
}

function terrainName(v: number): "plain" | "wall" | "swamp" {
  if (v === 1) return "wall";
  if (v === 2) return "swamp";
  return "plain";
}

function rebuildStructureIndex() {
  structuresByPos.clear();
  if (!room) return;

  for (const st of room.structures) {
    const k = key(st.x, st.y);
    const arr = structuresByPos.get(k);
    if (arr) arr.push(st);
    else structuresByPos.set(k, [st]);
  }
}

// Lookup: "x,y" -> creeps[]
const creepsByPos = new Map<string, SimSnapshot["creeps"][number][]>();

function rebuildCreepIndex() {
  creepsByPos.clear();
  if (!snapshot) return;

  for (const c of snapshot.creeps) {
    const k = key(c.x, c.y);
    const arr = creepsByPos.get(k);
    if (arr) arr.push(c);
    else creepsByPos.set(k, [c]);
  }
}

/**
 * Convert mouse event -> tile coordinate (handles CSS scaling).
 */
// the renderer knows the canvas's drawing space (its backing store grows on high-DPI screens)
function mouseToTile(ev: MouseEvent): TilePos | null {
  return renderer.tileAt(ev.clientX, ev.clientY);
}

/**
 * =========
 * Right Panel Updates
 * =========
 */
function updateTilePanel() {
  if (!hovered || !room) {
    tileXEl.textContent = "-";
    tileYEl.textContent = "-";
    tileTerrainEl.textContent = "-";
    return;
  }

  tileXEl.textContent = String(hovered.x);
  tileYEl.textContent = String(hovered.y);

  const t = terrainAt(room.terrain, hovered.x, hovered.y);
  tileTerrainEl.textContent = terrainName(t);
}

function clearStructurePanel() {
  structureSectionEl.style.display = "none";
  structureTypeEl.textContent = "-";
  structurePosEl.textContent = "-";
  structureHitsEl.textContent = "-";
  structureDecayEl.textContent = "-";
}

function showStructurePanel(st: RoomStructure) {
  structureSectionEl.style.display = "block";

  const live = structureEnergyById.get(st.id);
  const novice = st.type === "constructedWall" && live?.hits === undefined;
  structureTypeEl.textContent = novice ? "constructedWall (novice-zone wall, not yours)" : st.type;
  structurePosEl.textContent = `(${st.x}, ${st.y})`;

  // live hits from the sim when it tracks them (containers, your walls and
  // ramparts: shown against the hits the colony maintains them at)
  structureHitsEl.textContent = live?.hits !== undefined
    ? `${live.hits.toLocaleString()} (max ${live.hitsMax?.toLocaleString()})`
    : st.hits !== undefined && st.hits > 0 ? String(st.hits) : "-";

  // placeholder for now
  structureDecayEl.textContent = "-";
}

// Panel follows the selected creep live: each snapshot re-renders it, so you
// can watch the store fill and the state flip in real time.
let selectedCreepId: string | null = null;

function clearCreepPanel() {
  selectedCreepId = null;
  creepSectionEl.style.display = "none";
  creepIdEl.textContent = "-";
  creepRoleEl.textContent = "-";
  creepPosEl.textContent = "-";
  creepStateEl.textContent = "-";
  creepStoreEl.textContent = "-";
  creepBodyEl.textContent = "-";
  creepTtlEl.textContent = "-";
}

function bodyLabel(b?: { work: number; carry: number; move: number }): string {
  if (!b) return "-";
  return "W".repeat(b.work) + "C".repeat(b.carry) + "M".repeat(b.move);
}

function showCreepPanel(c: SimSnapshot["creeps"][number]) {
  selectedCreepId = c.id;
  creepSectionEl.style.display = "block";
  creepIdEl.textContent = c.id;
  creepRoleEl.textContent = c.role ?? "harvester";
  creepPosEl.textContent = `(${c.x}, ${c.y})`;
  creepStateEl.textContent = c.state ?? "-";
  creepStoreEl.textContent = `${c.store ?? "?"} / ${c.storeCapacity ?? "?"}`;
  creepBodyEl.textContent = bodyLabel(c.body);
  creepTtlEl.textContent = c.ttl !== undefined ? String(c.ttl) : "-";
}

function refreshSelectedCreep() {
  if (!selectedCreepId || !snapshot) return;
  const c = snapshot.creeps.find(c => c.id === selectedCreepId);
  if (c) showCreepPanel(c);
}

// The colony census + training details table below the map.
function updateStatsTable() {
  if (!snapshot) return;

  // Census: creeps grouped by role, then body build.
  const census = new Map<string, Map<string, number>>();
  for (const c of snapshot.creeps) {
    const role = c.role ?? "harvester";
    const build = bodyLabel(c.body);
    if (!census.has(role)) census.set(role, new Map());
    const byBuild = census.get(role)!;
    byBuild.set(build, (byBuild.get(build) ?? 0) + 1);
  }

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  let html = `<tr><th>Creep census</th><th>build</th><th style="text-align:right">count</th></tr>`;
  for (const role of ["harvester", "upgrader", "builder", "transporter"]) {
    const byBuild = census.get(role);
    const total = byBuild ? [...byBuild.values()].reduce((a, b) => a + b, 0) : 0;
    html += `<tr><td><b>${esc(role)}s</b></td><td></td><td class="num"><b>${total}</b></td></tr>`;
    if (byBuild) {
      for (const [build, n] of [...byBuild.entries()].sort()) {
        html += `<tr><td></td><td>${esc(build)}</td><td class="num">${n}</td></tr>`;
      }
    }
  }

  html += `<tr class="section"><td colspan="3">Economy</td></tr>`;
  const rows: [string, string][] = [
    ["tick", String(snapshot.tick)],
    ["energy delivered", String(snapshot.energyDelivered ?? 0)],
    ["energy upgraded", String(snapshot.energyUpgraded ?? 0)],
    ["controller", `RCL ${snapshot.controllerLevel ?? "?"} — progress ${snapshot.controllerProgress ?? 0}`],
    ["construction", (snapshot.sites && snapshot.sites.length > 0)
      ? snapshot.sites.map(st => `${st.type} (${st.x},${st.y}) ${st.progress}/${st.cost}`).join(" · ")
      : "nothing queued"],
    ["spawn", snapshot.spawnBusy ? "spawning…" : "idle"],
  ];
  const ti = snapshot.trainInfo;
  if (ti) {
    rows.push(["training", ti.mode === "showcase"
      ? "showcase — replaying learned placements"
      : ti.mode === "training"
      ? `episode ${ti.episode}/${ti.episodes}, ε ${ti.epsilon.toFixed(2)}` +
        (ti.sprinting ? " — ⏩ fast-forward (next showcase soon)" : " — 🎬 showcased episode")
      : "done — greedy policy"]);
    rows.push(["last episode reward", String(ti.lastReward)]);
    if (ti.placement) rows.push(["placement learning", ti.placement]);
  }
  for (const [k, v] of rows) {
    html += `<tr><td>${esc(k)}</td><td colspan="2" class="num">${esc(v)}</td></tr>`;
  }

  statsTableEl.innerHTML = html;
}

/**
 * =========
 * Tooltip Picker
 * =========
 */
function hidePickTooltip() {
  pickTooltipEl.style.display = "none";
  pickTooltipEl.innerHTML = "";
}

function structurePriority(type: string): number {
  // smaller = earlier
  switch (type) {
    case "spawn": return 0;
    case "tower": return 1;
    case "storage": return 2;
    case "container": return 3;
    case "extension": return 4;
    case "link": return 5;
    case "rampart": return 6;
    case "constructedWall": return 7;
    case "road": return 8;
    default: return 50;
  }
}

function showPickTooltip(
  items: RoomStructure[],
  screenX: number,
  screenY: number,
  onPick: (st: RoomStructure) => void
) {
  pickTooltipEl.innerHTML = "";

  const title = document.createElement("div");
  title.className = "title";
  title.textContent = "Select structure:";
  pickTooltipEl.appendChild(title);

  for (const st of items) {
    const div = document.createElement("div");
    div.className = "item";
    div.textContent = st.type;

    div.addEventListener("click", (e) => {
      e.stopPropagation(); // prevent outside-click handler
      hidePickTooltip();
      onPick(st);
    });

    pickTooltipEl.appendChild(div);
  }

  // Place near cursor
  pickTooltipEl.style.display = "block";
  pickTooltipEl.style.left = `${screenX + 12}px`;
  pickTooltipEl.style.top = `${screenY + 12}px`;

  // Clamp to viewport
  const pad = 12;
  const rect = pickTooltipEl.getBoundingClientRect();

  let left = rect.left;
  let top = rect.top;

  if (rect.right > window.innerWidth - pad) left = window.innerWidth - pad - rect.width;
  if (rect.bottom > window.innerHeight - pad) top = window.innerHeight - pad - rect.height;

  pickTooltipEl.style.left = `${Math.max(pad, left)}px`;
  pickTooltipEl.style.top = `${Math.max(pad, top)}px`;
}

// Clicking inside tooltip should NOT close it via document click
pickTooltipEl.addEventListener("click", (ev) => {
  ev.stopPropagation();
});

// Click anywhere else closes tooltip
document.addEventListener("click", (ev) => {
  const target = ev.target as Node | null;
  if (target && pickTooltipEl.contains(target)) return;
  hidePickTooltip();
});

/**
 * =========
 * Input / UI
 * =========
 */
function initInput() {
  canvas.addEventListener("mousemove", (ev) => {
    hovered = mouseToTile(ev);
    updateTilePanel();
  });

  canvas.addEventListener("mouseleave", () => {
    hovered = null;
    updateTilePanel();
  });

  canvas.addEventListener("click", (ev) => {
    ev.stopPropagation();

    hidePickTooltip();

    const t = mouseToTile(ev);

    // Armed build placement takes priority over selection.
    if (armedSiteType && t) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "placeSite", siteType: armedSiteType, x: t.x, y: t.y }));
      }
      armedSiteType = null;
      for (const b of buildBtns) b.classList.remove("armed");
      return;
    }

    if (!t) {
      selected = null;
      clearStructurePanel();
      clearCreepPanel();
      return;
    }

    selected = t;

    const creepsHere = creepsByPos.get(key(t.x, t.y)) ?? [];
    const structsHere = structuresByPos.get(key(t.x, t.y)) ?? [];

    // Nothing on tile
    if (creepsHere.length === 0 && structsHere.length === 0) {
      clearStructurePanel();
      clearCreepPanel();
      return;
    }

    // Only one thing total -> show directly
    if (creepsHere.length + structsHere.length === 1) {
      if (creepsHere.length === 1) {
        showCreepPanel(creepsHere[0]);
        clearStructurePanel();
      } else {
        showStructurePanel(structsHere[0]);
        clearCreepPanel();
      }
      return;
    }

    // Multiple items: show picker tooltip (creeps + structures)
    // We'll create "pick items" with labels and callbacks.
    type PickItem =
      | { kind: "creep"; label: string; creep: SimSnapshot["creeps"][number] }
      | { kind: "structure"; label: string; st: RoomStructure };

    const picks: PickItem[] = [];

    // Put creeps first (feels natural when you click a moving unit)
    for (const c of creepsHere) {
      picks.push({ kind: "creep", label: `Creep: ${c.id}`, creep: c });
    }

    // Then structures (sorted by priority like you already do)
    const sortedStructs = [...structsHere].sort(
      (a, b) => structurePriority(a.type) - structurePriority(b.type)
    );
    for (const st of sortedStructs) {
      picks.push({ kind: "structure", label: `Structure: ${st.type}`, st });
    }

    // Render picker using existing tooltip DOM
    pickTooltipEl.innerHTML = "";

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = "Select entity:";
    pickTooltipEl.appendChild(title);

    for (const p of picks) {
      const div = document.createElement("div");
      div.className = "item";
      div.textContent = p.label;

      div.addEventListener("click", (e) => {
        e.stopPropagation();
        hidePickTooltip();

        if (p.kind === "creep") {
          showCreepPanel(p.creep);
          clearStructurePanel();
        } else {
          showStructurePanel(p.st);
          clearCreepPanel();
        }
      });

      pickTooltipEl.appendChild(div);
    }

    // Place tooltip
    pickTooltipEl.style.display = "block";
    pickTooltipEl.style.left = `${ev.clientX + 12}px`;
    pickTooltipEl.style.top = `${ev.clientY + 12}px`;

    // Clamp to viewport (reuse your existing clamp logic)
    const pad = 12;
    const rect = pickTooltipEl.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    if (rect.right > window.innerWidth - pad) left = window.innerWidth - pad - rect.width;
    if (rect.bottom > window.innerHeight - pad) top = window.innerHeight - pad - rect.height;
    pickTooltipEl.style.left = `${Math.max(pad, left)}px`;
    pickTooltipEl.style.top = `${Math.max(pad, top)}px`;
  });

  toggleBtn.onclick = () => {
    paused = !paused;
    toggleBtn.textContent = paused ? "resume" : "pause";

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: paused ? "pause" : "resume" }));
    }
  };
}

// All room drawing lives in the shared renderer (render/renderer.ts): this viewer, the test server's live
// view and replays draw the same way. This file keeps the page: panels, picking, input, networking.
const renderer = createRenderer(canvas);

function drawHoverOverlay() {
  if (!hovered) return;

  const px = hovered.x * tile;
  const py = hovered.y * tile;

  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.fillRect(px, py, tile, tile);

  ctx.strokeStyle = "rgba(255,255,255,0.8)";
  ctx.lineWidth = 2;
  ctx.strokeRect(px + 1, py + 1, tile - 2, tile - 2);
}

/**
 * =========
 * Main Draw
 * =========
 */
function draw() {
  if (!room) return;
  renderer.draw(frameFromSim(room, snapshot));
  // overlays last
  drawHoverOverlay();
}

function rafLoop() {
  draw();
  requestAnimationFrame(rafLoop);
}

/**
 * =========
 * Networking
 * =========
 */
let ws: WebSocket | null = null;

// The server's boot id from our first "room" message. If a reconnect hands us
// a different one, the server restarted (likely with new viewer code) --
// reload so this tab is never stale.
let serverBootId: string | null = null;

function connect() {
  // wss when the page is served over https (e.g. through a cloudflared
  // tunnel) -- browsers block insecure ws from a secure page.
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    statusEl.textContent = "connected";
  };

  ws.onclose = () => {
    statusEl.textContent = "disconnected — retrying…";
    setTimeout(connect, 2000);
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);

    if (msg.type === "room") {
      if (msg.bootId) {
        if (serverBootId && msg.bootId !== serverBootId) {
          location.reload();
          return;
        }
        serverBootId = msg.bootId;
      }
      if (typeof msg.paused === "boolean") {
        // the server says whether it's paused (a live snapshot starts paused)
        paused = msg.paused;
        toggleBtn.textContent = paused ? "resume" : "pause";
      }
      room = msg.room as RoomExport;
      rebuildStructureIndex();
      updateTilePanel();
      clearStructurePanel();
      hidePickTooltip();
      clearCreepPanel();
    } else if (msg.type === "snap") {
      snapshot = msg.snap as SimSnapshot;
      tickEl.textContent = `tick: ${snapshot.tick}`;
      deliveredEl.textContent = `delivered: ${snapshot.energyDelivered ?? 0}`;
      upgradedEl.textContent = `upgraded: ${snapshot.energyUpgraded ?? 0}`;
      const ti = snapshot.trainInfo;
      if (ti) {
        trainEl.style.display = "";
        const creeps = ti.creeps !== undefined ? ` · creeps ${ti.creeps}` : "";
        const place = ti.placement ? ` · 📦 ${ti.placement}` : "";
        trainEl.textContent = ti.mode === "showcase"
          ? `📺 SHOWCASE — replaying learned placements${creeps}${place}`
          : ti.mode === "training"
          ? `🎓 TRAINING ep ${ti.episode}/${ti.episodes} · ε ${ti.epsilon.toFixed(2)}${creeps} · last reward ${ti.lastReward}`
          : `🏆 TRAINED — greedy policy${creeps}`;
      } else {
        trainEl.style.display = "none";
      }
      rebuildStructureEnergyIndex();
      rebuildSourceEnergyIndex();
      rebuildCreepIndex();
      refreshSelectedCreep();
      updateStatsTable();
    }
  };
}

/**
 * =========
 * Init
 * =========
 */
function init() {
  connect();
  initInput();
  rafLoop();
}

init();

