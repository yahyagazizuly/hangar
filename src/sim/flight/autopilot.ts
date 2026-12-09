/**
 * The mission logic of drone-project/mission/main.py for the Hangar preview (keep the two in step).
 * Runs at LOOP_HZ like main.py: reads the range sensors, updates the obstacle map, follows the
 * shortest route around what it has seen, and returns velocity / yaw setpoints.
 * Frame: north = mission y, east = mission x (metres, from the take-off point), yaw clockwise from north.
 */
import { bodyToNed, ObstacleMap, type P2, type SensorGeom } from "./nav";
import type { QuadCmd } from "./quadsim";

export const LOOP_HZ = 10;
const HEADING_TOLERANCE = (5 * Math.PI) / 180;
const ARRIVE_TOLERANCE_M = 0.1;
const SETTLE_MS = 0.1; // … and slower than this, so it does not drift off the target while landing
const FORWARD_COS = 0.5; // sensors within ±60° of the direction of travel watch the way
const MIN_SPEED_MS = 0.05; // below this the way ahead counts as blocked …
const RESUME_SPEED_MS = 0.1; // … and the drone moves on again above this
const SAFETY_RESUME_M = 0.05; // a too-close reading must clear the safety limit by this much
const CLEARANCE_EXTRA_M = 0.2; // routes keep safety_limit_m + this from known obstacles
const REPLAN_EVERY_S = 1.5; // look for a shorter route this often …
const REPLAN_GAIN_M = 0.3; // … and switch only if it is at least this much shorter
const DECEL = 0.5; // m/s², planned braking toward the target and before corners
const K_POS = 1.0; // 1/s, final approach: speed = distance × this
const LOOK_MIN_M = 0.5; // pure-pursuit look-ahead = clamp(LOOK_MIN + LOOK_GAIN × speed, …, LOOK_MAX)
const LOOK_GAIN_S = 0.8;
const LOOK_MAX_M = 1.6;
const CORNER_MIN = 0.3; // speed through the sharpest corner, as a fraction of cruise
const YAW_HOLD_M = 0.6;
const ESCAPE_MS = 0.15; // backing away from a too-close echo
const ESCAPE_FREE_M = 0.4; // … only if the way out is clear this much beyond the safety limit // closer to the target than this the nose stops following the route
const NO_PROGRESS_S = 20; // land if the distance to the target has not shrunk by PROGRESS_M in this long
const PROGRESS_M = 0.3;
const CLIMB_MS = 1.0;
const LAND_MS = 0.5;
const TOUCHDOWN_MS = 0.3; // below 0.5 m
const ALT_TOLERANCE_M = 0.15; // program waypoints also need the altitude this close

export type ApPhase = "TAKEOFF" | "TURN" | "FLY" | "HOLD" | "LAND" | "LANDED";

export interface ApMission {
  altitude: number;
  target: [number, number]; // x right, y forward
  speed: number;
  safety: number;
  holdTimeout: number;
  brakeTime: number;
}

/**
 * One step of a block program (Program Builder), already flattened to the autopilot frame:
 * positions are north/east metres from the take-off point, yaw clockwise from north.
 * `takeoff` is always step 0 (its altitude is ApMission.altitude); the program lands after the last step.
 */
export type ApStep =
  | { kind: "takeoff"; alt: number }
  | { kind: "goto"; n: number; e: number; alt: number; speed: number }
  | { kind: "turn"; yaw: number }
  | { kind: "hover"; seconds: number }
  | { kind: "land" };

