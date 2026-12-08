#!/usr/bin/env python3
"""Download a room replay into replays/ for the replay viewer (http://localhost:<port>/replay).

  prod (screeps.com keeps ~150k ticks of history in 100-tick chunks):
    python3 scripts/download_replay.py --profile official --room W29S44 --ticks 2000
    python3 scripts/download_replay.py --profile official --room W29S44 --from 84751400 --to 84752400

  test server (it keeps NO history, so this RECORDS live, one snapshot per tick, for --ticks ticks):
    python3 scripts/download_replay.py --profile dev --room W29S44 --ticks 300

The file keeps the game's own history format (each chunk: a full first tick, then per-tick diffs), so it
holds everything the game recorded. A chunk that can't be fetched is listed under "missing" and the viewer
shows that stretch as a gap instead of failing.
"""
import argparse, gzip, json, os, sys, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE); sys.path.insert(0, os.path.dirname(HERE))
import _bootstrap  # noqa: E402,F401
from deploy_bot import load_config  # noqa: E402
from screeps_agent.env.api import ScreepsAPI  # noqa: E402

OFFICIAL_HISTORY = "https://screeps.com/room-history"
OFFICIAL_CHUNK = 100            # the files are 100 ticks each (the API's historyChunkSize says 20; it's wrong)
RECORD_CHUNK = 100


def fetch_json(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": "room-replay-downloader", "Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw)


def get_diff(old, new):
    """The game's own history diff (@screeps/common getDiff): removed objects -> null, new objects whole,
    changed keys replaced, object-valued keys diffed one level down, removed keys -> null."""
    oi = {o["_id"]: o for o in old}
    ni = {o["_id"]: o for o in new}
    out = {}
    for oid, o in oi.items():
        n = ni.get(oid)
        if n is None:
            out[oid] = None
            continue
        d = {}
        for k, v in o.items():
            if k not in n:
                d[k] = None
            elif isinstance(v, (dict, list)) and isinstance(n[k], type(v)):
                a = v if isinstance(v, dict) else dict(enumerate(v))
                b = n[k] if isinstance(n[k], dict) else dict(enumerate(n[k]))
                sub = {str(sk): sv for sk, sv in b.items() if a.get(sk) != sv}
                if sub:
                    d[k] = sub
            elif v != n[k]:
                d[k] = n[k]
        for k, v in n.items():
            if k not in o:
                d[k] = v
        if d:
            out[oid] = d
    for oid, n in ni.items():
        if oid not in oi:
            out[oid] = n
    return out


def terrain_of(api, room):
    t = api.room_terrain(room)
    enc = (t.get("terrain") or [{}])[0].get("terrain")
    if not enc or len(enc) != 2500:
        raise SystemExit(f"no terrain for {room}: {str(t)[:200]}")
    return enc


