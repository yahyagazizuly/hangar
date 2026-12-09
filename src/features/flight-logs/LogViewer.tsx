/**
 * Full-screen flight log analysis: summary, top-down track with the planned route, synced charts
 * (altitude, speed vs. obstacle speed cap, free distance / closest echo, battery) and a scrubbable timeline.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { PHASE_COLOR, recAt, type FlightLog, type LogRec } from "./flightLog";
import { IconClose, IconPlay, IconSpark, IconFiles } from "../../ui/Icons";
import "./flight-logs.css";

type Series = { label: string; color: string; get: (r: LogRec) => number | null; dash?: boolean };
type ChartDef = { title: string; unit: string; series: Series[]; min?: number; max?: number; ref?: { v: number; label: string } };

const fmt = (v: number | null | undefined, d = 2, unit = "") =>
  v === null || v === undefined || Number.isNaN(v) ? "—" : !Number.isFinite(v) ? "∞" : `${v.toFixed(d)}${unit}`;

function useSize(ref: React.RefObject<HTMLElement | null>) {
  const [s, setS] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setS({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return s;
}

function prep(c: HTMLCanvasElement, w: number, h: number) {
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.max(1, w * dpr);
  c.height = Math.max(1, h * dpr);
  c.style.width = `${w}px`;
  c.style.height = `${h}px`;
  const g = c.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}

// ------------------------------------------------------------------ chart

function Chart({ log, def, t, onSeek }: { log: FlightLog; def: ChartDef; t: number; onSeek: (t: number) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const { w, h } = useSize(host);
  const PAD = { l: 44, r: 10, t: 8, b: 18 };
  const dur = Math.max(log.stats.duration, 0.1);

  const range = useMemo(() => {
    let lo = def.min ?? Infinity,
      hi = def.max ?? -Infinity;
    if (def.min === undefined || def.max === undefined)
      for (const r of log.recs)
        for (const s of def.series) {
          const v = s.get(r);
          if (v === null || !Number.isFinite(v)) continue;
          if (def.min === undefined) lo = Math.min(lo, v);
          if (def.max === undefined) hi = Math.max(hi, v);
        }
    if (def.ref) hi = Math.max(hi, def.ref.v * 1.2);
    if (!Number.isFinite(lo)) lo = 0;
    if (!Number.isFinite(hi) || hi <= lo) hi = lo + 1;
    const pad = (hi - lo) * 0.08;
    return [def.min ?? lo - pad, hi + pad] as const;
  }, [log, def]);

  useEffect(() => {
    const c = cv.current;
    if (!c || !w || !h) return;
    const g = prep(c, w, h);
    const X = (tt: number) => PAD.l + (tt / dur) * (w - PAD.l - PAD.r);
    const Y = (v: number) => PAD.t + (1 - (v - range[0]) / (range[1] - range[0])) * (h - PAD.t - PAD.b);
    // phase bands
    for (const p of log.phases) {
      if (p.state !== "HOLD") continue;
      g.fillStyle = "#cca70018";
      g.fillRect(X(p.t0), PAD.t, Math.max(1, X(p.t1) - X(p.t0)), h - PAD.t - PAD.b);
    }
    // grid
    g.strokeStyle = "#2b2b2b";
    g.fillStyle = "#6e7681";
    g.font = "10px JetBrains Mono, SF Mono, Menlo, monospace";
    g.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const v = range[0] + ((range[1] - range[0]) * i) / 3;
      const y = Math.round(Y(v)) + 0.5;
      g.beginPath();
      g.moveTo(PAD.l, y);
      g.lineTo(w - PAD.r, y);
      g.stroke();
      g.textAlign = "right";
      g.fillText(v.toFixed(Math.abs(range[1] - range[0]) < 4 ? 1 : 0), PAD.l - 6, y + 3);
    }
    const step = dur > 120 ? 30 : dur > 40 ? 10 : dur > 12 ? 5 : 1;
    g.textAlign = "center";
    for (let s = 0; s <= dur; s += step) g.fillText(`${s}s`, X(s), h - 4);
    if (def.ref) {
      g.strokeStyle = "#f14c4c88";
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(PAD.l, Y(def.ref.v));
      g.lineTo(w - PAD.r, Y(def.ref.v));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = "#f14c4c";
      g.textAlign = "left";
      g.fillText(def.ref.label, PAD.l + 4, Y(def.ref.v) - 3);
    }
    // series
    for (const s of def.series) {
      g.strokeStyle = s.color;
      g.lineWidth = 1.5;
      g.setLineDash(s.dash ? [3, 3] : []);
      g.beginPath();
      let pen = false;
      for (const r of log.recs) {
        let v = s.get(r);
        if (v !== null && v === Infinity) v = range[1];
        if (v === null || !Number.isFinite(v)) {
          pen = false;
          continue;
        }
        const x = X(r.t),
          y = Y(Math.min(range[1], Math.max(range[0], v)));
        if (pen) g.lineTo(x, y);
        else g.moveTo(x, y);
        pen = true;
      }
      g.stroke();
    }
    g.setLineDash([]);
    // cursor
    const x = Math.round(X(t)) + 0.5;
    g.strokeStyle = "#ffffffaa";
    g.beginPath();
    g.moveTo(x, PAD.t);
    g.lineTo(x, h - PAD.b);
    g.stroke();
  }, [log, def, t, w, h, range, dur]);

  const r = log.recs[recAt(log, t)];
  const seek = (e: React.PointerEvent) => {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    onSeek(Math.max(0, Math.min(dur, ((e.clientX - b.left - PAD.l) / (b.width - PAD.l - PAD.r)) * dur)));
  };
  return (
    <div className="fl-chart">
      <div className="fl-chart-head">
        <b>{def.title}</b>
        {def.series.map((s) => (
          <span key={s.label} className="fl-legend">
            <i style={{ background: s.color }} /> {s.label} <em>{r ? fmt(s.get(r), 2) : "—"}</em>
          </span>
        ))}
        <span className="grow" />
        <span className="fl-unit">{def.unit}</span>
      </div>
      <div
        className="fl-canvas"
        ref={host}
        onPointerDown={(e) => (e.currentTarget.setPointerCapture(e.pointerId), seek(e))}
        onPointerMove={(e) => e.buttons && seek(e)}
      >
        <canvas ref={cv} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ track (top-down)

function Track({ log, t }: { log: FlightLog; t: number }) {
  const host = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const { w, h } = useSize(host);
  useEffect(() => {
    const c = cv.current;
    if (!c || !w || !h || !log.recs.length) return;
    const g = prep(c, w, h);
    const pts: [number, number][] = log.recs.map((r) => [r.e, r.n]); // x = east, y = north (up)
    for (const r of log.recs) {
      if (r.goal) pts.push([r.goal[1], r.goal[0]]);
      r.route?.forEach((p) => pts.push([p[1], p[0]]));
    }
    let x0 = Math.min(...pts.map((p) => p[0])),
      x1 = Math.max(...pts.map((p) => p[0])),
      y0 = Math.min(...pts.map((p) => p[1])),
      y1 = Math.max(...pts.map((p) => p[1]));
    const span = Math.max(x1 - x0, y1 - y0, 2) * 1.2;
    const cx = (x0 + x1) / 2,
      cy = (y0 + y1) / 2;
    const s = Math.min(w, h) / span;
    const X = (e: number) => w / 2 + (e - cx) * s;
    const Y = (n: number) => h / 2 - (n - cy) * s;
    // 1 m grid
    g.strokeStyle = "#232323";
    g.lineWidth = 1;
    const gs = span > 30 ? 5 : 1;
    for (let gx = Math.floor((cx - span) / gs) * gs; gx < cx + span; gx += gs) {
      g.beginPath();
      g.moveTo(X(gx), 0);
      g.lineTo(X(gx), h);
      g.stroke();
    }
    for (let gy = Math.floor((cy - span) / gs) * gs; gy < cy + span; gy += gs) {
      g.beginPath();
      g.moveTo(0, Y(gy));
      g.lineTo(w, Y(gy));
      g.stroke();
    }
    g.fillStyle = "#6e7681";
    g.font = "10px JetBrains Mono, Menlo, monospace";
    g.fillText(`grid ${gs} m · N ↑`, 8, h - 8);

    const i = recAt(log, t);
    const cur = log.recs[i];
    // planned route at this time
    if (cur.route?.length) {
      g.strokeStyle = "#c586c0";
      g.setLineDash([5, 4]);
      g.lineWidth = 1.5;
      g.beginPath();
      cur.route.forEach((p, k) => (k ? g.lineTo(X(p[1]), Y(p[0])) : g.moveTo(X(p[1]), Y(p[0]))));
      g.stroke();
      g.setLineDash([]);
    }
    // flown track, coloured by phase
    for (let k = 1; k < log.recs.length; k++) {
      const a = log.recs[k - 1],
        b = log.recs[k];
      g.strokeStyle = (PHASE_COLOR[b.state] ?? "#9d9d9d") + (k <= i ? "" : "44");
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(X(a.e), Y(a.n));
      g.lineTo(X(b.e), Y(b.n));
      g.stroke();
    }
    // take-off point, goal, carrot
    g.fillStyle = "#9d9d9d";
    g.beginPath();
    g.arc(X(0), Y(0), 4, 0, Math.PI * 2);
    g.fill();
    const goal = cur.goal ?? log.recs.find((r) => r.goal)?.goal;
    if (goal) {
      g.strokeStyle = "#4ec9b0";
      g.lineWidth = 2;
      g.beginPath();
      g.arc(X(goal[1]), Y(goal[0]), 7, 0, Math.PI * 2);
      g.stroke();
      g.beginPath();
      g.arc(X(goal[1]), Y(goal[0]), Math.max(2, 0.1 * s), 0, Math.PI * 2);
      g.stroke();
    }
    if (cur.carrot) {
      g.fillStyle = "#c586c0";
      g.beginPath();
      g.arc(X(cur.carrot[1]), Y(cur.carrot[0]), 3, 0, Math.PI * 2);
      g.fill();
    }
    // drone + heading
    const dx = X(cur.e),
      dy = Y(cur.n);
    g.save();
    g.translate(dx, dy);
    g.rotate(cur.yaw);
    g.fillStyle = "#ffffff";
    g.beginPath();
    g.moveTo(0, -10);
    g.lineTo(6, 7);
    g.lineTo(0, 3);
    g.lineTo(-6, 7);
    g.closePath();
    g.fill();
    g.restore();
  }, [log, t, w, h]);
  return (
    <div className="fl-track" ref={host}>
      <canvas ref={cv} />
    </div>
  );
}

// ------------------------------------------------------------------ DataFlash charts

const R2D = 180 / Math.PI;

/** Charts for an ArduPilot .BIN import: what the autopilot itself knew (EKF, attitude, flow, rangefinder). */
function dataflashCharts(log: FlightLog, hasBatt: boolean): ChartDef[] {
  const has = (f: (r: LogRec) => number | null) => log.recs.some((r) => {
    const v = f(r);
    return v !== null && Number.isFinite(v);
  });
  const c: ChartDef[] = [
    {
      title: "Altitude",
      unit: "m",
      series: [
        { label: "EKF alt", color: "#4fc1ff", get: (r) => r.alt },
        ...(has((r) => r.df?.rfnd ?? null) ? [{ label: "rangefinder", color: "#9d9d9d", get: (r: LogRec) => r.df?.rfnd ?? null, dash: true }] : []),
      ],
    },
    {
      title: "Speed",
      unit: "m/s",
      series: [
        { label: "horizontal", color: "#4ec9b0", get: (r) => (Number.isFinite(r.vh) ? r.vh : null) },
        ...(has((r) => r.df?.climb ?? null) ? [{ label: "climb", color: "#c586c0", get: (r: LogRec) => r.df?.climb ?? null, dash: true }] : []),
      ],
    },
    {
      title: "Attitude",
      unit: "deg",
      series: [
        { label: "roll", color: "#4fc1ff", get: (r) => (r.df ? r.df.roll * R2D : null) },
        { label: "pitch", color: "#ce9178", get: (r) => (r.df ? r.df.pitch * R2D : null) },
      ],
    },
  ];
  if (has((r) => r.df?.flowQ ?? null))
    c.push({ title: "Optical flow quality", unit: "0–255", min: 0, max: 255, series: [{ label: "quality", color: "#b5cea8", get: (r) => r.df?.flowQ ?? null }] });
  if (log.sensors.length)
    c.push({
      title: "Obstacle rangefinders",
      unit: "m",
      min: 0,
      series: log.sensors.map((s, k) => ({ label: s, color: ["#c586c0", "#f14c4c", "#dcdcaa", "#569cd6"][k % 4], get: (r: LogRec) => r.ranges[s] ?? null })),
    });
  if (hasBatt) c.push({ title: "Battery", unit: "V", series: [{ label: "pack", color: "#dcdcaa", get: (r) => r.batt }] });
  return c;
}

