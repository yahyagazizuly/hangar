/**
 * Live Telemetry — instrument tiles, strip charts, attitude indicator and compass for whatever is flying:
 * the preview sim or a MAVLink stream (SITL / real FC).
 *
 * Data comes from the module-level ring buffer in ./recorder (typed arrays, no React state per sample).
 * Canvases redraw in one requestAnimationFrame pass that is scheduled only when the recorder has a new
 * sample, the layout changes or the user changes a setting — and only while the panel is on screen.
 * Tiles re-render at most ~6 Hz so the numbers stay readable.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fsApi, joinPath } from "../../core/ipc";
import {
  CHANNEL_INFO,
  CHANNELS,
  type Channel,
  clearRecorder,
  decodeEkf,
  last,
  lastSensor,
  rec,
  sampleCount,
  sensorAt,
  sensors,
  startTelemetryRecorder,
  subscribeRecorder,
  timeAt,
  toCsv,
  valueAt,
  windowRange,
} from "./recorder";
import "./telemetry.css";

const LS_CHANNELS = "hangar.telemetry.channels";
const LS_WINDOW = "hangar.telemetry.window";
const WINDOWS = [10, 30, 60, 120] as const;
const DEFAULT_CHANNELS: Channel[] = ["alt", "hspeed", "vspeed", "nearest", "batt", "flow"];
const CELL_LOW = 3.3;
const CELL_CRIT = 3.1;

/** Calm series colours from the Dark Modern palette. */
const SERIES = ["#4daafc", "#c586c0", "#4ec9b0", "#9d9d9d", "#dcdcaa", "#ce9178", "#569cd6", "#b5cea8"];
const MAIN: Partial<Record<Channel, string>> = {
  alt: "#4daafc",
  hspeed: "#4ec9b0",
  vspeed: "#569cd6",
  heading: "#9d9d9d",
  roll: "#c586c0",
  pitch: "#dcdcaa",
  batt: "#4ec9b0",
  range: "#4daafc",
  flow: "#c586c0",
  ekf: "#4ec9b0",
  dist: "#4daafc",
  drift: "#ce9178",
  nearest: "#9d9d9d",
};
const FONT = "10px JetBrains Mono, SF Mono, Menlo, monospace";

function loadChannels(): Channel[] {
  try {
    const v = JSON.parse(localStorage.getItem(LS_CHANNELS) ?? "null");
    if (Array.isArray(v)) return v.filter((c): c is Channel => (CHANNELS as readonly string[]).includes(c));
  } catch {
    /* fall through */
  }
  return DEFAULT_CHANNELS;
}

const fmt = (v: number, d: number) => (Number.isNaN(v) ? "—" : v === Infinity ? "inf" : v.toFixed(d));
const pad2 = (n: number) => String(n).padStart(2, "0");
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

/** Size a canvas for the device pixel ratio and return a context in CSS pixels. */
function prep(c: HTMLCanvasElement, w: number, h: number) {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(w * dpr),
    H = Math.round(h * dpr);
  if (c.width !== W || c.height !== H) {
    c.width = W;
    c.height = H;
  }
  const g = c.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}

// ------------------------------------------------------------------ drawing