export interface ApPose {
  n: number;
  e: number;
  u: number;
  vn: number;
  ve: number;
  yaw: number;
  onGround: boolean;
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Free distance along `toward` (body (right, forward) unit vector) for the path corridor.
 *  A sensor counts when the edge of its cone nearest to `toward` is within ±60° of it, and an echo
 *  only blocks if it can lie inside the corridor (closer than `corridor` m to the line of travel):
 *  an obstacle off to the side does not slow the drone down. Infinity = nothing ahead; a sensor
 *  with no data (null) counts as 0 — never fly blind. */
export function clearanceAhead(
  ranges: Record<string, number | null>,
  geom: Record<string, SensorGeom>,
  toward: [number, number],
  corridor: number,
) {
  let best = Infinity;
  for (const [id, g] of Object.entries(geom)) {
    if (!(id in ranges)) continue;
    const ang = Math.acos(clamp(g.dir[0] * toward[0] + g.dir[1] * toward[1], -1, 1));
    const edge = Math.max(0, ang - g.fov / 2);
    if (Math.cos(edge) < FORWARD_COS) continue;
    const d = ranges[id];
    if (d === null) {
      best = 0;
      continue;
    }
    if (d * Math.sin(edge) >= corridor) continue;
    best = Math.min(best, d * Math.cos(edge));
  }
  return best;
}

/** Unit vector (north, east) pointing away from the echoes closer than `limit`, or null. */
function escapeDir(ranges: Record<string, number | null>, geom: Record<string, SensorGeom>, yaw: number, limit: number): P2 | null {
  let n = 0;
  let e = 0;
  for (const [id, g] of Object.entries(geom)) {
    const d = ranges[id];
    if (d === null || d === undefined || d >= limit) continue;
    const [dn, de] = bodyToNed(g.dir[0], g.dir[1], yaw);
    const w = (limit - d) / limit;
    n -= dn * w;
    e -= de * w;
  }
  const l = Math.hypot(n, e);
  return l > 1e-6 ? [n / l, e / l] : null;
}

export class Autopilot {
  phase: ApPhase = "TAKEOFF";
  blockedBy: string[] = [];
  notice: string | null = null;
  map: ObstacleMap;
  route: P2[] | null = null;
  carrot: P2 | null = null;
  goal: P2;
  private seg = 0;
  private routeVer = -1;
  private plannedAt = -Infinity;
  private heldSince: number | null = null;
  private holding = false;
  private yawCmd: number | null = null;
  private landHold: P2 | null = null;
  private started = 0;
  /** Times the planner ran (Hangar's CPU model). */
  plans = 0;
  /** Last loop's free distance ahead, its speed cap and the route speed (for the displays). */
  dbg = { ahead: Infinity, vCap: Infinity, speed: 0 };
  private best = Infinity; // closest the drone has been to the target …
  private bestAt = 0; // … and when
  private m: ApMission; // own copy: a program changes target / altitude / speed per step

  // --- block program (null = the plain mission: one target, then land)
  private program: ApStep[] | null = null;
  /** Index of the program step being flown (-1 = plain mission). */
  stepIndex = -1;
  /** "route" = fly to the target (TURN → FLY), "yaw" = turn on the spot, "hover" = hold position. */
  private mode: "route" | "yaw" | "hover" = "route";
  private stepStart = 0;
  private hoverFor = 0;

  constructor(m: ApMission, private geom: Record<string, SensorGeom>, program: ApStep[] | null = null) {
    this.m = { ...m, target: [m.target[0], m.target[1]] };
    this.map = new ObstacleMap(m.safety + CLEARANCE_EXTRA_M);
    this.goal = [m.target[1], m.target[0]];
    if (program && program.length) {
      this.program = program;
      this.stepIndex = 0;
      if (program[0].kind === "takeoff") this.m.altitude = program[0].alt;
      this.m.target = [0, 0];
      this.goal = [0, 0];
    }
  }

  get target(): P2 {
    return [this.m.target[1], this.m.target[0]];
  }

  /** Move on to the next program step (or land after the last one). */
  private nextStep(t: number) {
    const prog = this.program!;
    this.stepIndex++;
    this.stepStart = t;
    this.mode = "route";
    if (this.stepIndex >= prog.length) {
      this.stepIndex = prog.length - 1;
      this.startLand(null);
      return;
    }
    const st = prog[this.stepIndex];
    switch (st.kind) {
      case "takeoff": // only valid as step 0; later ones just change the altitude in place
        this.m.altitude = st.alt;
        this.mode = "hover";
        this.hoverFor = 0;
        this.phase = "FLY";
        break;
      case "goto": {
        const prev = this.target;
        this.m.target = [st.e, st.n];
        this.m.altitude = st.alt;
        this.m.speed = st.speed;
        this.route = null;
        this.carrot = null;
        this.goal = [st.n, st.e];
        this.seg = 0;
        this.routeVer = -1;
        this.plannedAt = -Infinity;
        this.best = Infinity;
        this.bestAt = t;
        this.notice = null;
        // A short hop (or a pure climb) does not turn the nose first.
        this.phase = Math.hypot(st.n - prev[0], st.e - prev[1]) < YAW_HOLD_M ? "FLY" : "TURN";
        break;
      }
      case "turn":
        this.mode = "yaw";
        this.yawCmd = st.yaw;
        this.phase = "TURN";
        break;
      case "hover":
        this.mode = "hover";
        this.hoverFor = st.seconds;
        this.phase = "FLY";
        break;
      case "land":
        this.startLand(null);
        break;
    }
  }

  private routeLength(pts: P2[]) {
    let l = 0;
    for (let i = 0; i < pts.length - 1; i++) l += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    return l;
  }

