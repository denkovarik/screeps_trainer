import express from "express";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "node:url";

import type { CreepIntent } from "./shared.js";
import { GreedyLap, TrainingRun } from "./rl/trainer.js";
import { ExtractRun } from "./rl/extract.js";
import { applySaved, loadSaved, parseRunArgs } from "./rl/session.js";
import { harvesterIntent } from "./sim/harvester.js";
import { buildSnapshot, describeInvaders, loadWorld, placeSite, stepWorld } from "./sim/world.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// Room exports live in rooms/ (captured from real servers by
// Screeps-Agent's scripts/export_room.py). Pick one:
//   npx tsx src/server.ts [ROOM.json] --policy[=DIR]           watch the saved policies play (DIR default policies/)
//   npx tsx src/server.ts [ROOM.json] --train [--episodes=400] [--tps=100]   train LIVE in the viewer
//   npx tsx src/server.ts [ROOM.json] [--spawn-empty]          the scripted harvester demo
// The command line is the trainers' (rl/session.ts parseRunArgs): the room (default: the newest
// rooms/*.live.json), --ticks N (default 25000), --no-invaders, --invader-grace/-exits/-wave/-every.
// --policy plays exactly what the trainer's test laps score (trainer.ts GreedyLap): the same tables, bodies,
// build order and defense plan (rl/session.ts loadSaved), the same sim setup, the same stepping.
// --train runs Q-learning LIVE (sim speed --tps, default 100 ticks/sec vs 20 normally) -- a SPECTACLE; real
// training is headless (train.ts, branches.ts). --train --policy continues training FROM the saved policies.
const { room: roomArg, ticks: maxTicks, rest: argv } = parseRunArgs(process.argv.slice(2));
const spawnStartsFull = !argv.includes("--spawn-empty");
const trainMode = argv.includes("--train");
// --extract: the one-number mode (net energy income/tick) -- see rl/extract.ts
const extractMode = argv.includes("--extract");
const soloMode = argv.includes("--solo"); // train the harvester alone (flicker on, no spawner)
const freezeMode = argv.includes("--freeze"); // spawner-only training; harvester plays greedily
const policyArg = argv.find(a => a === "--policy" || a.startsWith("--policy="));
const episodes = parseInt(argv.find(a => a.startsWith("--episodes="))?.split("=")[1] ?? "400", 10);
const tps = parseInt(argv.find(a => a.startsWith("--tps="))?.split("=")[1] ?? (trainMode ? "100" : "20"), 10);
const ROOM_EXPORT_PATH = path.resolve(process.cwd(), roomArg);

// --policy[=DIR] or --policy=DIR/harvester_q.json: what to start from -- the one loader the trainers use
const policyDir = !policyArg ? null
  : policyArg.includes("=") ? ((p: string) => (p.endsWith(".json") ? path.dirname(p) : p))(policyArg.split("=")[1])
  : "policies";
const saved = policyDir ? loadSaved(path.resolve(process.cwd(), policyDir)) : null;

// Continuing from saved policies starts with mild exploration (0.3) instead
// of scrambling everything back to random — keeps the learned progress.
const run: TrainingRun | ExtractRun | null = extractMode
  ? new ExtractRun(ROOM_EXPORT_PATH, episodes, maxTicks, { resume: true })
  : trainMode ? (() => {
      const r = new TrainingRun(ROOM_EXPORT_PATH, episodes, maxTicks, saved?.policies ?? {},
                                saved?.policies.harvester ? 0.3 : 1.0, soloMode, freezeMode);
      if (saved) applySaved(r, saved);
      return r;
    })()
  : saved ? TrainingRun.forReplay(ROOM_EXPORT_PATH, maxTicks, saved)
  : null;
// a finished (or replay-only) TrainingRun plays through GreedyLap: exactly the trainer's test lap
let lap: GreedyLap | null = null;
if (run) {
  run.onEpisodeEnd = (s: { episode: number; epsilon: number; reward: number; delivered: number; upgraded: number }) => {
    if (s.episode % 10 === 0) {
      console.log(`ep ${s.episode}/${episodes}  eps ${s.epsilon.toFixed(2)}  ` +
                  `reward ${s.reward.toFixed(0)}  delivered ${s.delivered}  upgraded ${s.upgraded}`);
    }
  };
  // the test lap (current tables, no exploration); the best copy is what gets saved at the end
  if (run instanceof TrainingRun && trainMode && !run.solo) run.autosaveDir = path.resolve(process.cwd(), "policies");
  if (run instanceof TrainingRun) run.onBestCheck = (ep, t) =>
    console.log(`    test lap after ep ${ep}: ${t.score}${t.isBest ? "  << best so far (saved to policies/)" : `  (best ${t.best})`}` +
                `\n    build order so far: ${run.buildOrder.describe()}` +
                `\n    defense plan so far: ${run.defense.describe()}`);
}
let policySaved = !trainMode; // only a live TRAINING run saves at the end

