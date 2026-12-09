/**
 * Drone Builder physics: pure functions, no UI.
 *
 * Model (deliberately simple, all values approximate):
 *  - Motor: a bench-test point (full-throttle thrust T₀ and current I₀ at a test voltage V₀) for the
 *    chosen prop, or the nearest prop scaled by the prop's aerodynamic load. At another voltage
 *    rpm ∝ V, so thrust ∝ V² and current ∝ V².
 *  - Electrical power for a thrust T (per motor): P(T) = V₀ · (I_loss + (I₀ − I_loss) · (T/T₀)^1.5).
 *    The ^1.5 is momentum theory (P ∝ T^1.5); I_loss models iron/friction losses that bench tables
 *    measured at high throttle hide. Aerodynamic power does not depend on the pack voltage.
 *  - Throttle → thrust follows ArduPilot's MOT_THST_EXPO curve: T/Tmax = (1 − e)·u + e·u².
 *  - Battery: open-circuit voltage minus I·R sag; usable capacity 80 % for LiPo, ~90 % for Li-ion
 *    minus what the sag costs at the cutoff (Li-ion has a high internal resistance).
 *  - Avionics (FC, companion, sensors) go through ~88 % efficient regulators.
 */
import {
  findBattery,
  findCompanion,
  findFc,
  findFrame,
  findMotor,
  findProp,
  findSensor,
  propLoad,
  PROPS,
  wheelbaseOf,
  type BatteryPart,
  type Build,
  type MotorPart,
  type PropPart,
} from "./catalog";

const REG_EFF = 0.88; // 5 V / 12 V regulator efficiency
const BENCH_V_CELL = 4.0; // bench supply voltage per cell used by thrust tables
const MIN_PROP_GAP_MM = 6; // tip-to-tip clearance between neighbouring props

export type WarnLevel = "error" | "warn" | "info";
export interface Warning {
  level: WarnLevel;
  text: string;
}

export interface MassItem {
  key: "frame" | "motors" | "props" | "battery" | "fc" | "companion" | "sensors" | "misc";
  label: string;
  g: number;
}

export interface Stats {
  massItems: MassItem[];
  auwG: number;
  /** Whole-pack voltages, V. */
  vNominal: number;
  vFull: number;
  vHover: number; // loaded, mid-flight
  vFullThrottle: number; // loaded at full throttle, fresh pack
  /** Total static thrust at full throttle (all motors), g. */
  thrustNominalG: number; // at nominal pack voltage, no sag
  thrustSagG: number; // fresh pack, sagging under the full-throttle current
  twr: number; // thrustNominalG / AUW
  twrSag: number;
  hoverThrottle: number; // 0..1 (≈ MOT_THST_HOVER)
  hoverCurrentA: number;
  hoverPowerW: number;
  avionicsW: number;
  usableMah: number;
  usableFrac: number;
  flightTimeMin: number;
  /** Full-throttle pack current (fresh pack, with sag), A. */
  maxCurrentA: number;
  batteryMaxA: number;
  /** Full-throttle current per motor on a fresh pack (what the ESC must survive), A. */
  motorMaxA: number;
  escContA: number;
  escBurstA: number;
  wheelbaseMm: number;
  propGapMm: number;
  priceUsd: number;
  /** True when the thrust table had to be extrapolated to another prop. */
  thrustEstimated: boolean;
  warnings: Warning[];
}

