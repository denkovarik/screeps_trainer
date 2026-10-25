// Layout RULES of the extraction module, ported from src/rl/extract.ts.
// Pure geometry over a 50x50 grid -- no Game globals -- so the exact code
// the sim trained against runs in the real room (and can be tested in Node).
//
//   grid = {
//     wall(i)      -> true if tile i is impassable terrain
//     swamp(i)     -> true if tile i is swamp
//     blocked(i)   -> true if an obstacle structure/site stands on i
//     road(i)      -> true if a road (or road site) already stands on i
//   }
// Tiles are indexes y*50+x.
var W = 50, H = 50, BLOCKED = 65535;
var ROAD_COST = { plain: 300, swamp: 1500 };
var DIRS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

function idx(x, y) { return y * W + x; }
function inBounds(x, y) { return x >= 0 && y >= 0 && x < W && y < H; }
function xOf(i) { return i % W; }
function yOf(i) { return (i - (i % W)) / W; }

// Dijkstra over per-tile entry costs (binary heap). diagPenalty is a
// planner tie-break so equal-cost staircases resolve to a straight line.
function weightedField(cost, seeds, diagPenalty) {
  var n = W * H;
  var dist = new Int32Array(n), prev = new Int32Array(n);
  for (var k = 0; k < n; k++) { dist[k] = -1; prev[k] = -1; }
  var hd = [], hi = [];
  function push(d, i) {
    hd.push(d); hi.push(i);
    var c = hd.length - 1;
    while (c > 0) {
      var p = (c - 1) >> 1;
      if (hd[p] <= hd[c]) break;
      var td = hd[p]; hd[p] = hd[c]; hd[c] = td;
      var ti = hi[p]; hi[p] = hi[c]; hi[c] = ti;
      c = p;
    }
  }
  function pop() {
    var top = [hd[0], hi[0]];
    var ld = hd.pop(), li = hi.pop();
    if (hd.length > 0) {
      hd[0] = ld; hi[0] = li;
      var c = 0;
      for (;;) {
        var l = 2 * c + 1, r = l + 1, m = c;
        if (l < hd.length && hd[l] < hd[m]) m = l;
        if (r < hd.length && hd[r] < hd[m]) m = r;
        if (m === c) break;
        var td = hd[m]; hd[m] = hd[c]; hd[c] = td;
        var ti = hi[m]; hi[m] = hi[c]; hi[c] = ti;
        c = m;
      }
    }
    return top;
  }
  for (var s = 0; s < seeds.length; s++) {
    var sd = seeds[s];
    if (sd >= 0 && sd < n) { dist[sd] = 0; push(0, sd); }
  }
  while (hd.length > 0) {
    var t = pop(), d = t[0], i = t[1];
    if (d !== dist[i]) continue;
    var x = xOf(i), y = yOf(i);
    for (var q = 0; q < 8; q++) {
      var nx = x + DIRS[q][0], ny = y + DIRS[q][1];
      if (!inBounds(nx, ny)) continue;
      var ni = idx(nx, ny), c = cost[ni];
      if (c === BLOCKED) continue;
      var nd = d + c + (DIRS[q][0] !== 0 && DIRS[q][1] !== 0 ? diagPenalty : 0);
      if (dist[ni] !== -1 && dist[ni] <= nd) continue;
      dist[ni] = nd;
      prev[ni] = i;
      push(nd, ni);
    }
  }
  return { dist: dist, prev: prev };
}

function tracePath(prev, from) {
  var out = [], cur = from, guard = 0;
  while (cur >= 0 && prev[cur] >= 0 && guard++ < W * H) {
    out.push(cur);
    cur = prev[cur];
  }
  return out;
}

// Travel-cost field (road 1 / plain 2 / swamp 10) from a seed tile: the
// "nearest the spawn by path" measure the container rule uses.
function travelField(grid, seed) {
  var cost = new Uint16Array(W * H);
  for (var i = 0; i < cost.length; i++) {
    cost[i] = grid.wall(i) || grid.blocked(i) ? BLOCKED : grid.road(i) ? 1 : grid.swamp(i) ? 10 : 2;
  }
  return weightedField(cost, [seed], 0).dist;
}

function walkableAround(grid, cx, cy) {
  var out = [];
  for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    var x = cx + dx, y = cy + dy;
    if (inBounds(x, y) && !grid.wall(idx(x, y))) out.push(idx(x, y));
  }
  return out;
}

