"""Autonomous mission: take off, turn to the route, fly around obstacles to the target, land.

Runs unchanged on the Mac (HANGAR_TARGET=sim, ArduPilot SITL) and on the drone
(HANGAR_TARGET=real, Raspberry Pi 5 + flight controller). Hangar's 3D preview runs the same logic
in TypeScript (src/sim/flight/autopilot.ts) — keep the two in step.
"""

import argparse
import math
import re
import signal
import time
from pathlib import Path

import yaml

from hangar_hal import connect

from .nav import ObstacleMap, body_to_ned as _body_to_ned

ROOT = Path(__file__).resolve().parent.parent
LOOP_HZ = 10
HEADING_TOLERANCE_DEG = 5
ARRIVE_TOLERANCE_M = 0.10
SETTLE_MS = 0.10  # … and slower than this, so the drone does not drift off the target while landing
MIN_BATTERY_V = 13.2  # 4S Li-ion, ~3.3 V per cell
TAKEOFF_TIMEOUT_S = 30
FORWARD_COS = 0.5  # sensors whose cone comes within ±60° of the direction of travel watch the way
MIN_SPEED_MS = 0.05  # below this the way ahead counts as blocked …
RESUME_SPEED_MS = 0.10  # … and the drone moves on again above this
SAFETY_RESUME_M = 0.05  # a too-close reading must clear the safety limit by this much
CLEARANCE_EXTRA_M = 0.2  # routes keep safety_limit_m + this from known obstacles
REPLAN_EVERY_S = 1.5  # look for a shorter route this often …
REPLAN_GAIN_M = 0.3  # … and switch only if it is at least this much shorter
DECEL = 0.5  # m/s², planned braking toward the target and before corners
K_POS = 1.0  # 1/s, final approach: speed = distance × this
LOOK_MIN_M, LOOK_GAIN_S, LOOK_MAX_M = 0.5, 0.8, 1.6  # pure-pursuit look-ahead = MIN + GAIN × speed, capped
CORNER_MIN = 0.3  # speed through the sharpest corner, as a fraction of cruise
YAW_HOLD_M = 0.6  # closer to the target than this the nose stops following the route
ESCAPE_MS = 0.15  # backing away from a too-close echo …
ESCAPE_FREE_M = 0.4  # … only if the way out is clear this much beyond the safety limit
NO_PROGRESS_S = 20  # land if the distance to the target has not shrunk by PROGRESS_M in this long
PROGRESS_M = 0.3


def parse_args():
    p = argparse.ArgumentParser(description="Fly to a point, going around obstacles on the shortest way.")
    p.add_argument("--forward", type=float, default=0.0, help="metres forward of the take-off heading")
    p.add_argument("--back", type=float, default=0.0)
    p.add_argument("--left", type=float, default=0.0)
    p.add_argument("--right", type=float, default=0.0)
    a = p.parse_args()
    if not (a.forward or a.back or a.left or a.right):
        return None
    return a.right - a.left, a.forward - a.back  # target_m = [x right, y forward]


def save_target(target):
    """Write the target into mission.yaml (keeps comments) so the 3D view shows the same point."""
    path = ROOT / "mission.yaml"
    text = path.read_text()
    new, n = re.subn(r"^target_m:.*$", f"target_m: [{target[0]:.2f}, {target[1]:.2f}]", text, flags=re.M)
    if n:
        path.write_text(new)


def load_mission(target=None):
    m = yaml.safe_load((ROOT / "mission.yaml").read_text())
    if target is not None:
        m["target_m"] = target
        save_target(target)
    alt = float(m["altitude_m"])
    if not 0.3 <= alt <= 20:
        raise ValueError(f"altitude_m must be 0.3–20 m, got {alt}")
    tx, ty = (float(v) for v in m["target_m"])
    return {
        "altitude": alt,
        "target": (tx, ty),
        "speed": float(m.get("cruise_speed_ms", 1.0)),
        "safety": float(m.get("safety_limit_m", 0.5)),
        "hold_timeout": float(m.get("hold_timeout_s", 8)),
        # Speed cap near obstacles = (free distance − safety) / brake_time. Measured in ArduCopter
        # SITL at 1 m/s against a wall: 0.95 → stops 0.30 m short, 1.6 → 0.45 m, 2.0 → 0.52 m.
        "brake_time": float(m.get("brake_time_s", 2.0)),
    }


