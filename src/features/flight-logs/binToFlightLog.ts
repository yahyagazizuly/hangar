/**
 * ArduPilot DataFlash log → Hangar's FlightLog, so the same viewer (track, charts, timeline) works for
 * `.BIN` files from the SD card or SITL (`.sitl/logs/*.BIN`).
 *
 * The log's many message streams (ATT 10–400 Hz, XKF1, BAT, RFND, OF, …) are resampled sample-and-hold onto
 * one ~10 Hz grid: each record carries the latest value of every stream at that instant. Mode changes become
 * the record `state` (flight-mode names, so the phase strip shows GUIDED → LAND …); MSG / ERR / EV / MODE /
 * ARM become a time-stamped message list; PARM becomes a name → value map.
 *
 * Only type imports from flightLog.ts, so this module (and dataflash.ts) also runs headless under Node.
 */
import { parseDataflash, type DataflashLog } from "./dataflash";
import type { DfEvent, DfInfo, DfRec, FlightLog, LogRec, LogStats } from "./flightLog";

// ---------------------------------------------------------------- ArduPilot enums

const COPTER_MODES: Record<number, string> = {
  0: "STABILIZE", 1: "ACRO", 2: "ALT_HOLD", 3: "AUTO", 4: "GUIDED", 5: "LOITER", 6: "RTL", 7: "CIRCLE",
  9: "LAND", 11: "DRIFT", 13: "SPORT", 14: "FLIP", 15: "AUTOTUNE", 16: "POSHOLD", 17: "BRAKE", 18: "THROW",
  19: "AVOID_ADSB", 20: "GUIDED_NOGPS", 21: "SMART_RTL", 22: "FLOWHOLD", 23: "FOLLOW", 24: "ZIGZAG",
  25: "SYSTEMID", 26: "AUTOROTATE", 27: "AUTO_RTL", 28: "TURTLE",
};
const PLANE_MODES: Record<number, string> = {
  0: "MANUAL", 1: "CIRCLE", 2: "STABILIZE", 3: "TRAINING", 4: "ACRO", 5: "FBWA", 6: "FBWB", 7: "CRUISE",
  8: "AUTOTUNE", 10: "AUTO", 11: "RTL", 12: "LOITER", 13: "TAKEOFF", 14: "AVOID_ADSB", 15: "GUIDED",
  17: "QSTABILIZE", 18: "QHOVER", 19: "QLOITER", 20: "QLAND", 21: "QRTL", 22: "QAUTOTUNE", 23: "QACRO", 24: "THERMAL",
};
const MODE_REASON: Record<number, string> = {
  0: "unknown", 1: "RC", 2: "GCS command", 3: "radio failsafe", 4: "battery failsafe", 5: "GCS failsafe",
  6: "EKF failsafe", 7: "GPS glitch", 8: "mission end", 9: "throttle land escape", 10: "fence breach",
  11: "terrain failsafe", 12: "brake timeout", 13: "flip complete", 14: "avoidance", 15: "avoidance recovery",
  16: "throw complete", 17: "terminate", 18: "toy mode", 19: "crash failsafe",
};
const EV_NAMES: Record<number, string> = {
  10: "Armed", 11: "Disarmed", 15: "Auto armed", 17: "Land complete (maybe)", 18: "Land complete",
  19: "Lost GPS", 21: "Flip start", 22: "Flip end", 25: "Set home", 28: "Not landed", 29: "Lost GPS cleared",
  41: "Fence enabled", 42: "Fence disabled", 43: "Acro trainer off", 44: "Acro trainer leveling",
  45: "Acro trainer limited", 46: "Gripper grab", 47: "Gripper release", 49: "Parachute disabled",
  50: "Parachute enabled", 51: "Parachute released", 52: "Landing gear deployed", 53: "Landing gear retracted",
  54: "Motors emergency stopped", 55: "Motors emergency stop cleared", 56: "Motors interlock disabled",
  57: "Motors interlock enabled", 58: "Rotor runup complete", 59: "Rotor speed below critical",
  60: "EKF altitude reset", 61: "Land cancelled by pilot", 62: "EKF yaw reset", 63: "ADSB avoidance enabled",
  64: "ADSB avoidance disabled", 65: "Proximity avoidance enabled", 66: "Proximity avoidance disabled",
  67: "GPS primary changed", 71: "ZigZag store A", 72: "ZigZag store B", 73: "Land repo active",
  74: "Standby enable", 75: "Standby disable", 80: "Fence floor enabled", 81: "Fence floor disabled",
  85: "EK3 source set primary", 86: "EK3 source set secondary", 87: "EK3 source set tertiary",
  90: "Airspeed primary changed", 163: "Surfaced", 164: "Not surfaced", 165: "Bottomed", 166: "Not bottomed",
};
const ERR_SUBSYS: Record<number, string> = {
  1: "MAIN", 2: "RADIO", 3: "COMPASS", 4: "OPTFLOW", 5: "FAILSAFE_RADIO", 6: "FAILSAFE_BATT", 7: "FAILSAFE_GPS",
  8: "FAILSAFE_GCS", 9: "FAILSAFE_FENCE", 10: "FLIGHT_MODE", 11: "GPS", 12: "CRASH_CHECK", 13: "FLIP",
  14: "AUTOTUNE", 15: "PARACHUTES", 16: "EKFCHECK", 17: "FAILSAFE_EKFINAV", 18: "BARO", 19: "CPU",
  20: "FAILSAFE_ADSB", 21: "TERRAIN", 22: "NAVIGATION", 23: "FAILSAFE_TERRAIN", 24: "EKF_PRIMARY",
  25: "THRUST_LOSS_CHECK", 26: "FAILSAFE_SENSORS", 27: "FAILSAFE_LEAK", 28: "PILOT_INPUT", 29: "FAILSAFE_VIBE",
  30: "INTERNAL_ERROR", 31: "FAILSAFE_DEADRECKON",
};
/** Rangefinder status: 0 not connected, 1 no data, 2 out of range low, 3 out of range high, 4 good. */
const RF_GOOD = 4;
const RF_HIGH = 3;
const ORIENT_DOWN = 25;

