#!/usr/bin/env python3
"""Deploy the trained bot: regenerate bot/ from policies/, then upload it to a server.

Usage:
    python3 scripts/deploy_bot.py test            # private test server (starts it if it's down)
    python3 scripts/deploy_bot.py prod --yes      # the official server (live room): needs --yes
    python3 scripts/deploy_bot.py test --skip-codegen   # upload bot/ as it is
    python3 scripts/deploy_bot.py test --restore        # undo: put back the code from before the last deploy
    python3 scripts/deploy_bot.py prod --yes --restore  # undo on prod

Pipeline (README): dev (this trainer) -> test (private server, ../screeps-docker) -> prod (official).
Steps:
  1. CODEGEN   npx tsx src/rl/codegen.ts: the saved tables (policies/*_q.json, the BEST ones the trainer
               kept) become bot/q.*.js
  2. SERVER    test only: if localhost:21025 doesn't answer, `docker compose up -d` in ../screeps-docker
               and wait for it
  3. BACKUP    the code currently on the server goes to logs/deploys/<time>-<target>/ first, because an
               upload REPLACES every module there
  4. UPLOAD    every bot/*.js to branch "default" via /api/user/code
  5. VIEW      test only: Screeps-Agent's live room viewer (localhost:8770) opens as a browser tab

Server and login come from ../Screeps-Agent/.env.<profile> (test -> dev, prod -> official).
Put our room on the test server first: python3 scripts/load_room_to_test.py rooms/W29S44.live.json
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request

import _bootstrap  # noqa: F401  (repo root importable, cwd = repo root)

from screeps_agent.env.config import Config
from screeps_agent.env.api import ScreepsAPI

TRAINER = os.getcwd()
AGENT = os.path.join(os.path.dirname(TRAINER), "Screeps-Agent")
DOCKER = os.path.join(os.path.dirname(TRAINER), "screeps-docker")
PROFILES = {"test": "dev", "prod": "official"}


def load_config(profile):
    """Config from Screeps-Agent's .env.<profile> (where the logins live)."""
    here = os.getcwd()
    try:
        os.chdir(AGENT)
        return Config.from_env(profile)
    finally:
        os.chdir(here)


def server_up(url):
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/api/version", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def start_test_server(url):
    if server_up(url):
        print(f"test server is up at {url}")
        return
    print(f"test server is down: starting it (docker compose up -d in {DOCKER})")
    subprocess.run(["docker", "compose", "up", "-d"], cwd=DOCKER, check=True)
    for i in range(90):
        if server_up(url):
            print(f"test server is up at {url} (after {2 * i} s)")
            return
        time.sleep(2)
    sys.exit(f"the test server didn't answer at {url} within 3 minutes; check `docker logs screeps`")


def restore(args):
    """Upload a backup folder (logs/deploys/<time>-<target>/) back to the target: the undo of a deploy."""
    if args.target == "prod" and not args.yes:
        sys.exit("prod is the live room: add --yes to restore there")
    root = os.path.join(TRAINER, "logs", "deploys")
    if args.restore == "latest":
        mine = sorted(d for d in os.listdir(root) if d.endswith("-" + args.target)) if os.path.isdir(root) else []
        if not mine:
            sys.exit(f"no backups for {args.target} in {os.path.relpath(root)}")
        folder = os.path.join(root, mine[-1])
    else:
        folder = args.restore if os.path.isabs(args.restore) else os.path.join(TRAINER, args.restore)
    modules = {}
    for fn in sorted(os.listdir(folder)):
        if fn.endswith(".js"):
            with open(os.path.join(folder, fn)) as f:
                modules[fn[:-3]] = f.read()
    if not modules:
        sys.exit(f"no .js modules in {folder}")
    cfg = load_config(PROFILES[args.target])
    api = ScreepsAPI(cfg)
    resp = api.post("/api/user/code", {"branch": "default", "modules": modules}, auth=True)
    if not resp.get("ok"):
        sys.exit(f"restore failed: {resp}")
    print(f"restored {len(modules)} modules from {os.path.relpath(folder)} to {args.target} ({cfg.server})")