def body_to_ned(x_right, y_forward, yaw0):
    """Mission coordinates (relative to the take-off heading) → local north/east."""
    return _body_to_ned(x_right, y_forward, yaw0)


def clearance_ahead(ranges, info, toward, corridor):
    """Free distance along `toward` (body-frame unit vector (right, forward)) for the path corridor.

    A sensor counts when the edge of its cone nearest to `toward` is within ±60° of it, and an echo
    only blocks if it can lie inside the corridor (closer than `corridor` m to the line of travel):
    an obstacle off to the side does not slow the drone down. math.inf = nothing ahead. A sensor
    without data (None) counts as 0: flying blind is treated like an obstacle.
    """
    best = math.inf
    for sid, g in info.items():
        if sid not in ranges:
            continue
        ang = math.acos(max(-1.0, min(1.0, g["dir"][0] * toward[0] + g["dir"][1] * toward[1])))
        edge = max(0.0, ang - g["fov"] / 2)
        if math.cos(edge) < FORWARD_COS:
            continue
        d = ranges[sid]
        if d is None:
            best = 0.0
            continue
        if d * math.sin(edge) >= corridor:
            continue
        best = min(best, d * math.cos(edge))
    return best


def escape_dir(ranges, info, yaw, limit):
    """Unit (north, east) vector pointing away from the echoes closer than `limit`, or None."""
    n = e = 0.0
    for sid, g in info.items():
        d = ranges.get(sid)
        if d is None or d >= limit:
            continue
        dn, de = _body_to_ned(*g["dir"], yaw)
        w = (limit - d) / limit
        n, e = n - dn * w, e - de * w
    length = math.hypot(n, e)
    return (n / length, e / length) if length > 1e-6 else None


def speed_limit(ahead, safety, brake_time):
    """Fastest speed that can still stop `safety` metres before what is ahead."""
    return max(0.0, ahead - safety) / brake_time


def wrap(a):
    return math.atan2(math.sin(a), math.cos(a))


def to_body(vec, yaw):
    """(north, east) → body (right, forward)."""
    c, s = math.cos(yaw), math.sin(yaw)
    return (-vec[0] * s + vec[1] * c, vec[0] * c + vec[1] * s)


class Router:
    """Keeps the current route while it is clear; replaces it when it gets blocked or when a clearly
    shorter one appears. Positions are relative to the take-off point (north, east)."""

    def __init__(self, obstacles, target):
        self.map = obstacles
        self.target = target
        self.goal = target
        self.route = None
        self.seg = 0
        self.ver = -1
        self.planned_at = -math.inf
        self.moved = False

    def update(self, t, pos):
        blocked = self.route is None
        if self.route is not None and self.map.version != self.ver:
            blocked = not self.map.route_free(self.route, self.seg, pos)
            self.ver = self.map.version
        if not blocked and t - self.planned_at < REPLAN_EVERY_S:
            return
        self.planned_at = t
        p = self.map.plan(pos, self.target)
        if p is None:
            if blocked:
                self.route = None
            return
        if not blocked and self.route is not None:
            f = self.map.follow(self.route, self.seg, pos, 0.0)
            if sum(math.dist(a, b) for a, b in zip(p.pts, p.pts[1:])) > f.remaining - REPLAN_GAIN_M:
                return
        self.route, self.goal, self.moved, self.seg, self.ver = p.pts, p.goal, p.moved, 0, self.map.version

_stop = {"asked": False}


