// Raw Screeps room objects (the game's own format: room history from screeps.com, /api/game/room-objects from
// any server) -> a RoomFrame (frame.ts) for the shared renderer. Anything missing is simply left out;
// normalizeFrame fills the gaps.
import type { ActionKind, BodyCounts, FrameCreep, FrameStructure, FrameTowerAction, RoomFrame } from "./frame.js";

const OBJ_PART: Record<string, keyof BodyCounts> = {
  work: "work", carry: "carry", move: "move", attack: "attack", ranged_attack: "ranged", heal: "heal",
  tough: "tough", claim: "claim",
};
const OBJ_ACTION: [string, ActionKind][] = [
  ["attack", "attack"], ["rangedAttack", "attack"], ["rangedMassAttack", "attack"], ["heal", "heal"],
  ["rangedHeal", "heal"], ["harvest", "harvest"], ["build", "build"], ["repair", "repair"],
  ["upgradeController", "upgrade"], ["reserveController", "upgrade"],
];
const OBJ_STRUCTURES = new Set(["spawn", "extension", "tower", "container", "storage", "road", "rampart", "constructedWall",
  "link", "ruin", "tombstone", "extractor", "lab", "terminal", "observer", "powerSpawn", "nuker", "factory"]);
const INVADER_USER = "2";        // the game's NPC invaders; "3" is the source keepers

const energyOf = (o: any): number | undefined => {
  const e = o?.store?.energy ?? o?.energy;
  return typeof e === "number" ? e : undefined;
};
const capOf = (o: any): number | undefined => {
  const c = o?.storeCapacityResource?.energy ?? o?.storeCapacity ?? o?.energyCapacity;
  return typeof c === "number" ? c : undefined;
};
function actionOf(o: any): { kind: ActionKind; x: number; y: number } | undefined {
  const log = o?.actionLog;
  if (!log || typeof log !== "object") return undefined;
  for (const [k, kind] of OBJ_ACTION) {
    const v = log[k];
    if (v && typeof v.x === "number" && typeof v.y === "number") return { kind, x: v.x, y: v.y };
  }
  return undefined;
}

/** objects: id -> object (a history tick) or a list (room-objects). owner: the room's player (default: the
 *  controller's user); creeps of anyone else are hostile. */
export function frameFromObjects(objects: Record<string, any> | any[], terrain: string, tick: number,
                                 roomName = "?", owner?: string): RoomFrame {
  const list = (Array.isArray(objects) ? objects : Object.values(objects ?? {})).filter(o => o && typeof o === "object");
  const ctrlObj = list.find(o => o.type === "controller");
  const me = owner ?? ctrlObj?.user ?? ctrlObj?.reservation?.user;
  const structures: FrameStructure[] = [];
  const towerActions: FrameTowerAction[] = [];
  const creeps: FrameCreep[] = [];
  const sources: RoomFrame["sources"] = [];
  const sites: RoomFrame["sites"] = [];
  const dropped: RoomFrame["dropped"] = [];
  const minerals: { x: number; y: number }[] = [];
  let spawnBusy = false;
  for (const o of list) {
    const t = o.type;
    if (t === "creep" || t === "powerCreep") {
      const body: BodyCounts = {};
      for (const b of Array.isArray(o.body) ? o.body : []) { const k = OBJ_PART[b?.type]; if (k) body[k] = (body[k] ?? 0) + 1; }
      const name = typeof o.name === "string" ? o.name : "";
      const role = /^([a-z]+)[_-]/i.exec(name)?.[1]?.toLowerCase();
      creeps.push({
        id: String(o._id ?? name), x: o.x, y: o.y, role, body,
        store: energyOf(o) ?? 0, cap: capOf(o) ?? 0,
        hostile: !!o.user && !!me ? o.user !== me : o.user === INVADER_USER,
        hp: typeof o.hits === "number" && o.hitsMax ? o.hits / o.hitsMax : undefined,
        action: actionOf(o),
      });
    } else if (t === "source") {
      sources.push({ id: String(o._id), x: o.x, y: o.y, energy: o.energy ?? 0, cap: o.energyCapacity ?? 3000 });
    } else if (t === "mineral") {
      minerals.push({ x: o.x, y: o.y });
    } else if (t === "constructionSite") {
      sites.push({ id: String(o._id), type: o.structureType, x: o.x, y: o.y, progress: o.progress ?? 0, total: o.progressTotal ?? 0 });
    } else if (t === "energy" || (t === "resource" && (o.resourceType ?? "energy") === "energy")) {
      dropped.push({ x: o.x, y: o.y, amount: o.energy ?? o.amount ?? 0 });
    } else if (OBJ_STRUCTURES.has(t)) {
      structures.push({ id: String(o._id), type: t, x: o.x, y: o.y, energy: energyOf(o), cap: capOf(o),
                        hits: typeof o.hits === "number" ? o.hits : undefined,
                        hitsMax: typeof o.hitsMax === "number" ? o.hitsMax : undefined });
      if (t === "spawn" && o.spawning) spawnBusy = true;
      if (t === "tower") {
        const a = actionOf(o);
        if (a) towerActions.push({ id: String(o._id), x: o.x, y: o.y, tx: a.x, ty: a.y,
                                   kind: a.kind === "attack" ? "attack" : a.kind === "heal" ? "heal" : "repair" });
      }
    }
  }
  return {
    roomName, tick, terrain,
    controller: ctrlObj ? { x: ctrlObj.x, y: ctrlObj.y, level: ctrlObj.level ?? 0, progress: ctrlObj.progress ?? 0 } : null,
    sources, minerals, structures, sites, creeps, dropped, towerActions, spawnBusy,
  };
}
