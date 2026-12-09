/**
 * Forces the ideal drone model does not have:
 *  - wind drag (ambient wind, gusts, window / door draughts),
 *  - its own prop wash: ground effect, recirculation near the ground, suction toward a close wall,
 *    flying down into its own wake (vortex ring state),
 *  - an off-centre centre of gravity that tilts the drone until the attitude I-term trims it out.
 */
import { G, QUAD } from "../flight/quadsim";
import type { CogComp } from "../realism";
import { clamp, OU, Rng } from "../rng";
import type { V3 } from "../world";

const DRAG_Q = 0.0095; // quadratic body drag, 1/m  (½ ρ Cd A / m)
const DRAG_Z = 0.45; // axial (vertical) rotor drag, 1/s

export interface AeroIn {
  vel: V3; // true velocity
  wind: V3;
  zRotor: number; // rotor plane above the surface below, m
  wall: { d: number; dir: [number, number] }; // nearest obstacle at this height (from the frame centre)
  armRadius: number; // m, frame centre to prop tip
  vh: number; // induced velocity in hover, m/s
  propD: number; // propeller diameter, m
  airborne: boolean;
}

export interface AeroOut {
  dist: V3; // m/s²
  ground: number; // thrust gain from ground effect − 1
  turb: number; // rms of prop-wash turbulence, m/s²
  wallPull: number; // m/s² toward the wall
  vrs: number; // 0..1 vortex ring severity
  drag: number; // |wind drag| m/s²
}

export class Aero {
  private tn: OU;
  private te: OU;
  private tu: OU;
  constructor(rng: Rng) {
    this.tn = new OU(rng, 1, 0.14);
    this.te = new OU(rng, 1, 0.14);
    this.tu = new OU(rng, 1, 0.12);
  }

  step(dt: number, a: AeroIn, windOn: boolean, washOn: boolean): AeroOut {
    const out: AeroOut = { dist: [0, 0, 0], ground: 0, turb: 0, wallPull: 0, vrs: 0, drag: 0 };
    const nN = this.tn.step(dt), nE = this.te.step(dt), nU = this.tu.step(dt);
    if (!a.airborne) return out;
    const [vn, ve, vu] = a.vel;
    if (windOn) {
      // The controller feeds forward its own drag (D·v); the wind adds D·w plus the quadratic part.
      const rn = vn - a.wind[0], re = ve - a.wind[1];
      const rs = Math.hypot(rn, re), vs = Math.hypot(vn, ve);
      const dn = QUAD.drag * a.wind[0] + DRAG_Q * (vs * vn - rs * rn);
      const de = QUAD.drag * a.wind[1] + DRAG_Q * (vs * ve - rs * re);
      const du = DRAG_Z * (a.wind[2] - 0);
      out.dist[0] += dn;
      out.dist[1] += de;
      out.dist[2] += du;
      out.drag = Math.hypot(dn, de, du);
    }
    if (washOn) {
      const z = Math.max(0.01, a.zRotor);
      // Ground effect of a quad (empirical, stronger and longer-reaching than a single rotor).
      out.ground = 0.16 * Math.exp(-z / (1.15 * a.propD));
      out.dist[2] += G * out.ground;
      // Recirculating wash near the ground + descending into the own wake.
      const near = Math.exp(-z / 0.2);
      const desc = clamp(-vu / (0.16 * a.vh), 0, 1.5);
      const horiz = Math.hypot(vn, ve);
      const vrs = clamp((-vu - 0.25 * a.vh) / (0.2 * a.vh), 0, 1) * clamp(1 - horiz / (0.3 * a.vh), 0, 1);
      out.vrs = vrs;
      if (vrs > 0) out.dist[2] -= G * 0.28 * vrs; // thrust lost in the vortex ring
      const tH = 0.85 * near + 0.3 * desc + 1.6 * vrs;
      const tV = 0.55 * near + 0.25 * desc + 2.2 * vrs;
      out.turb = Math.hypot(tH, tV);
      out.dist[0] += tH * nN;
      out.dist[1] += tH * nE;
      out.dist[2] += tV * nU;
      // Wall effect: the wash between the props and a close wall lowers the pressure → pulled in.
      const gap = a.wall.d - a.armRadius;
      if (Number.isFinite(gap) && gap < 0.45) {
        const pull = 0.7 * Math.exp(-Math.max(0, gap) / 0.12);
        out.wallPull = pull;
        out.dist[0] += a.wall.dir[0] * pull + 0.4 * pull * nE;
        out.dist[1] += a.wall.dir[1] * pull - 0.4 * pull * nN;
      }
    }
    return out;
  }
}

/** Attitude disturbance from an off-centre centre of gravity, and how the controller removes it. */
export class CogModel {
  static readonly RAD_PER_MM = (0.75 * Math.PI) / 180; // static tilt per mm of offset without an I-term
  static readonly TAU_I = 0.45; // attitude I-term time constant, s
  tilt0: [number, number]; // pitch (nose down > 0), roll (right down > 0)
  I: [number, number];
  liftedOff = false;
  private vI: [number, number] = [0, 0]; // velocity-loop integrator ("off": no attitude I-term)
  maxDrift = 0; // largest horizontal distance from the take-off point during TAKEOFF (true), m
  settleT: number | null = null; // time until the residual tilt fell below 1°

  constructor(cogMm: [number, number], public mode: CogComp, preload: [number, number], public on: boolean) {
    this.tilt0 = on ? [cogMm[1] * CogModel.RAD_PER_MM, cogMm[0] * CogModel.RAD_PER_MM] : [0, 0];
    this.I = mode === "trim" && on ? [preload[0], preload[1]] : [0, 0];
  }

  get residual(): [number, number] {
    return [this.tilt0[0] - this.I[0], this.tilt0[1] - this.I[1]];
  }

  /** Advance the I-term; returns the residual tilt (rad). */
  step(dt: number, airborne: boolean, t: number, sinceLift: number) {
    if (this.mode !== "off" && airborne) {
      const k = 1 - Math.exp(-dt / CogModel.TAU_I);
      this.I[0] += (this.tilt0[0] - this.I[0]) * k;
      this.I[1] += (this.tilt0[1] - this.I[1]) * k;
    }
    const r = this.residual;
    if (airborne && this.settleT === null && Math.hypot(r[0], r[1]) < (1 * Math.PI) / 180 && sinceLift > 0.05) this.settleT = t;
    return r;
  }

  /** World (north, east) acceleration from the residual tilt at heading `yaw`. Without an attitude
   *  I-term the velocity loop's own integrator (PSC_VELXY_I, ~2 s) slowly takes the load. */
  accel(yaw: number, dt: number): [number, number] {
    const [p, r] = this.residual;
    const fwd = G * Math.tan(p);
    const right = G * Math.tan(r);
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const a: [number, number] = [fwd * c - right * s, fwd * s + right * c];
    if (this.mode !== "off") return a;
    const k = 1 - Math.exp(-dt / 2.0);
    this.vI[0] += (a[0] - this.vI[0]) * k;
    this.vI[1] += (a[1] - this.vI[1]) * k;
    return [a[0] - this.vI[0], a[1] - this.vI[1]];
  }
}
