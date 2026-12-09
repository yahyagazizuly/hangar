/**
 * MicoAir MTF-02P (optical flow + lidar) and the EKF position estimate it feeds.
 *
 * The flow sensor measures how fast the floor texture moves (rad/s); speed = rate × height.
 * ArduPilot takes the height from the lidar (tilt-corrected) while it is in range, else from the
 * baro. Errors:
 *  - scale: the lidar spot and the flow field of view see different heights (edges of objects),
 *    or the baro height is used above the lidar range → wrong speed → position error that grows with
 *    distance flown (and with flight height, see "height difference" in the realism list);
 *  - texture: on uniform floors the flow under-reads and its bias wanders → slow slide in hover;
 *  - noise: pixel quantisation grows with height, worse at low quality;
 *  - gyro compensation residual during rotation;
 *  - quality 0–255 (texture × light × height × motion); below 40 the EKF stops fusing flow and
 *    dead-reckons on the accelerometer (bias) — after 5 s ArduPilot's EKF failsafe lands.
 * The estimate is linear, so its error is split exactly into these sources for the landing report.
 */
import type { Sensor } from "../../core/drone";
import type { Environment } from "../physics/env";
import { clamp, OU, Rng, smooth } from "../rng";
import { GEAR_M, sensorOrigin, type Pose } from "./sensors";
import { bodyToWorld, MATS, raycastHit, type Solid, type V3 } from "../world";

export const FLOW_FUSE_Q = 40;
export const FLOW_HZ = 50;
const EKF_TAU = 0.18; // s, flow correction time constant
const SOURCES = ["scale", "texture", "noise", "gyro", "imu"] as const;
export type ErrSource = (typeof SOURCES)[number];

export interface FlowOn {
  drift: boolean; // flat-floor slip
  height: boolean; // quality vs height, noise
  altMiss: boolean; // scale errors, baro drift
  light: boolean;
}

export interface FlowState {
  quality: number; // 0..255
  fused: boolean;
  lidar: number | null; // m, slant range
  hTrue: number; // true height of the flow field of view, m
  hUsed: number; // height the EKF scales the flow with, m
  scale: number; // hUsed / hTrue
  texture: number;
  lux: number;
  lostFor: number; // s without flow fusion (airborne)
  failsafe: boolean;
  why: string; // main reason of low quality
}

type P2 = [number, number];

export class FlowEstimator {
  // Estimate.
  n = 0;
  e = 0;
  u = 0;
  vn = 0;
  ve = 0;
  vu = 0;
  st: FlowState = { quality: 255, fused: true, lidar: null, hTrue: 0, hUsed: 0, scale: 1, texture: 1, lux: 0, lostFor: 0, failsafe: false, why: "" };
  /** Velocity error per source (estimate − truth), and the position error each has caused. */
  ev: Record<ErrSource, P2> = { scale: [0, 0], texture: [0, 0], noise: [0, 0], gyro: [0, 0], imu: [0, 0] };
  ep: Record<ErrSource, P2> = { scale: [0, 0], texture: [0, 0], noise: [0, 0], gyro: [0, 0], imu: [0, 0] };

  private bias: [OU, OU];
  private accB: [OU, OU];
  private baro: OU;
  private baroRate: OU;
  private last: Pose | null = null;
  private terrain = 0; // EKF terrain height estimate, m

  constructor(private rng: Rng, private sensor: Sensor | undefined, private on: FlowOn) {
    this.bias = [new OU(rng, 1, 4), new OU(rng, 1, 4)];
    const imu = on.drift || on.height || on.altMiss ? 0.035 : 0;
    this.accB = [new OU(rng, imu, 40), new OU(rng, imu, 40)];
    this.baro = new OU(rng, on.altMiss ? 0.12 : 0, 25);
    this.baroRate = new OU(rng, on.altMiss ? 0.03 : 0, 0.5);
  }