// Scripted mode: load the room once at startup (train mode owns its world)
const world = run ? run.env.world : loadWorld(ROOM_EXPORT_PATH, { spawnStartsFull });
console.log(`room: ${world.room.roomName} (${roomArg})  ` +
            (extractMode ? `EXTRACTION training ${episodes} episodes x ${maxTicks} ticks at ${tps} ticks/sec`
             : trainMode ? `TRAINING ${episodes} episodes at ${tps} ticks/sec`
             : run ? `greedy playback of loaded policy`
             : `scripted harvester, spawn starts ${spawnStartsFull ? "full" : "empty"}`));

// Serve the web files directly from src/web in dev.
// (For "build" you can copy these into dist later; MVP keeps it simple.)
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "web", "index.html"));
});

// Serve client.ts as JS via a tiny on-the-fly TypeScript transpile? (No.)
// Instead: in dev with tsx, Node can import TS, but the browser cannot.
// So we ship client.ts compiled by tsc into dist/web/client.js on build.
// For dev, simplest: we also serve the TS source and let you compile once.
// Since you asked for “something fast”, here’s a quick path:

// In dev, we serve a precompiled client.js from dist/web/client.js if present,
// otherwise we serve the TS file as a fallback (won't run in browser).
app.get("/client.js", (_req, res) => {
  const built = path.resolve(process.cwd(), "dist", "web", "client.js");
  res.sendFile(built, (err) => {
    if (err) {
      res.status(500).send(
        "client.js not found. Run `npm run build` once, then `npm run dev`.\n" +
        "This MVP keeps bundling minimal."
      );
    }
  });
});

// The shared room renderer's modules (dist/web/render/*.js), imported by client.js as ./render/... -- the same
// files every room viewer loads (src/web/render/renderer.ts).
app.use("/render", express.static(path.resolve(process.cwd(), "dist", "web", "render")));

// The replay viewer (/replay?file=...): plays room replays saved by scripts/download_replay.py into replays/,
// through the same shared renderer.
const REPLAYS_DIR = path.resolve(process.cwd(), "replays");
app.get("/replay", (_req, res) => res.sendFile(path.join(__dirname, "web", "replay.html")));
app.get("/replayPage.js", (_req, res) => {
  res.sendFile(path.resolve(process.cwd(), "dist", "web", "replayPage.js"), (err) => {
    if (err) res.status(500).send("replayPage.js not found. Run `npm run build` once.");
  });
});
app.use("/replays", express.static(REPLAYS_DIR));
app.get("/api/replays", (_req, res) => {
  let names: string[] = [];
  try { names = fs.readdirSync(REPLAYS_DIR).filter(n => n.endsWith(".json")); } catch { /* no folder yet */ }
  const list = names.map(name => {
    const st = fs.statSync(path.join(REPLAYS_DIR, name));
    return { name, mb: st.size / 1e6, mtime: st.mtimeMs };
  }).sort((a, b) => b.mtime - a.mtime);
  res.json(list);
});

// A live snapshot (export_room.py --live) starts PAUSED in the scripted viewer, so its creeps can't age out
// before anyone looks (at 20 ticks/sec a real creep's last ~1400 ticks are gone in ~70 s). --run starts it
// running anyway. Training modes always run.
let paused = !run && !!world.room.state && !argv.includes("--run");
if (paused) console.log("paused at the captured state: press resume in the viewer (or start with --run)");
let lastRoom = run ? run.env.world.room : null;
let lastStructureCount = lastRoom ? lastRoom.structures.length : 0;

// Changes each server restart; the client reloads itself when it reconnects
// and sees a new one, so open tabs never show a stale build of the viewer.
const BOOT_ID = `${process.pid}-${Date.now()}`;

// WS connections
wss.on("connection", (ws) => {
  // Send room once (the CURRENT world's room — training resets swap worlds)
  const room = run ? run.env.world.room : world.room;
  ws.send(JSON.stringify({ type: "room", room, bootId: BOOT_ID, paused }));
  // the current state right away, so a paused world is visible (the tick loop sends nothing while paused)
  ws.send(JSON.stringify({ type: "snap", snap: buildSnapshot(run ? run.env.world : world) }));

  ws.on("message", (buf) => {
    try {
      const msg = JSON.parse(buf.toString());
      if (msg.type === "pause") paused = true;
      if (msg.type === "resume") paused = false;
      if (msg.type === "placeSite") {
        // The USER's build order, straight into the running world.
        const target = run ? run.env.world : world;
        const ok = placeSite(target, String(msg.siteType), Number(msg.x), Number(msg.y));
        console.log(`placeSite ${msg.siteType} at (${msg.x},${msg.y}): ${ok ? "ok" : "rejected"}`);
      }
    } catch {
      // ignore
    }
  });
});

