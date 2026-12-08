// A downloaded room replay (scripts/download_replay.py, format "room-replay/1"): chunks in the game's own
// history format -- a full first tick, then per-tick diffs. openReplay() rebuilds any tick's room objects.
// Missing data never throws: a missing chunk is a GAP (the viewer says so), a missing tick inside a chunk shows
// the last known state, a broken object or diff is skipped.

export type ReplayFile = {
  format?: string; room?: string; shard?: string | null; server?: string; terrain?: string; owner?: string;
  from?: number; to?: number; chunks?: { base: number; ticks: Record<string, any> }[]; missing?: [number, number][];
};

export type ReplayTick = {
  tick: number;
  objects: Record<string, any> | null;   // null: no data for this tick (a gap)
  gap: boolean;
  stale: boolean;                        // inside a chunk but this tick wasn't recorded: last known state
};

export type Replay = {
  room: string; shard: string | null; server: string; terrain: string; owner?: string;
  from: number; to: number;
  gaps: [number, number][];
  at(tick: number): ReplayTick;
};

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

function applyDiff(state: Record<string, any>, diff: Record<string, any>) {
  for (const [id, d] of Object.entries(diff ?? {})) {
    if (d === null) { delete state[id]; continue; }
    if (!isObj(d)) continue;
    const cur = state[id];
    if (!isObj(cur)) { state[id] = { ...d }; continue; }
    const next: Record<string, any> = { ...cur };
    for (const [k, v] of Object.entries(d)) {
      if (v === null) delete next[k];
      else if (isObj(v) && cur[k] && typeof cur[k] === "object") {
        const merged: any = Array.isArray(cur[k]) ? [...cur[k]] : { ...cur[k] };
        for (const [sk, sv] of Object.entries(v)) merged[sk] = sv;
        next[k] = merged;
      } else next[k] = v;
    }
    state[id] = next;
  }
}

export function openReplay(raw: ReplayFile): Replay {
  const chunks = (Array.isArray(raw?.chunks) ? raw.chunks : [])
    .filter(c => c && Number.isFinite(+c.base) && isObj(c.ticks))
    .map(c => ({ base: +c.base, ticks: c.ticks, keys: Object.keys(c.ticks).map(Number).filter(Number.isFinite).sort((a, b) => a - b) }))
    .filter(c => c.keys.length > 0)
    .sort((a, b) => a.base - b.base);
  if (!chunks.length) throw new Error("this replay holds no ticks");
  const from = chunks[0].keys[0];
  const to = Math.max(...chunks.map(c => c.keys[c.keys.length - 1]));
  // the stretches no chunk covers, plus what the file itself lists as missing
  const gaps: [number, number][] = [];
  for (let i = 1; i < chunks.length; i++) {
    const end = chunks[i - 1].keys[chunks[i - 1].keys.length - 1];
    if (chunks[i].keys[0] > end + 1) gaps.push([end + 1, chunks[i].keys[0] - 1]);
  }
  for (const m of raw.missing ?? []) if (Array.isArray(m) && m.length === 2 && !gaps.some(g => g[0] === m[0])) gaps.push([+m[0], +m[1]]);
  gaps.sort((a, b) => a[0] - b[0]);

  // chunk lookup: the chunk whose first..last tick holds t
  const chunkOf = (t: number) => chunks.find(c => t >= c.keys[0] && t <= c.keys[c.keys.length - 1]);

  // rebuild forward from the chunk's full first tick; keep the last state so playing forward is cheap
  let cache: { chunk: typeof chunks[number]; idx: number; state: Record<string, any> } | null = null;
  function at(tick: number): ReplayTick {
    const t = Math.round(tick);
    const chunk = chunkOf(t);
    if (!chunk) return { tick: t, objects: null, gap: true, stale: false };
    if (!cache || cache.chunk !== chunk || chunk.keys[cache.idx] > t) {
      const first = chunk.ticks[String(chunk.keys[0])];
      const state: Record<string, any> = {};
      if (isObj(first)) for (const [id, o] of Object.entries(first)) if (isObj(o)) state[id] = o;
      cache = { chunk, idx: 0, state };
    }
    while (cache.idx + 1 < chunk.keys.length && chunk.keys[cache.idx + 1] <= t) {
      cache.idx++;
      const d = chunk.ticks[String(chunk.keys[cache.idx])];
      try { if (isObj(d)) applyDiff(cache.state, d); } catch { /* a broken diff: keep the last state */ }
    }
    return { tick: t, objects: cache.state, gap: false, stale: chunk.keys[cache.idx] !== t };
  }

  const terrain = typeof raw.terrain === "string" ? raw.terrain : "";
  return {
    room: raw.room ?? "?", shard: raw.shard ?? null, server: raw.server ?? "?", terrain, owner: raw.owner,
    from, to, gaps, at,
  };
}
