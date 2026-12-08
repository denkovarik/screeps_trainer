// THE ROOM FRAME: what every room viewer draws (Dennis, 2026-12-08: "the viewers for the test server and the
// trainer ... should be shared code so that when we change one thing in one place it reflects everywhere").
// Each source converts its own data into this one shape and hands it to the shared renderer (renderer.ts):
//   - the trainer's simulator          -> fromSim.ts
//   - the test server, live            -> (step 2: the private-server sampler)
//   - a saved / downloaded room replay -> (step 4: a file of frames)
// Positions are tiles (0..49). Everything optional is something a source may not know.

export type FrameStructure = {
  id: string;
  type: string;            // spawn, extension, tower, container, storage, road, rampart, constructedWall, link,
                           // ruin, tombstone, ...
  x: number;
  y: number;
  energy?: number;         // stored energy (spawn/extension/tower/container/storage/link/ruin/tombstone)
  cap?: number;            // its capacity
  hits?: number;           // walls/ramparts/roads/containers; a constructedWall WITHOUT hits is the game's own
  hitsMax?: number;        //   novice-zone wall (not the player's)
};

export type FrameSource = { id: string; x: number; y: number; energy: number; cap: number; blocked?: boolean };

export type FrameSite = { id: string; type: string; x: number; y: number; progress: number; total: number };

export type BodyCounts = { work?: number; carry?: number; move?: number; attack?: number; ranged?: number;
                           heal?: number; tough?: number; claim?: number };

// What a creep (or tower) did this tick, toward a tile: drawn as a beam.
export type ActionKind = "upgrade" | "build" | "repair" | "harvest" | "attack" | "heal";
export type FrameAction = { kind: ActionKind; x: number; y: number };

export type FrameCreep = {
  id: string;
  x: number;
  y: number;
  role?: string;           // harvester, upgrader, builder, transporter, ...
  body?: BodyCounts;
  store: number;           // energy carried
  cap: number;             // carry capacity
  ttl?: number;
  hostile?: boolean;       // an invader / another player's creep
  hp?: number;             // hits fraction 0..1
  action?: FrameAction;    // this tick's work beam
  route?: { x: number; y: number };  // where a transporter is heading (its claimed target)
};

export type FrameTowerAction = { id: string; x: number; y: number; tx: number; ty: number; kind: "attack" | "repair" | "heal" };

export type RoomFrame = {
  roomName: string;
  tick: number;
  terrain: string;         // 2500 digits, row-major: 0 plain, 1 wall, 2 swamp (3 = wall too)
  controller: { x: number; y: number; level: number; progress: number } | null;
  sources: FrameSource[];
  minerals?: { x: number; y: number }[];
  structures: FrameStructure[];
  sites: FrameSite[];
  creeps: FrameCreep[];
  dropped: { x: number; y: number; amount: number }[];
  towerActions?: FrameTowerAction[];
  spawnBusy?: boolean;     // a creep is being spawned
};

// Energy needed to reach the NEXT controller level, by current level.
export const CONTROLLER_NEXT: Record<number, number> = {
  1: 200, 2: 45000, 3: 135000, 4: 405000, 5: 1215000, 6: 3645000, 7: 10935000,
};

// ---------------------------------------------------------------- missing data
// MISSING DATA IS NORMAL (Dennis, 2026-12-08: "gracefully handle cases where data is missing from the room
// replays"). A replay can lack terrain, whole object lists, fields on an object, or ticks. normalizeFrame turns
// anything frame-like into a complete RoomFrame the renderer can always draw:
//   - lists missing -> empty; objects without a usable position (x/y not 0..49) -> dropped
//   - numbers missing/garbage -> safe defaults (energy 0, capacity unknown, ...); optional fields stay absent
//   - terrain missing/short/garbled -> unknown tiles read as plain floor, and terrainKnown says so
// The renderer calls it on every frame, so no source has to be perfect.

const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const optNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const onMap = (o: any): boolean =>
  !!o && Number.isInteger(o.x) && Number.isInteger(o.y) && o.x >= 0 && o.x < 50 && o.y >= 0 && o.y < 50;
const list = (v: unknown): any[] => (Array.isArray(v) ? v.filter(onMap) : []);

export function normalizeFrame(raw: any): RoomFrame & { terrainKnown: boolean } {
  const r = raw && typeof raw === "object" ? raw : {};
  let terrain = typeof r.terrain === "string" ? r.terrain : "";
  const terrainKnown = /^[0-3]{2500}$/.test(terrain);
  if (!terrainKnown) terrain = terrain.slice(0, 2500).replace(/[^0-3]/g, "0").padEnd(2500, "0");
  const ctrl = r.controller && onMap(r.controller)
    ? { x: r.controller.x, y: r.controller.y, level: num(r.controller.level, 0), progress: num(r.controller.progress, 0) }
    : null;
  return {
    roomName: typeof r.roomName === "string" ? r.roomName : "?",
    tick: num(r.tick, 0),
    terrain,
    terrainKnown,
    controller: ctrl,
    sources: list(r.sources).map((s, i) => {
      const cap = num(s.cap, 3000);
      return { id: String(s.id ?? `src${i}`), x: s.x, y: s.y, energy: num(s.energy, cap), cap, blocked: !!s.blocked };
    }),
    minerals: list(r.minerals).map(m => ({ x: m.x, y: m.y })),
    structures: list(r.structures).filter(s => typeof s.type === "string").map((s, i) => ({
      id: String(s.id ?? `st${i}`), type: s.type, x: s.x, y: s.y,
      energy: optNum(s.energy), cap: optNum(s.cap), hits: optNum(s.hits), hitsMax: optNum(s.hitsMax),
    })),
    sites: list(r.sites).map((s, i) => ({
      id: String(s.id ?? `site${i}`), type: typeof s.type === "string" ? s.type : "?", x: s.x, y: s.y,
      progress: num(s.progress, 0), total: num(s.total, 0),
    })),
    creeps: list(r.creeps).map((c, i) => ({
      id: String(c.id ?? `creep${i}`), x: c.x, y: c.y,
      role: typeof c.role === "string" ? c.role : undefined,
      body: c.body && typeof c.body === "object" ? c.body : undefined,
      store: num(c.store, 0), cap: num(c.cap, 0), ttl: optNum(c.ttl),
      hostile: !!c.hostile, hp: optNum(c.hp),
      action: c.action && onMap(c.action) && typeof c.action.kind === "string"
        ? { kind: c.action.kind, x: c.action.x, y: c.action.y } : undefined,
      route: c.route && onMap(c.route) ? { x: c.route.x, y: c.route.y } : undefined,
    })),
    dropped: list(r.dropped).map(d => ({ x: d.x, y: d.y, amount: num(d.amount, 0) })),
    towerActions: (Array.isArray(r.towerActions) ? r.towerActions : [])
      .filter((a: any) => onMap(a) && onMap({ x: a.tx, y: a.ty }))
      .map((a: any, i: number) => ({ id: String(a.id ?? `tw${i}`), x: a.x, y: a.y, tx: a.tx, ty: a.ty,
                                    kind: a.kind === "attack" || a.kind === "heal" ? a.kind : "repair" })),
    spawnBusy: !!r.spawnBusy,
  };
}
