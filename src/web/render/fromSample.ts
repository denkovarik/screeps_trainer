// The private-server sampler's frames (Screeps-Agent scripts/room_recorder.py sample(): the test server's live
// view and its recorded replays) -> a RoomFrame (frame.ts) for the shared renderer.
// Older recordings lack most fields (bodies, roles, actions, hits): everything here is optional, and
// normalizeFrame (in the renderer) fills the gaps.
import type { ActionKind, BodyCounts, FrameCreep, FrameStructure, FrameTowerAction, RoomFrame } from "./frame.js";

// the page's static room data (room_snapshot.py fetch_static)
export type SampleStatic = {
  sources?: [number, number][];
  spawns?: [number, number][];
  minerals?: [number, number][];
  controller?: [number, number] | null;
};

// the engine's actionLog names -> the renderer's beam kinds
const ACTION: Record<string, ActionKind> = {
  upgradeController: "upgrade", reserveController: "upgrade", build: "build", repair: "repair", harvest: "harvest",
  attack: "attack", rangedAttack: "attack", rangedMassAttack: "attack", heal: "heal", rangedHeal: "heal",
};
const PART: Record<string, keyof BodyCounts> = {
  w: "work", c: "carry", m: "move", a: "attack", r: "ranged", h: "heal", t: "tough", k: "claim",
};
// capacities the sampler doesn't send
const CAP: Record<string, number> = { extension: 50, tower: 1000, container: 2000, storage: 1000000, link: 800 };

export function frameFromSample(sample: any, terrain: string, stat: SampleStatic, roomName = "?"): RoomFrame {
  const s = sample && typeof sample === "object" ? sample : {};
  const structures: FrameStructure[] = [];
  const towerActions: FrameTowerAction[] = [];
  (Array.isArray(s.structs) ? s.structs : []).forEach((st: any, i: number) => {
    const id = `st${i}@${st?.x},${st?.y}`;
    structures.push({ id, type: st?.s, x: st?.x, y: st?.y, energy: st?.e, cap: CAP[st?.s], hits: st?.hp, hitsMax: st?.hm });
    if (st?.s === "tower" && Array.isArray(st.a)) {
      const kind = ACTION[st.a[0]];
      towerActions.push({ id, x: st.x, y: st.y, tx: st.a[1], ty: st.a[2],
                          kind: kind === "attack" ? "attack" : kind === "heal" ? "heal" : "repair" });
    }
  });
  // spawns come from the static data; the sample has their total energy
  (stat.spawns ?? []).forEach(([x, y], i) =>
    structures.push({ id: `spawn${i}`, type: "spawn", x, y, energy: i === 0 ? s.spawn : undefined, cap: 300 }));
  for (const sv of Array.isArray(s.salvage) ? s.salvage : []) {
    structures.push({ id: `salv@${sv?.x},${sv?.y}`, type: sv?.k === "r" ? "ruin" : "tombstone", x: sv?.x, y: sv?.y,
                      energy: sv?.e, cap: Math.max(1, sv?.e ?? 1) });
  }

  const creeps: FrameCreep[] = (Array.isArray(s.creeps) ? s.creeps : []).map((c: any, i: number) => {
    let body: BodyCounts | undefined;
    if (c?.b && typeof c.b === "object") {
      body = {};
      for (const [k, n] of Object.entries(c.b)) if (PART[k]) body[PART[k]] = Number(n) || 0;
    }
    const kind = Array.isArray(c?.a) ? ACTION[c.a[0]] : undefined;
    return {
      id: String(c?.n ?? `creep${i}`), x: c?.x, y: c?.y, role: c?.r, body,
      store: c?.e ?? 0, cap: c?.c ?? 0, ttl: typeof c?.ttl === "number" && c.ttl > 0 ? c.ttl : undefined,
      hostile: !!c?.h, hp: c?.hp,
      action: kind ? { kind, x: c.a[1], y: c.a[2] } : undefined,
      route: typeof c?.hx === "number" ? { x: c.hx, y: c.hy } : undefined,
    };
  });

  // sources: live energy when sampled, else positions from the static data
  const sources = Array.isArray(s.sources) && s.sources.length
    ? s.sources.map((o: any, i: number) => ({ id: `src${i}`, x: o?.x, y: o?.y, energy: o?.e, cap: o?.cap ?? 3000 }))
    : (stat.sources ?? []).map(([x, y], i) => ({ id: `src${i}`, x, y, energy: 3000, cap: 3000 }));

  const ctrl = Array.isArray(s.ctrl) ? s.ctrl : [0, 0];
  return {
    roomName,
    tick: s.t ?? 0,
    terrain,
    controller: stat.controller ? { x: stat.controller[0], y: stat.controller[1], level: ctrl[0] ?? 0, progress: ctrl[1] ?? 0 } : null,
    sources,
    minerals: (stat.minerals ?? []).map(([x, y]) => ({ x, y })),
    structures,
    sites: (Array.isArray(s.sites) ? s.sites : []).map((o: any, i: number) => ({
      id: `site${i}`, type: o?.s, x: o?.x, y: o?.y, progress: o?.p ?? 0, total: o?.pt ?? 0 })),
    creeps,
    dropped: (Array.isArray(s.ground) ? s.ground : []).map((g: any) => ({ x: g?.x, y: g?.y, amount: g?.e ?? 0 })),
    towerActions,
    spawnBusy: !!s.spawning,
  };
}
