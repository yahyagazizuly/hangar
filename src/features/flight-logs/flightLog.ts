/**
 * Flight logs: the JSONL that hangar_hal writes on every flight (SITL or the real drone, logs/flight-*.jsonl),
 * plus the same format exported from Hangar's preview simulator (logs/preview-*.jsonl).
 *
 * One record per mission loop tick:
 *   { t, north, east, alt, vn, ve, yaw (rad), battery_v, armed, ekf_ok,
 *     state, ranges: {id: m | "inf" | null}, ahead, v_cap, carrot, origin, goal, route }
 * JSON has no Infinity, so hangar_hal stores it as the string "inf".
 */
import { session } from "../../sim/session";

export type P2 = [number, number];

export interface LogRec {
  t: number; // seconds from the first record
  n: number; // north / east relative to the take-off point, m
  e: number;
  alt: number;
  vh: number; // horizontal speed, m/s
  yaw: number; // rad
  batt: number | null;
  state: string;
  ranges: Record<string, number | null>; // Infinity = clear, null = no data
  minRange: number; // closest echo of any sensor (Infinity = none)
  ahead: number;
  vCap: number;
  carrot: P2 | null;
  route: P2[] | null;
  goal: P2 | null;
  clearance: number | null; // simulator truth only
  navErr: number | null; // simulator truth only
  df?: DfRec; // ArduPilot DataFlash (.BIN) extras
}

/** Extra per-record values only an ArduPilot DataFlash log has. Angles in rad, null = no data. */
export interface DfRec {
  armed: boolean;
  roll: number;
  pitch: number;
  climb: number | null; // m/s, up positive
  rfnd: number | null; // downward rangefinder, m (null = no valid reading)
  flowQ: number | null; // optical flow quality 0..255
}

export interface DfEvent {
  t: number; // s, same clock as LogRec.t (may be < 0 for pre-timeline boot messages)
  kind: "MSG" | "ERR" | "EV" | "MODE" | "ARM";
  text: string;
  lvl: "info" | "warn" | "bad";
}

/** Whole-log extras of a DataFlash import. */
export interface DfInfo {
  firmware: string | null;
  vehicle: string | null;
  params: Record<string, number>;
  messages: DfEvent[];
  typeCounts: Record<string, number>;
  findings: { lvl: "ok" | "warn" | "bad"; text: string }[];
  bytes: number;
  skippedBytes: number;
  rate: number; // record rate after downsampling, Hz
}

export interface FlightLog {
  name: string;
  source: "drone" | "preview" | "dataflash";
  recs: LogRec[];
  sensors: string[];
  stats: LogStats;
  phases: { state: string; t0: number; t1: number }[];
  warnings: string[];
  df?: DfInfo; // set when source === "dataflash"
}

export interface LogStats {
  duration: number;
  maxAlt: number;
  maxSpeed: number;
  path: number;
  straight: number;
  finalMiss: number | null;
  minRange: number;
  holdTime: number;
  holds: number;
  battStart: number | null;
  battEnd: number | null;
  battMin: number | null;
  rate: number; // records per second
}

const num = (v: unknown): number => {
  if (v === "inf" || v === "Infinity") return Infinity;
  if (v === "-inf") return -Infinity;
  return typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
};
const p2 = (v: unknown): P2 | null =>
  Array.isArray(v) && v.length >= 2 && Number.isFinite(num(v[0])) && Number.isFinite(num(v[1])) ? [num(v[0]), num(v[1])] : null;

