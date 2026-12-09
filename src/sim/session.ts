/**
 * One simulated flight, shared by the 3D viewport and Mission Control.
 *
 * Physics (QuadSim + wind, prop wash, CoG, battery) runs at 200 Hz, the optical-flow EKF at 50 Hz,
 * the mission logic (Autopilot, = mission/main.py) at 10 Hz on realistic range readings and on the
 * EKF's position estimate (not the truth), and the camera feeds a simulated Pi 5 + Hailo pipeline
 * (depth model, detector, obstacle memory) at 10 Hz. Every autopilot tick is recorded, so the whole
 * flight can be scrubbed and replayed. Which effects are on is set in the Realism panel (realism.ts).
 */
import { Autopilot, LOOP_HZ, type ApPhase, type ApStep } from "./flight/autopilot";
import type { DroneSpec, MissionSpec } from "../core/drone";
import type { P2, SensorGeom } from "./flight/nav";
import { G, QUAD, QuadSim, type QuadCmd, type QuadExt } from "./flight/quadsim";
import { liveStore, telemetryStore } from "../core/store";
import { Battery, BATT_CRIT_V_CELL, BATT_LOW_V_CELL, inducedVelocity, rotorPower } from "./physics/battery";
import { CameraModel, IDEAL_FX, type CamFx } from "./sensors/camera";
import { Aero, CogModel, type AeroOut } from "./physics/dynamics";
import { EdgePipeline, type DepthOut, type Detection, type EdgeJob, type EdgeStats } from "./perception/edge";
import { Environment, type LightSample } from "./physics/env";
import { FLOW_HZ, FlowEstimator, type ErrSource, type FlowState } from "./sensors/flow";
import { DepthMemory } from "./perception/memory";
import { fx, realismStore, setRealism, type RealismCfg } from "./realism";
import { Rng } from "./rng";
import { CAM_H, CAM_RANGE, CAM_W, captureDepth, isRange, sense, sensePose, type Echo, type Pose } from "./sensors/sensors";
import { clearanceAt, missionWorld, nearestSurface, raycast, type V3, type World } from "./world";

export type SimPhase = "IDLE" | ApPhase;

/** A program step for `session.playProgram`, with a label for the event log. */
export type ProgramStep = ApStep & { label?: string };

export interface Frame extends Pose {
  t: number;
  vn: number;
  ve: number;
  vu: number;
  phase: SimPhase;
  blockedBy: string[];
  notice: string | null;
  cmd: QuadCmd;
  ahead: number;
  vCap: number;
  speedCmd: number;
  echoes: Record<string, Echo>;
  carrot: P2 | null;
  route: number; // index into session.routes, -1 = none
  step: number; // program step being flown (index into session.program), -1 = plain mission
  clearance: number; // true distance to the nearest obstacle (simulator truth)
  // --- realism
  est: { n: number; e: number; u: number }; // where the drone believes it is (EKF)
  navErr: number; // |estimate − truth| horizontally, m
  flow: FlowState;
  battV: number;
  battI: number;
  soc: number;
  lagMs: number; // horizontal response time constant
  wind: V3;
  jet: number;
  aero: AeroOut;
  cogDeg: number; // residual tilt from the CoG offset, deg
  light: LightSample;
  cam: CamFx;
  det: Detection[];
  depth: DepthOut | null;
  edge: EdgeStats | null;
}

export interface SimEvent {
  t: number;
  kind: "phase" | "hold" | "route" | "notice" | "done" | "fx" | "warn";
  text: string;
}

const PHYS_DT = 0.005;
const MOTOR_KV = 2400;
const DOB_TAU = 0.6;

/** Depth-camera points, merged into 10 cm voxels with the time each was first seen. */
export class VoxelCloud {
  readonly res = 0.1;
  readonly max = 400_000;
  pos = new Float32Array(this.max * 3); // three.js order: x = east, y = up, z = −north
  time = new Float32Array(this.max);
  count = 0;
  version = 0;
  private keys = new Set<number>();

  clear() {
    this.keys.clear();
    this.count = 0;
    this.version++;
  }

  add(pts: V3[], t: number) {
    let added = 0;
    for (const p of pts) {
      if (this.count >= this.max) break;
      const i = Math.round(p[0] / this.res);
      const j = Math.round(p[1] / this.res);
      const k = Math.round(p[2] / this.res);
      if (k < -60 || k > 900) continue;
      const key = ((i + 4096) * 8192 + (j + 4096)) * 1024 + (k + 64);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const c = this.count++;
      this.pos[c * 3] = j * this.res;
      this.pos[c * 3 + 1] = k * this.res;
      this.pos[c * 3 + 2] = -i * this.res;
      this.time[c] = t;
      added++;
    }
    if (added) this.version++;
  }
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const ZERO_AERO: AeroOut = { dist: [0, 0, 0], ground: 0, turb: 0, wallPull: 0, vrs: 0, drag: 0 };
const IDLE_FLOW: FlowState = { quality: 255, fused: true, lidar: null, hTrue: 0, hUsed: 0, scale: 1, texture: 1, lux: 0, lostFor: 0, failsafe: false, why: "" };
const DIR8 = ["front", "front-right", "right", "back-right", "back", "back-left", "left", "front-left"];
const dirWord = (rightFwdAngle: number) => DIR8[((Math.round(rightFwdAngle / (Math.PI / 4)) % 8) + 8) % 8];

export class FlightSession {
  spec: DroneSpec | null = null;
  mission: MissionSpec | null = null;
  worldInfo: World = { solids: [], openings: [] };
  get world() {
    return this.worldInfo.solids;
  }
  quad = new QuadSim();
  ap: Autopilot | null = null;
  phase: SimPhase = "IDLE";
  t = 0;
  paused = false;
  speed = 1;
  frames: Frame[] = [];
  routes: P2[][] = [];
  events: SimEvent[] = [];
  voxels = new VoxelCloud();
  memory = new DepthMemory();
  closest = Infinity;
  /** Replay time, or null to show the live flight. */
  viewT: number | null = null;
  version = 0;
  /** Settings the current flight was started with. */
  cfg: RealismCfg = realismStore.get();
  /** Landing analysis of the last flight. */
  report: LandingReport | null = null;
  /** Steps of the block program being flown (playProgram), null for the plain mission (play). */
  program: ProgramStep[] | null = null;
  /** Program step being flown now (-1 = none / plain mission). */
  get stepIndex() {
    return this.ap?.stepIndex ?? -1;
  }

