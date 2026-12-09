/**
 * Parameter health checks for this drone (GPS-less optical-flow 5" quad, Pi companion in GUIDED, no RC, 4S Li-ion).
 *
 * A rule is a plain function `(ctx) => Finding[]`; add a new one to RULES and it shows up in the editor's Health
 * strip, the side panel and the self-test. Rules read *effective* values (`ctx.get`): the file's value, or the
 * firmware default when the file does not set it — that is what the FC will actually run with after loading
 * the file onto a fresh board.
 */
import { docFor, LEGACY_NAMES, PARAM_DOCS, type ParamDoc } from "./paramDocs";
import { KNOWN_NAMES, KNOWN_NAME_LIST } from "./knownNames";
import { entries, formatValue, type ParmDoc, type ParmEntry } from "./parm";

export type Severity = "error" | "warn" | "info";

export type Fix =
  | { kind: "set"; name: string; value: number }
  | { kind: "rename"; from: string; to: string; value?: number }
  | { kind: "remove"; name: string; line: number };

export type Finding = {
  id: string;
  severity: Severity;
  /** Parameters the finding is about (first one is the primary). */
  params: string[];
  title: string;
  detail: string;
  fix?: Fix;
  /** Line index in the file, when the finding points at one assignment. */
  line?: number;
};

/** What we know about the airframe. Rules read thresholds from here instead of hard-coding them. */
export const PROFILE = {
  cells: 4,
  chemistry: "Li-ion",
  lowPerCell: 3.3,
  critPerCell: 3.1,
  hasGps: false,
  hasRc: false,
  companionSerial: 4,
  companionBaud: 921,
  /** MicoAir MTF-02P ToF range as we understand the datasheet (~8 m) — verify for your unit. */
  rangefinderMaxM: 8,
  flowTypeReal: 7, // MSP
  rangefinderTypeReal: 32, // MSP
};

export type LintCtx = {
  doc: ParmDoc;
  list: ParmEntry[];
  /** Values set in the file (last assignment wins). */
  file: Map<string, number>;
  /** Effective value: file → documented default → undefined. */
  get: (name: string) => number | undefined;
  has: (name: string) => boolean;
  /** File configures the simulator (has SIM_* parameters). */
  sitl: boolean;
};

export type Rule = (c: LintCtx) => Finding[];

const v = (n: number | undefined) => (n === undefined ? "unset" : formatValue(n));
const set = (name: string, value: number): Fix => ({ kind: "set", name, value });

// ------------------------------------------------------------------ rules

/** No GPS on board: GPS must be off and no EKF source may point at it. */
const gpsSources: Rule = (c) => {
  if (PROFILE.hasGps) return [];
  const out: Finding[] = [];
  if (c.get("GPS1_TYPE") !== 0 && !c.has("GPS_TYPE"))
    out.push({
      id: "gps-enabled",
      severity: "warn",
      params: ["GPS1_TYPE"],
      title: "GPS is not disabled",
      detail: `GPS1_TYPE is ${v(c.get("GPS1_TYPE"))}${c.has("GPS1_TYPE") ? "" : " (firmware default AUTO)"}. This drone has no GPS: the FC keeps probing ports and GPS arming checks can block arming.`,
      fix: set("GPS1_TYPE", 0),
    });
  const want: Record<string, [number, string]> = {
    EK3_SRC1_POSXY: [0, "optical flow gives velocity only; the EKF integrates it into a relative position"],
    EK3_SRC1_VELZ: [0, "no GPS vertical velocity exists"],
  };
  for (const [name, [good, why]] of Object.entries(want)) {
    const val = c.get(name);
    if (val === 3)
      out.push({
        id: `gps-src-${name}`,
        severity: "error",
        params: [name, "GPS1_TYPE"],
        title: `${name} uses GPS, but there is no GPS`,
        detail: `${name} = 3 (GPS)${c.has(name) ? "" : " by default"}. The EKF will wait forever for a GPS and never get a horizontal position — set ${good}: ${why}.`,
        fix: set(name, good),
      });
  }
  const yaw = c.get("EK3_SRC1_YAW");
  if (yaw === 2 || yaw === 3 || yaw === 8)
    out.push({
      id: "gps-src-yaw",
      severity: "error",
      params: ["EK3_SRC1_YAW"],
      title: "Yaw source needs GPS",
      detail: `EK3_SRC1_YAW = ${yaw} relies on GPS (dual-antenna or GSF). Without GPS use 1 (Compass).`,
      fix: set("EK3_SRC1_YAW", 1),
    });
  if (c.get("EK3_SRC1_YAW") === 1 && c.get("COMPASS_USE") === 0)
    out.push({
      id: "yaw-no-compass",
      severity: "error",
      params: ["COMPASS_USE", "EK3_SRC1_YAW"],
      title: "Yaw from compass, but compass disabled",
      detail: "EK3_SRC1_YAW = 1 (Compass) while COMPASS_USE = 0 leaves the EKF without a yaw reference.",
      fix: set("COMPASS_USE", 1),
    });
  return out;
};

