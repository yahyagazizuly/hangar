/**
 * Live telemetry recorder: a module-level ring buffer of the last couple of minutes of flight data.
 *
 * It listens to the two tiny stores the app already has —
 *   telemetryStore  (preview sim, 10 Hz sim-time; also the viewport's 10 Hz summary while live)
 *   liveStore       (MAVLink from SITL / a real FC, ~20 Hz)
 * — and keeps one Float32Array per channel, so charts can redraw straight from typed arrays without
 * React state or per-sample allocation. `version` bumps on every sample; the panel redraws only when it
 * changes.
 *
 * Sources are never mixed: when the source flips (preview ↔ live) or the preview restarts, the buffer is
 * cleared. Times are seconds: sim time for preview (so 8× replay speed still reads correctly), wall
 * clock since the stream started for live.
 */
import { liveStore, telemetryStore } from "../../core/store";
import type { Telemetry } from "../viewport/DroneScene";
import { session } from "../../sim/session";

export type TelemetrySource = "preview" | "live";

/** Scalar channels, stored one Float32Array each. NaN = no data; Infinity = nothing in range. */
export const CHANNELS = [
  "alt",
  "hspeed",
  "vspeed",
  "heading",
  "roll",
  "pitch",
  "batt",
  "range",
  "flow",
  "ekf",
  "dist",
  "drift",
  "nearest",
] as const;
export type Channel = (typeof CHANNELS)[number];

export interface ChannelInfo {
  label: string;
  unit: string;
  /** Fixed axis limits; omitted → auto-scale over the visible window. */
  min?: number;
  max?: number;
  digits: number;
}

export const CHANNEL_INFO: Record<Channel, ChannelInfo> = {
  alt: { label: "Altitude", unit: "m", digits: 2 },
  hspeed: { label: "Ground speed", unit: "m/s", min: 0, digits: 2 },
  vspeed: { label: "Vertical speed", unit: "m/s", digits: 2 },
  heading: { label: "Heading", unit: "°", min: 0, max: 360, digits: 0 },
  roll: { label: "Roll", unit: "°", digits: 1 },
  pitch: { label: "Pitch", unit: "°", digits: 1 },
  batt: { label: "Battery", unit: "V", digits: 2 },
  range: { label: "Rangefinder", unit: "m", min: 0, digits: 2 },
  flow: { label: "Flow quality", unit: "0–255", min: 0, max: 255, digits: 0 },
  ekf: { label: "EKF health", unit: "0–1", min: 0, max: 1, digits: 2 },
  dist: { label: "Distance to target", unit: "m", min: 0, digits: 2 },
  drift: { label: "Drift |EKF − truth|", unit: "m", min: 0, digits: 2 },
  nearest: { label: "Nearest obstacle", unit: "m", min: 0, digits: 2 },
};

/** Upper bound on samples: 120 s at 20 Hz with headroom for bursts / fast-forwarded preview. */
export const CAPACITY = 4096;
/** Longest window the UI offers; older samples are still in the ring but never shown. */
export const MAX_WINDOW_S = 120;
/** Per-sensor range tracks (ToF / ultrasonic); more than this are ignored. */
const MAX_SENSORS = 8;

// ------------------------------------------------------------------ EKF flags (ArduPilot EKF_STATUS_FLAGS)

export const EKF_BITS: [number, string][] = [
  [1, "attitude"],
  [2, "velocity horiz"],
  [4, "velocity vert"],
  [8, "pos horiz rel"],
  [16, "pos horiz abs"],
  [32, "pos vert abs"],
  [64, "pos vert AGL"],
  [128, "const pos mode"],
  [256, "pred pos horiz rel"],
  [512, "pred pos horiz abs"],
  [1024, "uninitialized"],
  [32768, "GPS glitch"],
];

/** What a GPS-less optical-flow EKF needs to fly GUIDED. */
const EKF_NEED = 1 | 2 | 4 | 8 | 32;
const EKF_BAD = 128 | 1024;