  // Realism models (rebuilt on every Fly).
  env: Environment | null = null;
  battery: Battery | null = null;
  flow: FlowEstimator | null = null;
  cam: CameraModel | null = null;
  edge: EdgePipeline | null = null;
  private aero: Aero | null = null;
  cog: CogModel | null = null;
  private rng = new Rng(1);
  private aeroOut: AeroOut = ZERO_AERO;
  private wind: V3 = [0, 0, 0];
  private jet = 0;
  private light: LightSample = { lux: 0, shadow: false, cloud: 0, flicker: 0 };
  private below = 0;
  private wall: { d: number; dir: [number, number] } = { d: Infinity, dir: [0, 0] };
  private lastDet: Detection[] = [];
  private lastDepth: DepthOut | null = null;
  private lagMs = QUAD.tauAtt * 1000;
  private nextFlow = 0;
  private nextMem = 0;
  private nextThermal = 0;
  private lastPlans = 0;
  private liftT: number | null = null;
  private capPose: Pose | null = null;
  private mass = 0.77;
  private vh = 9;
  private lowSince: number | null = null;
  private critSince: number | null = null;
  private once = new Map<string, number>(); // event key → last time logged
  private memVer = -1;

  private subs = new Set<() => void>();
  private raf = 0;
  private last = 0;
  private nextTick = 0;
  private cmd: QuadCmd = { vn: 0, ve: 0, vu: 0, yaw: null };
  private lastRoute: P2[] | null = null;
  private lastNotice: string | null = null;
  private lastPhase: SimPhase = "IDLE";
  private lastStep = -1;
  private holding = false;
  private echoes: Record<string, Echo> = {};

  subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => void this.subs.delete(f);
  };
  getVersion = () => this.version;
  private notify() {
    this.version++;
    this.subs.forEach((f) => f());
  }

  setScene(spec: DroneSpec | null, mission: MissionSpec | null) {
    this.spec = spec;
    this.mission = mission;
    this.worldInfo = missionWorld(mission);
    if (!this.flying) this.emitTelemetry();
    this.notify();
  }

  get flying() {
    return this.phase !== "IDLE" && this.phase !== "LANDED";
  }

  get duration() {
    return this.frames.length ? this.frames[this.frames.length - 1].t : 0;
  }

  /** Horizontal range sensors as mission/nav.py sees them (hangar_hal.sensor_geometry). */
  geom(): Record<string, SensorGeom> {
    const out: Record<string, SensorGeom> = {};
    for (const s of this.spec?.sensors ?? []) {
      if (!isRange(s)) continue;
      const n = Math.hypot(s.dir[0], s.dir[1]);
      if (n < 1e-6) continue;
      out[s.id] = {
        dir: [s.dir[0] / n, s.dir[1] / n],
        pos: [s.pos[0] / 1000, s.pos[1] / 1000],
        fov: (s.fov * Math.PI) / 180,
        range: s.range,
      };
    }
    return out;
  }

  private on(id: Parameters<typeof fx>[1]) {
    return fx(this.cfg, id);
  }

  /** Fly the mission from mission.yaml: take off, fly to target_m, land (= mission/main.py). */
  play() {
    this.start(null);
  }

  /**
   * Fly a block program (Program Builder, = mission/program.py): step 0 must be the take-off, then
   * go-to / turn / hover / land steps in order; lands after the last step. Obstacle handling and
   * the safety rules are the same as for play().
   */
  playProgram(steps: ProgramStep[]) {
    if (!steps.length || steps[0].kind !== "takeoff") return;
    this.start(steps);
  }