  /** Down-looking rays from the sensor: lidar centre and four flow field-of-view rays. */
  private look(p: Pose, world: Solid[], env: Environment, t: number) {
    const fov = (((this.sensor?.fov ?? 42) / 2) * Math.PI) / 180;
    const o = sensorOrigin(this.sensor ?? ({ pos: [0, -27, -44], dir: [0, 0, -1] } as Sensor), p);
    const down = (x: number, y: number): V3 => {
      const v: V3 = [x, y, -1];
      const l = Math.hypot(...v);
      return bodyToWorld([v[0] / l, v[1] / l, v[2] / l], p.yaw, p.pitch, p.roll);
    };
    const c = raycastHit(world, o, down(0, 0), 30);
    const k = Math.tan(fov / 2);
    let hs = 0;
    let cnt = 0;
    for (const [x, y] of [[k, 0], [-k, 0], [0, k], [0, -k]]) {
      const w = down(x, y);
      const h = raycastHit(world, o, w, 30);
      if (Number.isFinite(h.t)) {
        hs += -w[2] * h.t;
        cnt++;
      }
    }
    const cw = down(0, 0);
    const hc = Number.isFinite(c.t) ? -cw[2] * c.t : Math.max(0.01, o[2]);
    const hTrue = cnt ? (hs + hc) / (cnt + 1) : hc;
    const gp: V3 = Number.isFinite(c.t) ? [o[0] + cw[0] * c.t, o[1] + cw[1] * c.t, o[2] + cw[2] * c.t] : [o[0], o[1], 0];
    const texture = c.s ? MATS[c.s.mat].tex * 0.9 : env.floorTexture(gp[0], gp[1]);
    const lux = env.light(gp[0], gp[1], gp[2] + 0.02, t).lux;
    return { slant: c.t, cosT: -cw[2], hTrue: Math.max(0.005, hTrue), texture, lux, ground: gp[2] };
  }

  /** Start from the true pose (simulator altitude, not the sensing pose). */
  reset(p: Pose) {
    this.n = p.n;
    this.e = p.e;
    this.u = p.u;
    this.vn = this.ve = this.vu = 0;
    this.last = { ...p };
  }

  /**
   * One flow sample (FLOW_HZ). `v` true velocity, `acc` true acceleration (what the IMU measures),
   * `range` = lidar maximum.
   */
  update(dt: number, t: number, p: Pose, v: V3, acc: V3, onGround: boolean, world: Solid[], env: Environment) {
    const on = this.on;
    const last = this.last ?? p;
    const pr = (p.pitch - last.pitch) / dt;
    const rr = (p.roll - last.roll) / dt;
    const yr = Math.atan2(Math.sin(p.yaw - last.yaw), Math.cos(p.yaw - last.yaw)) / dt;
    this.last = { ...p };
    const L = this.look(p, world, env, t);
    const range = this.sensor?.range ?? 2.5;

    // --- the sensor
    const lidarOk = Number.isFinite(L.slant) && L.slant >= 0.02 && L.slant <= range;
    const lidar = lidarOk ? Math.round((L.slant + this.rng.g() * (0.005 + 0.008 * L.slant)) * 100) / 100 : null;
    const texture = on.drift ? clamp(L.texture, 0.02, 1) : 1;
    const qTex = Math.pow(texture, 0.9);
    const qLight = on.light ? smooth(4, 120, L.lux) : 1;
    const h = L.hTrue;
    const qH = on.height ? smooth(0.025, 0.1, h) * clamp(1.15 - h / 7, 0.3, 1) : 1;
    const w = Math.hypot(pr, rr, yr);
    const flowRate = Math.hypot(v[0], v[1]) / Math.max(0.05, h);
    const qM = on.height ? clamp(1 - (w - 2.5) / 4, 0.3, 1) * clamp(1 - (flowRate - 5) / 4, 0, 1) : 1;
    let q = 255 * qTex * qLight * qH * qM;
    q = Math.round(clamp(q + this.rng.g() * (on.height || on.drift ? 6 : 0), 0, 255));
    const why =
      q >= 120 ? "" : qTex < Math.min(qLight, qH, qM) ? "uniform floor" : qLight < Math.min(qH, qM) ? "too dark" : qH < qM ? (h < 0.1 ? "too low" : "too high") : "moving too fast";

    // --- the height the EKF scales the flow with
    let hUsed: number;
    if (!on.altMiss) hUsed = h;
    else if (lidar !== null) {
      hUsed = lidar * L.cosT;
      this.terrain += (this.u - hUsed - this.terrain) * Math.min(1, dt / 2); // terrain estimate follows
    } else hUsed = Math.max(0.05, this.u - this.terrain);
    const scale = hUsed / h;

    // --- what the flow says the speed is, split into error sources (world frame)
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw);
    // Good texture (≥ 0.5) reads right; below that the correlation locks toward "no motion".
    const poor = Math.max(0, 0.5 - texture) / 0.5;
    const kTex = on.drift ? 1 - 0.3 * Math.pow(poor, 1.5) : 1;
    const bsig = on.drift ? 0.003 + 0.07 * Math.pow(Math.max(0, 0.6 - texture) / 0.6, 1.5) : 0;
    this.bias[0].sigma = this.bias[1].sigma = bsig;
    const b: P2 = [this.bias[0].step(dt), this.bias[1].step(dt)];
    const nsig = on.height ? (0.012 + 0.012 * h) * (1 + 3 * (1 - q / 255)) : 0;
    const gyro = on.height ? h * 0.04 : 0;
    const gF = gyro * pr, gR = gyro * -rr; // forward / right speed error from rotation
    const m: Record<ErrSource, P2> = {
      scale: [v[0] * (scale - 1) * kTex, v[1] * (scale - 1) * kTex],
      texture: [v[0] * (kTex - 1) + b[0], v[1] * (kTex - 1) + b[1]],
      noise: [this.rng.g() * nsig, this.rng.g() * nsig],
      gyro: [gF * c - gR * s, gF * s + gR * c],
      imu: [0, 0],
    };

