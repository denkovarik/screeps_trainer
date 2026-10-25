const W = 50;
const H = 50;

export function idx(x: number, y: number) {
  return y * W + x;
}

export function inBounds(x: number, y: number) {
  return x >= 0 && x < W && y >= 0 && y < H;
}

// Screeps movement is 8-directional, and diagonals are never blocked by
// adjacent walls (no corner-cutting rule in the real game).
const DIRS = [
  [ 0, -1],
  [ 1, -1],
  [ 1,  0],
  [ 1,  1],
  [ 0,  1],
  [-1,  1],
  [-1,  0],
  [-1, -1],
] as const;

// Returns Int32Array distances (length 2500), -1 = unreachable.
// `nav` is a walkability grid (terrain + structure obstacles); 1 = blocked.
// The target tile itself may be blocked (sources and spawns sit on
// unwalkable tiles) — the field still radiates from it, so adjacent
// walkable tiles get distance 1 and creeps can path to "next to" it.
export function bfsDistanceField(nav: Uint8Array, tx: number, ty: number): Int32Array {
  const dist = new Int32Array(W * H);
  dist.fill(-1);

  if (!inBounds(tx, ty)) return dist;

  const qx = new Int16Array(W * H);
  const qy = new Int16Array(W * H);
  let qh = 0, qt = 0;

  dist[idx(tx, ty)] = 0;
  qx[qt] = tx; qy[qt] = ty; qt++;

  while (qh < qt) {
    const x = qx[qh];
    const y = qy[qh];
    const d = dist[idx(x, y)];
    qh++;

    for (const [dx, dy] of DIRS) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inBounds(nx, ny)) continue;
      const ni = idx(nx, ny);
      if (dist[ni] !== -1) continue;
      if (nav[ni] === 1) continue; // blocked

      dist[ni] = d + 1;
      qx[qt] = nx; qy[qt] = ny; qt++;
    }
  }

  return dist;
}

// Move one step "downhill" on the distance field. `occupied` (tile indices,
// e.g. other creeps) is avoided, which makes creeps flow around each other
// instead of pushing into the same tile. `allowEqual` also accepts an
// unoccupied SAME-distance neighbor — the sidestep that frees a creep wedged
// behind a parked one (progress stalls, the detour un-stalls it).
export function stepToward(nav: Uint8Array, dist: Int32Array, x: number, y: number,
                           occupied?: Set<number>, allowEqual = false): { x: number; y: number } {
  const here = dist[idx(x, y)];
  if (here <= 0) return { x, y }; // at target or unreachable

  let bestX = x;
  let bestY = y;
  let bestD = here;
  let equalX = x;
  let equalY = y;

  for (const [dx, dy] of DIRS) {
    const nx = x + dx, ny = y + dy;
    if (!inBounds(nx, ny)) continue;
    const ni = idx(nx, ny);
    if (nav[ni] === 1) continue;
    if (occupied?.has(ni)) continue;

    const nd = dist[ni];
    if (nd === -1) continue;
    if (nd < bestD) {
      bestD = nd;
      bestX = nx;
      bestY = ny;
    } else if (allowEqual && nd === here && equalX === x && equalY === y) {
      equalX = nx;
      equalY = ny;
    }
  }

  if (bestX === x && bestY === y && allowEqual) return { x: equalX, y: equalY };
  return { x: bestX, y: bestY };
}


// ---- weighted fields (2026-10-24) ----
// Real creeps don't take the fewest steps, they take the least FATIGUE:
// plain 2, swamp 10, road 1 per non-MOVE part. A distance field in those
// units makes sim creeps route around swamps the way the real PathFinder
// does, and pulls traffic onto roads once they exist. `cost[i]` is the price
// of ENTERING tile i; BLOCKED tiles are impassable. Seeds start at 0 even if
// blocked (a spawn or source is a fine target to radiate from).
export const BLOCKED = 65535;

// `diagPenalty` (default 0 = the game's rule: diagonals are free) is a tie-
// break for PLANNERS: among equal-cost staircase paths it prefers the
// straight one, which humans can read and which costs nothing in play.
export function weightedField(cost: Uint16Array, seeds: number[], diagPenalty = 0):
    { dist: Int32Array; prev: Int32Array } {
  const dist = new Int32Array(W * H).fill(-1);
  const prev = new Int32Array(W * H).fill(-1);
  // binary heap of (d, i)
  const hd: number[] = [], hi: number[] = [];
  const push = (d: number, i: number) => {
    hd.push(d); hi.push(i);
    let k = hd.length - 1;
    while (k > 0) {
      const pk = (k - 1) >> 1;
      if (hd[pk] <= hd[k]) break;
      [hd[pk], hd[k]] = [hd[k], hd[pk]]; [hi[pk], hi[k]] = [hi[k], hi[pk]];
      k = pk;
    }
  };
  const pop = (): [number, number] => {
    const top: [number, number] = [hd[0], hi[0]];
    const ld = hd.pop()!, li = hi.pop()!;
    if (hd.length > 0) {
      hd[0] = ld; hi[0] = li;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < hd.length && hd[l] < hd[m]) m = l;
        if (r < hd.length && hd[r] < hd[m]) m = r;
        if (m === k) break;
        [hd[m], hd[k]] = [hd[k], hd[m]]; [hi[m], hi[k]] = [hi[k], hi[m]];
        k = m;
      }
    }
    return top;
  };
  for (const sd of seeds) { if (sd >= 0 && sd < W * H) { dist[sd] = 0; push(0, sd); } }
  while (hd.length > 0) {
    const [d, i] = pop();
    if (d !== dist[i]) continue; // stale entry
    const x = i % W, y = (i - x) / W;
    for (const [dx, dy] of DIRS) {
      const nx = x + dx, ny = y + dy;
      if (!inBounds(nx, ny)) continue;
      const ni = idx(nx, ny);
      const c = cost[ni];
      if (c === BLOCKED) continue;
      const nd = d + c + (dx !== 0 && dy !== 0 ? diagPenalty : 0);
      if (dist[ni] !== -1 && dist[ni] <= nd) continue;
      dist[ni] = nd;
      prev[ni] = i;
      push(nd, ni);
    }
  }
  return { dist, prev };
}

// Walk parent pointers from `from` back to a seed (exclusive of the seed).
export function tracePath(prev: Int32Array, from: number): number[] {
  const out: number[] = [];
  let cur = from;
  let guard = 0;
  while (cur >= 0 && prev[cur] >= 0 && guard++ < W * H) {
    out.push(cur);
    cur = prev[cur];
  }
  return out;
}
