/**
 * Quadcopter + ArduPilot GUIDED velocity control, for the Hangar preview.
 *
 * The mission sends velocity and yaw setpoints like mission/main.py does through MAVLink; this
 * model turns them into motion the way the real loop does:
 *   velocity error → acceleration (sqrt controller, limited)  → jerk-limited
 *   → attitude follows with a lag (tilt = atan(a / g)) → velocity → position.
 * Nothing changes step-wise, so the motion is smooth, and from 1 m/s a zero-velocity command
 * still carries the drone ~0.8 m — the value measured in ArduCopter SITL (see CLAUDE.md).
 * Frame: north / east / up in metres, yaw in radians clockwise from north.
 */

export const G = 9.81;

export const QUAD = {
  accXY: 1.6, // max horizontal acceleration, m/s²
  jerkXY: 2.2, // max horizontal jerk, m/s³
  kVel: 2.0, // velocity loop gain, 1/s
  accZ: 1.5,
  jerkZ: 5.0,
  kVelZ: 3.0,
  tauAtt: 0.12, // attitude response, s
  drag: 0.3, // body drag, 1/s (only for the lean: the controller cancels it)
  yawRateMax: (60 * Math.PI) / 180, // ArduPilot ATC_SLEW_YAW default
  yawAcc: (240 * Math.PI) / 180,
};

export interface QuadCmd {
  vn: number;
  ve: number;
  vu: number;
  yaw: number | null; // null = keep yaw
}

