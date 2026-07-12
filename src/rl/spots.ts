// Quick census: how many walkable harvest spots each source has.
import path from "node:path";
import { loadWorld } from "../sim/world.js";

const w = loadWorld(path.resolve(process.cwd(), process.argv[2] ?? "rooms/W3N4.json"), {});
for (const s of w.room.sources) {
  let spots = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const x = s.x + dx, y = s.y + dy;
      if (x >= 0 && x < 50 && y >= 0 && y < 50 && w.nav[y * 50 + x] !== 1) spots++;
    }
  }
  console.log(`source at (${s.x},${s.y}): ${spots} harvest spots`);
}
