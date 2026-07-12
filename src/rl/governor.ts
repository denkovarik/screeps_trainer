// The scripted governor: deterministic workforce planning, learned creeps.
// The creep-level policies (harvester/upgrader/builder Q-tables) stay
// trained; hiring quotas come from measurement instead of learning — the
// swarm-size reward sweep (eval_swarm) peaked around 10 creeps on W3N4, and
// the LEARNED governor kept drowning in its own state space (9.5k states of
// tabular Q found degenerate mixes faster than it found the optimum).
// Dennis's call, 2026-07-12: keep the governor simple and human-legible.
//
// Rules, in priority order:
//   1. Two harvesters before anything (the economy must breathe).
//   2. Builders (up to 2) whenever a construction site exists — builders
//      exist only because there is something to build.
//   3. Harvesters up to quota, then upgraders up to quota.
// Replacement is automatic: TTL deaths drop the counts, the quotas refill.
import type { CreepRole, SimCreep } from "../shared.js";
import { BODY_MENU } from "../sim/world.js";
import type { HarvesterEnv } from "./env.js";
import type { QLearner } from "./qlearn.js";

export const WORKFORCE = {
  harvesters: 6,
  upgraders: 4,
  buildersWhileSiteOpen: 5, // Dennis's setting — his knob, do not revert
  transporters: 1,          // hired once a container/storage exists
};

const WCM = 0;  // BODY_MENU index of the balanced starter body
const CCMM = 3; // the pure-hauler body for transporters

export function scriptedGovernor(env: HarvesterEnv): { role: CreepRole; buildIdx: number } | null {
  const w = env.world;
  if (w.spawning) return null;
  const spawn = w.room.structures.find(s => s.type === "spawn");
  if (!spawn) return null;
  const energy = w.structureEnergy.get(spawn.id)?.energy ?? 0;
  if (energy < BODY_MENU[WCM].cost) return null;

  const count = (role: CreepRole) => w.creeps.filter(c => c.role === role).length;
  const h = count("harvester");
  const u = count("upgrader");
  const b = count("builder");

  const t = count("transporter");
  const buffersBuilt = w.room.structures.some(
    st => st.type === "container" || st.type === "storage");

  if (h < 2) return { role: "harvester", buildIdx: WCM };
  if (w.constructionSites.length > 0 && b < WORKFORCE.buildersWhileSiteOpen) {
    return { role: "builder", buildIdx: WCM };
  }
  if (buffersBuilt && t < WORKFORCE.transporters) {
    return { role: "transporter", buildIdx: CCMM };
  }
  if (h < WORKFORCE.harvesters) return { role: "harvester", buildIdx: WCM };
  if (u < WORKFORCE.upgraders) return { role: "upgrader", buildIdx: WCM };
  return null;
}

// The SCRIPTED builder (Dennis's call — training builders is a fool's
// errand): while a site exists, fill up then build, edge-triggered like the
// classic fill cycle; with nothing to build, act on the trained HARVESTER
// table. Returns an index into BUILDER_ACTIONS
// ["harvest", "build", "deliver", "upgrade"].
export function scriptedBuilderAction(
  env: HarvesterEnv,
  creep: SimCreep,
  harvester: QLearner,
  filling: Map<string, boolean>,
): number {
  const anyOpen = env.world.constructionSites.some(st => st.progress < st.cost);
  if (anyOpen) {
    if (creep.store === 0) filling.set(creep.id, true);
    else if (creep.store >= creep.storeCapacity) filling.set(creep.id, false);
    if (!filling.has(creep.id)) filling.set(creep.id, creep.store === 0);
    return filling.get(creep.id) ? 0 : 1; // refuel : build
  }
  // No site: the harvester policy decides (its actions map onto builder
  // action indices: harvest->0, deliver->2, upgrade->3).
  const a = harvester.best(env.stateOf(creep, "harvester"));
  return [0, 2, 3][a];
}
