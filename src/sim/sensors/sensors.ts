/**
 * Range sensors and the depth camera of the simulated drone.
 *
 * Ideal mode (no context): a sensor returns the nearest surface inside its cone, as before.
 * Realistic mode:
 *  - HC-SR04 (40 kHz sonar): echo strength = reflectivity × beam pattern × incidence factor
 *    × spreading × air absorption (1.3 dB/m); smooth surfaces only echo near normal incidence, foliage
 *    absorbs, glass reflects. The first echo above the threshold wins; prop noise raises the threshold.
 *    Timing assumes 343 m/s, the air may be warmer or colder. Rare late / ghost echoes.
 *  - VL53L0X (940 nm ToF): signal ∝ reflectance · cos / d², ambient IR (sunlight) raises the noise floor
 *    and shortens the range, the reported distance is the signal-weighted mean over the field of view
 *    (mixed pixels at edges), σ grows with d², clear glass is mostly transparent.
 *  - MTF-02P lidar (downward): narrow beam, ~1 % noise.
 */
import type { Sensor } from "../../core/drone";
import { Rng } from "../rng";
import { DAY_LUX } from "../physics/env";
import { bodyToWorld, GROUND_MAT, MATS, raycast, raycastHit, type Solid, type V3 } from "../world";

export interface Pose {
  n: number;
  e: number;
  u: number;
  yaw: number;
  pitch: number;
  roll: number;
}

export interface Echo {
  d: number | null; // metres, null = nothing within range
  dir: V3; // body-frame direction of the ray that gave the echo (for drawing)
  note?: "glass" | "ghost" | "late" | "sun" | "oblique" | "weak";
  snr?: number; // signal margin over the threshold (1 = just detectable)
}

/** Frame centre above the skids, m: the simulator's altitude 0 = standing on the ground. */
export const GEAR_M = 0.06;
/** Pose for sensing: the frame centre is GEAR_M above the skids. */
export const sensePose = (p: Pose): Pose => ({ ...p, u: p.u + GEAR_M });

export interface SenseCtx {
  rng: Rng;
  tof: boolean; // ToF noise model on
  us: boolean; // ultrasonic attenuation model on
  lux: number; // ambient light at the drone
  throttle: number; // 0..1 of full thrust (prop noise)
  wash: boolean; // prop-wash effects on (noise on the sonars)
  ambientC: number;
  ghostRate: number;
}

const FAN = 9;

const legacyRng = new Rng(12345);
export const resetNoise = () => void 0;

export function isRange(s: Sensor) {
  return s.kind === "ultrasonic" || s.kind === "tof" || s.kind === "other";
}

/** Sensor mount position in the world. */
export function sensorOrigin(s: Sensor, p: Pose): V3 {
  const b = bodyToWorld([s.pos[0] / 1000, s.pos[1] / 1000, s.pos[2] / 1000], p.yaw, p.pitch, p.roll);
  return [p.n + b[0], p.e + b[1], p.u + b[2]];
}

/** Rays of the cone in the body frame with their off-axis angle (fraction of the half angle):
 *  a fan across the horizontal field of view for horizontal sensors, a centre ray + four edge rays
 *  for vertical ones. */
function coneRays(s: Sensor): { r: V3; off: number }[] {
  const l = Math.hypot(s.dir[0], s.dir[1], s.dir[2]) || 1;
  const d: V3 = [s.dir[0] / l, s.dir[1] / l, s.dir[2] / l];
  const half = ((Math.min(s.fov, 170) / 2) * Math.PI) / 180;
  const out: { r: V3; off: number }[] = [];
  if (Math.hypot(d[0], d[1]) > 0.3) {
    for (let i = 0; i < FAN; i++) {
      const k = (i / (FAN - 1) - 0.5) * 2;
      const a = k * half;
      const c = Math.cos(a), sn = Math.sin(a);
      out.push({ r: [d[0] * c - d[1] * sn, d[0] * sn + d[1] * c, d[2]], off: Math.abs(k) });
    }
  } else {
    out.push({ r: d, off: 0 });
    const t = Math.tan(half);
    for (const [x, y] of [[t, 0], [-t, 0], [0, t], [0, -t]]) {
      const v: V3 = [d[0] + x, d[1] + y, d[2]];
      const n = Math.hypot(...v);
      out.push({ r: [v[0] / n, v[1] / n, v[2] / n], off: 1 });
    }
  }
  return out;
}