/** Optical flow ⇄ EKF velocity source ⇄ rangefinder must agree. */
const flowChain: Rule = (c) => {
  const out: Finding[] = [];
  const flow = c.get("FLOW_TYPE") ?? 0;
  const velxy = c.get("EK3_SRC1_VELXY");
  if (flow !== 0 && velxy !== 5 && c.get("EK3_SRC2_VELXY") !== 5 && c.get("EK3_SRC3_VELXY") !== 5)
    out.push({
      id: "flow-unused",
      severity: PROFILE.hasGps ? "warn" : "error",
      params: ["EK3_SRC1_VELXY", "FLOW_TYPE"],
      title: "Optical flow is configured but the EKF does not use it",
      detail: `FLOW_TYPE = ${flow} but EK3_SRC1_VELXY = ${v(velxy)}${c.has("EK3_SRC1_VELXY") ? "" : " (default GPS)"}. Horizontal velocity must come from flow (5) on a GPS-less drone.`,
      fix: set("EK3_SRC1_VELXY", 5),
    });
  if (velxy === 5 && flow === 0)
    out.push({
      id: "flow-missing",
      severity: "error",
      params: ["FLOW_TYPE", "EK3_SRC1_VELXY"],
      title: "EKF expects optical flow, but no flow sensor is configured",
      detail: `EK3_SRC1_VELXY = 5 (OpticalFlow) with FLOW_TYPE = 0. ${c.sitl ? "In SITL use FLOW_TYPE 10 with SIM_FLOW_ENABLE 1." : "The MTF-02P over MSP is FLOW_TYPE 7."}`,
      fix: set("FLOW_TYPE", c.sitl ? 10 : PROFILE.flowTypeReal),
    });
  if (velxy === 5 && (c.get("EK3_FLOW_USE") ?? 1) !== 1)
    out.push({
      id: "flow-use",
      severity: "error",
      params: ["EK3_FLOW_USE"],
      title: "EK3_FLOW_USE does not allow navigation",
      detail: `EK3_FLOW_USE = ${v(c.get("EK3_FLOW_USE"))}; flow is only fused for navigation when it is 1.`,
      fix: set("EK3_FLOW_USE", 1),
    });
  const usesFlow = velxy === 5 || flow !== 0;
  if (usesFlow && (c.get("RNGFND1_TYPE") ?? 0) === 0)
    out.push({
      id: "flow-no-range",
      severity: "error",
      params: ["RNGFND1_TYPE"],
      title: "Optical flow without a rangefinder",
      detail: "Flow measures angular rate; the EKF needs height above ground to turn it into velocity. Configure the downward rangefinder (MTF-02P lidar part).",
      fix: set("RNGFND1_TYPE", c.sitl ? 100 : PROFILE.rangefinderTypeReal),
    });
  if (c.sitl && flow === 10 && c.get("SIM_FLOW_ENABLE") === 0)
    out.push({
      id: "sim-flow-off",
      severity: "error",
      params: ["SIM_FLOW_ENABLE"],
      title: "SITL flow sensor is disabled",
      detail: "FLOW_TYPE = 10 (SITL) needs SIM_FLOW_ENABLE = 1, otherwise the simulated sensor sends nothing.",
      fix: set("SIM_FLOW_ENABLE", 1),
    });
  if (!c.sitl && flow === 10)
    out.push({
      id: "flow-sitl-real",
      severity: "warn",
      params: ["FLOW_TYPE"],
      title: "FLOW_TYPE 10 only exists in SITL",
      detail: "This file has no SIM_* parameters, so it looks like a real-drone file. The MTF-02P is FLOW_TYPE 7 (MSP).",
      fix: set("FLOW_TYPE", PROFILE.flowTypeReal),
    });
  return out;
};