export function parseLog(name: string, text: string): FlightLog {
  const raw: any[] = [];
  const warnings: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    try {
      raw.push(JSON.parse(line));
    } catch {
      if (warnings.length < 3) warnings.push(`line ${i + 1}: not valid JSON (flight cut off?)`);
    }
  });
  const source: FlightLog["source"] = raw[0]?.src === "preview" || name.startsWith("preview-") ? "preview" : "drone";
  const t0 = raw.length ? num(raw[0].t) : 0;
  // Real logs store the absolute EKF position; newer ones carry the take-off point as `origin`.
  const o0 = p2(raw.find((r) => r.origin)?.origin) ?? (raw.length ? ([num(raw[0].north), num(raw[0].east)] as P2) : [0, 0]);
  const sensors = new Set<string>();
  const recs: LogRec[] = raw.map((r) => {
    const ranges: Record<string, number | null> = {};
    let minRange = Infinity;
    for (const [k, v] of Object.entries(r.ranges ?? {})) {
      sensors.add(k);
      const d = v === null ? null : num(v);
      ranges[k] = d;
      if (d !== null && d < minRange) minRange = d;
    }
    const origin = p2(r.origin) ?? o0;
    return {
      t: num(r.t) - t0,
      n: num(r.north) - origin[0],
      e: num(r.east) - origin[1],
      alt: num(r.alt),
      vh: Math.hypot(num(r.vn) || 0, num(r.ve) || 0),
      yaw: num(r.yaw) || 0,
      batt: r.battery_v ? num(r.battery_v) : null,
      state: String(r.state ?? "?"),
      ranges,
      minRange,
      ahead: r.ahead === undefined || r.ahead === null ? Infinity : num(r.ahead),
      vCap: r.v_cap === undefined || r.v_cap === null ? Infinity : num(r.v_cap),
      carrot: p2(r.carrot),
      route: Array.isArray(r.route) ? (r.route.map(p2).filter(Boolean) as P2[]) : null,
      goal: p2(r.goal),
      clearance: r.clearance === undefined ? null : num(r.clearance),
      navErr: r.nav_err === undefined ? null : num(r.nav_err),
    };
  });

  const phases: FlightLog["phases"] = [];
  for (const r of recs) {
    const last = phases[phases.length - 1];
    if (last && last.state === r.state) last.t1 = r.t;
    else {
      if (last) last.t1 = r.t;
      phases.push({ state: r.state, t0: r.t, t1: r.t });
    }
  }

  let path = 0;
  for (let i = 1; i < recs.length; i++) path += Math.hypot(recs[i].n - recs[i - 1].n, recs[i].e - recs[i - 1].e);
  const last = recs[recs.length - 1];
  const goal = [...recs].reverse().find((r) => r.goal)?.goal ?? null;
  const batts = recs.map((r) => r.batt).filter((b): b is number => b !== null && b > 0);
  const holds = phases.filter((p) => p.state === "HOLD");
  const duration = last?.t ?? 0;
  const stats: LogStats = {
    duration,
    maxAlt: Math.max(0, ...recs.map((r) => r.alt).filter(Number.isFinite)),
    maxSpeed: Math.max(0, ...recs.map((r) => r.vh).filter(Number.isFinite)),
    path,
    straight: last ? Math.hypot(last.n, last.e) : 0,
    finalMiss: goal && last ? Math.hypot(goal[0] - last.n, goal[1] - last.e) : null,
    minRange: Math.min(Infinity, ...recs.map((r) => (r.state === "TAKEOFF" || r.state === "LAND" ? Infinity : r.minRange))),
    holdTime: holds.reduce((s, p) => s + (p.t1 - p.t0), 0),
    holds: holds.length,
    battStart: batts[0] ?? null,
    battEnd: batts[batts.length - 1] ?? null,
    battMin: batts.length ? Math.min(...batts) : null,
    rate: duration > 0 ? recs.length / duration : 0,
  };
  if (!recs.length) warnings.push("The log is empty — the mission stopped before the first loop (no connection / pre-arm failed?).");
  return { name, source, recs, sensors: [...sensors].sort(), stats, phases, warnings };
}

/** Index of the last record at or before t. */
export function recAt(log: FlightLog, t: number) {
  const r = log.recs;
  let lo = 0,
    hi = r.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (r[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const jsonNum = (v: number) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v > 0 ? "inf" : "-inf");

/** The last preview-simulator flight in the hangar_hal log format, or null if nothing was flown. */
export function exportPreviewFlight(): string | null {
  const frames = session.frames;
  if (frames.length < 2) return null;
  const goal = session.target;
  return frames
    .map((f) => {
      const ranges: Record<string, number | string | null> = {};
      // Like hangar_hal: only the Pi's obstacle sensors — the downward flow/lidar sees the floor, not obstacles.
      for (const [k, ec] of Object.entries(f.echoes)) if (ec.dir[2] > -0.8) ranges[k] = ec.d === null ? "inf" : jsonNum(ec.d);
      return JSON.stringify({
        src: "preview",
        t: Math.round(f.t * 1000) / 1000,
        north: jsonNum(f.n),
        east: jsonNum(f.e),
        alt: jsonNum(f.u),
        vn: jsonNum(f.vn),
        ve: jsonNum(f.ve),
        yaw: jsonNum(f.yaw),
        battery_v: jsonNum(f.battV),
        armed: f.phase !== "IDLE" && f.phase !== "LANDED",
        ekf_ok: true,
        state: f.phase,
        ranges,
        ahead: jsonNum(f.ahead),
        v_cap: jsonNum(f.vCap),
        carrot: f.carrot,
        origin: [0, 0],
        goal,
        route: f.route >= 0 ? session.routes[f.route] : null,
        clearance: jsonNum(f.clearance),
        nav_err: jsonNum(f.navErr),
      });
    })
    .join("\n") + "\n";
}

export const stamp = () => {
  const d = new Date();
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
};

export const PHASE_COLOR: Record<string, string> = {
  TAKEOFF: "#4fc1ff",
  TURN: "#c586c0",
  FLY: "#4ec9b0",
  HOLD: "#cca700",
  LAND: "#9d9d9d",
  LANDED: "#6e7681",
  IDLE: "#3c3c3c",
  // ArduPilot flight modes (DataFlash logs)
  GUIDED: "#4ec9b0",
  GUIDED_NOGPS: "#4ec9b0",
  AUTO: "#b5cea8",
  LOITER: "#4fc1ff",
  POSHOLD: "#4fc1ff",
  FLOWHOLD: "#569cd6",
  ALT_HOLD: "#569cd6",
  STABILIZE: "#808080",
  ACRO: "#c586c0",
  RTL: "#ce9178",
  SMART_RTL: "#ce9178",
  BRAKE: "#cca700",
};