const rayCache = new WeakMap<Sensor, { r: V3; off: number }[]>();
const raysOf = (s: Sensor) => {
  let r = rayCache.get(s);
  if (!r) rayCache.set(s, (r = coneRays(s)));
  return r;
};

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Sonar calibration: a concrete wall at normal incidence is just detectable at 4.0 m.
const US_ALPHA_DB_M = 1.3;
const usLoss = (d: number) => Math.pow(10, (-US_ALPHA_DB_M * 2 * d) / 20) / Math.pow(d / 0.3, 2);
const US_THR = 0.92 * usLoss(4.0) * 0.95;
// ToF calibration: a white target (88 %) indoors is just detectable at 2.0 m.
const TOF_THR = 0.88 / 4;

function senseUltrasonic(s: Sensor, p: Pose, world: Solid[], ctx: SenseCtx): Echo {
  const rays = raysOf(s);
  const o = sensorOrigin(s, p);
  const thr = US_THR * (1 + (ctx.wash ? 0.5 * ctx.throttle : 0));
  let best = Infinity;
  let bestDir = rays[(rays.length - 1) >> 1].r;
  let bestSnr = 0;
  let sawOblique = false; // a solid that would echo if it faced the sensor
  for (const { r, off } of rays) {
    const w = bodyToWorld(r, p.yaw, p.pitch, p.roll);
    const h = raycastHit(world, o, w, s.range * 1.25);
    if (!Number.isFinite(h.t)) continue;
    const m = h.s ? MATS[h.s.mat] : GROUND_MAT;
    const cosI = Math.min(1, Math.abs(dot(w, h.nrm)));
    const inc = Math.acos(cosI);
    let ang: number;
    let size = 1;
    if (h.s?.shape === "cylinder") {
      ang = Math.sqrt(cosI); // a curved surface always has a patch facing the sensor
      size = Math.max(0.2, Math.min(1, (2 * h.s.hn) / 0.2));
    } else ang = (1 - m.usSpec) * cosI + m.usSpec * Math.exp(-Math.pow(inc / 0.3, 2));
    const beam = Math.exp(-1.2 * off * off);
    const a = m.us * ang * beam * size * usLoss(Math.max(0.05, h.t));
    if (a >= thr) {
      if (h.t < best) {
        best = h.t;
        bestDir = r;
        bestSnr = a / thr;
      }
    } else if (h.s && h.t < s.range && inc > 0.45 && a * 6 >= thr) sawOblique = true;
  }
  if (best === Infinity) {
    if (ctx.rng.u() < ctx.ghostRate) {
      return { d: ctx.rng.range(0.6, Math.min(2.5, s.range)), dir: bestDir, note: "ghost" };
    }
    return { d: null, dir: bestDir, note: sawOblique ? "oblique" : undefined };
  }
  const cAir = 331.3 + 0.606 * ctx.ambientC;
  let d = (best * 343) / cAir;
  d += ctx.rng.g() * (0.003 + 0.004 * d);
  let note: Echo["note"];
  if (ctx.rng.u() < 0.01) {
    d += ctx.rng.range(0.02, 0.15); // late edge / scheduling jitter of the GPIO timing
    note = "late";
  }
  d = Math.round(d / 0.005) * 0.005;
  d = Math.max(0.02, d);
  return { d: d <= s.range ? d : null, dir: bestDir, note: note ?? (bestSnr < 1.5 ? "weak" : undefined), snr: bestSnr };
}