const rangefinder: Rule = (c) => {
  const out: Finding[] = [];
  if ((c.get("RNGFND1_TYPE") ?? 0) === 0) return out;
  const orient = c.get("RNGFND1_ORIENT");
  if (orient !== 25)
    out.push({
      id: "rng-orient",
      severity: "error",
      params: ["RNGFND1_ORIENT"],
      title: "Rangefinder is not pointing down",
      detail: `RNGFND1_ORIENT = ${v(orient)}. Only a downward (25) rangefinder is used for flow scaling and height.`,
      fix: set("RNGFND1_ORIENT", 25),
    });
  const max = c.get("RNGFND1_MAX");
  if (max !== undefined && max > PROFILE.rangefinderMaxM)
    out.push({
      id: "rng-max",
      severity: "warn",
      params: ["RNGFND1_MAX"],
      title: "RNGFND1_MAX beyond the MTF-02P range",
      detail: `RNGFND1_MAX = ${v(max)} m; the MTF-02P lidar is specified to about ${PROFILE.rangefinderMaxM} m (verify your datasheet). Readings near the limit are noisy and would be trusted by the EKF.`,
      fix: set("RNGFND1_MAX", PROFILE.rangefinderMaxM),
    });
  const min = c.get("RNGFND1_MIN");
  if (max !== undefined && min !== undefined && min >= max)
    out.push({
      id: "rng-minmax",
      severity: "error",
      params: ["RNGFND1_MIN", "RNGFND1_MAX"],
      title: "RNGFND1_MIN is not below RNGFND1_MAX",
      detail: `MIN ${v(min)} m ≥ MAX ${v(max)} m: every reading is out of range.`,
    });
  if (c.sitl && c.get("RNGFND1_TYPE") === 1 && c.has("SIM_SONAR_SCALE") && c.get("SIM_SONAR_SCALE") !== c.get("RNGFND1_SCALING"))
    out.push({
      id: "rng-sim-scale",
      severity: "warn",
      params: ["RNGFND1_SCALING", "SIM_SONAR_SCALE"],
      title: "Analog rangefinder scale differs from the simulated one",
      detail: `RNGFND1_SCALING ${v(c.get("RNGFND1_SCALING"))} ≠ SIM_SONAR_SCALE ${v(c.get("SIM_SONAR_SCALE"))}; distances will be wrong.`,
      fix: set("RNGFND1_SCALING", c.get("SIM_SONAR_SCALE")!),
    });
  return out;
};

