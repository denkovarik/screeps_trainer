// Reproduce: build an extension to completion, inspect its energy state
// at the moment of completion and a few ticks after.
import path from "node:path";
import { loadWorld, placeSite, stepWorld } from "../sim/world.js";
import type { CreepIntent } from "../shared.js";

const w = loadWorld(path.resolve(process.cwd(), "rooms/W3N4.json"), { spawnStartsFull: true });
const spawn = w.room.structures.find(s => s.type === "spawn")!;
const ok = placeSite(w, "extension", spawn.x + 2, spawn.y + 2);
console.log("site placed:", ok, JSON.stringify(w.constructionSites));

// A builder standing next to the site with infinite refills (cheat the store
// each tick) to complete it fast.
const b = w.creeps[0];
b.role = "builder";
b.x = spawn.x + 3; b.y = spawn.y + 2;
for (let i = 0; i < 700 && w.constructionSites.length > 0; i++) {
  b.store = b.storeCapacity; // magic refill; we're testing completion, not hauling
  const intents = new Map<string, CreepIntent>([[b.id, { type: "build", siteId: w.constructionSites[0].id }]]);
  stepWorld(w, intents);
}
const built = w.room.structures.find(s => s.type === "extension");
console.log("built structure:", JSON.stringify(built));
const st = built && w.structureEnergy.get(built.id);
console.log("energy state at completion:", JSON.stringify(st));