// ------------------------------------------------------------------ viewer

export function LogViewer({
  log,
  onClose,
  onAskClaude,
  onOpenRaw,
}: {
  log: FlightLog;
  onClose: () => void;
  onAskClaude: () => void;
  onOpenRaw: () => void;
}) {
  const [t, setT] = useState(log.stats.duration);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const st = log.stats;
  const dur = Math.max(st.duration, 0.1);

  useEffect(() => {
    if (!playing) return;
    let last = performance.now(),
      raf = 0;
    const tick = (now: number) => {
      setT((x) => {
        const nx = x + ((now - last) / 1000) * speed;
        if (nx >= dur) setPlaying(false);
        return Math.min(dur, nx);
      });
      last = now;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, dur]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => {
          if (!p && t >= dur) setT(0);
          return !p;
        });
      } else if (e.key === "ArrowRight") setT((x) => Math.min(dur, x + (e.shiftKey ? 5 : 0.5)));
      else if (e.key === "ArrowLeft") setT((x) => Math.max(0, x - (e.shiftKey ? 5 : 0.5)));
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, t, dur]);

  const df = log.df;
  const [msgFilter, setMsgFilter] = useState<"all" | "warn">("all");
  const hasBatt = log.recs.some((r) => r.batt);
  const hasTruth = log.recs.some((r) => r.clearance !== null);
  const charts: ChartDef[] = useMemo(() => {
    if (df) return dataflashCharts(log, hasBatt);
    const c: ChartDef[] = [
      { title: "Altitude", unit: "m", min: 0, series: [{ label: "alt", color: "#4fc1ff", get: (r) => r.alt }] },
      {
        title: "Speed",
        unit: "m/s",
        min: 0,
        series: [
          { label: "ground speed", color: "#4ec9b0", get: (r) => r.vh },
          { label: "obstacle cap", color: "#cca700", get: (r) => (Number.isFinite(r.vCap) ? r.vCap : null), dash: true },
        ],
      },
      {
        title: "Obstacles",
        unit: "m",
        min: 0,
        max: 4,
        series: [
          { label: "free ahead", color: "#c586c0", get: (r) => r.ahead },
          { label: "closest echo", color: "#f14c4c", get: (r) => r.minRange },
          ...(hasTruth ? [{ label: "true clearance", color: "#9d9d9d", get: (r: LogRec) => r.clearance, dash: true }] : []),
        ],
      },
    ];
    if (hasBatt) c.push({ title: "Battery", unit: "V", series: [{ label: "pack", color: "#dcdcaa", get: (r) => r.batt }] });
    return c;
  }, [hasBatt, hasTruth, df, log]);

  const i = recAt(log, t);
  const cur = log.recs[i];

  // Findings: what a reviewer would look at first.
  const findings = useMemo(() => {
    if (log.df) return log.df.findings;
    const f: { lvl: "ok" | "warn" | "bad"; text: string }[] = [];
    if (st.finalMiss !== null)
      f.push(
        st.finalMiss <= 0.15
          ? { lvl: "ok", text: `Landed ${(st.finalMiss * 100).toFixed(0)} cm from the target` }
          : { lvl: "warn", text: `Landed ${st.finalMiss.toFixed(2)} m from the target` },
      );
    if (Number.isFinite(st.minRange))
      f.push(
        st.minRange < 0.35
          ? { lvl: "bad", text: `Closest echo in flight ${st.minRange.toFixed(2)} m — too close` }
          : { lvl: st.minRange < 0.6 ? "warn" : "ok", text: `Closest echo in flight ${st.minRange.toFixed(2)} m` },
      );
    if (st.holds) f.push({ lvl: "warn", text: `${st.holds} hold${st.holds > 1 ? "s" : ""}, ${st.holdTime.toFixed(1)} s blocked in total` });
    if (st.straight > 0.3 && st.path / Math.max(st.straight, 0.01) > 1.6)
      f.push({ lvl: "warn", text: `Path ${st.path.toFixed(1)} m is ${(st.path / st.straight).toFixed(1)}× the straight line (detours)` });
    if (st.battMin !== null && st.battMin < 13.2) f.push({ lvl: "bad", text: `Battery sagged to ${st.battMin.toFixed(2)} V (4S < 3.3 V/cell)` });
    const blind = log.sensors.filter((s) => log.recs.some((r) => r.state === "FLY" && r.ranges[s] === null));
    if (blind.length) f.push({ lvl: "warn", text: `No data in flight from: ${blind.join(", ")}` });
    if (st.rate && st.rate < 5) f.push({ lvl: "warn", text: `Loop ran at ${st.rate.toFixed(1)} Hz — slower than planned` });
    const last = log.recs[log.recs.length - 1];
    if (last && !["LAND", "LANDED"].includes(last.state)) f.push({ lvl: "bad", text: `Log ends in ${last.state} — the script stopped mid-flight` });
    return f;
  }, [log, st]);

  return (
    <div className="fl">
      <div className="fl-head">
        <div className="fl-brand">FLIGHT LOG</div>
        <span className="fl-name">{log.name}</span>
        <span className={`fl-badge ${log.source === "preview" ? "preview" : "drone"}`}>
          {log.source === "preview" ? "preview sim" : log.source === "dataflash" ? "ArduPilot DataFlash" : "SITL / drone"}
        </span>
        {df?.firmware && <span className="fl-name">{df.firmware}</span>}
        <span className="grow" />
        {!df && (
          <button className="db-btn" onClick={onOpenRaw} title="Open the JSONL in the editor">
            <IconFiles size={13} /> Raw
          </button>
        )}
        <button className="db-btn primary" onClick={onAskClaude} title="Send this log to Claude Code for analysis">
          <IconSpark size={13} /> Analyze with Claude
        </button>
        <button className="db-btn ghost" onClick={onClose} title="Close (Esc)">
          <IconClose size={15} />
        </button>
      </div>

      <div className="fl-body">
        <div className={`fl-left${df ? " df" : ""}`}>
          {df ? (
            <div className="fl-stats">
              <div><span>Duration</span><b>{fmt(st.duration, 1, " s")}</b></div>
              <div><span>Armed</span><b>{fmt(log.recs.filter((r) => r.df?.armed).length / Math.max(df.rate, 1e-9), 1, " s")}</b></div>
              <div><span>Max altitude</span><b>{fmt(st.maxAlt, 2, " m")}</b></div>
              <div><span>Max speed</span><b>{fmt(st.maxSpeed, 2, " m/s")}</b></div>
              <div><span>Path / straight</span><b>{fmt(st.path, 1)} / {fmt(st.straight, 1, " m")}</b></div>
              <div><span>Battery</span><b>{st.battStart === null ? "—" : `${st.battStart.toFixed(2)} → ${st.battEnd!.toFixed(2)} V`}</b></div>
              <div><span>Params</span><b>{Object.keys(df.params).length}</b></div>
              <div><span>Log</span><b>{(df.bytes / 1048576).toFixed(1)} MB · {Object.keys(df.typeCounts).length} types</b></div>
            </div>
          ) : (
          <div className="fl-stats">
            <div><span>Duration</span><b>{fmt(st.duration, 1, " s")}</b></div>
            <div><span>Max altitude</span><b>{fmt(st.maxAlt, 2, " m")}</b></div>
            <div><span>Max speed</span><b>{fmt(st.maxSpeed, 2, " m/s")}</b></div>
            <div><span>Path / straight</span><b>{fmt(st.path, 1)} / {fmt(st.straight, 1, " m")}</b></div>
            <div><span>Landing miss</span><b>{st.finalMiss === null ? "—" : fmt(st.finalMiss * 100, 0, " cm")}</b></div>
            <div><span>Closest echo</span><b>{fmt(st.minRange, 2, " m")}</b></div>
            <div><span>Holds</span><b>{st.holds} · {fmt(st.holdTime, 1, " s")}</b></div>
            <div><span>Battery</span><b>{st.battStart === null ? "—" : `${st.battStart.toFixed(2)} → ${st.battEnd!.toFixed(2)} V`}</b></div>
          </div>
          )}
          <Track log={log} t={t} />
          <div className="fl-findings">
            {[...log.warnings.map((w) => ({ lvl: "bad" as const, text: w })), ...findings].map((f, k) => (
              <div key={k} className={f.lvl}>
                <i /> {f.text}
              </div>
            ))}
          </div>
          {df && (
            <div className="fl-msgs">
              <div className="fl-msgs-head">
                <b>Messages</b> <span className="count">{df.messages.length}</span>
                <span className="grow" />
                <div className="db-seg">
                  <button className={msgFilter === "all" ? "on" : ""} onClick={() => setMsgFilter("all")}>All</button>
                  <button className={msgFilter === "warn" ? "on" : ""} onClick={() => setMsgFilter("warn")}>Warnings</button>
                </div>
              </div>
              <div className="fl-msgs-list">
                {df.messages
                  .filter((m) => msgFilter === "all" || m.lvl !== "info")
                  .map((m, k) => (
                    <div
                      key={k}
                      className={`${m.lvl}${Math.abs(m.t - t) < 0.05 ? " cur" : ""}`}
                      onClick={() => (setPlaying(false), setT(Math.max(0, Math.min(dur, m.t))))}
                      title="Seek here"
                    >
                      <span className="tm">{m.t < 0 ? "boot" : `${m.t.toFixed(1)}s`}</span>
                      <span className="kd">{m.kind}</span>
                      <span className="tx">{m.text}</span>
                    </div>
                  ))}
                {!df.messages.length && <div className="info"><span className="tx">No MSG / ERR / EV / MODE / ARM records.</span></div>}
              </div>
            </div>
          )}
        </div>
        <div className="fl-right">
          {charts.map((c) => (
            <Chart key={c.title} log={log} def={c} t={t} onSeek={(x) => (setPlaying(false), setT(x))} />
          ))}
          {cur && (
            <div className="fl-now">
              <span className="fl-phase" style={{ background: PHASE_COLOR[cur.state] ?? "#555" }}>{cur.state}</span>
              {cur.df && <span className={cur.df.armed ? "near" : ""}>{cur.df.armed ? "ARMED" : "disarmed"}</span>}
              <span>t {cur.t.toFixed(2)} s</span>
              <span>N {cur.n.toFixed(2)} · E {cur.e.toFixed(2)} m</span>
              <span>alt {cur.alt.toFixed(2)} m</span>
              <span>hdg {(((cur.yaw * 180) / Math.PI + 360) % 360).toFixed(0)}°</span>
              {cur.df && (
                <>
                  <span>roll {fmt((cur.df.roll * 180) / Math.PI, 1, "°")} · pitch {fmt((cur.df.pitch * 180) / Math.PI, 1, "°")}</span>
                  <span>rfnd {fmt(cur.df.rfnd, 2, " m")}</span>
                  <span>flow q {fmt(cur.df.flowQ, 0)}</span>
                  {cur.batt !== null && <span>{fmt(cur.batt, 2, " V")}</span>}
                </>
              )}
              {log.sensors.map((s) => (
                <span key={s} className={cur.ranges[s] === null ? "nodata" : (cur.ranges[s] ?? 9) < 0.6 ? "near" : ""}>
                  {s} {cur.ranges[s] === null ? "—" : fmt(cur.ranges[s], 2)}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="fl-foot">
        <button
          className="db-btn"
          onClick={() => {
            if (!playing && t >= dur) setT(0);
            setPlaying(!playing);
          }}
          title="Play / pause (Space)"
        >
          {playing ? "❚❚" : <IconPlay size={11} />}
        </button>
        <div className="db-seg">
          {[1, 2, 4].map((x) => (
            <button key={x} className={speed === x ? "on" : ""} onClick={() => setSpeed(x)}>
              {x}×
            </button>
          ))}
        </div>
        <div className="fl-timeline">
          <div className="fl-strip">
            {log.phases.map((p, k) => (
              <div
                key={k}
                title={`${p.state} ${p.t0.toFixed(1)}–${p.t1.toFixed(1)} s`}
                style={{ left: `${(p.t0 / dur) * 100}%`, width: `${Math.max(0.3, ((p.t1 - p.t0) / dur) * 100)}%`, background: PHASE_COLOR[p.state] ?? "#555" }}
                onClick={() => setT(p.t0)}
              />
            ))}
          </div>
          <input type="range" min={0} max={dur} step={0.01} value={t} onChange={(e) => (setPlaying(false), setT(Number(e.target.value)))} />
        </div>
        <span className="fl-time">
          {t.toFixed(1)} / {dur.toFixed(1)} s
        </span>
      </div>
    </div>
  );
}

export default LogViewer;