/** The Pi talks MAVLink2 on SERIAL4 at 921600. */
const companionLink: Rule = (c) => {
  const n = PROFILE.companionSerial;
  const P = `SERIAL${n}_PROTOCOL`,
    B = `SERIAL${n}_BAUD`;
  // SITL routes SERIALn to TCP; baud is meaningless there, so only check when the file sets them.
  if (c.sitl && !c.has(P) && !c.has(B)) return [];
  const out: Finding[] = [];
  const proto = c.get(P);
  if (!c.has(P))
    out.push({
      id: "companion-unset",
      severity: "info",
      params: [P],
      title: `Companion port SERIAL${n} is not configured in this file`,
      detail: `The Raspberry Pi connects to SERIAL${n}. Without ${P} = 2 the board default applies (often GPS on that port).`,
      fix: set(P, 2),
    });
  else if (proto !== 2)
    out.push({
      id: "companion-proto",
      severity: proto === 1 ? "warn" : "error",
      params: [P],
      title: proto === 1 ? "Companion link uses MAVLink1" : "Companion port is not MAVLink",
      detail: `${P} = ${v(proto)}. The Pi needs MAVLink2 (2)${proto === 1 ? " — MAVLink1 cannot carry several messages pymavlink uses and has no signing" : ""}.`,
      fix: set(P, 2),
    });
  const baud = c.get(B);
  if (c.has(B) && baud !== PROFILE.companionBaud)
    out.push({
      id: "companion-baud",
      severity: "warn",
      params: [B],
      title: `Companion baud is not ${PROFILE.companionBaud}`,
      detail: `${B} = ${v(baud)}. The Pi side is configured for 921600; both ends must match or the link is silent.`,
      fix: set(B, PROFILE.companionBaud),
    });
  return out;
};

const arming: Rule = (c) => {
  const out: Finding[] = [];
  if (c.has("ARMING_CHECK") && c.get("ARMING_CHECK") === 0)
    out.push({
      id: "arming-off",
      severity: "error",
      params: ["ARMING_CHECK"],
      title: "All pre-arm checks are disabled",
      detail: "ARMING_CHECK = 0 lets the drone arm with a dead EKF, no flow, an uncalibrated IMU or a flat battery. On 4.7 the parameter is ARMING_SKIPCHK = 0 (skip nothing).",
      fix: { kind: "rename", from: "ARMING_CHECK", to: "ARMING_SKIPCHK", value: 0 },
    });
  const skip = c.get("ARMING_SKIPCHK");
  if (skip !== undefined && skip !== 0)
    out.push({
      id: "arming-skip",
      severity: skip === -1 ? "error" : "warn",
      params: ["ARMING_SKIPCHK"],
      title: skip === -1 ? "All pre-arm checks are skipped" : "Some pre-arm checks are skipped",
      detail: `ARMING_SKIPCHK = ${v(skip)}. Skipped checks hide real problems (no flow, no rangefinder, bad EKF). Skip only what you understand, and never on the real drone with -1.`,
      fix: set("ARMING_SKIPCHK", 0),
    });
  return out;
};

const failsafes: Rule = (c) => {
  const out: Finding[] = [];
  if (!PROFILE.hasRc && (c.get("FS_THR_ENABLE") ?? 0) !== 0)
    out.push({
      id: "fs-thr",
      severity: "warn",
      params: ["FS_THR_ENABLE"],
      title: "Radio failsafe enabled without a radio",
      detail: `FS_THR_ENABLE = ${v(c.get("FS_THR_ENABLE"))}${c.has("FS_THR_ENABLE") ? "" : " (default)"}. With no RC receiver this is a permanent failsafe / pre-arm failure.`,
      fix: set("FS_THR_ENABLE", 0),
    });
  const gcs = c.get("FS_GCS_ENABLE") ?? 0;
  if (gcs === 0)
    out.push({
      id: "fs-gcs-off",
      severity: "warn",
      params: ["FS_GCS_ENABLE"],
      title: "No failsafe if the Raspberry Pi link dies",
      detail: "The Pi is the only controller. FS_GCS_ENABLE = 0 means a crashed mission script or a loose cable leaves the drone hovering with nobody in charge until the battery runs out. 5 (Land) is the safe action without GPS. The Pi must send HEARTBEATs from MAV_GCS_SYSID (255 by default).",
      fix: set("FS_GCS_ENABLE", 5),
    });
  else if (gcs === 1 || gcs === 3 || gcs === 6)
    out.push({
      id: "fs-gcs-rtl",
      severity: "warn",
      params: ["FS_GCS_ENABLE"],
      title: "GCS failsafe action needs a reliable home position",
      detail: `FS_GCS_ENABLE = ${gcs} (RTL variant). Optical-flow position drifts, and RTL climbs to RTL_ALT_M — under a ceiling that is risky. Land (5) is safer.`,
      fix: set("FS_GCS_ENABLE", 5),
    });
  const ekfAct = c.get("FS_EKF_ACTION");
  if (ekfAct === 2)
    out.push({
      id: "fs-ekf-althold",
      severity: "warn",
      params: ["FS_EKF_ACTION"],
      title: "EKF failsafe switches to AltHold",
      detail: "AltHold needs a pilot to stop drift; there is none. Land (1) is the right reaction to bad flow/rangefinder data.",
      fix: set("FS_EKF_ACTION", 1),
    });
  if (c.get("FS_EKF_THRESH") === 0)
    out.push({
      id: "fs-ekf-off",
      severity: "error",
      params: ["FS_EKF_THRESH"],
      title: "EKF failsafe disabled",
      detail: "FS_EKF_THRESH = 0 disables it. With flow navigation the EKF failsafe is what catches lost floor texture or a dead rangefinder.",
      fix: set("FS_EKF_THRESH", 0.8),
    });
  const gto = c.get("GUID_TIMEOUT");
  if (gto !== undefined && gto > 3)
    out.push({
      id: "guided-timeout",
      severity: "info",
      params: ["GUID_TIMEOUT"],
      title: "Long GUIDED setpoint timeout",
      detail: `GUID_TIMEOUT = ${v(gto)} s: a hung mission script keeps flying the last velocity for that long.`,
      fix: set("GUID_TIMEOUT", 3),
    });
  return out;
};

