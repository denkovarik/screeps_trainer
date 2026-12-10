// The trainer's simulator -> a RoomFrame (frame.ts) for the shared renderer.
import type { RoomExport, SimSnapshot } from "../../shared.js";
import type { FrameAction, FrameCreep, FrameStructure, RoomFrame } from "./frame.js";

const cheb = (ax: number, ay: number, bx: number, by: number) => Math.max(Math.abs(ax - bx), Math.abs(ay - by));

export function frameFromSim(room: RoomExport, snap: SimSnapshot | null): RoomFrame {
  const live = new Map((snap?.structures ?? []).map(s => [s.id, s]));
  const structures: FrameStructure[] = room.structures.map(st => {
    const s = live.get(st.id);
    return { id: st.id, type: st.type, x: st.x, y: st.y, energy: s?.energy, cap: s?.energyCapacity,
             hits: s?.hits, hitsMax: s?.hitsMax };
  });
  const srcLive = new Map((snap?.sources ?? []).map(s => [s.id, s]));
  const sources = room.sources.map(s => {
    const l = srcLive.get(s.id);
    return { id: s.id, x: s.x, y: s.y, energy: l?.energy ?? s.energyCapacity, cap: l?.energyCapacity ?? s.energyCapacity,
             blocked: l?.blocked ?? false };
  });
  const ctrl = room.controller;
  const byId = new Map(room.structures.map(s => [s.id, s]));
  const sites = snap?.sites ?? [];

  const creeps: FrameCreep[] = (snap?.creeps ?? []).map(c => {
    // this tick's work beam, from the creep's state and target (range 3 for work, 1 for harvest)
    let action: FrameAction | undefined;
    // mining: in the harvesting state, beside a source with energy and with room to carry (or parked on a
    // container, where the overflow goes) -- the source it's working is its target, else the nearest beside it
    if (c.state === "harvesting") {
      const src = sources.find(s => s.id === c.targetId && cheb(c.x, c.y, s.x, s.y) <= 1)
        ?? sources.find(s => cheb(c.x, c.y, s.x, s.y) <= 1);
      if (src && src.energy > 0 && !src.blocked) action = { kind: "harvest", x: src.x, y: src.y };
    }
    if (!action && (c.store ?? 0) > 0) {
      if (c.state === "upgrading") {
        const d = cheb(c.x, c.y, ctrl.x, ctrl.y);
        if (d >= 1 && d <= 3) action = { kind: "upgrade", x: ctrl.x, y: ctrl.y };
      } else if (c.state === "repairing") {
        const st = byId.get(c.targetId);
        if (st) { const d = cheb(c.x, c.y, st.x, st.y); if (d >= 1 && d <= 3) action = { kind: "repair", x: st.x, y: st.y }; }
      } else if (c.state === "building") {
        const site = sites.find(s => s.id === c.targetId) ?? sites.find(s => cheb(c.x, c.y, s.x, s.y) <= 3);
        if (site) { const d = cheb(c.x, c.y, site.x, site.y); if (d >= 1 && d <= 3) action = { kind: "build", x: site.x, y: site.y }; }
      }
    }
    // transporters: where they're heading (a structure or a ground pile)
    let route: { x: number; y: number } | undefined;
    if (c.role === "transporter" && c.targetId && c.targetId !== "none") {
      const dest = byId.get(c.targetId) ?? snap?.dropped?.find(d => d.id === c.targetId);
      if (dest && cheb(c.x, c.y, dest.x, dest.y) > 1) route = { x: dest.x, y: dest.y };
    }
    return { id: c.id, x: c.x, y: c.y, role: c.role, body: c.body, store: c.store ?? 0, cap: c.storeCapacity ?? 50,
             ttl: c.ttl, action, route };
  });
  for (const h of snap?.hostiles ?? []) {
    creeps.push({ id: h.id, x: h.x, y: h.y, store: 0, cap: 0, hostile: true, hp: Math.max(0, Math.min(1, h.hits / 800)),
                  body: { attack: 1, move: 1 } });
  }

  return {
    roomName: room.roomName,
    tick: snap?.tick ?? room.time ?? 0,
    terrain: room.terrain,
    controller: { x: ctrl.x, y: ctrl.y, level: snap?.controllerLevel ?? ctrl.level ?? 0,
                  progress: snap?.controllerProgress ?? 0 },
    sources,
    structures,
    sites: sites.map(s => ({ id: s.id, type: s.type, x: s.x, y: s.y, progress: s.progress, total: s.cost })),
    creeps,
    dropped: (snap?.dropped ?? []).map(d => ({ x: d.x, y: d.y, amount: d.amount })),
    towerActions: snap?.towerActions,
    spawnBusy: snap?.spawnBusy,
  };
}
