"""Obstacle memory, shortest-path planning and route following for the mission. Pure Python, no hardware.

The drone only knows obstacles its range sensors have seen. They are remembered on a grid in the
local north/east frame (metres); unknown space counts as free. The route is the shortest way around
known obstacles (A*), pulled straight into a few legs, and the drone follows it with pure pursuit,
which rounds the corners instead of stopping at them. Hangar's preview runs the same code in
TypeScript (src/sim/flight/nav.ts) — keep the two in step.
"""

import heapq
import math

RES = 0.1  # grid cell, m
HIT_SCORE = 2.0  # evidence needed before a cell counts as an obstacle
MAX_SCORE = 6.0
FREE_DECAY = 0.3  # evidence removed from cells a ray passed through
MAX_PATCH_HALF_M = 0.3  # an echo can come from anywhere in the cone: mark at most this much to each side
SOFT_M = 0.3  # extra band beyond the clearance where cells are allowed but expensive
SOFT_COST = 4.0
START_FREE_M = 0.3  # cells this close to the drone are passable, so it can leave a tight spot
MARGIN_M = 3.0  # search area around start and goal
LOS_EXTRA_M = 0.1  # straight legs keep this much more than the clearance from obstacles
GOAL_SEARCH_M = 1.5  # a target inside the clearance is moved to the nearest free point this close
SQRT2 = math.sqrt(2)


def _cell(n, e):
    return round(n / RES), round(e / RES)


def body_to_ned(body_r, body_f, yaw):
    """Body vector (right, forward) → local north/east."""
    c, s = math.cos(yaw), math.sin(yaw)
    return body_f * c - body_r * s, body_f * s + body_r * c


class Plan:
    def __init__(self, pts, goal, moved):
        self.pts = pts  # [(n, e)]: start, corners…, goal
        self.goal = goal  # the target, or the nearest free point when the target is too close to an obstacle
        self.moved = moved


class Follow:
    def __init__(self, carrot, seg, remaining, corner_dist, corner_angle):
        self.carrot = carrot  # point to fly toward
        self.seg = seg  # leg the drone is on
        self.remaining = remaining  # route length left, m
        self.corner_dist = corner_dist  # to the end of this leg (inf on the last leg)
        self.corner_angle = corner_angle  # turn at that corner, radians


