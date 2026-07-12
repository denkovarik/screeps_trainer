// Boot the trainer from the live snapshot and print its tick-0 creeps —
// should be an exact match of the server's.
import path from "node:path";
import { loadWorld } from "../sim/world.js";

const w = loadWorld(path.resolve(process.cwd(), "rooms/W3N4.live.json"), {});
console.log("TRAINER duplicate at tick 0:");
for (const c of w.creeps) {
  console.log(`  ${c.id.padEnd(20)} (${c.x},${c.y}) store=${c.store} ttl=${c.ttl} role=${c.role} fatigue=${c.fatigue}`);
}
const spawn = w.room.structures.find(s => s.type === "spawn")!;
console.log(`  spawn energy=${w.structureEnergy.get(spawn.id)?.energy}  RCL=${w.controllerLevel} progress=${w.controllerProgress}`);