function senseTof(s: Sensor, p: Pose, world: Solid[], ctx: SenseCtx): Echo {
  const rays = raysOf(s);
  const o = sensorOrigin(s, p);
  const amb = Math.pow(Math.max(0, ctx.lux) / 20000, 0.8);
  const thr = TOF_THR * (1 + 0.6 * amb);
  let sw = 0;
  let swd = 0;
  let bestSig = 0;
  let bestDir = rays[0].r;
  let glass = false;
  const add = (sig: number, d: number, r: V3) => {
    if (sig < thr * 0.35) return; // below the SPAD's useful level: does not pull the average
    sw += sig;
    swd += sig * d;
    if (sig > bestSig) {
      bestSig = sig;
      bestDir = r;
    }
  };
  for (const { r, off } of rays) {
    const w = bodyToWorld(r, p.yaw, p.pitch, p.roll);
    const beam = Math.exp(-1.5 * off * off);
    let h = raycastHit(world, o, w, s.range * 1.3);
    let trans = 1;
    for (let k = 0; k < 2 && Number.isFinite(h.t); k++) {
      const m = h.s ? MATS[h.s.mat] : GROUND_MAT;
      const cosI = Math.min(1, Math.abs(dot(w, h.nrm)));
      const dd = Math.max(0.02, h.t);
      if (m.irTrans > 0 && h.s) {
        // Glass: a weak specular return near normal incidence, most of the light goes through.
        add(trans * m.ir * Math.pow(cosI, 8) * beam / (dd * dd), dd, r);
        trans *= m.irTrans * m.irTrans;
        glass = true;
        h = raycastHit(world, o, w, s.range * 1.3, h.s);
        continue;
      }
      add(trans * m.ir * cosI * beam / (dd * dd), dd, r);
      break;
    }
  }
  if (sw === 0 || bestSig < thr) {
    // "sun" only when the target would have been seen indoors.
    return { d: null, dir: bestDir, note: bestSig >= TOF_THR && amb > 0.5 ? "sun" : glass ? "glass" : undefined };
  }
  let d = swd / sw;
  const snr = bestSig / thr;
  const sigma = (0.006 + 0.012 * d * d) * Math.sqrt(1 + amb) / Math.sqrt(Math.min(4, snr));
  d += ctx.rng.g() * sigma;
  let note: Echo["note"] = glass ? "glass" : snr < 1.4 ? "weak" : undefined;
  if (ctx.rng.u() < 0.003 * (1 + amb)) {
    d *= ctx.rng.range(0.4, 1.6); // ambient photon burst / crosstalk outlier
    note = "sun";
  }
  d = Math.max(0.03, Math.round(d * 1000) / 1000);
  return { d: d <= s.range ? d : null, dir: bestDir, note, snr };
}

function senseIdeal(s: Sensor, p: Pose, world: Solid[], noise: boolean, rng: Rng): Echo {
  const rays = raysOf(s);
  const o = sensorOrigin(s, p);
  let best = Infinity;
  let bestDir = rays[(rays.length - 1) >> 1]?.r ?? rays[0].r;
  for (const { r } of rays) {
    const t = raycast(world, o, bodyToWorld(r, p.yaw, p.pitch, p.roll), s.range);
    if (t < best) {
      best = t;
      bestDir = r;
    }
  }
  if (noise && best < Infinity) {
    const sigma = s.kind === "ultrasonic" ? 0.005 + 0.01 * best : 0.004 + 0.015 * best;
    best = Math.max(0.02, best + rng.g() * sigma);
  }
  return { d: best <= s.range ? best : null, dir: bestDir };
}

function senseLidar(s: Sensor, p: Pose, world: Solid[], rng: Rng): Echo {
  const l = Math.hypot(...s.dir) || 1;
  const r: V3 = [s.dir[0] / l, s.dir[1] / l, s.dir[2] / l];
  const t = raycast(world, sensorOrigin(s, p), bodyToWorld(r, p.yaw, p.pitch, p.roll), s.range);
  if (!Number.isFinite(t) || t < 0.02) return { d: null, dir: r };
  return { d: Math.round((t + rng.g() * (0.005 + 0.01 * t)) * 100) / 100, dir: r };
}

/** Read every range sensor. `ctx` = realistic models (see above); a boolean = the old ideal cone
 *  with (true) or without (false) a little Gaussian noise. */
export function sense(sensors: Sensor[], p: Pose, world: Solid[], ctx: SenseCtx | boolean): Record<string, Echo> {
  const out: Record<string, Echo> = {};
  for (const s of sensors) {
    if (s.kind === "camera") continue;
    if (typeof ctx === "boolean") out[s.id] = senseIdeal(s, p, world, ctx, legacyRng);
    else if (s.kind === "ultrasonic" && ctx.us) out[s.id] = senseUltrasonic(s, p, world, ctx);
    else if (s.kind === "tof" && ctx.tof) out[s.id] = senseTof(s, p, world, ctx);
    else if (s.kind === "flow") out[s.id] = senseLidar(s, p, world, ctx.rng);
    else out[s.id] = senseIdeal(s, p, world, true, ctx.rng);
  }
  return out;
}

