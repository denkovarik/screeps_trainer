export type TerrainCell = 0 | 1 | 2; // 0 plain, 1 wall, 2 swamp

export type RoomExport = {
  roomName: string;
  time: number;
  terrain: string; // length should be 2500 (50*50)
  sources: { id: string; x: number; y: number; energyCapacity: number }[];
  controller: { id: string; x: number; y: number; level: number; progress?: number };
  structures: { id: string; type: string; x: number; y: number; hits: number }[];
  exits?: Record<string, string>;
  // Optional live snapshot: the room's dynamic state at capture time. When
  // present, loadWorld boots an exact duplicate of the room as it stood.
  state?: {
    structures: Record<string, number>; // structure id -> stored energy
    creeps: {
      name: string;
      role: CreepRole;
      x: number;
      y: number;
      body: BodySpec;
      store: number;
      ttl: number;
      fatigue?: number;
      mine?: boolean; // false = someone else's creep (hostiles: future work)
    }[];
    // The USER's construction sites on the real server (any number).
    sites?: { type: string; x: number; y: number; progress: number; progressTotal?: number }[];
    // Ruins with energy left in them (ex-novice rooms are full of them: a
    // decayed base's storage/towers/extensions, ~12k energy in W47N5).
    // Withdrawable like a container, walkable, gone at decayIn ticks.
    ruins?: { id: string; x: number; y: number; energy: number; decayIn: number }[];
    // Energy lying on the ground and the sources' current fill/regen clock,
    // so an episode opens on the room exactly as the server shows it.
    dropped?: { x: number; y: number; amount: number }[];
    sources?: Record<string, { energy: number; regenIn: number }>;
  };
};

export type SimSite = { id: string; type: string; x: number; y: number; progress: number; cost: number };

export type CreepState = "harvesting" | "delivering" | "withdrawing" | "upgrading" | "building" | "repairing";

export type BodySpec = { work: number; carry: number; move: number };

export type CreepRole = "harvester" | "upgrader" | "builder" | "transporter";

export type SimCreep = {
  id: string;
  x: number;
  y: number;
  targetId: string;
  homeId?: string;       // harvesters: permanent home source (balanced by WORK parts, kept while delivering)
  role: CreepRole;
  body: BodySpec;
  bodyCost: number;      // energy this build cost (upkeep = cost amortized over lifespan)
  store: number;         // energy carried
  storeCapacity: number; // 50 per CARRY part
  ttl: number;           // ticks to live; the creep dies at 0
  fatigue: number;       // >0 = cannot move this tick
  stuckTicks?: number;   // consecutive ticks it wanted to move but couldn't
  state: CreepState;
  loadedFrom?: string;   // buffer this load was withdrawn from (no re-depositing)
  delivered: number;     // lifetime energy this creep transferred (for reward attribution)
  mined: number;         // lifetime energy this creep harvested (evolution fitness)
  upgraded: number;      // lifetime energy this creep spent on the controller
  deliveredBy: Record<string, number>; // delivered split by structure type (tiered rewards)
  withdrewBy: Record<string, number>;  // withdrawn split by structure type (tiered penalties)
  dropped?: number; // harvest this creep let fall on the ground (miner reward)
  xfer?: { id: string; amount: number; dir: 1 | -1 }[]; // this tick's transfers (+1) / withdrawals (-1), per structure (hauler reward)
  // Need-weighted container accounting: amount x fill-fraction at transfer
  // time. Depositing into an EMPTY container is worth more than topping a
  // full one; these let the reward see the difference per creep.
  fillDeposit: number;
  fillWithdraw: number;
};

// What a controller (scripted or trained policy) asks a creep to do this tick.
// The sim validates and resolves these; controllers never mutate world state.
export type CreepIntent =
  | { type: "move"; dx: number; dy: number } // each in -1..1
  | { type: "harvest"; sourceId: string; transferTo?: string } // transferTo: same-tick deposit (a link beside a parked miner)
  | { type: "transfer"; structureId: string }
  | { type: "withdraw"; structureId: string } // take energy OUT of a structure
  | { type: "pickup"; pileId: string } // scoop dropped energy, range 1
  | { type: "build"; siteId: string } // range 3, 5 energy -> 5 progress per WORK
  | { type: "repair"; structureId: string } // range 3, 100 hits per WORK per tick, 1 energy per 100 hits
  | { type: "upgrade" } // controller, range 3, 1 energy -> 1 progress per WORK
  | { type: "idle" };

export type SimStructureState = {
  id: string;
  energy: number;
  energyCapacity: number;
  // hit points for the structures the sim tracks (containers, the player's
  // walls and ramparts); absent for everything else
  hits?: number;
  hitsMax?: number;
};

export type SimSourceState = {
  id: string;
  energy: number;
  energyCapacity: number;
  blocked: boolean; // all harvest spots occupied (crowding, simulated)
};

export type TrainInfo = {
  mode: "training" | "greedy" | "showcase";
  placement?: string; // placement-learning progress summary
  episode: number;
  episodes: number;
  epsilon: number;
  lastReward: number; // total reward of the last finished episode
  creeps: number;     // current swarm size (the spawner policy's doing)
  sprinting?: boolean; // fast-forwarding between showcased episodes
};

export type SimSnapshot = {
  hostiles?: { id: string; x: number; y: number; hits: number }[];
  towerActions?: { id: string; x: number; y: number; tx: number; ty: number;
                   kind: "attack" | "repair" }[];
  tick: number;
  roomName: string;
  creeps: SimCreep[];
  structures: SimStructureState[];
  sources: SimSourceState[];
  energyDelivered: number;  // cumulative energy transferred into structures
  energyUpgraded: number;   // cumulative energy spent on the controller
  controllerProgress: number; // progress toward the NEXT controller level
  controllerLevel: number;
  // All active construction projects (builders work the nearest).
  sites?: SimSite[];
  // Dropped energy piles on the ground (decaying).
  dropped?: { id: string; x: number; y: number; amount: number }[];
  spawnBusy?: boolean;      // a creep is currently being spawned
  trainInfo?: TrainInfo;    // present when the server is running a training run
};