  private start(program: ProgramStep[] | null) {
    const m = this.mission;
    const spec = this.spec;
    if (!spec || !m) return;
    this.reset(false);
    this.program = program;
    this.cfg = structuredClone(realismStore.get());
    const c = this.cfg;
    const P = c.p;
    this.rng = new Rng(c.seed * 1000 + 17);
    this.mass = spec.mass > 0 ? spec.mass / 1000 : 0.77;
    this.vh = inducedVelocity(this.mass, spec.propIn || 5);
    const W = this.worldInfo;
    this.env = new Environment(W.solids, W.openings, m.floor ?? [], P, c.seed, this.on("windowWind"), this.on("light"));
    this.battery = new Battery(spec.battery.cells || 4, spec.battery.capacity || 5000, P.batteryPct / 100, P.batteryAge);
    this.aero = new Aero(new Rng(c.seed * 31 + 5));
    const cogMm: [number, number] = P.cogFromYaml && spec.cog ? spec.cog : [P.cogX, P.cogY];
    this.cog = new CogModel(cogMm, P.cogComp, c.learnedTrim, this.on("cog"));
    const flowSensor = spec.sensors.find((s) => s.kind === "flow");
    this.flow = new FlowEstimator(new Rng(c.seed * 97 + 3), flowSensor, {
      drift: this.on("flowDrift"),
      height: this.on("flowHeight"),
      altMiss: this.on("altMiss"),
      light: this.on("light"),
    });
    this.flow.reset(this.pose());
    this.cam = new CameraModel(new Rng(c.seed * 13 + 1), { jello: this.on("jello"), focus: this.on("focus"), light: this.on("light") }, P.vibration);
    const solar = !this.on("light") ? 0 : P.light === "day" ? 10 : P.light === "overcast" ? 3 : 0;
    this.edge = new EdgePipeline(new Rng(c.seed * 53 + 7), !this.on("edge"), P.ambientC, solar, W);
    this.memory.clear();

    this.ap = new Autopilot(
      { altitude: m.altitude, target: m.target, speed: m.speed, safety: m.safety, holdTimeout: m.holdTimeout, brakeTime: m.brakeTime },
      this.geom(),
      program,
    );
    this.quad.armed = true;
    this.phase = "TAKEOFF";
    this.lastPhase = "TAKEOFF";
    this.lastStep = 0;
    if (program && program[0].kind === "takeoff")
      this.log("phase", `TAKEOFF to ${program[0].alt} m · program of ${program.length} steps`);
    else this.log("phase", `TAKEOFF to ${m.altitude} m · target ${m.target[0].toFixed(2)}, ${m.target[1].toFixed(2)} m`);
    const b = this.battery;
    const active = c.master ? Object.values(c.on).filter(Boolean).length : 0;
    this.log(
      "fx",
      `Realism: ${active}/15 effects · battery ${b.voltage.toFixed(1)} V (${P.batteryPct.toFixed(0)} %) · wind ${this.on("windowWind") ? `${P.windMs.toFixed(1)} m/s from ${P.windDirDeg.toFixed(0)}°` : "off"} · light ${this.on("light") ? P.light : "off"}`,
    );
    this.last = performance.now();
    this.loop();
  }

  reset(notify = true) {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.quad.reset();
    this.ap = null;
    this.phase = "IDLE";
    this.t = 0;
    this.nextTick = 0;
    this.nextFlow = 0;
    this.nextMem = 0;
    this.nextThermal = 0;
    this.cmd = { vn: 0, ve: 0, vu: 0, yaw: null };
    this.frames = [];
    this.routes = [];
    this.events = [];
    this.voxels.clear();
    this.memory.clear();
    this.memVer = -1;
    this.closest = Infinity;
    this.viewT = null;
    this.paused = false;
    this.lastRoute = null;
    this.lastNotice = null;
    this.holding = false;
    this.echoes = {};
    this.env = this.battery = this.flow = this.cam = this.edge = this.aero = this.cog = null;
    this.aeroOut = ZERO_AERO;
    this.wind = [0, 0, 0];
    this.jet = 0;
    this.lastDet = [];
    this.lastDepth = null;
    this.lagMs = QUAD.tauAtt * 1000;
    this.lastPlans = 0;
    this.liftT = null;
    this.capPose = null;
    this.lowSince = this.critSince = null;
    this.once.clear();
    this.report = null;
    this.program = null;
    if (notify) {
      this.emitTelemetry();
      this.notify();
    }
  }

  togglePause() {
    if (!this.flying) return;
    this.paused = !this.paused;
    this.last = performance.now();
    this.notify();
  }

  setSpeed(x: number) {
    this.speed = x;
    this.notify();
  }

  /** Show the flight at time t (replay); null returns to live. */
  seek(t: number | null) {
    this.viewT = t === null ? null : Math.max(0, Math.min(this.duration, t));
    this.emitTelemetry();
    this.notify();
  }

  private log(kind: SimEvent["kind"], text: string) {
    this.events.push({ t: this.t, kind, text });
  }

