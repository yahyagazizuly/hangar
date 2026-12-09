/**
 * Port of drone-project/mission/nav.py (keep the two in step): obstacle memory built only from the
 * range sensors, an A* shortest-path planner, string pulling into a few straight legs, and a
 * pure-pursuit follower that rounds the corners smoothly.
 * Frame: north = mission y (forward of take-off), east = mission x (right), metres; yaw in radians,
 * clockwise from north.
 */

const RES = 0.1; // grid cell, m
const HIT_SCORE = 2.0; // evidence needed before a cell counts as an obstacle
const MAX_SCORE = 6.0;
const FREE_DECAY = 0.3; // evidence removed from cells a ray passed through
const MAX_PATCH_HALF_M = 0.3; // an echo can come from anywhere in the cone: mark at most this much to each side
const SOFT_M = 0.3; // extra band beyond the clearance where cells are allowed but expensive
const SOFT_COST = 4.0;
const START_FREE_M = 0.3; // cells this close to the drone are passable, so it can leave a tight spot
const MARGIN_M = 3.0; // search area around start and goal
const LOS_EXTRA_M = 0.1; // straight legs keep this much more than the clearance from obstacles
const GOAL_SEARCH_M = 1.5; // a target inside the clearance is moved to the nearest free point this close

export interface SensorGeom {
  dir: [number, number]; // (right, forward) unit vector
  pos: [number, number]; // (right, forward) metres
  fov: number; // radians
  range: number; // metres
}

export type P2 = [number, number]; // (north, east) metres
type Cell = [number, number];

export const GRID_RES = RES;
const OFF = 32768;
export const key = (i: number, j: number) => (i + OFF) * 65536 + (j + OFF);
export const unkey = (k: number): Cell => [Math.floor(k / 65536) - OFF, (k % 65536) - OFF];
const cellOf = (n: number, e: number): Cell => [Math.round(n / RES), Math.round(e / RES)];

/** Body vector (right, forward) → north/east. */
export function bodyToNed(r: number, f: number, yaw: number): P2 {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [f * c - r * s, f * s + r * c];
}

export interface Plan {
  pts: P2[]; // start, corners…, goal
  goal: P2; // the target, or the nearest free point when the target is too close to an obstacle
  moved: boolean; // goal differs from the requested target
}

export interface Follow {
  carrot: P2; // point to fly toward
  seg: number; // index of the leg the drone is on
  remaining: number; // route length left, m
  cornerDist: number; // distance to the end of this leg (Infinity on the last leg)
  cornerAngle: number; // turn at that corner, radians (0 = straight on)
}

export class ObstacleMap {
  private score = new Map<number, number>();
  private occupied = new Map<number, Cell>();
  private dist = new Map<number, number>(); // cell → distance to the nearest obstacle cell (≤ clearance + SOFT_M)
  private offsets: [number, number, number][] = [];
  version = 0; // grows whenever the set of obstacle cells changes
  // Display only (Hangar's maps and replay; nav.py has no equivalent): when each cell was first seen.
  stamp = 0;
  freeAt = new Map<number, number>();
  occAt = new Map<number, number>();
  /** Cells put in from outside the range sensors (Hangar: depth-camera memory, window detector). */
  private external = new Set<number>();

  constructor(public clearance: number) {
    const r = Math.ceil((clearance + SOFT_M) / RES);
    for (let di = -r; di <= r; di++)
      for (let dj = -r; dj <= r; dj++) {
        const d = Math.hypot(di, dj) * RES;
        if (d <= clearance + SOFT_M) this.offsets.push([di, dj, d]);
      }
  }

  // --- mapping -------------------------------------------------------------