  /** Keep the current route while it is clear; replace it when blocked or when a clearly shorter one appears. */
  private updateRoute(t: number, pos: P2) {
    const r = this.route;
    let blocked = !r;
    if (r && this.map.version !== this.routeVer) {
      blocked = !this.map.routeFree(r, this.seg, pos);
      this.routeVer = this.map.version;
    }
    if (!blocked && t - this.plannedAt < REPLAN_EVERY_S) return;
    this.plannedAt = t;
    this.plans++;
    const p = this.map.plan(pos, this.target);
    if (!p) {
      if (blocked) this.route = null;
      return;
    }
    if (!blocked && r) {
      const f = this.map.follow(r, this.seg, pos, 0);
      if (this.routeLength(p.pts) > f.remaining - REPLAN_GAIN_M) return;
    }
    this.route = p.pts;
    this.goal = p.goal;
    this.seg = 0;
    this.routeVer = this.map.version;
    this.notice = p.moved
      ? `Target is too close to an obstacle — flying to the nearest safe point, ${Math.hypot(
          p.goal[0] - this.target[0],
          p.goal[1] - this.target[1],
        ).toFixed(2)} m from it`
      : null;
  }

  step(t: number, s: ApPose, ranges: Record<string, number | null>): QuadCmd {
    const m = this.m;
    const pos: P2 = [s.n, s.e];
    const readings: Record<string, number | null> = {};
    for (const id of Object.keys(this.geom)) if (id in ranges) readings[id] = ranges[id];
    this.map.stamp = t;
    if (!s.onGround) this.map.update(s.n, s.e, s.yaw, readings, this.geom);
    if (this.phase === "TAKEOFF" && !this.started) this.started = t || 1e-9;

    const holdVel = (to: P2, k = 1.0, max = 0.5): [number, number] => {
      const dn = to[0] - s.n, de = to[1] - s.e;
      const d = Math.hypot(dn, de);
      const v = Math.min(max, k * d);
      return d > 1e-6 ? [(dn / d) * v, (de / d) * v] : [0, 0];
    };
    const altVel = () => clamp(1.5 * (m.altitude - s.u), -LAND_MS, CLIMB_MS);

    // Route and the direction the drone is about to move in.
    let dir: P2 | null = null;
    let speed = 0;
    let remaining = Math.hypot(this.goal[0] - s.n, this.goal[1] - s.e);
    let noRoute = false;
    const flying = this.phase === "TURN" || this.phase === "FLY" || this.phase === "HOLD";
    if (flying && this.mode === "route") {
      this.updateRoute(t, pos);
      if (!this.route) noRoute = true;
      else {
        const v = Math.hypot(s.vn, s.ve);
        const f = this.map.follow(this.route, this.seg, pos, clamp(LOOK_MIN_M + LOOK_GAIN_S * v, LOOK_MIN_M, LOOK_MAX_M));
        this.seg = f.seg;
        this.carrot = f.carrot;
        remaining = Math.hypot(this.goal[0] - s.n, this.goal[1] - s.e);
        const dn = f.carrot[0] - s.n, de = f.carrot[1] - s.e;
        const d = Math.hypot(dn, de);
        if (d > 1e-6) dir = [dn / d, de / d];
        // Overshooting the end of the route leaves f.remaining = 0: the straight distance still counts.
        const rem = Math.max(f.remaining, remaining);
        speed = Math.min(m.speed, Math.sqrt(2 * DECEL * rem), K_POS * rem + 0.02);
        if (f.cornerAngle > 0.05) {
          const vc = m.speed * Math.max(CORNER_MIN, Math.cos(f.cornerAngle / 2));
          speed = Math.min(speed, Math.sqrt(vc * vc + 2 * DECEL * f.cornerDist));
        }
      }
    }

    // Safety rule (same as main.py): cap speed so the drone can stop `safety` short of what is ahead.
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    const toward: [number, number] = dir ? [-dir[0] * sn + dir[1] * c, dir[0] * c + dir[1] * sn] : [0, 1];
    const ahead = clearanceAhead(readings, this.geom, toward, m.safety);
    const vCap = Math.max(0, ahead - m.safety) / m.brakeTime;
    this.dbg = { ahead, vCap, speed };
    const limit = m.safety + (this.holding ? SAFETY_RESUME_M : 0);
    let close = Object.entries(readings)
      .filter(([, d]) => d !== null && d < limit)
      .map(([id]) => id);
    if ((this.phase === "TURN" || this.phase === "FLY" || this.phase === "HOLD") && !close.length) {
      if (noRoute) close = ["no route to the target"];
      else if (this.phase !== "TURN" && this.mode === "route" && vCap < (this.holding ? RESUME_SPEED_MS : MIN_SPEED_MS)) {
        const blind = Object.entries(readings).filter(([id, d]) => {
          const g = this.geom[id];
          return d === null && g.dir[0] * toward[0] + g.dir[1] * toward[1] >= FORWARD_COS;
        });
        close = blind.length ? [`no data: ${blind.map(([id]) => id).join(", ")}`] : [`ahead ${ahead.toFixed(2)} m`];
      }
    }
    this.blockedBy = close;

    const cmd: QuadCmd = { vn: 0, ve: 0, vu: 0, yaw: this.yawCmd };
    switch (this.phase) {
      case "TAKEOFF": {
        [cmd.vn, cmd.ve] = holdVel([0, 0]);
        cmd.vu = altVel();
        if (s.u >= m.altitude * 0.95) {
          if (this.program) this.nextStep(t);
          else this.phase = "TURN";
        }
        else if (t - this.started > 30) this.startLand("take-off did not reach the altitude in time");
        break;
      }
      case "TURN":
      case "FLY":
      case "HOLD": {
        cmd.vu = altVel();
        if (close.length) {
          if (this.phase !== "TURN") this.phase = "HOLD";
          this.holding = true;
          this.heldSince ??= t;
          if (t - this.heldSince > m.holdTimeout) {
            this.startLand(`blocked by ${close.join(", ")} for too long`);
            break;
          }
          // Hold, or back away from an echo that is too close if the way out is clear.
          const out = escapeDir(readings, this.geom, s.yaw, limit);
          if (out) {
            const ob: [number, number] = [-out[0] * sn + out[1] * c, out[0] * c + out[1] * sn];
            if (clearanceAhead(readings, this.geom, ob, m.safety) > m.safety + ESCAPE_FREE_M) {
              cmd.vn = out[0] * ESCAPE_MS;
              cmd.ve = out[1] * ESCAPE_MS;
            }
          }
          break;
        }
        this.holding = false;
        this.heldSince = null;
        if (this.mode !== "route") {
          // Program step on the spot: hold the last waypoint, turn (yaw) or wait (hover).
          [cmd.vn, cmd.ve] = holdVel(this.target);
          cmd.yaw = this.yawCmd;
          if (this.mode === "yaw") {
            this.phase = "TURN";
            if (this.yawCmd === null || Math.abs(wrap(this.yawCmd - s.yaw)) < HEADING_TOLERANCE) this.nextStep(t);
          } else {
            this.phase = "FLY";
            if (t - this.stepStart >= this.hoverFor && Math.abs(m.altitude - s.u) < ALT_TOLERANCE_M) this.nextStep(t);
          }
          break;
        }
        if (this.phase === "TURN") {
          if (dir) this.yawCmd = Math.atan2(dir[1], dir[0]);
          cmd.yaw = this.yawCmd;
          if (this.yawCmd === null || Math.abs(wrap(this.yawCmd - s.yaw)) < HEADING_TOLERANCE) this.phase = "FLY";
          break;
        }
        this.phase = "FLY";
        if (remaining < this.best - PROGRESS_M || this.best === Infinity) {
          this.best = remaining;
          this.bestAt = t;
        } else if (t - this.bestAt > NO_PROGRESS_S) {
          this.startLand(`no progress toward the target for ${NO_PROGRESS_S} s`);
          break;
        }
        if (remaining < ARRIVE_TOLERANCE_M && Math.hypot(s.vn, s.ve) < SETTLE_MS) {
          if (!this.program) {
            this.startLand(null);
            break;
          }
          if (Math.abs(m.altitude - s.u) < ALT_TOLERANCE_M) {
            this.nextStep(t); // program: next waypoint / command
            break;
          }
        }
        if (!dir) break;
        const err = wrap(Math.atan2(dir[1], dir[0]) - s.yaw);
        let v = Math.min(speed, vCap);
        v *= 0.55 + 0.45 * Math.max(0, Math.cos(err)); // slow down while the nose catches up
        cmd.vn = dir[0] * v;
        cmd.ve = dir[1] * v;
        if (remaining > YAW_HOLD_M && v > 0.15) this.yawCmd = Math.atan2(dir[1], dir[0]);
        cmd.yaw = this.yawCmd;
        break;
      }
      case "LAND": {
        // Like ArduPilot LAND: brake, then hold the point where it stopped while descending.
        if (!this.landHold && Math.hypot(s.vn, s.ve) < 0.1) this.landHold = pos;
        if (this.landHold) [cmd.vn, cmd.ve] = holdVel(this.landHold, 1.0, 0.3);
        cmd.vu = s.u > 0.5 ? -LAND_MS : -TOUCHDOWN_MS;
        if (s.onGround) this.phase = "LANDED";
        break;
      }
      case "LANDED":
        break;
    }
    return cmd;
  }

  /** Flight-controller failsafe (battery, EKF): land where it is. Not part of main.py — ArduPilot does this. */
  failsafe(why: string) {
    if (this.phase === "LAND" || this.phase === "LANDED") return;
    this.startLand(why);
  }

  private startLand(why: string | null) {
    this.phase = "LAND";
    this.landHold = null;
    this.blockedBy = [];
    if (why) this.notice = why;
  }
}

export { bodyToNed };