// Main sim loop: tick at `tps`, broadcast snapshots at a human rate (20/s).
const BROADCASTS_PER_SECOND = 20;
const ticksPerInterval = Math.max(1, Math.round(tps / BROADCASTS_PER_SECOND));

// Sampled showcasing (Dennis, 2026-07-13: "it doesn't need to show us every
// epoch"): only every SHOWCASE_EVERY-th episode plays at watchable speed;
// the rest SPRINT headless at full sim speed (bounded per interval so the
// event loop and WebSocket stay responsive). Training that took ~an hour to
// watch now takes about a minute, and you still see the colony evolve.
const SHOWCASE_EVERY = parseInt(
  argv.find(a => a.startsWith("--showcase-every="))?.split("=")[1] ?? "10", 10);
const SPRINT_TICKS_PER_INTERVAL = 4000; // ~80k t/s at 20 intervals/sec
const showcased = (ep: number) =>
  ep % SHOWCASE_EVERY === 1 || SHOWCASE_EVERY <= 1;

setInterval(() => {
  if (paused) return;

  let snap;
  if (run) {
    if (run instanceof TrainingRun && run.finished) {
      // the policy PLAYING: the trainer's own test lap, lap after lap (a new lap when one ends)
      for (let i = 0; i < ticksPerInterval; i++) {
        lap ??= new GreedyLap(run);
        if (lap.step()) lap = null;
      }
    } else if (run.finished || showcased(run.episode)) {
      // watchable: normal throttled ticking
      for (let i = 0; i < ticksPerInterval; i++) run.tick();
    } else {
      // sprint: full speed until the next showcased episode (or budget out)
      for (let i = 0; i < SPRINT_TICKS_PER_INTERVAL; i++) {
        run.tick();
        if (run.finished || showcased(run.episode)) break;
      }
    }
    // Episode resets create a new world, and construction ADDS structures
    // mid-episode — viewers need fresh room geometry for both.
    if (run.env.world.room !== lastRoom ||
        run.env.world.room.structures.length !== lastStructureCount) {
      lastRoom = run.env.world.room;
      lastStructureCount = lastRoom.structures.length;
      const payload = JSON.stringify({ type: "room", room: lastRoom, bootId: BOOT_ID });
      for (const client of wss.clients) {
        if (client.readyState === 1) client.send(payload);
      }
    }
    snap = buildSnapshot(run.env.world);
    snap.trainInfo = run.info();
    snap.trainInfo.sprinting = !run.finished && !showcased(run.episode);
    if (run.finished && !policySaved) {
      policySaved = true;
      const out = path.resolve(process.cwd(), "policies/harvester_q.json");
      if (run.solo) {
        run.saveHarvesterPolicy(out);
        console.log(`training finished -> greedy showcase; policy saved: ${out}`);
      } else {
        const saved = (run as TrainingRun).saveBestPolicies(path.resolve(process.cwd(), "policies"));
        (run as TrainingRun).saveFinalPolicies(path.resolve(process.cwd(), "policies/final"));
        console.log("the final tables (end of the run) are in policies/final/");
        console.log(`training finished -> greedy showcase; saved the BEST policies ` +
                    `(episode ${saved.episode}, test score ${saved.score}) for all four roles in policies/`);
        console.log(`build order learned: ${(run as TrainingRun).buildOrder.describe()} -> policies/build_order.json`);
      }
      console.log(run.policyTable());
    }
  } else {
    const intents = new Map<string, CreepIntent>();
    for (const c of world.creeps) intents.set(c.id, harvesterIntent(world, c));
    for (let i = 0; i < ticksPerInterval - 1; i++) {
      stepWorld(world, intents);
      intents.clear();
      for (const c of world.creeps) intents.set(c.id, harvesterIntent(world, c));
    }
    snap = stepWorld(world, intents);
  }

  const payload = JSON.stringify({ type: "snap", snap: snap });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
}, Math.floor(1000 / BROADCASTS_PER_SECOND));

const PORT = Number(process.env.PORT) || 5173;   // PORT=5174 to run a second viewer beside the first
server.listen(PORT, () => {
  console.log(`Viewer: http://localhost:${PORT}` +
              `  (${describeInvaders()})`);
});

