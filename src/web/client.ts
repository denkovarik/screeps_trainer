import type { RoomExport, SimSnapshot } from "../shared.js";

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
function mouseToTile(ev: MouseEvent): TilePos | null {
  const rect = canvas.getBoundingClientRect();

  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;

  const mx = (ev.clientX - rect.left) * scaleX;
  const my = (ev.clientY - rect.top) * scaleY;

  const tx = Math.floor(mx / tile);
  const ty = Math.floor(my / tile);

  if (tx < 0 || tx >= W || ty < 0 || ty >= H) return null;
  return { x: tx, y: ty };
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

function drawExits() {
  if (!room) return;
  for (let i = 0; i < W; i++) {
    if (terrainAt(room.terrain, i, 0) !== 1) drawExitTile(i, 0, 0, -1);
    if (terrainAt(room.terrain, i, H - 1) !== 1) drawExitTile(i, H - 1, 0, 1);
    if (terrainAt(room.terrain, 0, i) !== 1) drawExitTile(0, i, -1, 0);
    if (terrainAt(room.terrain, W - 1, i) !== 1) drawExitTile(W - 1, i, 1, 0);
  }
}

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

  // terrain
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = terrainAt(room.terrain, x, y);
      if (v === 1) ctx.fillStyle = "#000000";      // natural wall
      else if (v === 2) ctx.fillStyle = "#2e5540"; // swamp
      else ctx.fillStyle = "#3a4a63";              // plain (kept well above the
                                                   // walls' black for contrast)
      ctx.fillRect(x * tile, y * tile, tile, tile);
    }
  }

  // room exits (doorways to neighboring rooms) along the edges
  drawExits();

  // dropped energy piles: small yellow specks, sized by amount
  for (const d of snapshot?.dropped ?? []) {
    const r = Math.max(2, tile * 0.15 * Math.min(1.6, Math.sqrt(d.amount / 50)));
    ctx.fillStyle = "rgba(241, 196, 15, 0.85)";
    ctx.beginPath();
    ctx.arc(d.x * tile + tile / 2, d.y * tile + tile / 2, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // construction sites: ONE generic symbol for every type -- a hollow
  // dashed construction-blue box with a blue X (nothing stands here yet),
  // plus a blue progress arc for sites that take more than a touch to fund.
  // A built structure is always a solid, filled thing; a site never is.
  for (const s of snapshot?.sites ?? []) {
    const ratio = s.cost > 0 ? Math.min(1, s.progress / s.cost) : 0;
    drawSiteSymbol(s.x * tile, s.y * tile, ratio, s.cost > 1);
  }

  // sources: outline shows full size, filled circle shrinks as the source
  // depletes (area proportional to remaining energy)
  for (const s of room.sources) {
    const cx = s.x * tile + tile / 2;
    const cy = s.y * tile + tile / 2;
    const rMax = tile * 0.35;

    const se = sourceEnergyById.get(s.id);
    const ratio = se && se.cap > 0 ? se.energy / se.cap : 1;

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
    if (se?.blocked) {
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

  // controller: Screeps-style octagonal gem (matches the main-server
  // viewer) -- dark body, purple core, glow, RCL number, progress ring.
  {
    const ccx = room.controller.x * tile + tile / 2;
    const ccy = room.controller.y * tile + tile / 2;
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
    const lvl = snapshot?.controllerLevel ?? 0;
    const prog = snapshot?.controllerProgress ?? 0;
    const NEXT_LEVEL: Record<number, number> = {
      1: 200, 2: 45000, 3: 135000, 4: 405000,
      5: 1215000, 6: 3645000, 7: 10935000,
    };
    const need = NEXT_LEVEL[lvl];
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

  // walls/ramparts are drawn against the room's STRONGEST one (they are
  // leveled evenly by the tower; their real maximum is in the millions)
  let defenseMax = 1;
  for (const st of room.structures) {
    if (st.type !== "constructedWall" && st.type !== "rampart") continue;
    const h = structureEnergyById.get(st.id)?.hits;
    if (h !== undefined && h > defenseMax) defenseMax = h;
  }

  // structures (use server-provided structure energy from snapshot)
  for (const st of room.structures) {
    const px = st.x * tile;
    const py = st.y * tile;

    const se = structureEnergyById.get(st.id);
    const energy = se?.energy ?? 0;
    const cap = se?.cap ?? 0;

    switch (st.type) {
      case "spawn":
        drawSpawn(px, py, energy, cap || 300);
        // Pulsing white ring while a creep is being spawned.
        if (snapshot?.spawnBusy) {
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
        if (se?.hits === undefined) drawNoviceWall(px, py);
        else drawBuiltWall(px, py, se.hits, defenseMax);
        break;

      case "rampart":
        drawRampart(px, py, se?.hits, defenseMax);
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

  // creeps (real store from the sim: the yellow core grows as it fills;
  // bigger bodies draw bigger)
  if (snapshot) {
    for (const c of snapshot.creeps) {
      // Work beams first so the creep draws on top of its own beam base.
      if (c.state === "upgrading" && (c.store ?? 0) > 0) {
        const dCtrl = Math.max(
          Math.abs(c.x - room.controller.x),
          Math.abs(c.y - room.controller.y)
        );
        if (dCtrl >= 1 && dCtrl <= 3) drawUpgradeBeam(c.x, c.y, room.controller.x, room.controller.y);
      }
      // Repairing (a wall/rampart being raised, a road or container patched): green beam to THAT structure.
      // (Before 2026-12-08 repairs were labelled "building" and the beam below drew to a nearby site instead,
      // so a builder raising a finished wall looked like it was building it over and over.)
      if (c.state === "repairing" && (c.store ?? 0) > 0) {
        const st = room.structures.find(t => t.id === c.targetId);
        if (st) {
          const d = Math.max(Math.abs(c.x - st.x), Math.abs(c.y - st.y));
          if (d >= 1 && d <= 3) drawUpgradeBeam(c.x, c.y, st.x, st.y, "46, 204, 113");
        }
      }
      // Building: construction-blue beam to the site being worked.
      if (c.state === "building" && (c.store ?? 0) > 0 && snapshot.sites) {
        const site = snapshot.sites.find(st => st.id === c.targetId) ??
          snapshot.sites.find(st =>
            Math.max(Math.abs(c.x - st.x), Math.abs(c.y - st.y)) <= 3);
        if (site) {
          const d = Math.max(Math.abs(c.x - site.x), Math.abs(c.y - site.y));
          if (d >= 1 && d <= 3) drawUpgradeBeam(c.x, c.y, site.x, site.y, "52, 152, 219");
        }
      }
      // Transporters show their route: dashed line to the claimed target.
      if (c.role === "transporter" && c.targetId && c.targetId !== "none") {
        const st = room.structures.find(t => t.id === c.targetId);
        const pile = !st && snapshot.dropped
          ? snapshot.dropped.find(d => d.id === c.targetId) : undefined;
        const dest = st ?? pile;
        if (dest && Math.max(Math.abs(c.x - dest.x), Math.abs(c.y - dest.y)) > 1) {
          drawHaulLine(c.x, c.y, dest.x, dest.y);
        }
      }
      const parts = c.body ? c.body.work + c.body.carry + c.body.move : 3;
      const scale = Math.min(1.15, 0.85 + parts * 0.05);
      drawCreep(c.x * tile, c.y * tile, c.store ?? 0, c.storeCapacity ?? 50, scale,
                c.role ?? "harvester");
    }
  }

  // hostiles: invaders render red with a health bar (tower training rounds)
  if (snapshot?.hostiles?.length) {
    for (const h of snapshot.hostiles) {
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
      const hfrac = Math.max(0, Math.min(1, h.hits / 800));
      ctx.fillStyle = "#2b0d0d";
      ctx.fillRect(h.x * tile, h.y * tile - 4, tile, 3);
      ctx.fillStyle = "#e74c3c";
      ctx.fillRect(h.x * tile, h.y * tile - 4, tile * hfrac, 3);
      ctx.restore();
    }
  }

  // tower actions: swivel the barrel and draw the beam -- red flash for
  // attacks, green repair beam (the human asked to SEE the tower work)
  if (snapshot?.towerActions?.length) {
    for (const a of snapshot.towerActions) {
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

