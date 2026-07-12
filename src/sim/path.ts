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