    // --- EKF: predict with the IMU (accelerometer bias), correct with the flow when it is good
    const fuse = !onGround && q >= FLOW_FUSE_Q && h > 0.05;
    const ab: P2 = [this.accB[0].step(dt), this.accB[1].step(dt)];
    const kk = 1 - Math.exp(-dt / EKF_TAU);
    if (onGround) {
      for (const src of SOURCES) this.ev[src] = [0, 0]; // on the ground the EKF knows it is not moving
    } else {
      this.ev.imu = [this.ev.imu[0] + ab[0] * dt, this.ev.imu[1] + ab[1] * dt];
      if (fuse) for (const src of SOURCES) for (const i of [0, 1]) this.ev[src][i] += (m[src][i] - this.ev[src][i]) * kk;
    }
    let en = 0, ee = 0;
    for (const src of SOURCES) {
      en += this.ev[src][0];
      ee += this.ev[src][1];
      this.ep[src][0] += this.ev[src][0] * dt;
      this.ep[src][1] += this.ev[src][1] * dt;
    }
    this.vn = v[0] + en;
    this.ve = v[1] + ee;
    this.n = p.n + this.posErr()[0];
    this.e = p.e + this.posErr()[1];
    void acc;

    // --- baro height (EK3_SRC1_POSZ = baro): slow drift + prop wash under the drone near the ground
    const u = p.u - GEAR_M; // p is the sensing pose (frame centre above the skids)
    const wash = on.altMiss ? -0.07 * Math.exp(-(u + 0.05) / 0.15) : 0;
    this.u = u + this.baro.step(dt) + wash;
    this.vu = v[2] + this.baroRate.step(dt);

    const lostFor = fuse || onGround ? 0 : this.st.lostFor + dt;
    this.st = {
      quality: q,
      fused: fuse || onGround,
      lidar,
      hTrue: h,
      hUsed,
      scale,
      texture,
      lux: L.lux,
      lostFor,
      failsafe: this.st.failsafe || lostFor > 5,
      why,
    };
  }

  /** Estimated − true horizontal position, m (north, east). */
  posErr(): P2 {
    let n = 0, e = 0;
    for (const src of SOURCES) {
      n += this.ep[src][0];
      e += this.ep[src][1];
    }
    return [n, e];
  }

  /** Estimate − truth of the velocity, for the flight controller. */
  velErr(v: V3): [number, number, number] {
    return [this.vn - v[0], this.ve - v[1], this.vu - v[2]];
  }

  /** Position error of each source, m. */
  budget(): Record<ErrSource, number> {
    const o = {} as Record<ErrSource, number>;
    for (const src of SOURCES) o[src] = Math.hypot(...this.ep[src]);
    return o;
  }
}
