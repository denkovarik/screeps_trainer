#!/usr/bin/env python3
"""Load a room export onto the private test server, so `test` runs on OUR room (not the old W3N4).

Usage:
    python3 scripts/load_room_to_test.py rooms/W29S44.live.json          # W29S44's layout into our test room
    python3 scripts/load_room_to_test.py rooms/W29S44.live.json --into W3N4
    python3 scripts/load_room_to_test.py rooms/W29S44.live.json --real-name   # as W29S44 itself (added to the map)
    python3 scripts/load_room_to_test.py rooms/W29S44.live.json --dry-run  # print what it would do
    python3 scripts/load_room_to_test.py --restore logs/test_db_backups/db-<time>.json   # undo

What it does (test server only, profile "dev" from ../Screeps-Agent/.env.dev):
  1. BACKUP   pauses the simulation, copies the world database (/screeps/db.json in the container) to
              logs/test_db_backups/ -- `--restore <file>` puts it back
  2. ROOM     picks a room ON the test map (the one our account owns, or --into): a room off the map
              crashes every player's code in the engine. REPLACES its terrain with the export's and
              removes every object in it
  3. OBJECTS  puts in the export's sources (with their energy), controller (owned by us, the export's
              level and progress), structures (walls, spawn with its energy, extensions, ...),
              construction sites and our creeps (bodies, carry, time to live, role in Memory)
  4. ACCOUNT  our account gives up every other room it owns (controller unclaimed, its spawns and creeps
              removed), so the bot runs only in this room; Memory is reset to the loaded creeps' roles
  5. RESUME   map.updateTerrainData(), opens the room, resumes the simulation

The NPC bots and every other room are left alone.
"""
import argparse
import json
import os
import random
import subprocess
import sys
import time

import _bootstrap  # noqa: F401  (repo root importable, cwd = repo root)

from screeps_agent.env.config import Config
from screeps_agent.env.api import ScreepsAPI

TRAINER = os.getcwd()
AGENT = os.path.join(os.path.dirname(TRAINER), "Screeps-Agent")
DB_IN_CONTAINER = "/screeps/db.json"
BACKUPS = os.path.join(TRAINER, "logs", "test_db_backups")
TEST_ROOM_FILE = os.path.join(TRAINER, "logs", "test_room")   # the room loaded on test, for deploy_bot.py
CONTROLLER_DOWNGRADE = {1: 20000, 2: 10000, 3: 20000, 4: 40000, 5: 80000, 6: 120000, 7: 150000, 8: 200000}
HITS_MAX = {"spawn": 5000, "extension": 1000, "tower": 3000, "container": 250000, "storage": 10000,
            "road": 5000, "rampart": 300000000, "constructedWall": 300000000, "link": 1000}
STORE_CAP = {"spawn": 300, "extension": 50, "tower": 1000, "container": 2000, "storage": 1000000, "link": 800}


def load_config():
    here = os.getcwd()
    try:
        os.chdir(AGENT)
        return Config.from_env("dev")
    finally:
        os.chdir(here)


def new_id():
    return "%015x" % random.getrandbits(60)


def room_xy(name):
    """The engine's room coordinates (common.roomNameToXY): W0 -> x -1, E0 -> x 0, N0 -> y -1, S0 -> y 0."""
    import re
    m = re.match(r"^([WE])(\d+)([NS])(\d+)$", name.upper())
    x, y = int(m[2]), int(m[4])
    return (-x - 1 if m[1] == "W" else x), (-y - 1 if m[3] == "N" else y)


def xy_room(x, y):
    return (f"W{-x - 1}" if x < 0 else f"E{x}") + (f"N{-y - 1}" if y < 0 else f"S{y}")