export interface CalcOptions {
  /** Use this all-up weight instead of the parts sum (e.g. the measured mass_g from drone.yaml). */
  massOverrideG?: number;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Full-throttle bench point for a motor + prop, scaled from the nearest tested prop if needed. */
export function thrustPoint(motor: MotorPart, prop: PropPart) {
  const exact = motor.table.find((t) => t.prop === prop.id);
  if (exact) return { thrustG: exact.thrustG, currentA: exact.currentA, vTest: exact.cells * BENCH_V_CELL, estimated: false };
  // Nearest tested prop by load; heavier props pull more current and give more (but less per amp) thrust.
  const pts = motor.table
    .map((t) => ({ t, p: PROPS.find((p) => p.id === t.prop) }))
    .filter((x): x is { t: (typeof motor.table)[number]; p: PropPart } => !!x.p);
  const L = propLoad(prop);
  pts.sort((a, b) => Math.abs(Math.log(propLoad(a.p) / L)) - Math.abs(Math.log(propLoad(b.p) / L)));
  const ref = pts[0];
  const k = L / propLoad(ref.p);
  const dk = prop.diameterIn / ref.p.diameterIn;
  return {
    thrustG: ref.t.thrustG * k ** 0.35 * dk ** 0.6,
    currentA: ref.t.currentA * k ** 0.8,
    vTest: ref.t.cells * BENCH_V_CELL,
    estimated: true,
  };
}

/** Throttle (0..1) needed for a thrust fraction with ArduPilot's MOT_THST_EXPO curve. */
export function throttleFor(frac: number, expo: number) {
  const f = clamp(frac, 0, 1);
  if (expo <= 0) return f;
  return (-(1 - expo) + Math.sqrt((1 - expo) ** 2 + 4 * expo * f)) / (2 * expo);
}

/** Per-cell voltages for the chemistry. */
function cellV(b: BatteryPart) {
  return b.chemistry === "lipo"
    ? { full: 4.2, nominal: 3.7, avg: 3.8 } // average open-circuit voltage over a flight
    : { full: 4.2, nominal: 3.6, avg: 3.7 };
}

export function computeStats(build: Build, opts: CalcOptions = {}): Stats | null {
  const frame = findFrame(build.frame);
  const motor = findMotor(build.motor);
  const prop = findProp(build.prop);
  const bat = findBattery(build.battery);
  const fc = findFc(build.fc);
  if (!frame || !motor || !prop || !bat || !fc) return null;
  const comp = findCompanion(build.companion);
  const sensors = Object.entries(build.sensors)
    .map(([id, n]) => ({ part: findSensor(id), n }))
    .filter((s): s is { part: NonNullable<ReturnType<typeof findSensor>>; n: number } => !!s.part && s.n > 0);
  const nMotors = 4;
  const warnings: Warning[] = [];

  // ---- mass
  const sensorG = sensors.reduce((a, s) => a + s.part.massG * s.n, 0);
  const massItems: MassItem[] = [
    { key: "frame", label: "Frame", g: frame.massG },
    { key: "motors", label: "Motors", g: motor.massG * nMotors },
    { key: "props", label: "Props", g: prop.massG * nMotors },
    { key: "battery", label: "Battery", g: bat.massG },
    { key: "fc", label: "FC / ESC", g: fc.massG },
    { key: "companion", label: "Companion", g: comp?.massG ?? 0 },
    { key: "sensors", label: "Sensors", g: sensorG },
    { key: "misc", label: "Wiring & misc", g: Math.max(0, build.miscG) },
  ];
  const partsG = massItems.reduce((a, m) => a + m.g, 0);
  const auwG = opts.massOverrideG && opts.massOverrideG > 0 ? opts.massOverrideG : partsG;

  // ---- avionics power (through regulators)
  const sensorW = sensors.reduce((a, s) => a + s.part.powerW * s.n, 0);
  const avionicsW = (fc.powerW + (comp?.powerW ?? 0) + sensorW) / REG_EFF;

  // ---- battery
  const cv = cellV(bat);
  const rTotal = (bat.cells * bat.irMohm) / 1000 + 0.005; // pack + ~5 mΩ of wiring / connector, Ω
  const vNominal = bat.cells * cv.nominal;
  const vFull = bat.cells * cv.full;
  const vAvgOc = bat.cells * cv.avg;

  // ---- motor model
  const tp = thrustPoint(motor, prop);
  const tMaxAt = (v: number) => tp.thrustG * (v / tp.vTest) ** 2; // per motor, g
  const iMaxAt = (v: number) => tp.currentA * (v / tp.vTest) ** 2; // per motor, A
  const motorPower = (tG: number) => {
    const f = Math.max(0, tG / tp.thrustG);
    return tp.vTest * (motor.lossA + Math.max(0, tp.currentA - motor.lossA) * f ** 1.5);
  };

  // ---- hover (mid-flight average voltage, with sag)
  const hoverPerMotor = auwG / nMotors;
  const hoverPowerW = motorPower(hoverPerMotor) * nMotors + avionicsW;
  let vHover = vAvgOc;
  let hoverCurrentA = hoverPowerW / vHover;
  for (let i = 0; i < 30; i++) {
    vHover = Math.max(vAvgOc * 0.5, vAvgOc - hoverCurrentA * rTotal);
    hoverCurrentA = hoverPowerW / vHover;
  }
  const hoverFrac = hoverPerMotor / tMaxAt(vHover);
  const hoverThrottle = throttleFor(hoverFrac, motor.thrustExpo);

  // ---- usable capacity and flight time
  let usableFrac: number;
  if (bat.chemistry === "lipo") usableFrac = 0.8;
  else {
    // Li-ion: ~90 % down to ~3.0 V at rest, minus the charge left when the loaded voltage hits the cutoff
    // (OCV slope near empty ≈ 1.5 V per 100 % SoC).
    const sagCell = (hoverCurrentA * bat.irMohm) / 1000; // irMohm is per series group
    usableFrac = clamp(0.9 - sagCell / 1.5, 0.55, 0.9);
  }
  const usableMah = bat.capacityMah * usableFrac;
  const flightTimeMin = (usableMah / 1000 / hoverCurrentA) * 60;

  // ---- full throttle (fresh pack, sagging)
  const avionicsPeakW = (fc.powerW + (comp?.peakW ?? 0) + sensorW) / REG_EFF;
  let vFT = vFull;
  let maxCurrentA = 0;
  for (let i = 0; i < 40; i++) {
    maxCurrentA = iMaxAt(vFT) * nMotors + avionicsPeakW / vFT;
    vFT = 0.5 * vFT + 0.5 * Math.max(vFull * 0.4, vFull - maxCurrentA * rTotal); // damped fixed point
  }
  maxCurrentA = iMaxAt(vFT) * nMotors + avionicsPeakW / vFT;
  const thrustNominalG = tMaxAt(vNominal) * nMotors;
  const thrustSagG = tMaxAt(vFT) * nMotors;
  const motorMaxA = iMaxAt(vFull); // ESC worst case: fresh pack, no sag credit
  const twr = thrustNominalG / auwG;
  const twrSag = thrustSagG / auwG;

  // ---- geometry
  const wheelbaseMm = wheelbaseOf(frame);
  const neighbourMm = Math.min(frame.spanMm[0], frame.spanMm[1]);
  const propGapMm = neighbourMm - prop.diameterIn * 25.4;

  // ---- price
  const price = (p?: { priceUsd?: number }, n = 1) => (p?.priceUsd ?? 0) * n;
  const priceUsd =
    price(frame) +
    price(motor, nMotors) +
    price(prop, nMotors * 2) + // props come in sets; count one spare set
    price(bat) +
    price(fc) +
    price(comp) +
    sensors.reduce((a, s) => a + price(s.part, s.n), 0);

  // ---- warnings
  const w = (level: WarnLevel, text: string) => warnings.push({ level, text });
  if (bat.cells < fc.cellRange[0] || bat.cells > fc.cellRange[1])
    w("error", `${bat.cells}S battery is outside the FC/ESC rating (${fc.cellRange[0]}–${fc.cellRange[1]}S).`);
  if (bat.cells > motor.cellRange[1])
    w("error", `${bat.cells}S is too much for ${motor.kv} KV motors (rated ${motor.cellRange[0]}–${motor.cellRange[1]}S): over-current and heat.`);
  else if (bat.cells < motor.cellRange[0])
    w("warn", `${bat.cells}S is below the ${motor.kv} KV motors' range (${motor.cellRange[0]}–${motor.cellRange[1]}S): sluggish, low thrust.`);
  if (prop.diameterIn < motor.propRangeIn[0] || prop.diameterIn > motor.propRangeIn[1])
    w("warn", `${prop.diameterIn}" props don't suit ${motor.stator} motors (${motor.propRangeIn[0]}–${motor.propRangeIn[1]}").`);
  if (propGapMm < 0) w("error", `Props don't fit: ${prop.diameterIn}" discs overlap by ${(-propGapMm).toFixed(0)} mm on this frame.`);
  else if (propGapMm < MIN_PROP_GAP_MM) w("warn", `Props nearly touch: only ${propGapMm.toFixed(0)} mm between neighbouring tips.`);
  if (prop.diameterIn > frame.maxPropIn + 0.05) w("warn", `Frame is rated for props up to ${frame.maxPropIn}".`);
  if (twrSag < 2) w("error", `Underpowered: thrust-to-weight ${twrSag.toFixed(1)} under load (needs ≥ 2, ideally ≥ 3).`);
  else if (twrSag < 3) w("warn", `Thrust-to-weight ${twrSag.toFixed(1)} under load: fine for gentle flight, little margin for wind.`);
  if (hoverThrottle > 0.75) w("error", `Hover throttle ${(hoverThrottle * 100).toFixed(0)} %: almost no control headroom.`);
  else if (hoverThrottle > 0.55) w("warn", `Hover throttle ${(hoverThrottle * 100).toFixed(0)} %: limited headroom (aim for < 50 %).`);
  if (auwG > frame.maxAuwG) w("warn", `Too heavy for the frame: ${Math.round(auwG)} g vs ~${frame.maxAuwG} g class limit.`);
  if (hoverCurrentA > bat.maxContA)
    w("error", `Battery overcurrent in hover: ${hoverCurrentA.toFixed(0)} A vs ${bat.maxContA} A continuous.`);
  else if (maxCurrentA > bat.maxContA * 1.05)
    w(
      "warn",
      `Full throttle draws ~${maxCurrentA.toFixed(0)} A, the pack is rated ${bat.maxContA} A continuous — limit it (MOT_BAT_CURR_MAX) or use a stronger pack.`,
    );
  if (motorMaxA > fc.escBurstA) w("error", `ESC overcurrent: ${motorMaxA.toFixed(0)} A per motor at full throttle vs ${fc.escBurstA} A burst.`);
  else if (motorMaxA > fc.escContA) w("warn", `ESC at its limit: ${motorMaxA.toFixed(0)} A per motor vs ${fc.escContA} A continuous (bursts only).`);
  if (motorMaxA > motor.maxCurrentA * 1.05) w("warn", `Motor over its rating: ${motorMaxA.toFixed(0)} A vs ${motor.maxCurrentA} A peak.`);
  if (flightTimeMin < 5) w("warn", `Short flight time: ~${flightTimeMin.toFixed(1)} min hover.`);
  const comp5vA = comp ? comp.peakW / 5 : 0;
  if (comp && comp5vA > fc.becA)
    w("info", `${comp.name} needs ~${comp5vA.toFixed(1)} A at 5 V — power it from a dedicated buck converter (FC BEC: ${fc.becA} A).`);
  const has = (id: string) => (build.sensors[id] ?? 0) > 0;
  if (has("hailo-8l") && build.companion !== "rpi5") w("error", "Hailo-8L AI HAT+ needs a Raspberry Pi 5 (PCIe).");
  if ((has("picam3") || has("picam3-wide")) && !comp) w("warn", "Camera selected but no companion computer to run it.");
  if (!has("mtf-02p")) w("info", "No optical-flow sensor: GPS-less position hold (FLOWHOLD / EKF flow) won't work.");
  if ((build.sensors["vl53l0x"] ?? 0) + (build.sensors["vl53l1x"] ?? 0) > 1)
    w("info", "Several VL53 sensors share I²C address 0x29: use a TCA9548A mux or XSHUT re-addressing.");
  if ((build.sensors["hc-sr04"] ?? 0) > 1) w("info", "Fire the HC-SR04s one after another to avoid ultrasonic crosstalk.");
  if (tp.estimated) w("info", `No bench data for ${motor.stator} ${motor.kv} KV with ${prop.name}: thrust extrapolated.`);

  return {
    massItems,
    auwG,
    vNominal,
    vFull,
    vHover,
    vFullThrottle: vFT,
    thrustNominalG,
    thrustSagG,
    twr,
    twrSag,
    hoverThrottle,
    hoverCurrentA,
    hoverPowerW,
    avionicsW,
    usableMah,
    usableFrac,
    flightTimeMin,
    maxCurrentA,
    batteryMaxA: bat.maxContA,
    motorMaxA,
    escContA: fc.escContA,
    escBurstA: fc.escBurstA,
    wheelbaseMm,
    propGapMm,
    priceUsd,
    thrustEstimated: tp.estimated,
    warnings,
  };
}