function drawChart(c: HTMLCanvasElement, ch: Channel, win: number, tEnd: number) {
  const w = c.clientWidth,
    h = c.clientHeight;
  if (!w || !h) return;
  const g = prep(c, w, h);
  const info = CHANNEL_INFO[ch];
  const PAD = { l: 38, r: 6, t: 6, b: 14 };
  const { from, to } = windowRange(win, tEnd);
  const t0 = tEnd - win;
  const sens = ch === "nearest" ? sensors() : [];

  // value range over the visible window
  let lo = info.min ?? Infinity,
    hi = info.max ?? -Infinity;
  if (info.min === undefined || info.max === undefined) {
    const scan = (v: number) => {
      if (!Number.isFinite(v)) return;
      if (info.min === undefined && v < lo) lo = v;
      if (info.max === undefined && v > hi) hi = v;
    };
    for (let k = from; k < to; k++) {
      scan(valueAt(ch, k));
      for (let s = 0; s < sens.length; s++) scan(sensorAt(s, k));
    }
  }
  if (!Number.isFinite(lo)) lo = 0;
  if (!Number.isFinite(hi) || hi <= lo) hi = lo + 1;
  if (info.max === undefined) hi += (hi - lo) * 0.1;
  if (info.min === undefined) lo -= (hi - lo) * 0.1;

  const X = (tt: number) => PAD.l + ((tt - t0) / win) * (w - PAD.l - PAD.r);
  const Y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * (h - PAD.t - PAD.b);

  // grid
  g.font = FONT;
  g.lineWidth = 1;
  g.strokeStyle = "#2b2b2b";
  g.fillStyle = "#6e7681";
  g.textAlign = "right";
  const rows = h > 90 ? 3 : 2;
  for (let i = 0; i <= rows; i++) {
    const v = lo + ((hi - lo) * i) / rows;
    const y = Math.round(Y(v)) + 0.5;
    g.beginPath();
    g.moveTo(PAD.l, y);
    g.lineTo(w - PAD.r, y);
    g.stroke();
    g.fillText(v.toFixed(Math.abs(hi - lo) < 4 ? 1 : 0), PAD.l - 5, y + 3);
  }
  g.textAlign = "center";
  const step = win > 60 ? 30 : win > 30 ? 10 : win > 10 ? 5 : 2;
  for (let s = 0; s <= win; s += step) g.fillText(s === 0 ? "now" : `-${s}s`, X(tEnd - s), h - 3);

  // battery thresholds
  if (ch === "batt") {
    const cells = rec.latest.cells || 4;
    g.setLineDash([3, 4]);
    for (const [v, col] of [
      [CELL_LOW * cells, "#cca70099"],
      [CELL_CRIT * cells, "#f14c4c99"],
    ] as const) {
      if (v < lo || v > hi) continue;
      g.strokeStyle = col;
      g.beginPath();
      g.moveTo(PAD.l, Y(v));
      g.lineTo(w - PAD.r, Y(v));
      g.stroke();
    }
    g.setLineDash([]);
  }

  const line = (get: (k: number) => number, color: string, width: number) => {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.beginPath();
    let pen = false;
    // Decimate to ~1 point per pixel: at 120 s × 20 Hz there are more samples than pixels.
    const stride = Math.max(1, Math.floor((to - from) / Math.max(1, w - PAD.l - PAD.r)));
    for (let k = from; k < to; k += stride) {
      let v = get(k);
      if (Number.isNaN(v)) {
        pen = false;
        continue;
      }
      if (v === Infinity) v = hi; // nothing in range → pinned to the top edge
      const x = X(timeAt(k)),
        y = Y(Math.min(hi, Math.max(lo, v)));
      if (pen) g.lineTo(x, y);
      else g.moveTo(x, y);
      pen = true;
    }
    g.stroke();
  };
  g.save();
  g.beginPath();
  g.rect(PAD.l, PAD.t - 1, w - PAD.l - PAD.r, h - PAD.t - PAD.b + 2);
  g.clip();
  for (let s = 0; s < sens.length; s++) line((k) => sensorAt(s, k), SERIES[s % SERIES.length] + "b0", 1);
  line((k) => valueAt(ch, k), sens.length ? "#e0e0e0" : MAIN[ch] ?? "#4daafc", 1.5);
  g.restore();
}

/** Attitude indicator: sky / ground split by the horizon line, pitch ladder, roll pointer. */
function drawHorizon(c: HTMLCanvasElement, rollDeg: number, pitchDeg: number) {
  const s = Math.min(c.clientWidth, c.clientHeight);
  if (!s) return;
  const g = prep(c, c.clientWidth, c.clientHeight);
  const cx = c.clientWidth / 2,
    cy = c.clientHeight / 2,
    r = s / 2 - 2;
  const roll = ((Number.isFinite(rollDeg) ? rollDeg : 0) * Math.PI) / 180;
  const pitch = Number.isFinite(pitchDeg) ? pitchDeg : 0;
  const ppd = r / 30; // pixels per degree of pitch (±30° visible)
  g.save();
  g.beginPath();
  g.arc(cx, cy, r, 0, Math.PI * 2);
  g.clip();
  g.translate(cx, cy);
  g.rotate(-roll);
  const off = pitch * ppd;
  g.fillStyle = "#1d3a52";
  g.fillRect(-2 * r, -2 * r + off, 4 * r, 2 * r);
  g.fillStyle = "#3a2f25";
  g.fillRect(-2 * r, off, 4 * r, 2 * r);
  g.strokeStyle = "#d0d0d0";
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(-2 * r, off);
  g.lineTo(2 * r, off);
  g.stroke();
  g.font = "8px JetBrains Mono, Menlo, monospace";
  g.fillStyle = "#c0c0c0";
  g.textAlign = "left";
  for (let p = -20; p <= 20; p += 10) {
    if (!p) continue;
    const y = off - p * ppd;
    const half = r * 0.22;
    g.beginPath();
    g.moveTo(-half, y);
    g.lineTo(half, y);
    g.stroke();
    g.fillText(String(Math.abs(p)), half + 3, y + 3);
  }
  g.restore();
  // fixed aircraft symbol + roll pointer
  g.strokeStyle = "#4daafc";
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(cx - r * 0.5, cy);
  g.lineTo(cx - r * 0.15, cy);
  g.lineTo(cx, cy + r * 0.1);
  g.lineTo(cx + r * 0.15, cy);
  g.lineTo(cx + r * 0.5, cy);
  g.stroke();
  g.strokeStyle = "#3c3c3c";
  g.lineWidth = 1;
  g.beginPath();
  g.arc(cx, cy, r, 0, Math.PI * 2);
  g.stroke();
  g.save();
  g.translate(cx, cy);
  g.rotate(-roll);
  g.fillStyle = "#e0e0e0";
  g.beginPath();
  g.moveTo(0, -r + 1);
  g.lineTo(-4, -r + 8);
  g.lineTo(4, -r + 8);
  g.closePath();
  g.fill();
  g.restore();
}

