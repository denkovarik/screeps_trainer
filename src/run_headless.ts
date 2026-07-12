// Headless lap: run the sim as fast as the CPU allows, no server, no viewer.
// This is both the regression test for the game rules (exit 1 if the scripted
// harvester delivers nothing) and the speed proof for the trainer-as-lap-
// backend idea — it prints ticks/second at the end.
//
//   npx tsx src/run_headless.ts [rooms/X.json] [ticks] [--spawn-empty] [--flicker]
//   (defaults: rooms/W3N4.json, 1000 ticks, spawn starts full)
//   --flicker randomly crowds/uncrowds the source nearest the creep — the
//   oscillation stress test for target commitment.
import path from "node:path";
import type { CreepIntent } from "./shared.js";
import { harvesterIntent } from "./sim/harvester.js";
import { loadWorld, stepWorld } from "./sim/world.js";

const args = process.argv.slice(2);
const roomArg = args.find(a => a.endsWith(".json")) ?? "rooms/W3N4.json";
const ticks = parseInt(args.find(a => /^\d+$/.test(a)) ?? "1000", 10);
const spawnStartsFull = !args.includes("--spawn-empty");
const creepCount = parseInt(args.find(a => a.startsWith("--creeps="))?.split("=")[1] ?? "1", 10);
const endgame = args.includes("--endgame"); // +4 extensions, container, storage
const world = loadWorld(path.resolve(process.cwd(), roomArg), {
  spawnStartsFull,
  creepCount,
  extensions: endgame ? 4 : 0,
  container: endgame,
  storage: endgame,
});
console.log(`room: ${world.room.roomName}  spawn starts ${spawnStartsFull ? "full" : "empty"}  ` +
            `creeps ${creepCount}${endgame ? "  endgame base" : ""}`);

const spawn = world.room.structures.find(s => s.type === "spawn");
const extensions = world.room.structures.filter(s => s.type === "extension");

function digest(): string {
  const spawnE = spawn ? world.structureEnergy.get(spawn.id) : null;
  const extE = extensions.reduce((acc, e) => acc + (world.structureEnergy.get(e.id)?.energy ?? 0), 0);
  const srcs = world.room.sources
    .map(s => `${world.sourceEnergy.get(s.id)?.energy}/${s.energyCapacity}`)
    .join(" ");
  const stores = world.creeps.reduce((acc, c) => acc + c.store, 0);
  const cap = world.creeps.reduce((acc, c) => acc + c.storeCapacity, 0);
  return (
    `tick ${String(world.tick).padStart(5)}  ` +
    `creeps ${world.creeps.length} (stores ${String(stores).padStart(3)}/${cap})  ` +
    `delivered ${String(world.energyDelivered).padStart(5)}  ` +
    `upgraded ${String(world.energyUpgraded).padStart(5)}  ` +
    `spawn ${spawnE?.energy}/${spawnE?.capacity}  ext ${extE}/${extensions.length * 50}  ` +
    `sources ${srcs}`
  );
}

const flicker = args.includes("--flicker");
let blockedId: string | null = null;
let flickerAt = 40;

console.log(digest());
const t0 = performance.now();
for (let i = 0; i < ticks; i++) {
  if (flicker && world.tick >= flickerAt) {
    if (blockedId) {
      world.sourceEnergy.get(blockedId)!.blocked = false;
      blockedId = null;
      flickerAt = world.tick + 40 + Math.floor(Math.random() * 120);
    } else {
      const c = world.creeps[0];
      const near = [...world.room.sources].sort((a, b) =>
        Math.max(Math.abs(c.x - a.x), Math.abs(c.y - a.y)) -
        Math.max(Math.abs(c.x - b.x), Math.abs(c.y - b.y)))[0];
      world.sourceEnergy.get(near.id)!.blocked = true;
      blockedId = near.id;
      flickerAt = world.tick + 30 + Math.floor(Math.random() * 90);
    }
  }
  const intents = new Map<string, CreepIntent>();
  for (const c of world.creeps) intents.set(c.id, harvesterIntent(world, c));
  stepWorld(world, intents);
  if (world.tick % 100 === 0) console.log(digest());
}
const elapsedMs = performance.now() - t0;

console.log(digest());
console.log(
  `\n${ticks} ticks in ${(elapsedMs / 1000).toFixed(2)}s ` +
  `(${Math.round(ticks / (elapsedMs / 1000)).toLocaleString()} ticks/sec)`
);
console.log(`energy delivered: ${world.energyDelivered}`);

if (world.energyDelivered === 0) {
  console.error("FAIL: harvester delivered no energy");
  process.exit(1);
}