// ---------------------------------------------------------------- helpers

/** A time series (seconds on the log clock) + a forward-only cursor for sample-and-hold. */
class Track {
  i = -1;
  constructor(readonly t: Float64Array, readonly v: Float64Array) {}
  /** Latest value at or before t (NaN before the first sample). Calls must have non-decreasing t. */
  at(t: number) {
    const tt = this.t;
    while (this.i + 1 < tt.length && tt[this.i + 1] <= t) this.i++;
    return this.i < 0 ? NaN : this.v[this.i];
  }
  get length() {
    return this.t.length;
  }
}

function track(df: DataflashLog, type: string, field: string, sel?: { field: string; value: number }, t0 = 0): Track | null {
  if (!df.hasField(type, field)) return null;
  const tus = df.timeUS(type);
  const v = df.column(type, field);
  if (!tus.length || !v.length) return null;
  let keep: number[] | null = null;
  if (sel && df.hasField(type, sel.field)) {
    const s = df.column(type, sel.field);
    keep = [];
    for (let i = 0; i < s.length; i++) if (s[i] === sel.value) keep.push(i);
    if (!keep.length) return null;
  }
  const n = keep ? keep.length : v.length;
  const T = new Float64Array(n);
  const V = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const i = keep ? keep[k] : k;
    T[k] = tus[i] / 1e6 - t0;
    V[k] = v[i];
  }
  return new Track(T, V);
}