/** Compass rose that turns under a fixed lubber line. */
function drawCompass(c: HTMLCanvasElement, headingDeg: number) {
  const s = Math.min(c.clientWidth, c.clientHeight);
  if (!s) return;
  const g = prep(c, c.clientWidth, c.clientHeight);
  const cx = c.clientWidth / 2,
    cy = c.clientHeight / 2,
    r = s / 2 - 2;
  const hd = Number.isFinite(headingDeg) ? headingDeg : 0;
  g.fillStyle = "#1f1f1f";
  g.strokeStyle = "#3c3c3c";
  g.lineWidth = 1;
  g.beginPath();
  g.arc(cx, cy, r, 0, Math.PI * 2);
  g.fill();
  g.stroke();
  g.save();
  g.translate(cx, cy);
  g.rotate((-hd * Math.PI) / 180);
  g.font = "9px JetBrains Mono, Menlo, monospace";
  g.textAlign = "center";
  for (let d = 0; d < 360; d += 15) {
    const major = d % 90 === 0;
    const a = (d * Math.PI) / 180;
    const sx = Math.sin(a),
      sy = -Math.cos(a);
    g.strokeStyle = major ? "#9d9d9d" : "#4a4a4a";
    g.beginPath();
    g.moveTo(sx * r * (major ? 0.78 : 0.86), sy * r * (major ? 0.78 : 0.86));
    g.lineTo(sx * r * 0.95, sy * r * 0.95);
    g.stroke();
    if (major) {
      g.fillStyle = d === 0 ? "#4daafc" : "#9d9d9d";
      g.fillText("NESW"[d / 90], sx * r * 0.6, sy * r * 0.6 + 3);
    }
  }
  g.restore();
  // lubber line + drone arrow (always nose up)
  g.fillStyle = "#e0e0e0";
  g.beginPath();
  g.moveTo(cx, cy - r * 0.32);
  g.lineTo(cx - r * 0.13, cy + r * 0.18);
  g.lineTo(cx, cy + r * 0.08);
  g.lineTo(cx + r * 0.13, cy + r * 0.18);
  g.closePath();
  g.fill();
  g.strokeStyle = "#4daafc";
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(cx, cy - r);
  g.lineTo(cx, cy - r * 0.82);
  g.stroke();
}

// ------------------------------------------------------------------ small pieces

const Icon = ({ d, size = 14 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);
const I_PAUSE = "M9 5v14M15 5v14";
const I_PLAY = "M7 5l12 7-12 7z";
const I_SAVE = "M12 4v11M7 10l5 5 5-5M5 20h14";
const I_CLOSE = "M6 6l12 12M18 6L6 18";
const I_LIST = "M4 6h16M4 12h16M4 18h10";
const I_TRASH = "M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13";

function Tile({ label, value, unit, sub, tone, title }: { label: string; value: string; unit?: string; sub?: string; tone?: "ok" | "warn" | "err" | "dim"; title?: string }) {
  return (
    <div className={`tl-tile${tone ? ` ${tone}` : ""}`} title={title}>
      <span className="tl-tile-label">{label}</span>
      <span className="tl-tile-value">
        {value}
        {unit && <small>{unit}</small>}
      </span>
      {sub && <span className="tl-tile-sub">{sub}</span>}
    </div>
  );
}

/** Re-render at most every `ms` when the recorder changes. */
function useRecorderTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    let timer = 0;
    let lastRun = 0;
    const un = subscribeRecorder(() => {
      if (timer) return;
      const wait = Math.max(0, ms - (performance.now() - lastRun));
      timer = window.setTimeout(() => {
        timer = 0;
        lastRun = performance.now();
        set((n) => n + 1);
      }, wait);
    });
    return () => {
      un();
      clearTimeout(timer);
    };
  }, [ms]);
}