def ensure_on_map(api, L, room, terrain):
    """--real-name: put `room` on the test map under its own name. The engine's world grid (driver
    runtime/mapgrid.js) is size x size rooms CENTERED ON 0, size = the widest span of all rooms (common.calcWorldSize,
    max starting at 0); a room outside it crashed every player's code (2026-12-06). So besides the room, add one
    walled-off "out of borders" PADDING room that stretches the span until the room is inside (and the size even:
    the grid's keys are -size/2 .. size/2-1). Returns True if the map changed (the server must restart)."""
    ids = [r["_id"] for r in api.cli_json("storage.db.rooms.find({})")]
    changed = False
    if room not in ids:
        print(f"   adding {room} to the test map")
        L.cli("storage.db.rooms.insert(%s)" % js({"_id": room, "status": "normal", "active": True}))
        L.cli("storage.db['rooms.terrain'].insert(%s)" % js({"room": room, "terrain": terrain, "type": "terrain"}))
        ids.append(room)
        changed = True
    x, y = room_xy(room)
    need = 2 * max(-x, x + 1, -y, y + 1)              # the grid size that holds the room
    xs, ys = [room_xy(r)[0] for r in ids], [room_xy(r)[1] for r in ids]
    min_x, max_x, min_y, max_y = min(xs), max(0, max(xs)), min(ys), max(0, max(ys))
    size = max(max_x - min_x + 1, max_y - min_y + 1)
    if size >= need and size % 2 == 0:
        return changed
    target = max(need, size + (size % 2))
    py = max_y - target + 1                           # stretch the y span to exactly `target`
    if py > min_y:                                    # (y already spans more: stretch x instead)
        pad = xy_room(max_x - target + 1, y)
    else:
        pad = xy_room(x, py)
    print(f"   adding the padding room {pad} (out of borders, all wall): the engine's map grid grows to {target}x{target}")
    L.cli("storage.db.rooms.insert(%s)" % js({"_id": pad, "status": "out of borders", "active": False}))
    L.cli("storage.db['rooms.terrain'].insert(%s)" % js({"room": pad, "terrain": "1" * 2500, "type": "terrain"}))
    return True


def js(v):
    return json.dumps(v, separators=(",", ":"))


class Loader:
    def __init__(self, api, dry):
        self.api, self.dry = api, dry

    def cli(self, cmd):
        if self.dry:
            print("   would run:", cmd[:160] + ("..." if len(cmd) > 160 else ""))
            return ""
        return self.api.cli(cmd)

    def insert(self, obj):
        self.cli("storage.db['rooms.objects'].insert(%s)" % js(obj))


def backup(api, container):
    os.makedirs(BACKUPS, exist_ok=True)
    out = os.path.join(BACKUPS, time.strftime("db-%Y%m%d-%H%M%S.json"))
    api.cli("system.pauseSimulation()")
    time.sleep(3)                                     # let the database finish its periodic write
    subprocess.run(["docker", "cp", f"{container}:{DB_IN_CONTAINER}", out], check=True)
    print(f"1. backup: {os.path.relpath(out)} ({os.path.getsize(out) // 1024} KB)")
    return out


def restore(container, path):
    if not os.path.isfile(path):
        sys.exit(f"no backup at {path}")
    print(f"restoring {path}: stopping the server, putting the database back, starting it")
    subprocess.run(["docker", "stop", container], check=True)
    subprocess.run(["docker", "cp", path, f"{container}:{DB_IN_CONTAINER}"], check=True)
    subprocess.run(["docker", "start", container], check=True)
    print("restored; the server takes a minute to come back up")


