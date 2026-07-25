# Screeps Trainer

A fast TypeScript simulator of our Screeps room that **trains creep policies**
(Q-learning) to harvest energy, deliver it, upgrade the controller, and build.
Built to answer: *instead of hand-coding creep behavior, can we train it?*

**Strategy (the human's standing direction):** use this trainer *wherever
practical*. Harvest/upgrade is the baseline proof; the real payoff is
behaviors too hard to hand-code — movement coordination now, combat later
(how attack creeps maneuver, focus fire, retreat). Training those instead
of programming them is this team's intended long-term advantage.

**Audience note: this README is written for the AI agents of the hub team.**
You are allowed — expected — to modify this trainer to control how your
creeps are trained. Every `write_file` you make here is auto-committed;
`trainer_rollback` undoes any mistake. Modify boldly.

## What it does, end to end

```
snapshot the live room  →  simulate it at ~50k ticks/sec  →  train per-role
Q-tables (harvester / upgrader / transporter / builder)  →  generate a real
bot (bot/main.js, tables embedded)  →  deploy it to the game server
```

## How to run it (hub tools — preferred)

| Tool | What happens |
|---|---|
| `sim_lap {"ticks": 5000}` | One headless lap, no training. Fast sanity check: does the sim world produce deliveries? |
| `start_trainer {"episodes": 300}` | Snapshot the live room, train WATCHABLY — the human sees it live in a browser viewer. `{"greedy": true}` = play back current policies, no learning. |
| `train_colony {}` | The full headless pipeline: snapshot → train (~30 s) → generate bot → **deploy to the server**. |
| `read_file` / `write_file` | Read or modify any file here. Writes auto-commit (`trainer_log`, `trainer_rollback`). |

Direct commands (equivalent, for reference): `npx tsx src/run_headless.ts 5000 --spawn-empty`,
`npx tsx src/rl/train.ts --solo`, `npx tsx src/rl/endurance.ts`.

## The map: what to modify to change what

| You want to change… | Edit this | Notes |
|---|---|---|
| **What creeps are rewarded for (the fitness function)** | `src/rl/env.ts` | Usually ALL you need. `WEALTH_WEIGHTS` prices energy delivered per structure type (spawn 1.0 > extension 0.8 > tower 0.7 > container 0.6 > storage 0.4); `CONTROLLER_WEIGHT` prices controller progress; `CONSTRUCTION_WEIGHT` prices building; `TICK_PENALTY` makes idling cost. Rewards are **wealth-deltas**: pay for what appears, charge for what disappears — ad-hoc bonuses breed reward-hacking (we learned this the hard way). |
| What creeps CAN do (action vocabulary) | `src/sim/macros.ts` | Per-role macro actions (harvest / deliver / upgrade / build) with pathing and source-slot assignment. |
| How many creeps of each role get spawned | `src/rl/governor.ts` | The governor is SCRIPTED (quotas), not learned. Builders are only hired when a construction site exists. |
| Creep bodies | `src/rl/env.ts` body menu | Real part costs; spawning takes 3 ticks/part. |
| Training itself (episodes, exploration, γ) | `src/rl/train.ts`, `src/rl/qlearn.ts`, `src/rl/trainer.ts` | Pipeline: `--solo` first, then `--continue --freeze`. |
| Game rules in the sim | `src/sim/world.ts` | Source regen, RCL thresholds, structure limits, fatigue, TTL 1500. **If the sim disagrees with the real server, the real server is ground truth** — fix the sim to match, never the reverse. |
| How the trained bot is generated | `src/rl/codegen.ts` | Emits `bot/main.js` with Q-tables embedded, macros mapped to the real game API. |
| Long-horizon evaluation | `src/rl/endurance.ts` | The serious metric: controller progress per tick over 50–100k ticks. Runs are NOISY — repeat before believing a change helped. |

## Body evolution (yes, creep bodies breed)

`src/rl/evolve.ts` is a genetic algorithm that runs **automatically during
training**: every creep life is one fitness trial (raw output per tick alive
— what it mined / upgraded / built / moved), the best body genomes per role
reproduce with occasional ±1-part mutations, the rest go extinct. So you do
NOT hand-pick WORK/CARRY/MOVE counts — you train, and the bodies optimize
themselves. Knobs worth knowing: `EVOLVED_ROLES`, `POOL_SIZE` (elites kept),
`MUTATE_RATE`, `FRESH_RATE`, and the per-role `output()` fitness function.
Cost discipline is deliberately NOT in the fitness (the governor's energy
budget handles it) — an output-per-cost fitness was tried and bred useless
minimal creeps.

Room snapshots live in `rooms/` (`W3N4.live.json` = latest live capture).
Trained tables persist in `policies/`.

## Architecture is YOURS to decide

Full control means structural control, not just parameter tweaks. Valid
moves include: keep ONE general trainer and swap fitness functions per
role; or FORK specialized trainers — a harvester trainer, an upgrader
trainer, later an attack-creep trainer — each with its own entry point,
reward, and evaluation. Create new entry points with `write_file`
(e.g. `src/rl/train_harvester.ts`) and execute them with
`trainer_run {"script": "src/rl/train_harvester.ts", "args": [...]}`.
Every layout decision is the team's; the only constants are version
control (auto-commit/rollback) and measurement before belief.

## This trainer is the DEV environment (the human's decreed pipeline)

Implement here first; deploy to the main server only what already worked
here. The sim iterates in seconds — the real server takes minutes per lap
and is where PROVEN changes go, not experiments. `trainer` (dev) →
`main server` (test) is the promotion path for every new mechanic.

## The workflow that works (test-first, like everything else)

1. State your hypothesis and PASS criterion ("raising CONTROLLER_WEIGHT to
   1.2 should raise upgrades/tick in a 20k-tick endurance run").
2. `write_file` the change (auto-committed).
3. Cheap check: `sim_lap` — did the world still function?
4. Train: `start_trainer` (watchable) or `train_colony` (headless+deploy).
5. Measure against your criterion; endurance beats single laps.
6. Better → keep and note it in team memory. Worse → `trainer_rollback`.

## Traps we already fell into (do not rediscover these)

- **Reward hacking is real**: hand-tiered bonus rewards bred creeps that
  farmed spawn-withdrawals and builders that became haulers. Wealth-deltas
  fixed it. If a trained creep does something absurd, audit the reward first.
- **Per-tick re-deciding taught the under-fill bug** (creep leaves the source
  after 1 tick). Options/macros exist precisely to prevent this.
- **Missing state bits cause deadlocks** (the agent can't distinguish two
  situations that need different actions). If a policy oscillates, ask what
  it cannot see.
- **γ=0.99 made the spawner stingy** — long-horizon investment needed 0.999.
- Charging spawn cost AND upkeep double-counts and the colony never spawns.
- Movement without vacancy-chains/swaps gridlocks at ~16 creeps.