/** What the rest of the simulator adds to the ideal model (all optional: no `ext` = ideal drone). */
export interface QuadExt {
  /** Velocity estimate − true velocity (north, east, up): the flight controller flies on its EKF estimate. */
  velErr: [number, number, number];
  /** External accelerations the IMU feels (wind drag, prop wash, ground effect), m/s². The velocity
   *  loop's integrator (a disturbance observer here) cancels them after `dobTau`. */
  dist: [number, number, number];
  /** Accelerations from attitude errors the attitude loop has not trimmed out yet (CoG offset), m/s². */
  rawAcc: [number, number];
  /** Attitude error shown on top of the commanded lean (pitch, roll), rad. */
  tiltOff: [number, number];
  tauAtt: number; // horizontal response time constant (attitude + motors), s
  tauZ: number; // vertical response time constant, s
  accZUp: number; // most upward acceleration the motors can still give, m/s²
  dobTau: number;
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export class QuadSim {
  n = 0;
  e = 0;
  u = 0;
  vn = 0;
  ve = 0;
  vu = 0;
  yaw = 0;
  yawRate = 0;
  // Shaped (commanded) and actual acceleration.
  private sn = 0;
  private se = 0;
  private su = 0;
  an = 0;
  ae = 0;
  private au = 0;
  // Disturbance observer (velocity-loop integrator) and the last applied extras.
  dn = 0;
  de = 0;
  du = 0;
  private tiltOff: [number, number] = [0, 0];
  /** Net acceleration in the last step (what an accelerometer would show), m/s². */
  acc: [number, number, number] = [0, 0, 0];
  armed = false;

  reset() {
    this.n = this.e = this.u = this.vn = this.ve = this.vu = this.yaw = this.yawRate = 0;
    this.sn = this.se = this.su = this.an = this.ae = this.au = 0;
    this.dn = this.de = this.du = 0;
    this.tiltOff = [0, 0];
    this.acc = [0, 0, 0];
    this.armed = false;
  }

  get onGround() {
    return this.u <= 1e-4;
  }

  /** Tilt in the body frame: [pitch (nose down > 0), roll (right down > 0)], radians. */
  get attitude(): [number, number] {
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    // Thrust tilt: the controller's acceleration, minus what it does against disturbances, plus drag.
    const fn = this.an - this.dn + QUAD.drag * this.vn;
    const fe = this.ae - this.de + QUAD.drag * this.ve;
    return [Math.atan((fn * c + fe * s) / G) + this.tiltOff[0], Math.atan((-fn * s + fe * c) / G) + this.tiltOff[1]];
  }

  step(cmd: QuadCmd, dt: number, ext?: QuadExt) {
    if (!this.armed) {
      this.vn = this.ve = this.vu = this.sn = this.se = this.su = this.an = this.ae = this.au = this.yawRate = 0;
      this.dn = this.de = this.du = 0;
      return;
    }
    const ve = ext?.velErr;
    const vnEst = this.vn + (ve ? ve[0] : 0);
    const veEst = this.ve + (ve ? ve[1] : 0);
    const vuEst = this.vu + (ve ? ve[2] : 0);
    const tauAtt = ext?.tauAtt ?? QUAD.tauAtt;
    const tauZ = ext?.tauZ ?? 0.08;
    // Horizontal: sqrt controller on the velocity error, then jerk limit, then attitude lag.
    {
      const en = cmd.vn - vnEst;
      const ee = cmd.ve - veEst;
      const err = Math.hypot(en, ee);
      let tn = 0;
      let te = 0;
      if (err > 1e-6) {
        const a = Math.min(QUAD.accXY, QUAD.kVel * err, Math.sqrt(2 * QUAD.jerkXY * err));
        tn = (en / err) * a;
        te = (ee / err) * a;
      }
      const dn = tn - this.sn;
      const de = te - this.se;
      const dj = Math.hypot(dn, de);
      const lim = QUAD.jerkXY * dt;
      const k = dj > lim ? lim / dj : 1;
      this.sn += dn * k;
      this.se += de * k;
      const a = 1 - Math.exp(-dt / tauAtt);
      this.an += (this.sn - this.an) * a;
      this.ae += (this.se - this.ae) * a;
    }
    // Vertical.
    {
      const err = cmd.vu - vuEst;
      let t = Math.sign(err) * Math.min(QUAD.accZ, QUAD.kVelZ * Math.abs(err), Math.sqrt(2 * QUAD.jerkZ * Math.abs(err)));
      if (ext) t = Math.min(t, Math.max(0, ext.accZUp));
      this.su += Math.max(-QUAD.jerkZ * dt, Math.min(QUAD.jerkZ * dt, t - this.su));
      this.au += (this.su - this.au) * (1 - Math.exp(-dt / tauZ));
    }
    // Yaw: rate- and acceleration-limited.
    if (cmd.yaw !== null) {
      const err = wrap(cmd.yaw - this.yaw);
      const want = Math.sign(err) * Math.min(QUAD.yawRateMax, Math.sqrt(2 * QUAD.yawAcc * Math.abs(err)) * 0.9, 6 * Math.abs(err));
      const d = want - this.yawRate;
      this.yawRate += Math.max(-QUAD.yawAcc * dt, Math.min(QUAD.yawAcc * dt, d));
    } else {
      this.yawRate += Math.max(-QUAD.yawAcc * dt, Math.min(QUAD.yawAcc * dt, -this.yawRate));
    }

    let axn = this.an;
    let axe = this.ae;
    let axu = this.au;
    if (ext) {
      const k = 1 - Math.exp(-dt / Math.max(1e-3, ext.dobTau));
      this.dn += (ext.dist[0] - this.dn) * k;
      this.de += (ext.dist[1] - this.de) * k;
      this.du += (ext.dist[2] - this.du) * k;
      axn += ext.dist[0] - this.dn + ext.rawAcc[0];
      axe += ext.dist[1] - this.de + ext.rawAcc[1];
      axu += ext.dist[2] - this.du;
      this.tiltOff = ext.tiltOff;
    }
    this.acc = [axn, axe, axu];
    this.vn += axn * dt;
    this.ve += axe * dt;
    this.vu += axu * dt;
    this.n += this.vn * dt;
    this.e += this.ve * dt;
    this.u += this.vu * dt;
    this.yaw = wrap(this.yaw + this.yawRate * dt);

    if (this.u <= 0) {
      // On the ground: skids stop the drone (friction holds it against wind and prop wash too).
      this.u = 0;
      if (this.vu < 0) this.vu = this.su = this.au = 0;
      if (cmd.vu <= 0) this.vn = this.ve = this.sn = this.se = this.an = this.ae = this.yawRate = 0;
      else if (this.vu <= 1e-6) this.vn = this.ve = 0;
    }
  }
}