def main():
    ap = argparse.ArgumentParser(description="Load a room export onto the private test server.")
    ap.add_argument("export", nargs="?", help="a room export, e.g. rooms/W29S44.live.json")
    ap.add_argument("--into", help="the test-server room to load it into (default: the room our account owns there)")
    ap.add_argument("--real-name", action="store_true",
                    help="load it as the export's own room (e.g. W29S44), added to the test map")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--restore", metavar="BACKUP", help="put a backed-up database back")
    args = ap.parse_args()

    cfg = load_config()
    container = cfg.cli_container or "screeps"
    if args.restore:
        restore(container, args.restore)
        return
    if not args.export:
        ap.error("give a room export, e.g. rooms/W29S44.live.json")
    exp = json.load(open(args.export))
    room = args.into
    state = exp.get("state") or {}
    api = ScreepsAPI(cfg)
    L = Loader(api, args.dry_run)

    users = api.cli_json("storage.db.users.find({username:'%s'})" % cfg.user)
    if not users:
        sys.exit(f"no user {cfg.user!r} on the test server")
    uid = users[0]["_id"]
    gt = int(api.cli_json("storage.env.get(storage.env.keys.GAMETIME)"))
    # The layout goes INTO a room on the test map: a room off the map (W29S44 on a W0-W10/N0-N10 world) crashes
    # every player's code in the engine's WorldMapGrid (2026-12-06). The bot doesn't care about the room's name.
    # --real-name: the export's own room, added to the map (ensure_on_map) so the engine can hold it
    if args.real_name:
        room = exp["roomName"]
    room = room or cfg.room                        # the test profile's room (W3N4), on the map
    if not args.real_name and not api.cli_json("storage.db.rooms.find({_id:'%s'})" % room):
        sys.exit(f"{room} isn't a room on the test map; pick one with --into (e.g. --into W3N4)")
    print(f"test server {cfg.server}, account {cfg.user}, game time {gt}; loading {exp['roomName']}'s layout "
          f"into {room} from {args.export}")

    map_changed = False
    if not args.dry_run:
        bk = backup(api, container)
    try:
        # 2. the room
        # an earlier version made the export's room OFF the map: remove it, it crashes the engine
        if exp["roomName"] != room and api.cli_json("storage.db.rooms.find({_id:'%s'})" % exp["roomName"]):
            print(f"   removing {exp['roomName']} (off the test map: it breaks every player's code)")
            L.cli("map.removeRoom('%s')" % exp["roomName"])
            map_changed = True
        if args.real_name:
            map_changed = ensure_on_map(api, L, room, exp["terrain"]) or map_changed
        print(f"2. replacing room {room} with {exp['roomName']}'s terrain and objects")
        L.cli("storage.db['rooms.objects'].removeWhere({room:'%s'})" % room)
        L.cli("storage.db['rooms.terrain'].update({room:'%s'},{$set:{terrain:'%s'}})" % (room, exp["terrain"]))

        # 4. our account leaves its other rooms
        mine = api.cli_json("storage.db['rooms.objects'].find({user:'%s'})" % uid)
        others = sorted({o["room"] for o in mine if o["room"] != room})
        for r in others:
            print(f"4. giving up {r}")
            L.cli("storage.db['rooms.objects'].removeWhere({room:'%s',user:'%s',type:{$ne:'controller'}})" % (r, uid))
            L.cli("storage.db['rooms.objects'].update({room:'%s',type:'controller'},{$set:{user:null,level:0,"
                  "progress:0,downgradeTime:null,safeMode:null,safeModeAvailable:0}})" % r)

        # 3. objects
        print("3. objects")
        src_state = state.get("sources") or {}
        for s in exp["sources"]:
            st = src_state.get(s["id"], {})
            L.insert({"type": "source", "room": room, "x": s["x"], "y": s["y"],
                      "energy": st.get("energy", s.get("energyCapacity", 3000)),
                      "energyCapacity": s.get("energyCapacity", 3000), "ticksToRegeneration": 300,
                      "nextRegenerationTime": gt + st.get("regenIn", 300), "invaderHarvested": 0, "_id": new_id()})
        c = exp["controller"]
        lvl = int(c.get("level") or 1)
        L.insert({"type": "controller", "room": room, "x": c["x"], "y": c["y"], "level": lvl,
                  "progress": int(c.get("progress") or 0), "user": uid,
                  "downgradeTime": gt + CONTROLLER_DOWNGRADE.get(lvl, 20000), "safeMode": None,
                  "safeModeAvailable": 1, "safeModeCooldown": None, "upgradeBlocked": None, "reservation": None,
                  "isPowerEnabled": False, "effects": None, "off": False, "_id": new_id()})
        energy = state.get("structures") or {}
        spawns = 0
        for s in exp["structures"]:
            t = s["type"]
            if t == "controller":
                continue
            o = {"type": t, "room": room, "x": s["x"], "y": s["y"], "_id": new_id(),
                 "hits": s.get("hits") or HITS_MAX.get(t, 1000), "hitsMax": HITS_MAX.get(t, 1000),
                 "notifyWhenAttacked": True}
            if t != "constructedWall":
                o["user"] = uid
            if t in STORE_CAP:
                o["store"] = {"energy": int(energy.get(s["id"], 0))}
                o["storeCapacityResource"] = {"energy": STORE_CAP[t]}
            if t == "spawn":
                spawns += 1
                o.update({"name": s.get("name") or f"Spawn{spawns}", "spawning": None, "off": False})
            if t == "rampart":
                o["isPublic"] = False
            if t == "road":
                o["nextDecayTime"] = gt + 1000
            L.insert(o)
        for s in state.get("sites") or []:
            L.insert({"type": "constructionSite", "room": room, "x": s["x"], "y": s["y"], "structureType": s["type"],
                      "user": uid, "progress": s.get("progress", 0), "progressTotal": s.get("progressTotal", 1),
                      "_id": new_id()})
        memory = {"creeps": {}}
        for cr in state.get("creeps") or []:
            if not cr.get("mine", True):
                continue
            body = [{"type": part, "hits": 100} for part, n in (cr.get("body") or {}).items() for _ in range(n)]
            carry = sum(1 for p in body if p["type"] == "carry") * 50
            L.insert({"type": "creep", "room": room, "x": cr["x"], "y": cr["y"], "name": cr["name"], "user": uid,
                      "body": body, "hits": 100 * len(body), "hitsMax": 100 * len(body), "fatigue": cr.get("fatigue", 0),
                      "store": {"energy": int(cr.get("store") or 0)}, "storeCapacity": carry,
                      "ageTime": gt + int(cr.get("ttl") or 1500), "spawning": False, "notifyWhenAttacked": True,
                      "actionLog": {}, "_id": new_id()})
            memory["creeps"][cr["name"]] = {"role": cr.get("role", "harvester")}
        L.cli("storage.env.set(storage.env.keys.MEMORY + '%s', %s)" % (uid, js(js(memory))))
        print(f"   {len(exp['sources'])} sources, controller level {lvl}, {len(exp['structures'])} structures, "
              f"{len(state.get('sites') or [])} sites, {len(memory['creeps'])} creeps")

        # 5. make it live
        L.cli("storage.db.rooms.update({_id:'%s'},{$set:{active:true,status:'normal'}})" % room)
        L.cli("map.updateTerrainData()")
        L.cli("storage.db.users.update({_id:'%s'},{$set:{rooms:['%s']}})" % (uid, room))
    finally:
        if not args.dry_run:
            api.cli("system.resumeSimulation()")
    if map_changed and not args.dry_run:
        # the engine's workers cache the world map: they keep crashing on the removed room until a restart
        print("   restarting the test server (the engine caches the world map)")
        time.sleep(15)                                  # let the database write the changes first
        subprocess.run(["docker", "restart", container], check=True, capture_output=True)
        for _ in range(90):
            try:
                api.cli("1")
                break
            except Exception:
                time.sleep(2)
    if not args.dry_run:
        n = api.cli_json("storage.db['rooms.objects'].count({room:'%s'})" % room)
        print(f"5. done: {room} is live on the test server with {n} objects. Undo with:\n"
              f"   python3 scripts/load_room_to_test.py --restore {os.path.relpath(bk)}\n"
              f"deploy_bot.py test now shows {room} (saved in {os.path.relpath(TEST_ROOM_FILE)})")
        with open(TEST_ROOM_FILE, "w") as f:
            f.write(room + "\n")


if __name__ == "__main__":
    main()
