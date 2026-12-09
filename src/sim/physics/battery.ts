/**
 * 4S1P Li-ion pack (Tenpower 50XG 21700) and what its voltage does to the motors.
 *
 * Cell model: open-circuit voltage from the state of charge, an ohmic resistance and one RC pair
 * (polarisation, ~15 s), both growing at low charge and with age. Under load the pack sags; the
 * lower the voltage, the slower the motors spin up (longer response lag) and the less thrust is
 * left above hover.
 */
import { clamp } from "../rng";

const OCV: [number, number][] = [
  [0, 3.0], [0.05, 3.27], [0.1, 3.38], [0.2, 3.5], [0.3, 3.58], [0.4, 3.65], [0.5, 3.71],
  [0.6, 3.79], [0.7, 3.88], [0.8, 3.97], [0.9, 4.07], [1, 4.18],
];

export function ocv(soc: number) {
  const s = clamp(soc, 0, 1);
  for (let i = 1; i < OCV.length; i++) {
    if (s <= OCV[i][0]) {
      const [a, va] = OCV[i - 1];
      const [b, vb] = OCV[i];
      return va + ((vb - va) * (s - a)) / (b - a);
    }
  }
  return OCV[OCV.length - 1][1];
}

const RHO = 1.225;
const FM = 0.55; // rotor figure of merit
const ETA = 0.8; // motor + ESC efficiency
const V_REF = 16.0; // voltage the response numbers below are quoted at
const TAU_MOTOR_REF = 0.028; // s, motor + ESC spin-up time constant at V_REF
const TMAX_REF_N = 4 * 8.8; // total static thrust at full throttle and 16.8 V

// Li-ion (not LiPo) failsafe levels: ArduPilot BATT_LOW_VOLT / BATT_CRT_VOLT divided by the cells.
export const BATT_LOW_V_CELL = 3.3;
export const BATT_CRIT_V_CELL = 3.1;

export class Battery {
  soc: number;
  v1 = 0; // polarisation voltage per cell
  current = 0;
  voltage: number;
  usedMah = 0;
  minVoltage: number;

  constructor(public cells: number, public capacityMah: number, socStart: number, public age: number) {
    this.soc = clamp(socStart, 0.01, 1);
    this.voltage = this.cells * ocv(this.soc);
    this.minVoltage = this.voltage;
  }

  private r0() {
    const low = 1 + 1.6 * Math.max(0, 0.2 - this.soc) / 0.2;
    return 0.0105 * this.age * low;
  }

  step(current: number, dt: number) {
    this.current = current;
    const r1 = 0.0065 * this.age;
    const tau = 15;
    this.v1 += ((current * r1 - this.v1) * dt) / tau;
    this.soc = Math.max(0, this.soc - (current * dt) / 3600 / (this.capacityMah / 1000));
    this.usedMah += (current * dt) / 3.6;
    this.voltage = this.cells * Math.max(2.5, ocv(this.soc) - current * this.r0() - this.v1);
    this.minVoltage = Math.min(this.minVoltage, this.voltage);
  }

  get cellV() {
    return this.voltage / this.cells;
  }

  /** Voltage at rest (what the sag hides). */
  get restV() {
    return this.cells * ocv(this.soc);
  }

  /** Motor spin-up time constant at the present voltage, s. */
  motorTau() {
    const v = Math.max(9, this.voltage);
    return TAU_MOTOR_REF * Math.pow(V_REF / v, 2.2);
  }

  /** Total thrust available at full throttle, N. */
  maxThrust() {
    return TMAX_REF_N * Math.pow(Math.max(0, this.voltage) / 16.8, 2);
  }
}

/** Electrical power for a given total thrust (momentum theory with figure of merit), W. */
export function rotorPower(thrustN: number, propIn: number, rotors = 4) {
  const r = (propIn * 0.0254) / 2;
  const area = rotors * Math.PI * r * r;
  const ideal = Math.pow(Math.max(0, thrustN), 1.5) / Math.sqrt(2 * RHO * area);
  return ideal / (FM * ETA);
}

/** Induced velocity in hover, m/s. */
export function inducedVelocity(massKg: number, propIn: number, rotors = 4) {
  const r = (propIn * 0.0254) / 2;
  const area = rotors * Math.PI * r * r;
  return Math.sqrt((massKg * 9.81) / (2 * RHO * area));
}