const fin = (v: number) => (Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------- conversion

export interface BinOptions {
  /** Target record rate, Hz (default 10). Long logs are thinned further to stay under maxRecords. */
  rate?: number;
  maxRecords?: number;
}

/** Parse a `.BIN` (bytes) straight into a FlightLog. */
export function parseBinLog(name: string, buf: ArrayBuffer | Uint8Array, opts?: BinOptions): FlightLog {
  return dataflashToFlightLog(name, parseDataflash(buf), opts);
}

export function dataflashToFlightLog(name: string, df: DataflashLog, opts: BinOptions = {}): FlightLog {
  const warnings: string[] = [];
  const counts = df.counts();

  // ---- the time base: span of the continuous streams (FMT/PARM have boot-time stamps)
  const timeline = ["ATT", "XKF1", "NKF1", "CTUN", "BAT", "BARO", "IMU", "POS", "RFND", "OF", "RATE"];
  let startUS = Infinity,
    endUS = -Infinity;
  for (const ty of timeline) {
    const t = df.timeUS(ty);
    if (!t.length) continue;
    startUS = Math.min(startUS, t[0]);
    endUS = Math.max(endUS, t[t.length - 1]);
  }
  if (!Number.isFinite(startUS)) {
    // No usual stream: fall back to every type that has TimeUS.
    for (const ty of Object.keys(counts)) {
      const t = df.timeUS(ty);
      if (!t.length) continue;
      startUS = Math.min(startUS, t[0]);
      endUS = Math.max(endUS, t[t.length - 1]);
    }
  }
  if (!Number.isFinite(startUS)) startUS = endUS = 0;
  const t0 = startUS / 1e6;
  const duration = Math.max(0, (endUS - startUS) / 1e6);

  // ---- vehicle / firmware (from the boot banner)
  const msgText = df.has("MSG") ? df.strings("MSG", "Message") : [];
  const banner = msgText.find((m) => /^(ArduCopter|ArduPlane|ArduRover|ArduSub|Blimp|AntennaTracker|ArduHeli)\b/.test(m)) ?? null;
  const vehicle = banner ? banner.split(" ")[0] : null;
  const modeNames = vehicle === "ArduPlane" ? PLANE_MODES : COPTER_MODES;
  const modeName = (n: number) => modeNames[n] ?? `MODE ${n}`;

  // ---- position / velocity: EKF3 (XKF1) or EKF2 (NKF1), core 0; else POS (GPS); else CTUN altitude only
  const ekf = df.has("XKF1") ? "XKF1" : df.has("NKF1") ? "NKF1" : null;
  const core0 = ekf && df.hasField(ekf, "C") ? { field: "C", value: 0 } : undefined;
  const pn = ekf ? track(df, ekf, "PN", core0, t0) : null;
  const pe = ekf ? track(df, ekf, "PE", core0, t0) : null;
  const pd = ekf ? track(df, ekf, "PD", core0, t0) : null;
  const vn = ekf ? track(df, ekf, "VN", core0, t0) : null;
  const ve = ekf ? track(df, ekf, "VE", core0, t0) : null;
  const vd = ekf ? track(df, ekf, "VD", core0, t0) : null;
  let lat: Track | null = null,
    lng: Track | null = null;
  if (!pn && df.has("POS")) {
    lat = track(df, "POS", "Lat", undefined, t0);
    lng = track(df, "POS", "Lng", undefined, t0);
  }
  const altCtun = track(df, "CTUN", "Alt", undefined, t0);
  const altPos = track(df, "POS", "RelHomeAlt", undefined, t0);
  if (!df.has("FMT")) warnings.push("Not an ArduPilot DataFlash log (no FMT messages found).");
  else if (!pn && !lat) warnings.push("No EKF position (XKF1/NKF1) or POS in this log — the track stays at the origin.");

  // ---- attitude, battery, sensors
  const roll = track(df, "ATT", "Roll", undefined, t0);
  const pitch = track(df, "ATT", "Pitch", undefined, t0);
  const yaw = track(df, "ATT", "Yaw", undefined, t0);
  const batInst = df.hasField("BAT", "Inst") ? { field: "Inst", value: 0 } : df.hasField("BAT", "Instance") ? { field: "Instance", value: 0 } : undefined;
  const batt = track(df, "BAT", "Volt", batInst, t0);
  const flowQ = track(df, "OF", "Qual", undefined, t0);

  // Rangefinders: downward (Orient 25) → rfnd chart; anything else is an obstacle sensor → ranges.
  type Rf = { id: string; down: boolean; dist: Track; stat: Track | null };
  const rfs: Rf[] = [];
  if (df.hasField("RFND", "Dist")) {
    const hasInst = df.hasField("RFND", "Instance");
    const insts = hasInst ? [...new Set(df.column("RFND", "Instance"))].sort((a, b) => a - b) : [0];
    for (const k of insts) {
      const sel = hasInst ? { field: "Instance", value: k } : undefined;
      const dist = track(df, "RFND", "Dist", sel, t0);
      if (!dist) continue;
      const orient = track(df, "RFND", "Orient", sel, t0);
      const down = !orient || orient.v[0] === ORIENT_DOWN;
      rfs.push({ id: `rfnd${k}`, down, dist, stat: track(df, "RFND", "Stat", sel, t0) });
    }
  }
  const obstacleRfs = rfs.filter((r) => !r.down);
  const downRf = rfs.find((r) => r.down) ?? null;

  // ---- mode and arming (low-rate, decoded as values)
  const mode = df.hasField("MODE", "ModeNum") ? track(df, "MODE", "ModeNum", undefined, t0) : track(df, "MODE", "Mode", undefined, t0);
  let armTrack: Track | null = track(df, "ARM", "ArmState", undefined, t0);
  if (!armTrack && df.has("EV")) {
    // Older logs: arming only shows up as EV 10 / 11.
    const ev = track(df, "EV", "Id", undefined, t0);
    if (ev) {
      const T: number[] = [],
        V: number[] = [];
      ev.v.forEach((id, i) => {
        if (id === 10 || id === 11) (T.push(ev.t[i]), V.push(id === 10 ? 1 : 0));
      });
      if (T.length) armTrack = new Track(Float64Array.from(T), Float64Array.from(V));
    }
  }
  // Before the first arming record: if that record is a disarm, the vehicle was armed.
  const armedBefore = armTrack && armTrack.length ? armTrack.v[0] === 0 : false;
  const firstMode = mode && mode.length ? modeName(mode.v[0]) : "UNKNOWN";

  // ---- resample onto the record grid
  const rate0 = opts.rate ?? 10;
  const maxRecs = opts.maxRecords ?? 30000;
  const rate = duration * rate0 > maxRecs ? maxRecs / duration : rate0;
  const nRec = Math.max(1, Math.floor(duration * rate) + 1);
  const recs: LogRec[] = [];
  let origin: [number, number] | null = null;
  let geo0: [number, number] | null = null;
  const deg = Math.PI / 180;
  for (let k = 0; k < nRec; k++) {
    const t = k === nRec - 1 ? duration : k / rate;
    // position
    let n = NaN,
      e = NaN;
    if (pn && pe) {
      n = pn.at(t);
      e = pe.at(t);
    } else if (lat && lng) {
      const la = lat.at(t),
        lo = lng.at(t);
      if (Number.isFinite(la) && Number.isFinite(lo) && (la !== 0 || lo !== 0)) {
        geo0 ??= [la, lo];
        n = (la - geo0[0]) * 111319.5;
        e = (lo - geo0[1]) * 111319.5 * Math.cos(geo0[0] * deg);
      }
    }
    if (!origin && Number.isFinite(n) && Number.isFinite(e)) origin = [n, e];
    const nn = origin && Number.isFinite(n) ? n - origin[0] : 0;
    const ee = origin && Number.isFinite(e) ? e - origin[1] : 0;
    let alt = pd ? -pd.at(t) : NaN;
    if (!Number.isFinite(alt) && altCtun) alt = altCtun.at(t);
    if (!Number.isFinite(alt) && altPos) alt = altPos.at(t);
    const vN = vn ? vn.at(t) : NaN,
      vE = ve ? ve.at(t) : NaN;

    const ranges: Record<string, number | null> = {};
    let minRange = Infinity;
    for (const r of obstacleRfs) {
      const d = r.dist.at(t);
      const s = r.stat ? r.stat.at(t) : RF_GOOD;
      const v = !Number.isFinite(d) ? null : s === RF_GOOD ? d : s === RF_HIGH ? Infinity : null;
      ranges[r.id] = v;
      if (v !== null && v < minRange) minRange = v;
    }
    let rfnd: number | null = null;
    if (downRf) {
      const d = downRf.dist.at(t);
      const s = downRf.stat ? downRf.stat.at(t) : RF_GOOD;
      rfnd = s === RF_GOOD ? fin(d) : null;
    }
    const a = armTrack ? armTrack.at(t) : NaN;
    const m = mode ? mode.at(t) : NaN;
    const dfr: DfRec = {
      armed: Number.isFinite(a) ? a > 0 : armedBefore,
      roll: (roll ? roll.at(t) : 0) * deg || 0,
      pitch: (pitch ? pitch.at(t) : 0) * deg || 0,
      climb: vd ? fin(-vd.at(t)) : null,
      rfnd,
      flowQ: flowQ ? fin(flowQ.at(t)) : null,
    };
    const bv = batt ? batt.at(t) : NaN;
    recs.push({
      t,
      n: nn,
      e: ee,
      alt,
      vh: Math.hypot(vN, vE),
      yaw: (yaw ? yaw.at(t) : 0) * deg || 0,
      batt: Number.isFinite(bv) && bv > 0 ? bv : null,
      state: Number.isFinite(m) ? modeName(m) : firstMode,
      ranges,
      minRange,
      ahead: Infinity,
      vCap: Infinity,
      carrot: null,
      route: null,
      goal: null,
      clearance: null,
      navErr: null,
      df: dfr,
    });
  }

  // ---- phases (mode segments)
  const phases: FlightLog["phases"] = [];
  for (const r of recs) {
    const last = phases[phases.length - 1];
    if (last && last.state === r.state) last.t1 = r.t;
    else {
      if (last) last.t1 = r.t;
      phases.push({ state: r.state, t0: r.t, t1: r.t });
    }
  }

  // ---- messages / events
  const messages: DfEvent[] = [];
  const rel = (us: number) => us / 1e6 - t0;
  if (df.has("MSG")) {
    const ts = df.timeUS("MSG");
    msgText.forEach((text, i) => {
      const lvl: DfEvent["lvl"] = /PreArm|Arm:|fail|error|crash|bad|lost|EKF.*(stop|reset)|thrust loss|vibration|potential/i.test(text)
        ? /crash|thrust loss|failsafe|Internal error/i.test(text)
          ? "bad"
          : "warn"
        : "info";
      messages.push({ t: rel(ts[i]), kind: "MSG", text, lvl });
    });
  }
  if (df.has("ERR")) {
    const ts = df.timeUS("ERR");
    const sub = df.column("ERR", "Subsys");
    const code = df.column("ERR", "ECode");
    ts.forEach((us, i) =>
      messages.push({
        t: rel(us),
        kind: "ERR",
        text: `${ERR_SUBSYS[sub[i]] ?? `subsystem ${sub[i]}`}: ${code[i] === 0 ? "cleared" : `error ${code[i]}`}`,
        lvl: code[i] === 0 ? "info" : "bad",
      }),
    );
  }
  const hasArm = df.has("ARM");
  if (df.has("EV")) {
    const ts = df.timeUS("EV");
    const ids = df.column("EV", "Id");
    ts.forEach((us, i) => {
      if (hasArm && (ids[i] === 10 || ids[i] === 11)) return; // reported by ARM below
      messages.push({ t: rel(us), kind: "EV", text: EV_NAMES[ids[i]] ?? `Event ${ids[i]}`, lvl: ids[i] === 54 ? "bad" : "info" });
    });
  }
  if (hasArm) {
    const ts = df.timeUS("ARM");
    const st = df.column("ARM", "ArmState");
    const forced = df.hasField("ARM", "Forced") ? df.column("ARM", "Forced") : null;
    ts.forEach((us, i) =>
      messages.push({
        t: rel(us),
        kind: "ARM",
        text: (st[i] ? "Armed" : "Disarmed") + (forced && forced[i] ? " (forced)" : ""),
        lvl: forced && forced[i] ? "warn" : "info",
      }),
    );
  }
  if (mode) {
    const rsn = df.hasField("MODE", "Rsn") ? df.column("MODE", "Rsn") : null;
    mode.v.forEach((m, i) =>
      messages.push({
        t: mode.t[i],
        kind: "MODE",
        text: `Mode ${modeName(m)}${rsn ? ` (${MODE_REASON[rsn[i]] ?? `reason ${rsn[i]}`})` : ""}`,
        lvl: rsn && [3, 4, 5, 6, 10, 11, 17, 19].includes(rsn[i]) ? "warn" : "info",
      }),
    );
  }
  messages.sort((a, b) => a.t - b.t);

  // ---- params (last value wins: params changed in flight are logged again)
  const params: Record<string, number> = {};
  if (df.has("PARM")) {
    const names = df.strings("PARM", "Name");
    const vals = df.column("PARM", "Value");
    names.forEach((nm, i) => (params[nm] = vals[i]));
  }

  // ---- stats
  let path = 0;
  for (let i = 1; i < recs.length; i++) path += Math.hypot(recs[i].n - recs[i - 1].n, recs[i].e - recs[i - 1].e);
  const last = recs[recs.length - 1];
  const batts = recs.map((r) => r.batt).filter((b): b is number => b !== null);
  let maxAlt = 0,
    maxSpeed = 0,
    minRange = Infinity;
  for (const r of recs) {
    if (Number.isFinite(r.alt)) maxAlt = Math.max(maxAlt, r.alt);
    if (Number.isFinite(r.vh)) maxSpeed = Math.max(maxSpeed, r.vh);
    if (r.df?.armed) minRange = Math.min(minRange, r.minRange);
  }
  const stats: LogStats = {
    duration,
    maxAlt,
    maxSpeed,
    path,
    straight: last ? Math.hypot(last.n, last.e) : 0,
    finalMiss: null,
    minRange,
    holdTime: 0,
    holds: 0,
    battStart: batts[0] ?? null,
    battEnd: batts[batts.length - 1] ?? null,
    battMin: batts.length ? Math.min(...batts) : null,
    rate: duration > 0 ? recs.length / duration : 0,
  };

  // ---- findings
  const findings: DfInfo["findings"] = [];
  const armedT = recs.filter((r) => r.df?.armed).length / Math.max(rate, 1e-9);
  findings.push(
    armedT > 0
      ? { lvl: "ok", text: `Armed for ${armedT.toFixed(1)} s of ${duration.toFixed(1)} s` }
      : { lvl: "warn", text: "The vehicle never armed in this log" },
  );
  const errs = messages.filter((m) => m.kind === "ERR" && m.lvl === "bad");
  if (errs.length) findings.push({ lvl: "bad", text: `${errs.length} error${errs.length > 1 ? "s" : ""}: ${[...new Set(errs.map((e) => e.text.split(":")[0]))].join(", ")}` });
  const prearm = messages.filter((m) => m.kind === "MSG" && /PreArm|Arm:/.test(m.text));
  if (prearm.length) findings.push({ lvl: "warn", text: `Arming checks failed: ${[...new Set(prearm.map((m) => m.text))].slice(0, 2).join("; ")}` });
  if (flowQ) {
    const fq = recs.filter((r) => r.df?.armed && r.df.flowQ !== null).map((r) => r.df!.flowQ!);
    if (fq.length) {
      const lo = fq.filter((q) => q < 50).length / fq.length;
      findings.push(
        lo > 0.2
          ? { lvl: "warn", text: `Optical flow quality < 50 for ${(lo * 100).toFixed(0)}% of armed time` }
          : { lvl: "ok", text: `Optical flow quality median ${fq.sort((a, b) => a - b)[fq.length >> 1].toFixed(0)}` },
      );
    }
  }
  if (downRf) {
    const armed = recs.filter((r) => r.df?.armed);
    const bad = armed.filter((r) => r.df!.rfnd === null).length;
    if (armed.length && bad / armed.length > 0.2)
      findings.push({ lvl: "warn", text: `Rangefinder had no valid reading for ${((bad / armed.length) * 100).toFixed(0)}% of armed time` });
  }
  if (stats.battMin !== null && params.BATT_LOW_VOLT > 0 && stats.battMin < params.BATT_LOW_VOLT)
    findings.push({ lvl: "bad", text: `Battery fell to ${stats.battMin.toFixed(2)} V, below BATT_LOW_VOLT ${params.BATT_LOW_VOLT} V` });
  const vibeClip = df.hasField("VIBE", "Clip") ? df.column("VIBE", "Clip") : df.hasField("VIBE", "Clip0") ? df.column("VIBE", "Clip0") : null;
  if (vibeClip && vibeClip.length && vibeClip[vibeClip.length - 1] - vibeClip[0] > 0)
    findings.push({ lvl: "warn", text: `Accelerometer clipping: ${vibeClip[vibeClip.length - 1] - vibeClip[0]} events` });
  if (Number.isFinite(minRange) && minRange < 0.6)
    findings.push({ lvl: minRange < 0.35 ? "bad" : "warn", text: `Closest obstacle echo while armed ${minRange.toFixed(2)} m` });

  // ---- parser health
  const ps = df.stats;
  if (ps.skippedBytes) warnings.push(`Skipped ${ps.skippedBytes} corrupt byte${ps.skippedBytes > 1 ? "s" : ""} (${ps.resyncs} resync${ps.resyncs > 1 ? "s" : ""}).`);
  if (ps.truncatedTail > 0) findings.push({ lvl: "warn", text: `Last message cut off (${ps.truncatedTail} B) — the log was not closed cleanly` });
  if (df.has("FMT") && duration === 0) warnings.push("The log has no timed data.");

  const df_: DfInfo = {
    firmware: banner,
    vehicle,
    params,
    messages,
    typeCounts: counts,
    findings,
    bytes: ps.bytes,
    skippedBytes: ps.skippedBytes,
    rate,
  };
  const sensors = obstacleRfs.map((r) => r.id);
  return { name, source: "dataflash", recs, sensors, stats, phases, warnings, df: df_ };
}

/** True for file names the DataFlash importer handles. */
export const isBinLogName = (name: string) => /\.bin$/i.test(name);