def _ask_land(signum, frame):
    """Ctrl-C / SIGTERM (Hangar's Stop button) → land instead of leaving the drone on its last setpoint."""
    if _stop["asked"]:
        raise KeyboardInterrupt  # second Ctrl-C: abort the script itself
    _stop["asked"] = True
    print("[hangar] stop requested – landing (Ctrl-C again to abort the script)")


def main():
    mission = load_mission(parse_args())
    print(f"[hangar] target: {mission['target'][0]:.2f} m right, {mission['target'][1]:.2f} m forward")
    drone = connect()
    print(f"[hangar] connected via {drone.describe()}")
    info = drone.sensor_info

    drone.preflight_checks(min_battery_v=MIN_BATTERY_V)
    # The target is relative to where the drone stands and faces right now.
    yaw0 = drone.state.yaw
    start_n, start_e = drone.state.north, drone.state.east
    router = Router(ObstacleMap(mission["safety"] + CLEARANCE_EXTRA_M), body_to_ned(*mission["target"], yaw0))

    signal.signal(signal.SIGINT, _ask_land)
    signal.signal(signal.SIGTERM, _ask_land)
    drone.set_mode("GUIDED")
    drone.arm()
    drone.takeoff(mission["altitude"])

    state, held_since, holding, yaw_cmd = "TAKEOFF", None, False, None
    best, best_at, moved_said = math.inf, 0.0, False
    started = time.monotonic()
    period = 1.0 / LOOP_HZ
    while not drone.landed():
        t0 = time.monotonic()
        ranges = {k: v for k, v in drone.read_ranges().items() if k in info}  # {sensor_id: metres | inf | None}
        s = drone.update_state()
        pos = (s.north - start_n, s.east - start_e)
        router.map.update(*pos, s.yaw, ranges, info)
        speed_now = math.hypot(s.vn, s.ve)
        goal = router.goal
        remaining = math.hypot(goal[0] - pos[0], goal[1] - pos[1])

        # Route and the direction the drone is about to move in.
        direction, speed, no_route, carrot = None, 0.0, False, None
        if state in ("TURN", "FLY"):
            router.update(t0, pos)
            if router.moved and not moved_said:
                print(f"[hangar] target is too close to an obstacle – flying to the nearest safe point "
                      f"{math.dist(router.goal, router.target):.2f} m from it")
                moved_said = True
            if router.route is None:
                no_route = True
            else:
                look = max(LOOK_MIN_M, min(LOOK_MAX_M, LOOK_MIN_M + LOOK_GAIN_S * speed_now))
                f = router.map.follow(router.route, router.seg, pos, look)
                router.seg, carrot, goal = f.seg, f.carrot, router.goal
                remaining = math.hypot(goal[0] - pos[0], goal[1] - pos[1])
                dn, de = carrot[0] - pos[0], carrot[1] - pos[1]
                if math.hypot(dn, de) > 1e-6:
                    direction = (dn / math.hypot(dn, de), de / math.hypot(dn, de))
                rem = max(f.remaining, remaining)  # overshooting the route end leaves f.remaining = 0
                speed = min(mission["speed"], math.sqrt(2 * DECEL * rem), K_POS * rem + 0.02)
                if f.corner_angle > 0.05:
                    vc = mission["speed"] * max(CORNER_MIN, math.cos(f.corner_angle / 2))
                    speed = min(speed, math.sqrt(vc * vc + 2 * DECEL * f.corner_dist))

        # Safety: cap the speed so the drone can stop `safety` short of what is ahead; hold if too close.
        toward = to_body(direction, s.yaw) if direction else (0.0, 1.0)
        ahead = clearance_ahead(ranges, info, toward, mission["safety"])
        v_cap = speed_limit(ahead, mission["safety"], mission["brake_time"])
        limit = mission["safety"] + (SAFETY_RESUME_M if holding else 0.0)
        close = [k for k, d in ranges.items() if d is not None and d < limit]
        if state in ("TURN", "FLY") and not close:
            if no_route:
                close = ["no route to the target"]
            elif state == "FLY" and v_cap < (RESUME_SPEED_MS if holding else MIN_SPEED_MS):
                blind = [k for k, d in ranges.items() if d is None
                         and info[k]["dir"][0] * toward[0] + info[k]["dir"][1] * toward[1] >= FORWARD_COS]
                close = [f"no data: {', '.join(blind)}"] if blind else [f"ahead {ahead:.2f} m"]

        if _stop["asked"] and state != "LAND":
            drone.land()
            state = "LAND"
        elif state == "TAKEOFF" and t0 - started > TAKEOFF_TIMEOUT_S:
            print("[hangar] take-off did not reach the altitude in time – landing")
            drone.land()
            state = "LAND"
        elif drone.target == "real" and state != "LAND" and s.battery_v and s.battery_v < MIN_BATTERY_V:
            print(f"[hangar] battery low ({s.battery_v:.1f} V) – landing")
            drone.land()
            state = "LAND"
        elif state in ("TURN", "FLY") and close:
            if held_since is None:
                print(f"[hangar] HOLD – blocked by {close}")
            held_since = held_since or t0
            holding = True
            if t0 - held_since > mission["hold_timeout"]:
                print(f"[hangar] blocked by {close} for too long – landing")
                drone.land()
                state = "LAND"
            else:
                # Hold, or back away from an echo that is too close if the way out is clear.
                vn = ve = 0.0
                out = escape_dir(ranges, info, s.yaw, limit)
                if out and clearance_ahead(ranges, info, to_body(out, s.yaw), mission["safety"]) > mission["safety"] + ESCAPE_FREE_M:
                    vn, ve = out[0] * ESCAPE_MS, out[1] * ESCAPE_MS
                drone.send_velocity(vn, ve, 0)
        else:
            held_since, holding = None, False
            if state == "TAKEOFF" and s.alt >= mission["altitude"] * 0.95:
                state = "TURN"
            elif state == "TURN":
                if direction:
                    yaw_cmd = math.degrees(math.atan2(direction[1], direction[0])) % 360
                if yaw_cmd is None:
                    state = "FLY"
                else:
                    drone.send_velocity(0, 0, 0, yaw_cmd)
                    if abs(math.degrees(wrap(math.radians(yaw_cmd) - s.yaw))) < HEADING_TOLERANCE_DEG:
                        state = "FLY"
            elif state == "FLY":
                if remaining < best - PROGRESS_M or best == math.inf:
                    best, best_at = remaining, t0
                if t0 - best_at > NO_PROGRESS_S:
                    print(f"[hangar] no progress toward the target for {NO_PROGRESS_S} s – landing")
                    drone.land()
                    state = "LAND"
                elif remaining < ARRIVE_TOLERANCE_M and speed_now < SETTLE_MS:
                    drone.land()
                    state = "LAND"
                elif direction:
                    err = wrap(math.atan2(direction[1], direction[0]) - s.yaw)
                    v = min(speed, v_cap) * (0.55 + 0.45 * max(0.0, math.cos(err)))  # slow while the nose catches up
                    if remaining > YAW_HOLD_M and v > 0.15:
                        yaw_cmd = math.degrees(math.atan2(direction[1], direction[0])) % 360
                    drone.send_velocity(direction[0] * v, direction[1] * v, 0, yaw_cmd)
                else:
                    drone.send_velocity(0, 0, 0, yaw_cmd)

        if state != getattr(main, "_last", None):
            print(f"[hangar] {state}  N={s.north:.2f} E={s.east:.2f} alt={s.alt:.2f}")
            main._last = state
        drone.log(state=state, ranges=ranges, ahead=ahead, v_cap=v_cap, carrot=carrot,
                  origin=(start_n, start_e), goal=router.goal,
                  route=router.route if state in ("TURN", "FLY") else None)
        time.sleep(max(0.0, period - (time.monotonic() - t0)))

    drone.close()
    print("[hangar] landed, log saved")


if __name__ == "__main__":
    main()