const battery: Rule = (c) => {
  const out: Finding[] = [];
  const monitored = (c.get("BATT_MONITOR") ?? 0) !== 0;
  if (!monitored) {
    if (!c.sitl)
      out.push({
        id: "batt-none",
        severity: "warn",
        params: ["BATT_MONITOR"],
        title: "No battery monitor",
        detail: "BATT_MONITOR is 0/unset, so no battery failsafe can trigger. With a voltage+current power module use 4.",
        fix: set("BATT_MONITOR", 4),
      });
    return out;
  }
  const n = PROFILE.cells;
  const lowGood = +(PROFILE.lowPerCell * n).toFixed(2);
  const crtGood = +(PROFILE.critPerCell * n).toFixed(2);
  const low = c.get("BATT_LOW_VOLT") ?? 0;
  const crt = c.get("BATT_CRT_VOLT") ?? 0;
  if (low === 0)
    out.push({ id: "batt-low-off", severity: "warn", params: ["BATT_LOW_VOLT"], title: "Low-voltage failsafe disabled", detail: `BATT_LOW_VOLT = 0. For ${n}S ${PROFILE.chemistry} ≈ ${PROFILE.lowPerCell} V/cell → ${lowGood} V.`, fix: set("BATT_LOW_VOLT", lowGood) });
  else if (low / n < PROFILE.lowPerCell - 0.15 || low / n > PROFILE.lowPerCell + 0.35)
    out.push({ id: "batt-low", severity: "warn", params: ["BATT_LOW_VOLT"], title: "Low-voltage threshold does not fit the pack", detail: `BATT_LOW_VOLT = ${v(low)} V = ${(low / n).toFixed(2)} V/cell for ${n}S ${PROFILE.chemistry}; expected about ${PROFILE.lowPerCell} V/cell (${lowGood} V).`, fix: set("BATT_LOW_VOLT", lowGood) });
  if (crt === 0)
    out.push({ id: "batt-crt-off", severity: "warn", params: ["BATT_CRT_VOLT"], title: "Critical-voltage failsafe disabled", detail: `BATT_CRT_VOLT = 0. For ${n}S ${PROFILE.chemistry} ≈ ${PROFILE.critPerCell} V/cell → ${crtGood} V.`, fix: set("BATT_CRT_VOLT", crtGood) });
  else if (crt / n < PROFILE.critPerCell - 0.25 || crt / n > PROFILE.critPerCell + 0.25)
    out.push({ id: "batt-crt", severity: "warn", params: ["BATT_CRT_VOLT"], title: "Critical-voltage threshold does not fit the pack", detail: `BATT_CRT_VOLT = ${v(crt)} V = ${(crt / n).toFixed(2)} V/cell; expected about ${PROFILE.critPerCell} V/cell (${crtGood} V).`, fix: set("BATT_CRT_VOLT", crtGood) });
  if (low > 0 && crt > 0 && crt >= low)
    out.push({ id: "batt-order", severity: "error", params: ["BATT_CRT_VOLT", "BATT_LOW_VOLT"], title: "Critical voltage is not below low voltage", detail: `BATT_CRT_VOLT ${v(crt)} V ≥ BATT_LOW_VOLT ${v(low)} V — the low stage would never be seen.`, fix: set("BATT_CRT_VOLT", Math.min(crtGood, +(low - 0.4).toFixed(2))) });
  for (const [name, label] of [["BATT_FS_LOW_ACT", "low"], ["BATT_FS_CRT_ACT", "critical"]] as const) {
    const act = c.get(name) ?? 0;
    if (act === 0)
      out.push({ id: `batt-act-${label}`, severity: "warn", params: [name], title: `No action on ${label} battery`, detail: `${name} = 0 only warns. Use 1 (Land): RTL needs a reliable home, which a flow-only drone lacks.`, fix: set(name, 1) });
    else if (act === 5)
      out.push({ id: `batt-act-${label}-term`, severity: "error", params: [name], title: `Battery ${label} failsafe terminates (motors off)`, detail: `${name} = 5 drops the drone out of the air. Use 1 (Land).`, fix: set(name, 1) });
  }
  if (PROFILE.chemistry === "Li-ion" && (c.get("BATT_FS_VOLTSRC") ?? 0) === 0)
    out.push({ id: "batt-sag", severity: "info", params: ["BATT_FS_VOLTSRC"], title: "Use sag-compensated voltage for Li-ion", detail: "Li-ion cells sag strongly under load; raw voltage triggers the failsafe early during climbs. BATT_FS_VOLTSRC = 1 uses the resting-voltage estimate.", fix: set("BATT_FS_VOLTSRC", 1) });
  return out;
};

