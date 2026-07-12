// Scripted harvester controller: the hand-written oracle that proves the
// sim's game rules work end to end (this is Track B, so writing it by hand
// is allowed — it plays the role harvester_reference.js plays for the loop).
// It picks a macro action per tick from the same vocabulary the trained
// policy uses; the difference is that here the decision rule is hand-coded.
import type { CreepIntent, SimCreep } from "../shared.js";
import { macroIntent, pickDeliveryTarget } from "./macros.js";
import type { World } from "./world.js";

export function harvesterIntent(world: World, creep: SimCreep): CreepIntent {
  // Edge-triggered state flip: only at FULL and at EMPTY. A threshold
  // comparison here would recreate the flip-flop / under-fill bug family.
  if (creep.state === "harvesting" && creep.store >= creep.storeCapacity) {
    creep.state = "delivering";
  } else if (creep.state !== "harvesting" && creep.store === 0) {
    creep.state = "harvesting";
  }

  if (creep.state === "harvesting") return macroIntent(world, creep, "harvest");

  // Loaded: deliver while any sink has space; otherwise spend it on the
  // controller (macroIntent sets creep.state to the action it's doing).
  if (pickDeliveryTarget(world, creep)) return macroIntent(world, creep, "deliver");
  return macroIntent(world, creep, "upgrade");
}