// RULE: a source's container tile is the adjacent walkable tile nearest the
// spawn by travel cost. `field` = travelField(grid, spawnTile).
function containerTile(grid, field, sx, sy) {
  var best = -1, bestD = Infinity;
  var around = walkableAround(grid, sx, sy);
  for (var k = 0; k < around.length; k++) {
    var i = around[k], d = field[i];
    if (d >= 0 && d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// The controller destination: the tile within upgrade range nearest the spawn.
function controllerTile(grid, field, cx, cy) {
  var best = -1, bestD = Infinity;
  for (var dy = -3; dy <= 3; dy++) for (var dx = -3; dx <= 3; dx++) {
    var x = cx + dx, y = cy + dy;
    if (!inBounds(x, y)) continue;
    var i = idx(x, y);
    if (grid.wall(i) || grid.blocked(i)) continue;
    var d = field[i];
    if (d >= 0 && d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// RULE: roads = spanning tree over the destinations, grown Prim-style from
// the spawn. Tile weight = build price (0 on existing road / network) +
// lambda per tile (the learned travel term). Returns corridors in build
// order; with doubleLane each corridor carries a parallel lane.
function planRoads(grid, spawnTile, dests, lambda, doubleLane) {
  var corridors = [];
  var network = {}; network[spawnTile] = true;
  var remaining = {}, remainingCount = 0;
  for (var k = 0; k < dests.length; k++) if (dests[k] >= 0) { remaining[dests[k]] = true; remainingCount++; }
  while (remainingCount > 0) {
    var cost = new Uint16Array(W * H);
    for (var i = 0; i < cost.length; i++) {
      if ((grid.wall(i) || grid.blocked(i)) && !remaining[i]) { cost[i] = BLOCKED; continue; }
      var build = network[i] || grid.road(i) ? 0 : grid.swamp(i) ? ROAD_COST.swamp : ROAD_COST.plain;
      cost[i] = Math.min(65000, build + lambda);
    }
    var seeds = Object.keys(network).map(Number);
    var f = weightedField(cost, seeds, 1);
    var pick = -1, pickD = Infinity;
    for (var d in remaining) {
      var di = Number(d);
      if (f.dist[di] >= 0 && f.dist[di] < pickD) { pickD = f.dist[di]; pick = di; }
    }
    if (pick < 0) break;
    delete remaining[pick]; remainingCount--;
    var path = tracePath(f.prev, pick);
    var corridor = [];
    for (var p = 0; p < path.length; p++) { network[path[p]] = true; corridor.push(path[p]); }
    if (doubleLane) {
      var side = 1;
      for (var s = 0; s + 1 < path.length; s++) {
        var a = path[s], b = path[s + 1];
        var ax = xOf(a), ay = yOf(a), dx = xOf(b) - ax, dy = yOf(b) - ay;
        var lane = function (sg) {
          var lx = ax - dy * sg, ly = ay + dx * sg;
          if (!inBounds(lx, ly)) return false;
          var li = idx(lx, ly);
          if (grid.wall(li) || grid.blocked(li)) return false;
          corridor.push(li); network[li] = true;
          return true;
        };
        if (!lane(side)) { side = -side; lane(side); }
      }
    }
    corridors.push(corridor);
  }
  return corridors;
}

// RULE: construction order -- every swamp tile first (a paved swamp returns
// ~2x per energy what paved plain does), then plain tiles corridor by
// corridor, in batches laid one at a time.
function batchRoads(grid, corridors, batchSize) {
  var swamp = [], plain = [], seen = {};
  for (var c = 0; c < corridors.length; c++) {
    var pl = [];
    for (var k = 0; k < corridors[c].length; k++) {
      var i = corridors[c][k];
      if (seen[i] || grid.road(i)) continue;
      seen[i] = true;
      (grid.swamp(i) ? swamp : pl).push(i);
    }
    if (pl.length) plain.push(pl);
  }
  var batches = [];
  for (var s = 0; s < swamp.length; s += batchSize) batches.push(swamp.slice(s, s + batchSize));
  for (var p = 0; p < plain.length; p++) {
    for (var q = 0; q < plain[p].length; q += batchSize) batches.push(plain[p].slice(q, q + batchSize));
  }
  return batches;
}

// RULE: extensions ring the spawn two tiles out (then further rings as
// higher levels allow more), never on a planned road tile.
function extensionTiles(grid, sx, sy, count, reserved) {
  var out = [];
  for (var ring = 2; ring <= 5 && out.length < count; ring++) {
    for (var dy = -ring; dy <= ring && out.length < count; dy++) {
      for (var dx = -ring; dx <= ring && out.length < count; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        var x = sx + dx, y = sy + dy;
        if (x < 1 || y < 1 || x > 48 || y > 48) continue;
        var i = idx(x, y);
        if (grid.wall(i) || grid.blocked(i) || grid.road(i) || reserved[i]) continue;
        out.push(i);
      }
    }
  }
  return out;
}

module.exports = {
  idx: idx, xOf: xOf, yOf: yOf, inBounds: inBounds,
  weightedField: weightedField, tracePath: tracePath, travelField: travelField,
  walkableAround: walkableAround, containerTile: containerTile, controllerTile: controllerTile,
  planRoads: planRoads, batchRoads: batchRoads, extensionTiles: extensionTiles
};