const motors: Rule = (c) => {
  const out: Finding[] = [];
  const arm = c.get("MOT_SPIN_ARM"),
    min = c.get("MOT_SPIN_MIN");
  if (arm !== undefined && min !== undefined && arm >= min)
    out.push({ id: "mot-spin", severity: "error", params: ["MOT_SPIN_ARM", "MOT_SPIN_MIN"], title: "MOT_SPIN_ARM must be below MOT_SPIN_MIN", detail: `ARM ${v(arm)} ≥ MIN ${v(min)}: the motors would spin harder when armed on the ground than at minimum in flight.`, fix: set("MOT_SPIN_ARM", +Math.max(0, min - 0.03).toFixed(3)) });
  const vmax = c.get("MOT_BAT_VOLT_MAX"),
    vmin = c.get("MOT_BAT_VOLT_MIN");
  if (vmax && vmax > 0 && Math.abs(vmax / PROFILE.cells - 4.2) > 0.25)
    out.push({ id: "mot-vmax", severity: "warn", params: ["MOT_BAT_VOLT_MAX"], title: "Voltage compensation max does not match the pack", detail: `MOT_BAT_VOLT_MAX = ${v(vmax)} V; a full ${PROFILE.cells}S pack is ${(4.2 * PROFILE.cells).toFixed(1)} V.`, fix: set("MOT_BAT_VOLT_MAX", +(4.2 * PROFILE.cells).toFixed(1)) });
  if (vmin && vmax && vmin >= vmax)
    out.push({ id: "mot-vorder", severity: "error", params: ["MOT_BAT_VOLT_MIN"], title: "MOT_BAT_VOLT_MIN ≥ MOT_BAT_VOLT_MAX", detail: "Voltage compensation range is empty." });
  return out;
};