  /** One round of readings (metres, Infinity = nothing in range, null = no data) taken at this pose. */
  update(north: number, east: number, yaw: number, ranges: Record<string, number | null>, info: Record<string, SensorGeom>) {
    const added: Cell[] = [];
    let removed = false;
    const hits = new Map<number, Cell>();
    for (const [sid, d] of Object.entries(ranges)) {
      const g = info[sid];
      if (!g || d === null || d === undefined) continue;
      const [dn, de] = bodyToNed(g.dir[0], g.dir[1], yaw);
      const [pn, pe] = bodyToNed(g.pos[0], g.pos[1], yaw);
      const on = north + pn;
      const oe = east + pe;
      const hit = d <= g.range;
      const reach = hit ? d : g.range;
      for (let k = 1; k * RES < reach - 0.15; k++) {
        const kk = key(...cellOf(on + dn * k * RES, oe + de * k * RES));
        if (!this.freeAt.has(kk)) this.freeAt.set(kk, this.stamp);
        const sc = this.score.get(kk);
        if (sc === undefined) continue;
        const ns = Math.max(0, sc - FREE_DECAY);
        this.score.set(kk, ns);
        if (ns < HIT_SCORE && !this.external.has(kk) && this.occupied.delete(kk)) removed = true;
      }
      if (hit) {
        const half = Math.min(d * Math.tan(g.fov / 2), MAX_PATCH_HALF_M);
        const steps = Math.floor(half / RES + 1e-9);
        for (let i = -steps; i <= steps; i++) {
          const c = cellOf(on + dn * d - de * i * RES, oe + de * d + dn * i * RES);
          hits.set(key(...c), c);
        }
      }
    }
    for (const [kk, c] of hits) {
      const ns = Math.min(MAX_SCORE, (this.score.get(kk) ?? 0) + 1);
      this.score.set(kk, ns);
      if (ns >= HIT_SCORE && !this.occupied.has(kk)) {
        this.occupied.set(kk, c);
        if (!this.occAt.has(kk)) this.occAt.set(kk, this.stamp);
        added.push(c);
      }
    }
    if (removed) {
      this.dist.clear();
      this.spread([...this.occupied.values()]);
    } else if (added.length) this.spread(added);
    if (removed || added.length) this.version++;
  }

  private spread(cells: Cell[]) {
    for (const [ci, cj] of cells)
      for (const [di, dj, dd] of this.offsets) {
        const kk = key(ci + di, cj + dj);
        if (dd < (this.dist.get(kk) ?? Infinity)) this.dist.set(kk, dd);
      }
  }

  /** Replace the set of external obstacle cells (keys from `key()`). Not in nav.py: the Python
   *  mission only uses the range sensors. */
  setExternal(keys: Set<number>) {
    const added: Cell[] = [];
    let removed = false;
    for (const k of [...this.external]) {
      if (keys.has(k)) continue;
      this.external.delete(k);
      if ((this.score.get(k) ?? 0) < HIT_SCORE && this.occupied.delete(k)) removed = true;
    }
    for (const k of keys) {
      if (this.external.has(k)) continue;
      this.external.add(k);
      if (!this.occupied.has(k)) {
        const c = unkey(k);
        this.occupied.set(k, c);
        if (!this.occAt.has(k)) this.occAt.set(k, this.stamp);
        added.push(c);
      }
    }
    if (removed) {
      this.dist.clear();
      this.spread([...this.occupied.values()]);
    } else if (added.length) this.spread(added);
    if (removed || added.length) this.version++;
  }

  /** Obstacle cells as (north, east) metres, for drawing. */
  cells(): P2[] {
    return [...this.occupied.values()].map(([i, j]) => [i * RES, j * RES]);
  }

  /** Is this cell an obstacle now? */
  isOccupied(k: number) {
    return this.occupied.has(k);
  }

  // --- geometry ------------------------------------------------------------

  private d(i: number, j: number) {
    return this.dist.get(key(i, j)) ?? Infinity;
  }

  private blocked(i: number, j: number) {
    return this.d(i, j) <= this.clearance;
  }

  private penalty(i: number, j: number) {
    const d = this.d(i, j);
    return d < this.clearance + SOFT_M ? SOFT_COST * (1 - (d - this.clearance) / SOFT_M) : 0;
  }