export { DAY_LUX };

// ------------------------------------------------------------------ depth camera

export const CAM_W = 64;
export const CAM_H = 36;
export const CAM_HFOV = (90 * Math.PI) / 180;
export const CAM_RANGE = 8;
export const CAM_TX = Math.tan(CAM_HFOV / 2);
export const CAM_TY = (CAM_TX * CAM_H) / CAM_W;
export const CAM_READOUT_S = 0.025; // rolling-shutter readout, top row → bottom row

/** Camera body-frame ray of pixel (i, j) (unnormalised: forward = 1). */
export function pixelRay(i: number, j: number): V3 {
  const x = ((i + 0.5) / CAM_W - 0.5) * 2 * CAM_TX;
  const y = (0.5 - (j + 0.5) / CAM_H) * 2 * CAM_TY;
  return [x, 1, y];
}

export interface DepthCapture {
  depth: Float32Array; // true distance along the ray, Infinity = beyond range
  ids: Int16Array; // world solid index, -1 = ground, -2 = nothing
  behind: Float32Array; // for glass pixels: distance to what is behind the pane, else NaN
  origin: V3;
  pose: Pose; // pose at the start of the readout
  t: number;
}

/** Camera mount position (body mm) for a spec's camera, or the default. */
export const camMount = (cam: Sensor | undefined): [number, number, number] => cam?.pos ?? [0, 46, 22];

/**
 * Depth image of the forward camera. `jitter(rowTime)` returns the camera's attitude error
 * [pitch, yaw] (rad) at that moment of the rolling-shutter readout (jello), or null for a global shutter.
 */
export function captureDepth(
  cam: Sensor | undefined,
  p: Pose,
  world: Solid[],
  t: number,
  jitter: ((dt: number) => [number, number]) | null,
): DepthCapture {
  const depth = new Float32Array(CAM_W * CAM_H);
  const ids = new Int16Array(CAM_W * CAM_H);
  const behind = new Float32Array(CAM_W * CAM_H).fill(NaN);
  const o = sensorOrigin({ pos: camMount(cam), dir: [0, 1, 0] } as Sensor, p);
  const index = new Map<Solid, number>();
  world.forEach((s, i) => index.set(s, i));
  for (let j = 0; j < CAM_H; j++) {
    let pitch = p.pitch;
    let yaw = p.yaw;
    if (jitter) {
      const [dp, dy] = jitter((j / CAM_H) * CAM_READOUT_S);
      pitch += dp;
      yaw += dy;
    }
    for (let i = 0; i < CAM_W; i++) {
      const b = pixelRay(i, j);
      const l = Math.hypot(b[0], b[1], b[2]);
      const w = bodyToWorld([b[0] / l, b[1] / l, b[2] / l], yaw, pitch, p.roll);
      const h = raycastHit(world, o, w, CAM_RANGE);
      const k = j * CAM_W + i;
      depth[k] = h.t;
      ids[k] = !Number.isFinite(h.t) ? -2 : h.s ? (index.get(h.s) ?? -1) : -1;
      if (h.s && h.s.mat === "glass") behind[k] = raycastHit(world, o, w, CAM_RANGE, h.s).t;
    }
  }
  return { depth, ids, behind, origin: o, pose: { ...p }, t };
}

/** World points of a depth image (exact, global shutter): kept for the ideal pipeline. */
export function depthScan(cam: Sensor | undefined, p: Pose, world: Solid[]) {
  const c = captureDepth(cam, p, world, 0, null);
  const pts: V3[] = [];
  for (let j = 0; j < CAM_H; j++)
    for (let i = 0; i < CAM_W; i++) {
      const t = c.depth[j * CAM_W + i];
      if (!(t < CAM_RANGE)) continue;
      const b = pixelRay(i, j);
      const l = Math.hypot(b[0], b[1], b[2]);
      const w = bodyToWorld([b[0] / l, b[1] / l, b[2] / l], p.yaw, p.pitch, p.roll);
      pts.push([c.origin[0] + w[0] * t, c.origin[1] + w[1] * t, c.origin[2] + w[2] * t]);
    }
  return { depth: c.depth, pts };
}