/** Pre-4.7 names: ArduPilot converts them on firmware upgrade, but loading an old file onto 4.7 silently ignores them. */
const legacyNames: Rule = (c) =>
  c.list.flatMap((e): Finding[] => {
    const leg = LEGACY_NAMES[e.name];
    if (!leg) return [];
    const val = leg.factor === null ? undefined : +(e.num * leg.factor).toPrecision(6);
    const special = e.name === "ARMING_CHECK" && e.num === 1 ? 0 : val; // "all checks" ⇔ "skip none"
    return [
      {
        id: `legacy-${e.name}-${e.line}`,
        severity: "warn",
        params: [e.name, leg.to],
        line: e.line,
        title: `${e.name} was ${leg.note.startsWith("replaced") ? "replaced" : "renamed"} → ${leg.to}`,
        detail: `${leg.note}. ArduCopter 4.7 does not know ${e.name}, so this line is ignored when the file is loaded.${val !== undefined && val !== e.num ? ` ${formatValue(e.num)} → ${formatValue(val)} in the new units.` : ""}${special === undefined ? " Choose the new value by hand." : ""}`,
        fix: special === undefined || c.has(leg.to) ? undefined : { kind: "rename", from: e.name, to: leg.to, value: special },
      },
    ];
  });

/** Same name assigned twice: the last one wins, which is rarely what the author meant. */
const duplicates: Rule = (c) => {
  const seen = new Map<string, ParmEntry>();
  const out: Finding[] = [];
  for (const e of c.list) {
    const prev = seen.get(e.name);
    if (prev)
      out.push({
        id: `dup-${e.name}-${prev.line}`,
        severity: prev.num === e.num ? "info" : "warn",
        params: [e.name],
        line: prev.line,
        title: `${e.name} is set more than once`,
        detail: `Line ${prev.line + 1} sets ${prev.value}, line ${e.line + 1} sets ${e.value}. ArduPilot applies them in order, so ${e.value} wins. Remove the earlier line.`,
        fix: { kind: "remove", name: e.name, line: prev.line },
      });
    seen.set(e.name, e);
  }
  return out;
};

/** Documented range / closed enum / integer-ness. */
const ranges: Rule = (c) =>
  c.list.flatMap((e): Finding[] => {
    const d = docFor(e.name);
    if (!d) return [];
    if (!Number.isFinite(e.num))
      return [{ id: `nan-${e.name}-${e.line}`, severity: "error", params: [e.name], line: e.line, title: `${e.name} is not a number`, detail: `"${e.value}" cannot be loaded.`, fix: d.default !== undefined ? set(e.name, d.default) : undefined }];
    const out: Finding[] = [];
    if (d.range && (e.num < d.range[0] || e.num > d.range[1]))
      out.push({
        id: `range-${e.name}-${e.line}`,
        severity: "warn",
        params: [e.name],
        line: e.line,
        title: `${e.name} is outside its documented range`,
        detail: `${e.value}${d.units ? " " + d.units : ""} is outside ${formatValue(d.range[0])} … ${formatValue(d.range[1])}.`,
        fix: set(e.name, Math.min(d.range[1], Math.max(d.range[0], e.num))),
      });
    else if (d.values && !(String(e.num) in d.values))
      out.push({
        id: `enum-${e.name}-${e.line}`,
        severity: "warn",
        params: [e.name],
        line: e.line,
        title: `${e.name} = ${e.value} is not a known option`,
        detail: `Valid: ${Object.entries(d.values).map(([k, l]) => `${k} ${l}`).join(", ")}.`,
        fix: d.default !== undefined ? set(e.name, d.default) : undefined,
      });
    if (d.bitmask && !Number.isInteger(e.num))
      out.push({ id: `bits-${e.name}-${e.line}`, severity: "warn", params: [e.name], line: e.line, title: `${e.name} is a bitmask but not an integer`, detail: `${e.value} will be truncated.`, fix: set(e.name, Math.trunc(e.num)) });
    return out;
  });