def download_official(api, room, shard, t_from, t_to):
    chunks, missing = [], []
    bases = list(range(t_from // OFFICIAL_CHUNK * OFFICIAL_CHUNK, t_to + 1, OFFICIAL_CHUNK))
    for i, base in enumerate(bases):
        url = f"{OFFICIAL_HISTORY}/{shard}/{room}/{base}.json"
        try:
            d = fetch_json(url)
            ticks = d.get("ticks") or {}
            if not ticks:
                raise ValueError("empty chunk")
            chunks.append({"base": base, "ticks": ticks})
            print(f"  [{i + 1}/{len(bases)}] {base}: {len(ticks)} ticks")
        except (urllib.error.HTTPError, urllib.error.URLError, ValueError, TimeoutError) as e:
            missing.append([base, base + OFFICIAL_CHUNK - 1])
            print(f"  [{i + 1}/{len(bases)}] {base}: MISSING ({e})")
        time.sleep(0.25)        # be polite to screeps.com
    return chunks, missing


def record_private(api, room, n_ticks):
    """Poll the room once per tick (the test server has no history) and build the same chunked format."""
    chunks, missing = [], []
    cur, prev_objs, last_tick, start = None, None, None, None
    while True:
        t = api.game_time()
        if t == last_tick:
            time.sleep(0.05)
            continue
        objs = api.room_objects(room).get("objects") or []
        if start is None:
            start = t
        if last_tick is not None and t > last_tick + 1:
            missing.append([last_tick + 1, t - 1])      # ticks went by faster than we could read them
        if cur is None or t - cur["base"] >= RECORD_CHUNK or (last_tick is not None and t > last_tick + 1):
            cur = {"base": t, "ticks": {str(t): {o["_id"]: o for o in objs}}}
            chunks.append(cur)
        else:
            cur["ticks"][str(t)] = get_diff(prev_objs, objs)
        prev_objs, last_tick = objs, t
        if (t - start) % 25 == 0:
            print(f"  tick {t} ({t - start + 1}/{n_ticks})")
        if t - start + 1 >= n_ticks:
            return chunks, missing


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--profile", default="official", help="official (prod) or dev (test server)")
    ap.add_argument("--room", required=True)
    ap.add_argument("--shard", default=None, help="prod shard (default: the profile's)")
    ap.add_argument("--ticks", type=int, default=1000, help="how many ticks (prod: the most recent N)")
    ap.add_argument("--from", dest="t_from", type=int, default=None, help="prod: first tick")
    ap.add_argument("--to", dest="t_to", type=int, default=None, help="prod: last tick")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()

    cfg = load_config(a.profile)
    api = ScreepsAPI(cfg)
    terrain = terrain_of(api, a.room)
    private = bool(getattr(cfg, "cli_container", None))
    shard = a.shard or getattr(cfg, "shard", None)
    if private:
        print(f"recording {a.room} on the test server for {a.ticks} ticks (it keeps no history)")
        chunks, missing = record_private(api, a.room, a.ticks)
        server = "test"
    else:
        if not shard:
            raise SystemExit("prod needs a shard (--shard shard3)")
        now = api.game_time()
        newest = (now - 150) // OFFICIAL_CHUNK * OFFICIAL_CHUNK - 1      # the latest chunk takes a while to appear
        t_to = min(a.t_to if a.t_to is not None else newest, newest)
        t_from = a.t_from if a.t_from is not None else t_to - a.ticks + 1
        oldest = now - 150000
        if t_from < oldest:
            print(f"note: screeps.com keeps about 150k ticks; ticks before {oldest} are probably gone")
        print(f"downloading {a.room} {shard} ticks {t_from}..{t_to} from screeps.com")
        chunks, missing = download_official(api, a.room, shard, t_from, t_to)
        server = "official"
    if not chunks:
        raise SystemExit("nothing downloaded")

    ctrl = None
    first = chunks[0]["ticks"][str(chunks[0]["base"])]
    for o in first.values():
        if o and o.get("type") == "controller":
            ctrl = o
    ticks_all = [int(k) for c in chunks for k in c["ticks"]]
    replay = {
        "format": "room-replay/1", "room": a.room, "shard": shard if not private else None, "server": server,
        "terrain": terrain, "owner": (ctrl or {}).get("user"),
        "from": min(ticks_all), "to": max(ticks_all), "downloadedAt": int(time.time()),
        "chunks": chunks, "missing": missing,
    }
    out = a.out or os.path.join(os.path.dirname(HERE), "replays",
                                f"{a.room}_{server}_{replay['from']}-{replay['to']}.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w") as f:
        json.dump(replay, f, separators=(",", ":"))
    mb = os.path.getsize(out) / 1e6
    print(f"saved {out} ({len(ticks_all)} ticks, {len(missing)} gaps, {mb:.1f} MB)")
    print(f"view it: http://localhost:<trainer port>/replay?file={os.path.basename(out)}")


if __name__ == "__main__":
    main()