  /** True if the segment a→b (metres) keeps more than `margin` m from every known obstacle,
   *  ignoring its first `skip` metres (the drone itself may already be inside the margin). */
  lineFree(a: P2, b: P2, margin: number, skip = 0) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / (RES / 2)));
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      if (t * len < skip) continue;
      const [i, j] = cellOf(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
      if (this.d(i, j) <= margin) return false;
    }
    return true;
  }

  /** True while the rest of the route (from `from` on leg `seg`) stays clear of known obstacles. */
  routeFree(pts: P2[], seg: number, from: P2) {
    if (!this.lineFree(from, pts[seg + 1], this.clearance, 0.25)) return false;
    for (let i = seg + 1; i < pts.length - 1; i++) if (!this.lineFree(pts[i], pts[i + 1], this.clearance)) return false;
    return true;
  }

  // --- planning ------------------------------------------------------------

  private nearestFree(g: Cell): Cell | null {
    const r = Math.round(GOAL_SEARCH_M / RES);
    let best: Cell | null = null;
    let bestD = Infinity;
    for (let di = -r; di <= r; di++)
      for (let dj = -r; dj <= r; dj++) {
        const d = Math.hypot(di, dj);
        if (d > r || d >= bestD || this.blocked(g[0] + di, g[1] + dj)) continue;
        best = [g[0] + di, g[1] + dj];
        bestD = d;
      }
    return best;
  }

  /** Shortest obstacle-free route from start to goal as a few straight legs, or null if there is none. */
  plan(start: P2, goal: P2): Plan | null {
    const s = cellOf(...start);
    let g = cellOf(...goal);
    let goalUsed: P2 = goal;
    let moved = false;
    if (this.blocked(...g)) {
      const f = this.nearestFree(g);
      if (!f) return null;
      g = f;
      goalUsed = [f[0] * RES, f[1] * RES];
      moved = true;
    }
    const m = Math.round(MARGIN_M / RES);
    const loI = Math.min(s[0], g[0]) - m, hiI = Math.max(s[0], g[0]) + m;
    const loJ = Math.min(s[1], g[1]) - m, hiJ = Math.max(s[1], g[1]) + m;
    const nearStart = Math.round(START_FREE_M / RES);
    const passable = (i: number, j: number) =>
      (Math.abs(i - s[0]) <= nearStart && Math.abs(j - s[1]) <= nearStart) || !this.blocked(i, j);

    const sk = key(...s);
    const gk = key(...g);
    const best = new Map<number, number>([[sk, 0]]);
    const parent = new Map<number, number>();
    const heap = new MinHeap();
    heap.push(0, sk);
    let found = false;
    while (heap.size) {
      const ck = heap.pop();
      if (ck === gk) {
        found = true;
        break;
      }
      const [ci, cj] = unkey(ck);
      const bc = best.get(ck)!;
      for (let di = -1; di <= 1; di++)
        for (let dj = -1; dj <= 1; dj++) {
          if (!di && !dj) continue;
          const ni = ci + di, nj = cj + dj;
          if (ni < loI || ni > hiI || nj < loJ || nj > hiJ || !passable(ni, nj)) continue;
          if (di && dj && !(passable(ci + di, cj) && passable(ci, cj + dj))) continue; // no diagonal squeezing
          const cost = bc + (di && dj ? Math.SQRT2 : 1) * (1 + this.penalty(ni, nj));
          const nk = key(ni, nj);
          if (cost < (best.get(nk) ?? Infinity)) {
            best.set(nk, cost);
            parent.set(nk, ck);
            const a = Math.abs(g[0] - ni), b = Math.abs(g[1] - nj);
            heap.push(cost + Math.max(a, b) + (Math.SQRT2 - 1) * Math.min(a, b), nk);
          }
        }
    }
    if (!found) return null;
    const cells: P2[] = [];
    for (let k = gk; ; k = parent.get(k)!) {
      const [i, j] = unkey(k);
      cells.push([i * RES, j * RES]);
      if (k === sk) break;
    }
    cells.reverse();
    cells[0] = start;
    cells[cells.length - 1] = goalUsed;

    // String pulling: keep only the corners, each leg a straight line with LOS margin.
    const margin = this.clearance + LOS_EXTRA_M;
    const pts: P2[] = [start];
    let i = 0;
    while (i < cells.length - 1) {
      let j = cells.length - 1;
      while (j > i + 1 && !this.lineFree(cells[i], cells[j], margin, i === 0 ? 0.25 : 0)) j--;
      pts.push(cells[j]);
      i = j;
    }
    return { pts, goal: goalUsed, moved };
  }

  /** Pure pursuit along `pts`: the carrot is `look` metres ahead of the drone's projection on the
   *  route, pulled in until the straight line to it is clear. Legs before `seg` are never revisited. */
  follow(pts: P2[], seg: number, pos: P2, look: number): Follow {
    // Projection on the route (search this leg and the next few).
    let bestD = Infinity;
    let k = seg;
    let t = 0;
    for (let s = seg; s < Math.min(pts.length - 1, seg + 4); s++) {
      const [a, b] = [pts[s], pts[s + 1]];
      const vx = b[0] - a[0], vy = b[1] - a[1];
      const l2 = vx * vx + vy * vy || 1e-9;
      const u = Math.max(0, Math.min(1, ((pos[0] - a[0]) * vx + (pos[1] - a[1]) * vy) / l2));
      const d = Math.hypot(a[0] + vx * u - pos[0], a[1] + vy * u - pos[1]);
      if (d < bestD - 1e-6) {
        bestD = d;
        k = s;
        t = u;
      }
    }
    const legLen = (s: number) => Math.hypot(pts[s + 1][0] - pts[s][0], pts[s + 1][1] - pts[s][1]);
    let remaining = legLen(k) * (1 - t);
    for (let s = k + 1; s < pts.length - 1; s++) remaining += legLen(s);
    const cornerDist = k < pts.length - 2 ? legLen(k) * (1 - t) : Infinity;
    let cornerAngle = 0;
    if (k < pts.length - 2) {
      const a1 = Math.atan2(pts[k + 1][1] - pts[k][1], pts[k + 1][0] - pts[k][0]);
      const a2 = Math.atan2(pts[k + 2][1] - pts[k + 1][1], pts[k + 2][0] - pts[k + 1][0]);
      cornerAngle = Math.abs(Math.atan2(Math.sin(a2 - a1), Math.cos(a2 - a1)));
    }

    const pointAt = (dist: number): P2 => {
      let s = k;
      let u = t;
      let left = dist;
      for (;;) {
        const len = legLen(s);
        const rest = len * (1 - u);
        if (left <= rest || s === pts.length - 2) {
          const f = len > 1e-9 ? Math.min(1, u + left / len) : 1;
          return [pts[s][0] + (pts[s + 1][0] - pts[s][0]) * f, pts[s][1] + (pts[s + 1][1] - pts[s][1]) * f];
        }
        left -= rest;
        s++;
        u = 0;
      }
    };
    let L = Math.min(look, remaining);
    let carrot = pointAt(L);
    while (L > 0.15 && !this.lineFree(pos, carrot, this.clearance, 0.25)) {
      L *= 0.6;
      carrot = pointAt(L);
    }
    return { carrot, seg: k, remaining, cornerDist, cornerAngle };
  }
}

class MinHeap {
  private f: number[] = [];
  private v: number[] = [];
  get size() {
    return this.f.length;
  }
  push(f: number, v: number) {
    const F = this.f, V = this.v;
    F.push(f);
    V.push(v);
    let i = F.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (F[p] <= F[i]) break;
      [F[i], F[p]] = [F[p], F[i]];
      [V[i], V[p]] = [V[p], V[i]];
      i = p;
    }
  }
  pop(): number {
    const F = this.f, V = this.v;
    const top = V[0];
    const lf = F.pop()!, lv = V.pop()!;
    if (F.length) {
      F[0] = lf;
      V[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < F.length && F[l] < F[m]) m = l;
        if (r < F.length && F[r] < F[m]) m = r;
        if (m === i) break;
        [F[i], F[m]] = [F[m], F[i]];
        [V[i], V[m]] = [V[m], V[i]];
        i = m;
      }
    }
    return top;
  }
}