/** Names the firmware does not know: typo or a parameter from another vehicle/version. */
const unknownNames: Rule = (c) =>
  c.list.flatMap((e): Finding[] => {
    if (KNOWN_NAMES.has(e.name) || LEGACY_NAMES[e.name] || docFor(e.name)) return [];
    const near = nearestName(e.name);
    return [
      {
        id: `unknown-${e.name}-${e.line}`,
        severity: near ? "warn" : "info",
        params: [e.name],
        line: e.line,
        title: near ? `Unknown parameter ${e.name} — did you mean ${near}?` : `Unknown parameter ${e.name}`,
        detail: near
          ? `ArduCopter 4.7 has no ${e.name}; the line would be ignored. ${near} is the closest known name.`
          : `Not an ArduCopter 4.7 parameter (wrong vehicle, older/newer firmware, or a script/plugin parameter). It will be ignored on load.`,
        fix: near && !c.has(near) ? { kind: "rename", from: e.name, to: near } : undefined,
      },
    ];
  });

/** Rules run in this order; findings are sorted by severity afterwards. Extend here. */
export const RULES: Rule[] = [gpsSources, flowChain, rangefinder, companionLink, arming, failsafes, battery, motors, legacyNames, duplicates, ranges, unknownNames];

// ------------------------------------------------------------------ engine

const DEFAULTS = new Map(PARAM_DOCS.filter((d) => d.default !== undefined).map((d) => [d.name, d.default!]));

export function lint(doc: ParmDoc, rules: Rule[] = RULES): Finding[] {
  const list = entries(doc);
  const file = new Map<string, number>();
  for (const e of list) file.set(e.name, e.num);
  const ctx: LintCtx = {
    doc,
    list,
    file,
    get: (n) => (file.has(n) ? file.get(n) : DEFAULTS.get(n)),
    has: (n) => file.has(n),
    sitl: list.some((e) => e.name.startsWith("SIM_")),
  };
  const rank: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
  const out = rules.flatMap((r) => r(ctx));
  // Point findings at the line that sets their primary parameter, when the rule did not.
  for (const f of out) if (f.line === undefined) f.line = [...list].reverse().find((e) => e.name === f.params[0])?.line;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export const countBySeverity = (fs: Finding[]) => ({
  error: fs.filter((f) => f.severity === "error").length,
  warn: fs.filter((f) => f.severity === "warn").length,
  info: fs.filter((f) => f.severity === "info").length,
});

// ------------------------------------------------------------------ typo detection

/** Damerau-free Levenshtein with an early exit once the distance exceeds `max`. */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const x = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(x);
      if (x < rowMin) rowMin = x;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Closest known parameter within a length-scaled distance, or null. Prefers documented names on ties. */
export function nearestName(name: string): string | null {
  const max = name.length <= 6 ? 1 : name.length <= 12 ? 2 : 3;
  let best: string | null = null,
    bestD = max + 1;
  const consider = (n: string, bonus: number) => {
    const d = editDistance(name, n, bestD) - bonus;
    if (d < bestD) (bestD = d), (best = n);
  };
  for (const d of PARAM_DOCS) consider(d.name, 0.25);
  for (const n of KNOWN_NAME_LIST) consider(n, 0);
  return best;
}

/** Autocomplete: documented names first, then every known name. */
export function suggestNames(q: string, limit = 12): { name: string; doc?: ParamDoc }[] {
  const Q = q.trim().toUpperCase();
  if (!Q) return PARAM_DOCS.slice(0, limit).map((d) => ({ name: d.name, doc: d }));
  const out: { name: string; doc?: ParamDoc; score: number }[] = [];
  for (const d of PARAM_DOCS) {
    const i = d.name.indexOf(Q);
    const t = `${d.title} ${d.desc}`.toUpperCase().includes(Q);
    if (i >= 0 || t) out.push({ name: d.name, doc: d, score: i === 0 ? 0 : i > 0 ? 1 : 3 });
  }
  for (const n of KNOWN_NAME_LIST) {
    if (docFor(n)) continue;
    const i = n.indexOf(Q);
    if (i >= 0) out.push({ name: n, score: i === 0 ? 2 : 4 });
    if (out.length > 400) break;
  }
  return out.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, limit);
}