export type EkfHealth = "ok" | "warn" | "bad" | "none";

export function decodeEkf(flags: number | null | undefined): { health: EkfHealth; set: string[]; missing: string[]; score: number } {
  if (flags === null || flags === undefined || !Number.isFinite(flags)) return { health: "none", set: [], missing: [], score: NaN };
  const set = EKF_BITS.filter(([b]) => flags & b).map(([, n]) => n);
  const missing = EKF_BITS.filter(([b]) => EKF_NEED & b && !(flags & b)).map(([, n]) => n);
  let need = 0;
  for (const [b] of EKF_BITS) if (EKF_NEED & b && flags & b) need++;
  const total = EKF_BITS.filter(([b]) => EKF_NEED & b).length;
  const bad = (flags & EKF_BAD) !== 0 || !(flags & 1);
  const health: EkfHealth = bad ? "bad" : missing.length ? "warn" : "ok";
  return { health, set, missing, score: bad ? 0 : need / total };
}

// ------------------------------------------------------------------ buffer

const t = new Float64Array(CAPACITY);
const data = {} as Record<Channel, Float32Array>;
for (const c of CHANNELS) data[c] = new Float32Array(CAPACITY);
const sensorIds: string[] = [];
const sensorData: Float32Array[] = [];

let head = 0; // next write index
let count = 0;

/** Latest non-numeric state for the tiles. */
export interface Latest {
  source: TelemetrySource | null;
  phase: string;
  mode: string | null;
  armed: boolean | null;
  cells: number;
  ekfFlags: number | null;
  blockedBy: string[];
  notice: string | null;
}

export const rec = {
  /** Bumps on every sample and on clear — compare to know whether to redraw. */
  version: 0,
  latest: {
    source: null,
    phase: "IDLE",
    mode: null,
    armed: null,
    cells: 4,
    ekfFlags: null,
    blockedBy: [],
    notice: null,
  } as Latest,
  /** Sample time of the newest entry, s. */
  lastT: 0,
};

const subs = new Set<() => void>();
/** Called (synchronously) after each sample / clear. Keep listeners cheap: they run at 10–20 Hz. */
export function subscribeRecorder(f: () => void) {
  subs.add(f);
  return () => void subs.delete(f);
}
function bump() {
  rec.version++;
  subs.forEach((f) => f());
}

export function clearRecorder(source: TelemetrySource | null = rec.latest.source) {
  head = count = 0;
  sensorIds.length = 0;
  sensorData.length = 0;
  rec.lastT = 0;
  rec.latest = { ...rec.latest, source, phase: "IDLE", mode: null, armed: null, ekfFlags: null, blockedBy: [], notice: null };
  bump();
}

/** One sample in; channels left out are recorded as NaN. */
export interface Sample {
  t: number;
  values: Partial<Record<Channel, number | null | undefined>>;
  ranges?: Record<string, number | null>;
}

export function pushSample(s: Sample) {
  const i = head;
  t[i] = s.t;
  for (const c of CHANNELS) {
    const v = s.values[c];
    data[c][i] = v === null || v === undefined ? NaN : v;
  }
  // per-sensor ranges; also derive the nearest one if the caller did not
  let nearest = Infinity;
  let any = false;
  if (s.ranges) {
    for (const id in s.ranges) {
      let k = sensorIds.indexOf(id);
      if (k < 0) {
        if (sensorIds.length >= MAX_SENSORS) continue;
        k = sensorIds.length;
        sensorIds.push(id);
        const arr = new Float32Array(CAPACITY);
        arr.fill(NaN);
        sensorData.push(arr);
      }
      const v = s.ranges[id];
      if (v !== null && v !== undefined) {
        any = true;
        if (v < nearest) nearest = v;
      }
    }
  }
  for (let k = 0; k < sensorIds.length; k++) {
    const v = s.ranges?.[sensorIds[k]];
    sensorData[k][i] = v === null || v === undefined ? NaN : v;
  }
  if (s.values.nearest === undefined) data.nearest[i] = any ? nearest : NaN;
  head = (head + 1) % CAPACITY;
  if (count < CAPACITY) count++;
  rec.lastT = s.t;
  bump();
}

