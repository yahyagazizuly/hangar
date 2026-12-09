/**
 * Camera Module 3 Wide on the drone: auto-exposure, autofocus, vibration and rolling shutter.
 *
 *  - Auto-exposure follows the scene light with a lag (~0.5 s): flying from sun into the shadow of a
 *    building gives a few dark frames, out of it a few blown-out ones. Low light = long exposure
 *    (motion blur) and high gain (noise).
 *  - Autofocus (PDAF + contrast) chases the distance of what is in the middle of the picture; after a
 *    sudden change it overshoots and settles, worse in the dark (it hunts). The voice-coil lens also
 *    shakes with the motor vibration.
 *  - Jello: the sensor reads rows top to bottom over ~25 ms while the camera vibrates at the motor
 *    frequency (~300 Hz), so every row sees a slightly different angle.
 * Everything here is in pixels of a 640-px-wide frame (what the models get).
 */
import { CAM_HFOV, CAM_READOUT_S } from "./sensors";
import { clamp, OU, Rng } from "../rng";

export const FPX = 320 / Math.tan(CAM_HFOV / 2); // focal length in 640-px frame pixels

export interface CamFx {
  ev: number; // exposure error, stops (+ = too bright)
  expMs: number; // exposure time
  gain: number; // analogue gain
  noise: number; // 0..~0.15 grain amplitude
  motionPx: number; // motion blur, px
  focusD: number; // lens focus, dioptres
  wantD: number; // what it should focus at
  defocusPx: number; // blur from defocus, px
  blurPx: number; // total blur, px
  jelloPx: number; // rolling-shutter wobble amplitude, px
  jelloCycles: number; // vibration cycles during one readout
  jelloPhase: number; // rad
  vibDeg: number; // camera vibration amplitude, deg
  motorHz: number;
  flicker: number; // mains flicker banding 0..1
  quality: number; // 0..1, how good the frame is for the models
}

export const IDEAL_FX: CamFx = {
  ev: 0, expMs: 2, gain: 1, noise: 0, motionPx: 0, focusD: 0.5, wantD: 0.5, defocusPx: 0, blurPx: 0,
  jelloPx: 0, jelloCycles: 0, jelloPhase: 0, vibDeg: 0, motorHz: 0, flicker: 0, quality: 1,
};

export interface CamOn {
  jello: boolean;
  focus: boolean;
  light: boolean;
}

export class CameraModel {
  fx: CamFx = { ...IDEAL_FX };
  private logLux: number | null = null;
  private D = 0.5; // lens position, dioptres
  private Dv = 0; // lens velocity
  private vibPhase = 0;
  private lensJit: OU;
  private t = 0;
  private first = true;

  constructor(rng: Rng, private on: CamOn, private vibration: number) {
    this.lensJit = new OU(rng, 1, 0.05);
  }

  /** Camera attitude error [pitch, yaw] (rad) `dt` seconds into the current frame's readout. */
  jitter = (dt: number): [number, number] => {
    if (!this.on.jello) return [0, 0];
    const a = (this.fx.vibDeg * Math.PI) / 180;
    const ph = this.vibPhase + 2 * Math.PI * this.fx.motorHz * dt;
    return [a * Math.sin(ph), 0.6 * a * Math.sin(ph * 0.93 + 1.1)];
  };

  /**
   * @param lux light at the drone; @param depthMid distance of the middle of the picture, m;
   * @param thr throttle 0..1; @param motorRpm; @param rate angular rate rad/s; @param flow image
   * motion from translation (speed / depth), rad/s; @param flicker mains flicker 0..1
   */
  update(dt: number, lux: number, depthMid: number, thr: number, motorRpm: number, rate: number, flow: number, flicker: number) {
    this.t += dt;
    const on = this.on;
    // Auto-exposure.
    const ll = Math.log(Math.max(1, lux));
    if (this.logLux === null) this.logLux = ll;
    this.logLux += (ll - this.logLux) * (1 - Math.exp(-dt / 0.5));
    const adapted = Math.exp(this.logLux);
    const ev = on.light ? (ll - this.logLux) / Math.LN2 : 0;
    const expS = on.light ? clamp(25 / adapted, 1 / 8000, 1 / 30) : 1 / 2000;
    const gain = on.light ? clamp(25 / adapted / expS, 1, 16) : 1;
    const noise = on.light ? clamp(0.006 * Math.sqrt(gain) + (gain > 4 ? 0.01 * (gain - 4) / 12 : 0), 0, 0.15) : 0;
    const motionPx = expS * (rate + flow) * FPX;
    // Vibration (motors) → jello and lens shake.
    const motorHz = motorRpm / 60;
    const vibDeg = on.jello || on.focus ? this.vibration * (0.25 + 0.9 * thr) * 1.6 * (thr > 0.02 ? 1 : 0) : 0;
    this.vibPhase = (this.vibPhase + 2 * Math.PI * motorHz * dt) % (2 * Math.PI);
    // Autofocus: a damped second-order chase of 1/depth; hunts (low damping) in the dark.
    const want = 1 / clamp(depthMid, 0.08, 30);
    if (this.first) {
      this.first = false;
      this.D = want;
    }
    if (on.focus) {
      const zeta = lux < 150 ? 0.35 : 0.75;
      const wn = 9;
      const acc = wn * wn * (want - this.D) - 2 * zeta * wn * this.Dv;
      this.Dv += acc * dt;
      this.Dv = clamp(this.Dv, -12, 12);
      this.D += this.Dv * dt;
    } else this.D = want;
    const jit = on.focus ? this.lensJit.step(dt) * 0.45 * vibDeg : 0;
    const defocusPx = on.focus ? 2.4 * Math.abs(want - this.D - jit) : 0;
    const blurPx = Math.hypot(defocusPx, motionPx);
    const jelloPx = on.jello ? ((vibDeg * Math.PI) / 180) * FPX : 0;
    const quality = clamp(Math.exp(-0.55 * Math.abs(ev)) / (1 + 0.18 * blurPx + 0.08 * jelloPx) - 2.2 * noise, 0.05, 1);
    this.fx = {
      ev,
      expMs: expS * 1000,
      gain,
      noise,
      motionPx,
      focusD: this.D,
      wantD: want,
      defocusPx,
      blurPx,
      jelloPx,
      jelloCycles: motorHz * CAM_READOUT_S,
      jelloPhase: this.vibPhase,
      vibDeg,
      motorHz,
      flicker: on.light ? flicker : 0,
      quality,
    };
  }
}