// ------------------------------------------------------------------ panel

export interface TelemetryPanelProps {
  onClose?: () => void;
  /** Workspace root; CSV goes to `<workspace>/logs/`. Without one the CSV is downloaded. */
  workspace?: string | null;
}

export function TelemetryPanel({ onClose, workspace = null }: TelemetryPanelProps) {
  // Normally App starts the recorder at launch (so history exists before the panel opens); this is a no-op then.
  useState(() => startTelemetryRecorder());
  useRecorderTick(160);

  const [channels, setChannels] = useState<Channel[]>(loadChannels);
  const [win, setWin] = useState<number>(() => {
    const v = Number(localStorage.getItem(LS_WINDOW));
    return (WINDOWS as readonly number[]).includes(v) ? v : 30;
  });
  const [frozenAt, setFrozenAt] = useState<number | null>(null);
  const [picker, setPicker] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => localStorage.setItem(LS_CHANNELS, JSON.stringify(channels)), [channels]);
  useEffect(() => localStorage.setItem(LS_WINDOW, String(win)), [win]);
  // A cleared buffer (new flight / source switch) cannot stay frozen at a time that no longer exists.
  if (frozenAt !== null && (frozenAt > rec.lastT || !sampleCount())) setFrozenAt(null);

  const root = useRef<HTMLDivElement>(null);
  const charts = useRef(new Map<Channel, HTMLCanvasElement>());
  const horizon = useRef<HTMLCanvasElement>(null);
  const compass = useRef<HTMLCanvasElement>(null);
  const cfg = useRef({ win, frozenAt });
  cfg.current = { win, frozenAt };

  // ---- one rAF redraw, scheduled only on change and only while visible
  const visible = useRef(true);
  const raf = useRef(0);
  const drawn = useRef(-1);
  const dirty = useRef(true);
  const draw = useCallback(() => {
    raf.current = 0;
    if (!visible.current || document.hidden) return;
    const { win, frozenAt } = cfg.current;
    if (!dirty.current && drawn.current === rec.version) return;
    if (frozenAt !== null && !dirty.current) return; // frozen: new samples don't change the picture
    dirty.current = false;
    drawn.current = rec.version;
    const tEnd = frozenAt ?? rec.lastT;
    charts.current.forEach((c, ch) => drawChart(c, ch, win, tEnd));
    const { from, to } = windowRange(0, tEnd);
    const k = to - 1 >= from ? to - 1 : sampleCount() - 1;
    const at = (ch: Channel) => (k >= 0 ? valueAt(ch, k) : NaN);
    if (horizon.current) drawHorizon(horizon.current, at("roll"), at("pitch"));
    if (compass.current) drawCompass(compass.current, at("heading"));
  }, []);
  const schedule = useCallback(
    (force = false) => {
      if (force) dirty.current = true;
      if (!raf.current && visible.current && !document.hidden) raf.current = requestAnimationFrame(draw);
    },
    [draw],
  );

  useEffect(() => {
    const un = subscribeRecorder(() => schedule());
    const ro = new ResizeObserver(() => schedule(true));
    const io = new IntersectionObserver(([e]) => {
      visible.current = e.isIntersecting;
      if (visible.current) schedule(true);
    });
    const onVis = () => !document.hidden && schedule(true);
    if (root.current) {
      ro.observe(root.current);
      io.observe(root.current);
    }
    document.addEventListener("visibilitychange", onVis);
    return () => {
      un();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      cancelAnimationFrame(raf.current);
      raf.current = 0;
    };
  }, [schedule]);
  useLayoutEffect(() => schedule(true), [channels, win, frozenAt, schedule]);

  // ---- actions
  const toggle = (c: Channel) =>
    setChannels((cs) => (cs.includes(c) ? cs.filter((x) => x !== c) : CHANNELS.filter((x) => x === c || cs.includes(x))));
  const flash = (s: string) => {
    setStatus(s);
    window.setTimeout(() => setStatus((cur) => (cur === s ? null : cur)), 3500);
  };
  const exportCsv = async () => {
    const csv = toCsv(win);
    const name = `telemetry-${stamp()}.csv`;
    if (workspace) {
      try {
        const dir = joinPath(workspace, "logs");
        if (!(await fsApi.exists(dir).catch(() => false))) await fsApi.mkdir(dir);
        await fsApi.write(joinPath(dir, name), csv);
        flash(`Saved logs/${name}`);
        return;
      } catch (e) {
        flash(`Could not write logs/${name}: ${String(e)}`);
        return;
      }
    }
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    flash(`Downloaded ${name}`);
  };

  // ---- tiles (latest values)
  const L = rec.latest;
  const n = sampleCount();
  const src = n ? L.source : null;
  const alt = last("alt"),
    spd = last("hspeed"),
    vs = last("vspeed"),
    hdg = last("heading"),
    batt = last("batt"),
    rng = last("range"),
    flow = last("flow"),
    dist = last("dist"),
    drift = last("drift"),
    nearest = last("nearest");
  const cells = L.cells || 4;
  const cellV = batt / cells;
  const battTone = Number.isNaN(batt) ? "dim" : cellV <= CELL_CRIT ? "err" : cellV <= CELL_LOW ? "warn" : undefined;
  const ekf = decodeEkf(L.ekfFlags);
  const ekfTitle =
    ekf.health === "none"
      ? "No EKF status (preview sim models flow fusion internally)"
      : `EKF flags 0x${(L.ekfFlags ?? 0).toString(16)}\nSet: ${ekf.set.join(", ") || "none"}${ekf.missing.length ? `\nMissing: ${ekf.missing.join(", ")}` : ""}`;
  const nearestTitle = sensors()
    .map((id, s) => `${id}: ${fmt(lastSensor(s), 2)} m`)
    .join("\n");
  const flowTone = Number.isNaN(flow) ? "dim" : flow < 50 ? "err" : flow < 120 ? "warn" : undefined;

  return (
    <div className="tl-panel" ref={root}>
      <div className="tl-bar">
        <span className={`tl-src ${src ?? "none"}`}>
          <i />
          {src === "live" ? "Live MAVLink" : src === "preview" ? "Preview sim" : "No data"}
        </span>
        {frozenAt !== null && <span className="tl-frozen">Frozen at {frozenAt.toFixed(1)} s</span>}
        {status && <span className="tl-status">{status}</span>}
        <span className="tl-grow" />
        <div className="tl-seg" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button key={w} className={w === win ? "on" : ""} onClick={() => setWin(w)}>
              {w}s
            </button>
          ))}
        </div>
        <div className="tl-pick-wrap">
          <button className={`tl-btn${picker ? " on" : ""}`} title="Choose charts" onClick={() => setPicker((p) => !p)}>
            <Icon d={I_LIST} />
            <span className="tl-btn-text">Charts</span>
          </button>
          {picker && (
            <>
              <div className="tl-scrim" onClick={() => setPicker(false)} />
              <div className="tl-pick">
                {CHANNELS.map((c) => (
                  <label key={c}>
                    <input type="checkbox" checked={channels.includes(c)} onChange={() => toggle(c)} />
                    <span>{c === "nearest" ? "Ranges (per sensor)" : CHANNEL_INFO[c].label}</span>
                    <em>{CHANNEL_INFO[c].unit}</em>
                  </label>
                ))}
                <div className="tl-pick-foot">
                  <button onClick={() => setChannels(DEFAULT_CHANNELS)}>Reset</button>
                </div>
              </div>
            </>
          )}
        </div>
        <button
          className={`tl-btn${frozenAt !== null ? " on" : ""}`}
          title={frozenAt !== null ? "Resume" : "Freeze charts"}
          disabled={!n}
          onClick={() => setFrozenAt((f) => (f === null ? rec.lastT : null))}
        >
          <Icon d={frozenAt !== null ? I_PLAY : I_PAUSE} />
        </button>
        <button className="tl-btn" title="Clear recording" disabled={!n} onClick={() => (setFrozenAt(null), clearRecorder())}>
          <Icon d={I_TRASH} />
        </button>
        <button className="tl-btn" title={workspace ? "Export CSV to logs/" : "Download CSV"} disabled={!n} onClick={() => void exportCsv()}>
          <Icon d={I_SAVE} />
          <span className="tl-btn-text">CSV</span>
        </button>
        {onClose && (
          <button className="tl-btn" title="Close" onClick={onClose}>
            <Icon d={I_CLOSE} />
          </button>
        )}
      </div>

      {!n ? (
        <div className="tl-empty">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.2} strokeLinecap="round">
            <path d="M3 12h4l2-5 4 10 2-5h6" />
          </svg>
          <b>No telemetry yet</b>
          <span>
            Fly a preview flight (<kbd>⌘</kbd>
            <kbd>↵</kbd>) or start SITL / connect a flight controller — MAVLink on tcp:5762 streams here automatically.
          </span>
        </div>
      ) : (
        <div className="tl-body">
          <div className="tl-tiles">
            <Tile label={src === "live" ? "Mode" : "Phase"} value={L.phase} sub={L.blockedBy.length ? `blocked: ${L.blockedBy.join(", ")}` : L.notice ?? undefined} />
            <Tile
              label="Armed"
              value={L.armed === null ? "—" : L.armed ? "ARMED" : "SAFE"}
              tone={L.armed ? "warn" : "dim"}
            />
            <Tile label="Altitude" value={fmt(alt, 2)} unit="m" sub={`vs ${fmt(vs, 2)} m/s`} />
            <Tile label="Speed" value={fmt(spd, 2)} unit="m/s" sub={Number.isNaN(dist) ? undefined : `target ${fmt(dist, 1)} m`} />
            <Tile label="Heading" value={fmt(hdg, 0)} unit="°" />
            <Tile
              label={`Battery ${cells}S`}
              value={fmt(batt, 2)}
              unit="V"
              sub={Number.isNaN(cellV) ? "no data" : `${cellV.toFixed(2)} V/cell`}
              tone={battTone}
              title={`Low ${CELL_LOW} V/cell · critical ${CELL_CRIT} V/cell`}
            />
            <Tile label="Rangefinder" value={fmt(rng, 2)} unit={Number.isFinite(rng) ? "m" : undefined} tone={Number.isNaN(rng) ? "dim" : undefined} />
            <Tile label="Flow quality" value={fmt(flow, 0)} sub={Number.isNaN(flow) ? undefined : "of 255"} tone={flowTone} />
            <Tile label="Nearest" value={fmt(nearest, 2)} unit={Number.isFinite(nearest) ? "m" : undefined} title={nearestTitle || undefined} tone={Number.isNaN(nearest) ? "dim" : undefined} />
            {!Number.isNaN(drift) && <Tile label="Drift" value={fmt(drift, 2)} unit="m" sub="|EKF − truth|" tone={drift > 0.5 ? "warn" : undefined} />}
            <div className="tl-tile" title={ekfTitle}>
              <span className="tl-tile-label">EKF</span>
              <span className="tl-tile-value">
                <i className={`tl-dot ${ekf.health}`} />
                {ekf.health === "none" ? "—" : ekf.health === "ok" ? "OK" : ekf.health === "warn" ? "DEGR" : "BAD"}
              </span>
              {ekf.missing.length > 0 && <span className="tl-tile-sub">no {ekf.missing[0]}</span>}
            </div>
          </div>

          <div className="tl-main">
            <div className="tl-charts">
              {channels.length === 0 && <div className="tl-hint">No charts selected — pick some under Charts.</div>}
              {channels.map((c) => {
                const v = last(c);
                return (
                  <div key={c} className="tl-chart">
                    <div className="tl-chart-head">
                      <b>{c === "nearest" ? "Ranges" : CHANNEL_INFO[c].label}</b>
                      {c === "nearest" &&
                        sensors().map((id, s) => (
                          <span key={id} className="tl-legend">
                            <i style={{ background: SERIES[s % SERIES.length] }} />
                            {id}
                          </span>
                        ))}
                      <span className="tl-grow" />
                      <em>{fmt(v, CHANNEL_INFO[c].digits)}</em>
                      <span className="tl-unit">{CHANNEL_INFO[c].unit}</span>
                    </div>
                    <canvas
                      ref={(el) => {
                        if (el) charts.current.set(c, el);
                        else charts.current.delete(c);
                      }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="tl-instruments">
              <div className="tl-inst">
                <canvas ref={horizon} />
                <span>
                  R {fmt(last("roll"), 0)}° · P {fmt(last("pitch"), 0)}°
                </span>
              </div>
              <div className="tl-inst">
                <canvas ref={compass} />
                <span>HDG {fmt(hdg, 0)}°</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default TelemetryPanel;