  /** Log at most once per `every` seconds for this key. */
  private logOnce(key: string, every: number, kind: SimEvent["kind"], text: string) {
    const last = this.once.get(key);
    if (last !== undefined && this.t - last < every) return;
    this.once.set(key, this.t);
    this.log(kind, text);
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000) * this.speed;
    this.last = now;
    if (this.paused || !this.flying) return;
    this.advance(dt);
    if (!this.flying) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  };

  /** Run the simulation for `dt` seconds of flight time (also used by headless tests). */
  advance(dt: number) {
    let left = dt;
    while (left > 1e-9 && this.flying) {
      const h = Math.min(PHYS_DT, left);
      this.physicsStep(h);
      left -= h;
    }
  }

  private physicsStep(h: number) {
    const q = this.quad;
    if (this.t >= this.nextTick - 1e-9) this.control();
    if (!this.flying) return;
    if (this.t >= this.nextFlow - 1e-9) {
      this.nextFlow += 1 / FLOW_HZ;
      this.flowStep(1 / FLOW_HZ);
    }
    const edge = this.edge;
    if (edge && this.t >= edge.nextCap - 1e-9) {
      edge.nextCap += edge.capPeriod;
      this.capture();
    }
    if (edge) for (const job of edge.take(this.t)) this.useJob(job);
    if (this.t >= this.nextMem - 1e-9) {
      this.nextMem += 0.5;
      this.memoryStep(0.5);
    }
    if (edge && this.t >= this.nextThermal - 1e-9) {
      this.nextThermal += 0.25;
      edge.thermal(this.t, 0.25);
      if (edge.stats.throttled) this.logOnce("throttle", 10, "warn", `Pi 5 at ${edge.stats.tempC.toFixed(0)} °C — throttling to ${edge.stats.freqGHz.toFixed(1)} GHz, the pipeline slows down`);
    }

    // --- forces
    const env = this.env;
    const airborne = !q.onGround;
    if (env) {
      env.step(h);
      const w = env.wind(q.n, q.e, Math.max(0.05, q.u));
      this.wind = w.w;
      this.jet = w.jet;
    }
    const spec = this.spec!;
    if (this.aero) {
      this.aeroOut = this.aero.step(
        h,
        {
          vel: [q.vn, q.ve, q.vu],
          wind: this.wind,
          zRotor: Math.max(0.03, this.below + 0.05),
          wall: this.wall,
          armRadius: spec.wheelbase / 2000 + ((spec.propIn || 5) * 0.0254) / 2,
          vh: this.vh,
          propD: (spec.propIn || 5) * 0.0254,
          airborne,
        },
        this.on("windowWind"),
        this.on("propWash"),
      );
    }
    let rawAcc: [number, number] = [0, 0];
    let tiltOff: [number, number] = [0, 0];
    if (this.cog) {
      this.cog.step(h, airborne, this.t, this.liftT === null ? 0 : this.t - this.liftT);
      if (airborne) {
        rawAcc = this.cog.accel(q.yaw, h);
        tiltOff = this.cog.residual;
      }
    }
    // --- battery and motor response
    const bat = this.battery;
    let tauAtt = QUAD.tauAtt;
    let tauZ = 0.08;
    let accZUp = 99;
    let throttle = 0.25;
    if (bat) {
      const a = q.acc;
      const thrust = airborne
        ? (this.mass * Math.hypot(a[0], a[1], G + a[2])) / (1 + this.aeroOut.ground)
        : this.phase === "TAKEOFF"
          ? this.mass * G * 0.85
          : 0;
      const pw = rotorPower(thrust, spec.propIn || 5) + (this.edge ? this.edge.stats.powerW / 0.9 : 5);
      bat.step(pw / Math.max(9, bat.voltage) + 0.35, h);
      throttle = thrust / Math.max(1, bat.maxThrust());
      if (this.on("voltage")) {
        const extra = (bat.motorTau() - 0.028) * 1.4;
        tauAtt = QUAD.tauAtt + extra;
        tauZ = 0.08 + extra;
        accZUp = Math.max(0.2, ((bat.maxThrust() / this.mass - G) * 0.85) / 1.0);
      }
    }
    this.lagMs = tauAtt * 1000;
    this.throttle = throttle;
    const v: V3 = [q.vn, q.ve, q.vu];
    const ext: QuadExt = {
      velErr: this.flow ? this.flow.velErr(v) : [0, 0, 0],
      dist: this.aeroOut.dist,
      rawAcc,
      tiltOff,
      tauAtt,
      tauZ,
      accZUp,
      dobTau: DOB_TAU,
    };
    const wasGround = q.onGround;
    q.step(this.cmd, h, ext);
    if (wasGround && !q.onGround && this.liftT === null) {
      this.liftT = this.t;
      // Tipping over the heavy side's skid at lift-off.
      if (this.cog?.on) {
        const [p, r] = this.cog.tilt0;
        const k = 0.05 / (10 * CogModel.RAD_PER_MM);
        const c = Math.cos(q.yaw), s = Math.sin(q.yaw);
        q.vn += k * (p * c - r * s);
        q.ve += k * (p * s + r * c);
      }
    }
    this.t += h;
    if (this.phase === "TAKEOFF" && airborne) {
      const d = Math.hypot(q.n, q.e);
      if (this.cog && d > this.cog.maxDrift) this.cog.maxDrift = d;
    }
    const c = clearanceAt(this.world, q.n, q.e, q.u);
    if (q.u > 0.2 && c < this.closest) this.closest = c;
  }
  private throttle = 0.25;

  private flowStep(dt: number) {
    const q = this.quad;
    const p = this.pose();
    this.below = Math.min(30, raycast(this.world, [q.n, q.e, q.u + 0.001], [0, 0, -1], 30));
    this.wall = this.on("propWash") ? nearestSurface(this.world, q.n, q.e, q.u) : { d: Infinity, dir: [0, 0] };
    if (this.flow && this.env) this.flow.update(dt, this.t, sensePose(p), [q.vn, q.ve, q.vu], q.acc, q.onGround, this.world, this.env);
  }

  /** Where the flight controller believes it is. */
  private estimate() {
    const q = this.quad;
    if (!this.flow) return { n: q.n, e: q.e, u: q.u, vn: q.vn, ve: q.ve };
    const [dn, de] = this.flow.posErr();
    return { n: q.n + dn, e: q.e + de, u: this.flow.u, vn: this.flow.vn, ve: this.flow.ve };
  }

  pose(): Pose {
    const [pitch, roll] = this.quad.attitude;
    return { n: this.quad.n, e: this.quad.e, u: this.quad.u, yaw: this.quad.yaw, pitch, roll };
  }

  // ---------------------------------------------------------------- camera → Pi 5 + Hailo

  private capture() {
    const q = this.quad;
    const cam = this.spec?.sensors.find((s) => s.kind === "camera");
    const p = this.pose();
    const camM = this.cam!;
    const cap = captureDepth(cam, sensePose(p), this.world, this.t, this.on("jello") ? camM.jitter : null);
    // Frame conditions for the camera model: the autofocus window is the middle, slightly above centre.
    const win: number[] = [];
    let finite = 0;
    for (let j = CAM_H / 2 - 5; j < CAM_H / 2 + 1; j++)
      for (let i = CAM_W / 2 - 6; i < CAM_W / 2 + 6; i++) {
        const d = cap.depth[j * CAM_W + i];
        win.push(d < CAM_RANGE ? d : 30);
      }
    win.sort((a, b) => a - b);
    for (let k = 0; k < cap.depth.length; k++) if (cap.depth[k] < CAM_RANGE) finite++;
    const depthMid = Math.max(0.25, win[win.length >> 1]);
    const prev = this.capPose ?? p;
    const dtc = this.edge!.capPeriod;
    const rate = Math.hypot(p.pitch - prev.pitch, p.roll - prev.roll, wrap(p.yaw - prev.yaw)) / dtc;
    this.capPose = p;
    const motorRpm = MOTOR_KV * (this.battery?.voltage ?? 15) * (0.25 + 0.6 * this.throttle) * (q.onGround && this.phase !== "TAKEOFF" ? 0 : 1);
    const camLight = this.env ? this.env.light(cap.origin[0], cap.origin[1], cap.origin[2], this.t) : this.light;
    camM.update(dtc, camLight.lux, depthMid, q.onGround ? 0 : this.throttle, motorRpm, rate, Math.hypot(q.vn, q.ve) / Math.max(0.3, depthMid), camLight.flicker);
    const est = this.estimate();
    const estOff: V3 = [est.n - q.n, est.e - q.e, est.u - q.u];
    if (!this.edge!.submit(this.t, cap, estOff, camM.fx.quality, finite)) {
      this.logOnce("drop", 4, "warn", `Hailo busy — camera frame dropped (${this.edge!.stats.drops} so far)`);
    }
  }

  private useJob(job: EdgeJob) {
    const edge = this.edge!;
    const d = edge.modelDepth(job);
    this.lastDepth = d;
    const airborne = !this.quad.onGround;
    const est = this.estimate();
    if (airborne) {
      const { pts, ds, origin } = edge.points(job, d);
      this.voxels.add(pts, job.cap.t);
      if (this.on("depthMemory")) this.memory.integrate(pts, ds, origin, est.u, this.t, job.q);
    }
    const semantic = this.on("semantic");
    const dets = edge.detect(job, semantic);
    this.lastDet = dets;
    edge.setMemSize(this.memory.cells.size);
    if (!semantic || !airborne) return;
    for (const det of dets) {
      if (det.opening === undefined || det.conf < 0.5) continue;
      const op = this.worldInfo.openings[det.opening];
      if (op.z0 > est.u + 0.35 || op.z1 < est.u - 0.35) continue;
      const off = job.estOff;
      const a: [number, number] = [op.c[0] - (op.axis[0] * op.width) / 2 + off[0], op.c[1] - (op.axis[1] * op.width) / 2 + off[1]];
      const b: [number, number] = [op.c[0] + (op.axis[0] * op.width) / 2 + off[0], op.c[1] + (op.axis[1] * op.width) / 2 + off[1]];
      if (det.cls === "window" || (det.cls === "door" && !det.open) || det.cls === "wall") {
        this.memory.markSegment(a, b, Math.min(det.dist, 1), this.t);
        const what = det.cls === "window" ? (op.open ? "open window" : "glass window") : det.cls === "door" ? "closed door" : "glass (seen as wall)";
        this.logOnce(`op${det.opening}`, 30, "fx", `Detected ${what} ${det.dist.toFixed(1)} m ahead (${(det.conf * 100).toFixed(0)} %) — marked as obstacle`);
      } else if (det.cls === "door" && det.open) {
        this.memory.clearSegment(a, b);
        this.logOnce(`op${det.opening}`, 30, "fx", `Detected open door ${det.dist.toFixed(1)} m ahead (${(det.conf * 100).toFixed(0)} %) — passable`);
      }
    }
  }

  private memoryStep(dt: number) {
    if (!this.ap) return;
    this.memory.decay(dt);
    if (this.memory.version !== this.memVer) {
      this.memVer = this.memory.version;
      this.ap.map.setExternal(this.memory.occupied);
    }
  }

  // ---------------------------------------------------------------- mission loop (10 Hz)

  private control() {
    this.nextTick += 1 / LOOP_HZ;
    const ap = this.ap!;
    const q = this.quad;
    const p = this.pose();
    const c = this.cfg;
    if (this.env) this.light = this.env.light(q.n, q.e, q.u, this.t);
    this.echoes = sense(this.spec!.sensors, sensePose(p), this.world, {
      rng: this.rng,
      tof: this.on("tofNoise"),
      us: this.on("usAtten"),
      lux: this.on("light") || this.on("tofNoise") ? this.light.lux : 300,
      throttle: q.onGround ? 0 : this.throttle,
      wash: this.on("propWash"),
      ambientC: c.p.ambientC,
      ghostRate: this.on("usAtten") ? c.p.ghostRate : 0,
    });
    const ranges: Record<string, number | null> = {};
    let sonarS = 0;
    for (const [id, e] of Object.entries(this.echoes)) {
      ranges[id] = e.d === null ? Infinity : e.d;
      const s = this.spec!.sensors.find((x) => x.id === id);
      if (s?.kind === "ultrasonic") sonarS += (2 * (e.d ?? s.range)) / 343 + 0.0006;
      if (!q.onGround) {
        if (e.note === "ghost") this.logOnce(`ghost${id}`, 6, "fx", `${id}: ghost echo ${e.d?.toFixed(2)} m (nothing there)`);
        else if (e.note === "glass" && s?.kind === "tof") this.logOnce(`glass${id}`, 8, "fx", `${id}: 940 nm goes through the glass — the ToF does not see the window`);
        else if (e.note === "oblique") this.logOnce(`obl${id}`, 8, "fx", `${id}: wall at a glancing angle reflects the ping away — no echo`);
        else if (e.note === "sun" && e.d === null) this.logOnce(`sun${id}`, 12, "fx", `${id}: sunlight blinds the ToF — out of range`);
      }
    }
    const est = this.estimate();
    this.cmd = ap.step(this.t, { n: est.n, e: est.e, u: est.u, vn: est.vn, ve: est.ve, yaw: q.yaw, onGround: q.onGround }, ranges);
    this.edge?.missionTick(this.t, ap.plans !== this.lastPlans, sonarS);
    this.lastPlans = ap.plans;
    this.failsafes();

    // Events.
    if (ap.route !== this.lastRoute) {
      if (ap.route) {
        this.routes.push(ap.route.slice());
        let len = 0;
        for (let i = 0; i < ap.route.length - 1; i++) len += Math.hypot(ap.route[i + 1][0] - ap.route[i][0], ap.route[i + 1][1] - ap.route[i][1]);
        this.log("route", `${this.routes.length === 1 ? "Route" : "New route"}: ${ap.route.length - 1} legs, ${len.toFixed(1)} m`);
      }
      this.lastRoute = ap.route;
    }
    const ph: SimPhase = ap.phase;
    if (ph === "HOLD" && !this.holding) this.log("hold", `HOLD – ${ap.blockedBy.join(", ")}`);
    this.holding = ph === "HOLD";
    if (ph !== this.lastPhase && ph !== "HOLD" && !(this.lastPhase === "HOLD" && ph === "FLY")) {
      if (this.lastPhase === "TAKEOFF") this.takeoffReport();
      this.log("phase", ph);
    }
    this.lastPhase = ph;
    if (this.program && ap.stepIndex !== this.lastStep && ph !== "LAND" && ph !== "LANDED") {
      const st = this.program[ap.stepIndex];
      this.log("phase", `Step ${ap.stepIndex + 1}/${this.program.length}: ${st?.label ?? st?.kind}`);
    }
    this.lastStep = ap.stepIndex;
    if (ap.notice && ap.notice !== this.lastNotice) this.log("notice", ap.notice);
    this.lastNotice = ap.notice;
    this.realismEvents();

    this.phase = ph;
    const f = this.liveFrame(true);
    this.frames.push(f);
    if (ph === "LANDED") this.landed();
    this.emitTelemetry();
    this.notify();
  }

  private failsafes() {
    const ap = this.ap!;
    const b = this.battery;
    if (b && this.on("voltage") && !this.quad.onGround) {
      const cv = b.cellV;
      this.critSince = cv < BATT_CRIT_V_CELL ? (this.critSince ?? this.t) : null;
      this.lowSince = cv < BATT_LOW_V_CELL ? (this.lowSince ?? this.t) : null;
      if (this.critSince !== null && this.t - this.critSince > 1) {
        ap.failsafe(`battery critical ${b.voltage.toFixed(1)} V — failsafe LAND`);
        this.logOnce("bcrit", 999, "warn", `Battery critical (${cv.toFixed(2)} V/cell under load) → LAND`);
      } else if (this.lowSince !== null && this.t - this.lowSince > 10) {
        ap.failsafe(`battery low ${b.voltage.toFixed(1)} V — failsafe LAND`);
        this.logOnce("blow", 999, "warn", `Battery low for 10 s (${cv.toFixed(2)} V/cell) → LAND`);
      } else if (this.lowSince !== null) this.logOnce("bsag", 20, "warn", `Battery sags to ${b.voltage.toFixed(1)} V (${cv.toFixed(2)} V/cell) under load`);
    }
    const fl = this.flow;
    if (fl && fl.st.failsafe && (this.on("flowDrift") || this.on("flowHeight") || this.on("light"))) {
      ap.failsafe("EKF failsafe: optical flow lost for 5 s");
      this.logOnce("ekf", 999, "warn", `EKF failsafe — no usable optical flow for 5 s (${fl.st.why || "low quality"}) → LAND`);
    }
  }

  private realismEvents() {
    const q = this.quad;
    if (q.onGround || q.u < 0.3) return; // take-off and touchdown: low flow quality etc. is expected
    const fl = this.flow;
    const flowFx = this.on("flowDrift") || this.on("flowHeight") || this.on("light");
    if (fl && flowFx && fl.st.quality < 60 && fl.st.why) this.logOnce("flowq", 6, "fx", `Flow quality ${fl.st.quality}/255 (${fl.st.why})${fl.st.fused ? "" : " — EKF dead-reckoning on the IMU"}`);
    if (this.jet > 0.8) this.logOnce("jet", 8, "fx", `Draught from an open window/door: ${this.jet.toFixed(1)} m/s at the drone`);
    if (this.aeroOut.wallPull > 0.25) this.logOnce("wall", 8, "fx", `Prop wash against a wall ${(this.wall.d * 100).toFixed(0)} cm away pulls the drone in (${this.aeroOut.wallPull.toFixed(2)} m/s²)`);
    if (this.aeroOut.vrs > 0.3) this.logOnce("vrs", 8, "warn", `Descending into its own wake (vortex ring ${(this.aeroOut.vrs * 100).toFixed(0)} %)`);
    if (this.on("voltage") && this.lagMs > QUAD.tauAtt * 1000 * 1.25) this.logOnce("lag", 15, "fx", `${this.battery!.voltage.toFixed(1)} V → motors respond slower: lag ${this.lagMs.toFixed(0)} ms (${(QUAD.tauAtt * 1000).toFixed(0)} ms at full charge)`);
    const cm = this.cam?.fx;
    if (cm && Math.abs(cm.ev) > 1.5)
      this.logOnce("ev", 5, "fx", `Exposure ${cm.ev > 0 ? "+" : ""}${cm.ev.toFixed(1)} EV — the scene got ${cm.ev > 0 ? "brighter (out of a shadow / cloud)" : "darker (shadow / cloud)"}, auto-exposure catching up`);
    if (cm && this.on("focus") && cm.defocusPx > 2.5) this.logOnce("af", 6, "fx", `Autofocus hunting: ${cm.defocusPx.toFixed(1)} px blur (focus ${(1 / Math.max(0.05, cm.focusD)).toFixed(2)} m, scene ${(1 / Math.max(0.05, cm.wantD)).toFixed(2)} m)`);
    if (this.flow && this.on("altMiss") && Math.abs(this.flow.st.scale - 1) > 0.15) this.logOnce("scale", 6, "fx", `Flow scale ${this.flow.st.scale.toFixed(2)}: lidar ${this.flow.st.lidar === null ? "out of range — baro height" : "sees a different height than the flow"}`);
  }

  private takeoffReport() {
    const cog = this.cog;
    if (!cog || !cog.on) return;
    const t0 = cog.tilt0;
    const deg = (Math.hypot(t0[0], t0[1]) * 180) / Math.PI;
    const where = dirWord(Math.atan2(t0[1], t0[0]));
    const mode = cog.mode === "off" ? "no correction" : cog.mode === "trim" ? "learned trim + I-term" : "I-term";
    const settle = cog.settleT !== null && this.liftT !== null ? `, trimmed in ${(cog.settleT - this.liftT).toFixed(2)} s` : "";
    this.log("fx", `Take-off drift ${cog.maxDrift.toFixed(2)} m toward ${where} — CoG offset tilts ${deg.toFixed(1)}° (${mode}${settle})`);
  }

  private landed() {
    const q = this.quad;
    const tg = this.ap!.target;
    const miss = Math.hypot(q.n - tg[0], q.e - tg[1]);
    const est = this.estimate();
    const believed = Math.hypot(est.n - tg[0], est.e - tg[1]);
    const budget = this.flow ? this.flow.budget() : null;
    const navErr = Math.hypot(est.n - q.n, est.e - q.e);
    this.report = {
      miss,
      believed,
      navErr,
      budget,
      baroErr: this.flow ? this.flow.u - q.u : 0,
      altitude: this.mission?.altitude ?? 0,
      battUsed: this.battery?.usedMah ?? 0,
      minV: this.battery?.minVoltage ?? 0,
    };
    const parts = budget
      ? (Object.entries(budget) as [ErrSource, number][])
          .filter(([, v]) => v > 0.005)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${ERR_NAME[k]} ${v.toFixed(2)}`)
          .join(" · ")
      : "";
    this.log("done", `Landed ${miss.toFixed(2)} m from the target (the drone believes ${believed.toFixed(2)} m) · closest approach ${this.closest.toFixed(2)} m · ${this.t.toFixed(1)} s`);
    if (navErr > 0.01) this.log("fx", `Position error ${navErr.toFixed(2)} m${parts ? ` — ${parts}` : ""}`);
    if (this.battery) this.log("fx", `Battery: ${this.battery.usedMah.toFixed(0)} mAh used, lowest ${this.battery.minVoltage.toFixed(2)} V`);
    const cog = this.cog;
    if (cog && cog.on && cog.mode !== "off") {
      const I: [number, number] = [cog.I[0], cog.I[1]];
      setRealism((c) => ({ ...c, learnedTrim: I }));
    }
  }

  /** Frame (interpolated pose) at time t. */
  frameAt(t: number): Frame | null {
    const f = this.frames;
    if (!f.length) return null;
    if (t <= f[0].t) return f[0];
    if (t >= f[f.length - 1].t) return f[f.length - 1];
    let lo = 0;
    let hi = f.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (f[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const a = f[lo];
    const b = f[hi];
    const k = (t - a.t) / (b.t - a.t || 1);
    return {
      ...a,
      t,
      n: lerp(a.n, b.n, k),
      e: lerp(a.e, b.e, k),
      u: lerp(a.u, b.u, k),
      yaw: a.yaw + wrap(b.yaw - a.yaw) * k,
      pitch: lerp(a.pitch, b.pitch, k),
      roll: lerp(a.roll, b.roll, k),
      vn: lerp(a.vn, b.vn, k),
      ve: lerp(a.ve, b.ve, k),
      vu: lerp(a.vu, b.vu, k),
      est: { n: lerp(a.est.n, b.est.n, k), e: lerp(a.est.e, b.est.e, k), u: lerp(a.est.u, b.est.u, k) },
    };
  }

  private liveFrame(record: boolean): Frame {
    const q = this.quad;
    const last = this.frames[this.frames.length - 1];
    const est = this.estimate();
    const ap = this.ap;
    const fl = this.flow;
    return {
      ...this.pose(),
      t: this.t,
      vn: q.vn,
      ve: q.ve,
      vu: q.vu,
      phase: this.phase,
      blockedBy: record ? (ap?.blockedBy.slice() ?? []) : (last?.blockedBy ?? []),
      notice: record ? (ap?.notice ?? null) : (last?.notice ?? null),
      cmd: { ...this.cmd },
      ahead: record ? (ap?.dbg.ahead ?? Infinity) : (last?.ahead ?? Infinity),
      vCap: record ? (ap?.dbg.vCap ?? Infinity) : (last?.vCap ?? Infinity),
      speedCmd: Math.hypot(this.cmd.vn, this.cmd.ve),
      echoes: this.flying || record ? this.echoes : this.idleEchoes(),
      carrot: record ? (ap?.carrot ?? null) : (last?.carrot ?? null),
      route: record ? (ap?.route ? this.routes.length - 1 : -1) : (last?.route ?? -1),
      step: ap ? ap.stepIndex : -1,
      clearance: clearanceAt(this.world, q.n, q.e, q.u),
      est: { n: est.n, e: est.e, u: est.u },
      navErr: Math.hypot(est.n - q.n, est.e - q.e),
      flow: fl ? fl.st : IDLE_FLOW,
      battV: this.battery?.voltage ?? 0,
      battI: this.battery?.current ?? 0,
      soc: this.battery?.soc ?? 0,
      lagMs: this.lagMs,
      wind: this.wind,
      jet: this.jet,
      aero: this.aeroOut,
      cogDeg: this.cog ? (Math.hypot(...this.cog.residual) * 180) / Math.PI : 0,
      light: this.light,
      cam: this.cam ? this.cam.fx : IDEAL_FX,
      det: this.lastDet,
      depth: this.lastDepth,
      edge: this.edge ? { ...this.edge.stats, cpu: [...this.edge.stats.cpu] as EdgeStats["cpu"] } : null,
    };
  }

  /** What every view shows now: the replayed frame, or the live state between autopilot ticks. */
  view(): Frame {
    if (this.viewT !== null) {
      const f = this.frameAt(this.viewT);
      if (f) return f;
    }
    if (!this.flying && this.frames.length) {
      // After landing keep showing the last recorded state (sensors, detections, …) at the live pose.
      return { ...this.frames[this.frames.length - 1], ...this.pose(), t: this.t, vn: this.quad.vn, ve: this.quad.ve, vu: this.quad.vu, phase: this.phase };
    }
    return this.liveFrame(false);
  }

  private idleEchoes() {
    return this.spec ? sense(this.spec.sensors, sensePose(this.pose()), this.world, false) : {};
  }

  /** Where the drone is heading: target_m of the mission, or the current waypoint of a program. */
  get target(): P2 | null {
    if (this.program && this.ap) return this.ap.target;
    return this.mission ? [this.mission.target[1], this.mission.target[0]] : null;
  }

  private emitTelemetry() {
    if (liveStore.get()) return; // the viewport reports the flight controller instead
    const f = this.view();
    const tg = this.target ?? [0, 0];
    const ranges: Record<string, number | null> = {};
    for (const [id, e] of Object.entries(f.echoes)) ranges[id] = e.d;
    telemetryStore.set({
      source: "preview",
      phase: f.phase,
      t: f.t,
      alt: f.u,
      dist: Math.hypot(tg[0] - f.n, tg[1] - f.e),
      heading: (((f.yaw * 180) / Math.PI) % 360 + 360) % 360,
      speed: Math.hypot(f.vn, f.ve),
      x: f.e,
      y: f.n,
      ranges,
      blockedBy: f.blockedBy,
      notice: f.notice,
    });
  }
}

export interface LandingReport {
  miss: number; // true distance to the target, m
  believed: number; // what the EKF thinks
  navErr: number;
  budget: Record<ErrSource, number> | null;
  baroErr: number;
  altitude: number;
  battUsed: number;
  minV: number;
}

export const ERR_NAME: Record<ErrSource, string> = {
  scale: "flow scale (height)",
  texture: "floor texture slip",
  noise: "flow noise",
  gyro: "gyro compensation",
  imu: "IMU dead-reckoning",
};

export const session = new FlightSession();
if (import.meta.env?.DEV) (globalThis as any).__hangarSession = session;