// ------------------------------------------------------------------ reading

export function sampleCount() {
  return count;
}

/** Ring index of the k-th oldest sample (0 = oldest). */
function idx(k: number) {
  return (head - count + k + CAPACITY) % CAPACITY;
}

/** First index (oldest-first order) whose time is ≥ x (or > x when `strict`). Times are monotonic. */
function lowerBound(x: number, strict: boolean) {
  let lo = 0,
    hi = count;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    const v = t[idx(m)];
    if (strict ? v <= x : v < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/**
 * Half-open index range [from, to) (oldest-first order) of samples with tEnd − windowS ≤ time ≤ tEnd.
 * `tEnd` defaults to the newest sample; a frozen panel passes the time it was paused at.
 */
export function windowRange(windowS: number, tEnd = rec.lastT): { from: number; to: number } {
  if (!count) return { from: 0, to: 0 };
  const to = tEnd >= rec.lastT ? count : lowerBound(tEnd, true);
  const from = lowerBound(tEnd - Math.min(windowS, MAX_WINDOW_S), false);
  return { from: Math.min(from, to), to };
}

export const timeAt = (k: number) => t[idx(k)];
export const valueAt = (c: Channel, k: number) => data[c][idx(k)];
export const sensors = (): readonly string[] => sensorIds;
export const sensorAt = (s: number, k: number) => sensorData[s][idx(k)];

/** Latest value of a channel (NaN if none). */
export function last(c: Channel) {
  return count ? data[c][idx(count - 1)] : NaN;
}
export function lastSensor(s: number) {
  return count ? sensorData[s][idx(count - 1)] : NaN;
}

// ------------------------------------------------------------------ CSV

const csvNum = (v: number, d: number) => (Number.isNaN(v) ? "" : v === Infinity ? "inf" : v.toFixed(d));

/** The visible window (or everything) as CSV; inf = nothing in range, empty = no data. */
export function toCsv(windowS = MAX_WINDOW_S) {
  const { from, to } = windowRange(windowS);
  const cols = ["t", ...CHANNELS, ...sensorIds.map((s) => `range_${s}`)];
  const lines = [`# hangar telemetry, source=${rec.latest.source ?? "none"}, ${new Date().toISOString()}`, cols.join(",")];
  for (let k = from; k < to; k++) {
    const row = [csvNum(timeAt(k), 3)];
    for (const c of CHANNELS) row.push(csvNum(valueAt(c, k), CHANNEL_INFO[c].digits + 1));
    for (let s = 0; s < sensorIds.length; s++) row.push(csvNum(sensorAt(s, k), 3));
    lines.push(row.join(","));
  }
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------------ store adapters

const deg = (r: number) => (r * 180) / Math.PI;
const norm360 = (d: number) => ((d % 360) + 360) % 360;

let liveT0 = 0;
let lastDown: number | null = null;
let lastLiveT = 0;
let vsFilt = 0;
let liveTel: Telemetry | null = null; // the viewport's 10 Hz live summary (distance, ranges)

function switchTo(src: TelemetrySource) {
  if (rec.latest.source === src) return;
  clearRecorder(src);
  liveT0 = performance.now() / 1000;
  lastDown = null;
  vsFilt = 0;
}

export function onPreview(tel: Telemetry) {
  if (session.viewT !== null) return; // scrubbing a recorded flight — not "live" data
  if (rec.latest.source !== "preview") switchTo("preview");
  if (count && tel.t < rec.lastT - 1e-6) clearRecorder("preview"); // a new flight started
  else if (count && tel.t === rec.lastT) return; // duplicate (setScene, idle repaint)
  if (!count && tel.phase === "IDLE" && !session.flying) return; // nothing flying yet
  const fs = session.frames;
  const f = fs.length && Math.abs(fs[fs.length - 1].t - tel.t) < 0.06 ? fs[fs.length - 1] : null;
  rec.latest.phase = tel.phase;
  rec.latest.mode = null;
  rec.latest.armed = session.flying;
  rec.latest.cells = session.battery?.cells ?? session.spec?.battery.cells ?? 4;
  rec.latest.ekfFlags = null;
  rec.latest.blockedBy = tel.blockedBy;
  rec.latest.notice = tel.notice ?? null;
  pushSample({
    t: tel.t,
    values: {
      alt: tel.alt,
      hspeed: tel.speed,
      vspeed: f ? f.vu : NaN,
      heading: tel.heading,
      roll: f ? deg(f.roll) : 0,
      pitch: f ? deg(f.pitch) : 0,
      batt: f && f.battV > 0 ? f.battV : NaN,
      range: f && session.flow ? f.flow.lidar ?? NaN : NaN,
      flow: f && session.flow ? f.flow.quality : NaN,
      dist: tel.dist,
      drift: f ? f.navErr : NaN,
    },
    ranges: tel.ranges,
  });
}

export type LiveSample = NonNullable<ReturnType<typeof liveStore.get>>;

/** One MAVLink state in. `now` (s) is injectable for tests. */
export function onLive(l: LiveSample, now = performance.now() / 1000) {
  switchTo("live");
  const tt = now - liveT0;
  if (count && tt <= rec.lastT) return;
  const alt = -l.down;
  if (lastDown !== null && tt > lastLiveT) {
    const vs = -(l.down - lastDown) / (tt - lastLiveT);
    vsFilt += (vs - vsFilt) * 0.35; // light EMA; position deltas at 20 Hz are noisy
  }
  lastDown = l.down;
  lastLiveT = tt;
  const ekf = decodeEkf(l.ekf_flags);
  rec.latest.phase = l.armed ? l.mode : "DISARMED";
  rec.latest.mode = l.mode;
  rec.latest.armed = l.armed;
  rec.latest.cells = 4;
  rec.latest.ekfFlags = l.ekf_flags;
  rec.latest.blockedBy = [];
  rec.latest.notice = null;
  const tel = liveTel && liveTel.source === "live" ? liveTel : null;
  pushSample({
    t: tt,
    values: {
      alt,
      hspeed: Math.hypot(l.vn, l.ve),
      vspeed: vsFilt,
      heading: norm360(deg(l.yaw)),
      roll: deg(l.roll),
      pitch: deg(l.pitch),
      batt: l.battery_v > 0 ? l.battery_v : NaN,
      range: l.rangefinder ?? NaN,
      flow: l.flow_quality ?? NaN,
      ekf: ekf.score,
      dist: tel ? tel.dist : NaN,
      drift:
        l.true_north !== null && l.true_east !== null ? Math.hypot(l.north - l.true_north, l.east - l.true_east) : NaN,
    },
    ranges: tel?.ranges,
  });
}

let started = false;
let unsubs: (() => void)[] = [];

/** Subscribe to the stores. Safe to call any number of times; returns a stop function (for tests). */
export function startTelemetryRecorder() {
  if (started) return stopTelemetryRecorder;
  started = true;
  unsubs = [
    telemetryStore.subscribe(() => {
      const tel = telemetryStore.get();
      if (!tel) return;
      if (tel.source === "live") liveTel = tel;
      else if (!liveStore.get()) onPreview(tel);
    }),
    liveStore.subscribe(() => {
      const l = liveStore.get();
      if (l) onLive(l);
      else liveTel = null; // stream ended: keep the recording on screen until something else flies
    }),
  ];
  return stopTelemetryRecorder;
}

export function stopTelemetryRecorder() {
  unsubs.forEach((u) => u());
  unsubs = [];
  started = false;
}