def main():
    ap = argparse.ArgumentParser(description="Regenerate bot/ from the trained policies and upload it.")
    ap.add_argument("target", choices=["test", "prod"])
    ap.add_argument("--yes", action="store_true", help="required for prod (the live room)")
    ap.add_argument("--skip-codegen", action="store_true", help="upload bot/ as it is")
    ap.add_argument("--no-view", action="store_true", help="test: don't open the live room view")
    ap.add_argument("--restore", nargs="?", const="latest", metavar="BACKUP",
                    help="put back the code from before a deploy: a logs/deploys/ folder, or the latest for this target")
    args = ap.parse_args()

    if args.restore:
        restore(args)
        return

    if args.target == "prod" and not args.yes:
        sys.exit("prod is the live room: add --yes to deploy there (test it on `test` first)")

    cfg = load_config(PROFILES[args.target])
    if not cfg.has_credentials:
        sys.exit(f"no login for {args.target}: set SCREEPS_USER/SCREEPS_PASS or SCREEPS_TOKEN in "
                 f"{AGENT}/.env.{PROFILES[args.target]}")

    if not args.skip_codegen:
        print("1. codegen: policies/*_q.json -> bot/q.*.js")
        subprocess.run(["npx", "tsx", "src/rl/codegen.ts"], check=True)

    if args.target == "test":
        print("2. server")
        start_test_server(cfg.server)

    botdir = os.path.join(TRAINER, "bot")
    modules = {}
    for fn in sorted(os.listdir(botdir)):
        if fn.endswith(".js") and not fn.startswith("."):
            with open(os.path.join(botdir, fn)) as f:
                modules[fn[:-3]] = f.read()
    if "main" not in modules:
        sys.exit(f"no bot/main.js in {botdir}")

    api = ScreepsAPI(cfg)
    print("3. backup of the code on the server")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = os.path.join(TRAINER, "logs", "deploys", f"{stamp}-{args.target}")
    try:
        old = api.get("/api/user/code", {"branch": "default"}, auth=True).get("modules") or {}
        os.makedirs(backup, exist_ok=True)
        for name, code in old.items():
            with open(os.path.join(backup, f"{name}.js"), "w") as f:
                f.write(code if isinstance(code, str) else json.dumps(code))
        print(f"   {len(old)} modules saved to {os.path.relpath(backup)}")
    except Exception as e:
        print(f"   couldn't read the current code ({e}); uploading anyway")

    print(f"4. upload {len(modules)} modules to {cfg.server} ({args.target})")
    resp = api.post("/api/user/code", {"branch": "default", "modules": modules}, auth=True)
    if not resp.get("ok"):
        sys.exit(f"upload failed: {resp}")
    print(f"deployed {len(modules)} modules ({sum(map(len, modules.values()))} bytes) to {args.target}: "
          f"{cfg.server}" + (f" {cfg.shard}" if cfg.shard else ""))
    if args.target == "test" and not args.no_view:
        open_live_view(cfg)


VIEW_PORT = 8770  # not 8787: that is the Algo-Trading-Stack NQ chart (it has priority; it also uses 8789, 8791, 8797)


def open_live_view(cfg):
    """5. VIEW (test): Screeps-Agent's live room viewer on the test server's room, opened as a browser tab."""
    url = f"http://localhost:{VIEW_PORT}"
    if not server_up_plain(url):
        os.makedirs(os.path.join(TRAINER, "logs"), exist_ok=True)
        log = open(os.path.join(TRAINER, "logs", "live_view.log"), "a")
        subprocess.Popen([sys.executable, "scripts/room_live_server.py", str(VIEW_PORT)], cwd=AGENT,
                         env={**os.environ, "SCREEPS_PROFILE": PROFILES["test"], "SCREEPS_ROOM": test_room(cfg)},
                         stdout=log, stderr=log,
                         start_new_session=True)
        for _ in range(20):
            if server_up_plain(url):
                break
            time.sleep(0.5)
    subprocess.run([sys.executable, "scripts/open_viewer_tabs.py", url], cwd=AGENT, capture_output=True)
    print(f"5. live view of room {test_room(cfg)} on the test server: {url}")


def test_room(cfg):
    """The room load_room_to_test.py put on the test server (else the profile's room)."""
    try:
        return open(os.path.join(TRAINER, "logs", "test_room")).read().strip() or cfg.room
    except OSError:
        return cfg.room


def server_up_plain(url):
    try:
        with urllib.request.urlopen(url, timeout=2):
            return True
    except Exception:
        return False


if __name__ == "__main__":
    main()