class ObstacleMap:
    def __init__(self, clearance_m):
        self.clearance = clearance_m  # cells closer than this to an obstacle are blocked
        self.score = {}
        self.occupied = set()
        self.dist = {}  # cell → distance to the nearest obstacle cell, only within clearance + SOFT_M
        self.version = 0  # grows whenever the set of obstacle cells changes
        r = int(math.ceil((clearance_m + SOFT_M) / RES))
        self._offsets = [
            (di, dj, math.hypot(di, dj) * RES)
            for di in range(-r, r + 1)
            for dj in range(-r, r + 1)
            if math.hypot(di, dj) * RES <= clearance_m + SOFT_M
        ]

    # --- mapping -----------------------------------------------------------
    def update(self, north, east, yaw, ranges, sensor_info):
        """Add one round of readings ({id: metres | inf | None}) taken at this pose."""
        added, removed = [], False
        hits = {}
        for sid, d in ranges.items():
            info = sensor_info.get(sid)
            if info is None or d is None:
                continue
            dn, de = body_to_ned(*info["dir"], yaw)
            pn, pe = body_to_ned(*info["pos"], yaw)
            on, oe = north + pn, east + pe
            hit = d <= info["range"]
            reach = d if hit else info["range"]
            k = 1
            while k * RES < reach - 0.15:  # free space in front of the echo
                cell = _cell(on + dn * k * RES, oe + de * k * RES)
                k += 1
                if cell in self.score:
                    self.score[cell] = max(0.0, self.score[cell] - FREE_DECAY)
                    if cell in self.occupied and self.score[cell] < HIT_SCORE:
                        self.occupied.discard(cell)
                        removed = True
            if hit:
                half = min(d * math.tan(info["fov"] / 2), MAX_PATCH_HALF_M)
                steps = int(half / RES + 1e-9)
                for i in range(-steps, steps + 1):
                    hits[_cell(on + dn * d - de * i * RES, oe + de * d + dn * i * RES)] = True
        for cell in hits:
            self.score[cell] = min(MAX_SCORE, self.score.get(cell, 0.0) + 1.0)
            if self.score[cell] >= HIT_SCORE and cell not in self.occupied:
                self.occupied.add(cell)
                added.append(cell)
        if removed:
            self.dist = {}
            self._spread(self.occupied)
        elif added:
            self._spread(added)
        if removed or added:
            self.version += 1

    def _spread(self, cells):
        for ci, cj in cells:
            for di, dj, dd in self._offsets:
                key = (ci + di, cj + dj)
                if dd < self.dist.get(key, math.inf):
                    self.dist[key] = dd

    # --- geometry ----------------------------------------------------------
    def _blocked(self, cell):
        return self.dist.get(cell, math.inf) <= self.clearance

    def _penalty(self, cell):
        d = self.dist.get(cell, math.inf)
        return SOFT_COST * (1 - (d - self.clearance) / SOFT_M) if d < self.clearance + SOFT_M else 0.0

    def line_free(self, a, b, margin, skip=0.0):
        """True if the segment a→b (metres) keeps more than `margin` m from every known obstacle,
        ignoring its first `skip` metres (the drone itself may already be inside the margin)."""
        length = math.hypot(b[0] - a[0], b[1] - a[1])
        n = max(1, math.ceil(length / (RES / 2)))
        for k in range(n + 1):
            t = k / n
            if t * length < skip:
                continue
            cell = _cell(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            if self.dist.get(cell, math.inf) <= margin:
                return False
        return True

    def route_free(self, pts, seg, pos):
        """True while the rest of the route (from `pos` on leg `seg`) stays clear of known obstacles."""
        if not self.line_free(pos, pts[seg + 1], self.clearance, 0.25):
            return False
        return all(self.line_free(pts[i], pts[i + 1], self.clearance) for i in range(seg + 1, len(pts) - 1))

    # --- planning ----------------------------------------------------------
    def _nearest_free(self, g):
        r = round(GOAL_SEARCH_M / RES)
        best, best_d = None, math.inf
        for di in range(-r, r + 1):
            for dj in range(-r, r + 1):
                d = math.hypot(di, dj)
                if d > r or d >= best_d or self._blocked((g[0] + di, g[1] + dj)):
                    continue
                best, best_d = (g[0] + di, g[1] + dj), d
        return best

    def plan(self, start, goal):
        """Shortest obstacle-free route from start to goal as a Plan of a few straight legs, or None."""
        s, g = _cell(*start), _cell(*goal)
        goal_used, moved = tuple(goal), False
        if self._blocked(g):
            g = self._nearest_free(g)
            if g is None:
                return None
            goal_used, moved = (g[0] * RES, g[1] * RES), True
        m = round(MARGIN_M / RES)
        lo_i, hi_i = min(s[0], g[0]) - m, max(s[0], g[0]) + m
        lo_j, hi_j = min(s[1], g[1]) - m, max(s[1], g[1]) + m
        near_start = round(START_FREE_M / RES)

        def passable(cell):
            if abs(cell[0] - s[0]) <= near_start and abs(cell[1] - s[1]) <= near_start:
                return True
            return not self._blocked(cell)

        best = {s: 0.0}
        parent = {}
        heap = [(0.0, 0, s)]
        tie = 0
        while heap:
            _, _, cur = heapq.heappop(heap)
            if cur == g:
                break
            for di in (-1, 0, 1):
                for dj in (-1, 0, 1):
                    if not di and not dj:
                        continue
                    nxt = (cur[0] + di, cur[1] + dj)
                    if not (lo_i <= nxt[0] <= hi_i and lo_j <= nxt[1] <= hi_j) or not passable(nxt):
                        continue
                    if di and dj and not (passable((cur[0] + di, cur[1])) and passable((cur[0], cur[1] + dj))):
                        continue  # no squeezing diagonally between two blocked cells
                    cost = best[cur] + (SQRT2 if di and dj else 1.0) * (1 + self._penalty(nxt))
                    if cost < best.get(nxt, math.inf):
                        best[nxt] = cost
                        parent[nxt] = cur
                        tie += 1
                        a, b = abs(g[0] - nxt[0]), abs(g[1] - nxt[1])
                        heapq.heappush(heap, (cost + max(a, b) + (SQRT2 - 1) * min(a, b), tie, nxt))
        else:
            return None
        cells = [g]
        while cells[-1] != s:
            cells.append(parent[cells[-1]])
        cells.reverse()
        cells = [(i * RES, j * RES) for i, j in cells]
        cells[0], cells[-1] = tuple(start), goal_used

        # String pulling: keep only the corners, each leg a straight line with LOS margin.
        margin = self.clearance + LOS_EXTRA_M
        pts, i = [tuple(start)], 0
        while i < len(cells) - 1:
            j = len(cells) - 1
            while j > i + 1 and not self.line_free(cells[i], cells[j], margin, 0.25 if i == 0 else 0.0):
                j -= 1
            pts.append(cells[j])
            i = j
        return Plan(pts, goal_used, moved)

    def follow(self, pts, seg, pos, look):
        """Pure pursuit along `pts`: the carrot is `look` m ahead of the drone's projection on the route,
        pulled in until the straight line to it is clear. Legs before `seg` are never revisited."""
        best_d, k, t = math.inf, seg, 0.0
        for s in range(seg, min(len(pts) - 1, seg + 4)):
            a, b = pts[s], pts[s + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            l2 = vx * vx + vy * vy or 1e-9
            u = max(0.0, min(1.0, ((pos[0] - a[0]) * vx + (pos[1] - a[1]) * vy) / l2))
            d = math.hypot(a[0] + vx * u - pos[0], a[1] + vy * u - pos[1])
            if d < best_d - 1e-6:
                best_d, k, t = d, s, u

        def leg(s):
            return math.hypot(pts[s + 1][0] - pts[s][0], pts[s + 1][1] - pts[s][1])

        remaining = leg(k) * (1 - t) + sum(leg(s) for s in range(k + 1, len(pts) - 1))
        corner_dist, corner_angle = math.inf, 0.0
        if k < len(pts) - 2:
            corner_dist = leg(k) * (1 - t)
            a1 = math.atan2(pts[k + 1][1] - pts[k][1], pts[k + 1][0] - pts[k][0])
            a2 = math.atan2(pts[k + 2][1] - pts[k + 1][1], pts[k + 2][0] - pts[k + 1][0])
            corner_angle = abs(math.atan2(math.sin(a2 - a1), math.cos(a2 - a1)))

        def point_at(dist):
            s, u, left = k, t, dist
            while True:
                length = leg(s)
                rest = length * (1 - u)
                if left <= rest or s == len(pts) - 2:
                    f = min(1.0, u + left / length) if length > 1e-9 else 1.0
                    return (pts[s][0] + (pts[s + 1][0] - pts[s][0]) * f, pts[s][1] + (pts[s + 1][1] - pts[s][1]) * f)
                left -= rest
                s, u = s + 1, 0.0

        lk = min(look, remaining)
        carrot = point_at(lk)
        while lk > 0.15 and not self.line_free(pos, carrot, self.clearance, 0.25):
            lk *= 0.6
            carrot = point_at(lk)
        return Follow(carrot, k, remaining, corner_dist, corner_angle)
