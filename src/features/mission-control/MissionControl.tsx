import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DroneSpec, MissionSpec } from "../../core/drone";
import { GRID_RES, unkey } from "../../sim/flight/nav";
import { liveStore, useStore } from "../../core/store";
import { isRange } from "../../sim/sensors/sensors";
import { session, type Frame, type SimEvent } from "../../sim/session";
import { MissionControlScene, type MapCam, type McLayers } from "./MissionControlScene";
import { IconCamera, IconClose, IconPause, IconPlay, IconRadar, IconReset, IconSliders } from "../../ui/Icons";
import { TargetInput } from "../sidebar/MissionPanel";
import { RealismPanel } from "./RealismPanel";
import { EFFECTS, fx, useRealism } from "../../sim/realism";
import { buildWorld } from "../../sim/world";
import { FLOW_FUSE_Q } from "../../sim/sensors/flow";
import { FrameGate } from "../../sim/frameGate";

const useSession = () => useSyncExternalStore(session.subscribe, session.getVersion);
const deg = (r: number) => (r * 180) / Math.PI;
const fmt = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "∞");
const SPEEDS = [0.25, 0.5, 1, 2, 4];
const PHASES = ["TAKEOFF", "TURN", "FLY", "LAND", "LANDED"] as const;
const PHASE_COLOR: Record<string, string> = {
  IDLE: "#5a6168",
  TAKEOFF: "#4fc1ff",
  TURN: "#b48cff",
  FLY: "#3dd68c",
  HOLD: "#f14c4c",
  LAND: "#ffb020",
  LANDED: "#8a939b",
};

/** requestAnimationFrame loop for canvases that should move smoothly between 10 Hz updates. */
function useFrameLoop(draw: (f: Frame) => void) {
  const ref = useRef(draw);
  ref.current = draw;
  useEffect(() => {
    let raf = 0;
    const gate = new FrameGate(200);
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (gate.due(performance.now())) ref.current(session.view());
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, []);
}

/** Canvas sized to its box in device pixels. */
function useCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const size = useRef({ w: 1, h: 1, dpr: 1 });
  useEffect(() => {
    const c = ref.current!;
    const ro = new ResizeObserver(() => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const r = c.getBoundingClientRect();
      size.current = { w: Math.max(1, r.width), h: Math.max(1, r.height), dpr };
      c.width = Math.round(r.width * dpr);
      c.height = Math.round(r.height * dpr);
    });
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  const ctx = () => {
    const c = ref.current;
    if (!c) return null;
    const g = c.getContext("2d")!;
    const { dpr } = size.current;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return g;
  };
  return { ref, size, ctx };
}

// ------------------------------------------------------------------ attitude indicator

function Adi() {
  const { ref, size, ctx } = useCanvas();
  useFrameLoop((f) => {
    const g = ctx();
    if (!g) return;
    const { w, h } = size.current;
    const cx = w / 2;
    const cy = h / 2 - 10;
    const R = Math.min(w, h - 34) / 2 - 4;
    g.clearRect(0, 0, w, h);
    if (R < 12) return;
    g.save();
    g.beginPath();
    g.arc(cx, cy, R, 0, Math.PI * 2);
    g.clip();
    const pxDeg = R / 25;
    g.translate(cx, cy);
    g.rotate(f.roll);
    const off = deg(f.pitch) * pxDeg; // nose down → horizon moves up
    g.fillStyle = "#2f6fb0";
    g.fillRect(-2 * R, -2 * R - off, 4 * R, 2 * R);
    g.fillStyle = "#7a5230";
    g.fillRect(-2 * R, -off, 4 * R, 2 * R);
    g.strokeStyle = "#fff";
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(-2 * R, -off);
    g.lineTo(2 * R, -off);
    g.stroke();
    g.font = "9px ui-monospace, monospace";
    g.fillStyle = "#fff";
    g.lineWidth = 1;
    for (let p = -20; p <= 20; p += 5) {
      if (!p) continue;
      const y = -off - p * pxDeg;
      const l = p % 10 ? R * 0.18 : R * 0.32;
      g.beginPath();
      g.moveTo(-l, y);
      g.lineTo(l, y);
      g.stroke();
      if (!(p % 10)) g.fillText(String(Math.abs(p)), l + 3, y + 3);
    }
    g.restore();
    // Roll scale.
    g.strokeStyle = "#cfd6dc";
    g.lineWidth = 1.2;
    for (const a of [-45, -30, -20, -10, 0, 10, 20, 30, 45]) {
      const r = (a - 90) * (Math.PI / 180);
      const l = a % 30 ? 5 : 9;
      g.beginPath();
      g.moveTo(cx + Math.cos(r) * R, cy + Math.sin(r) * R);
      g.lineTo(cx + Math.cos(r) * (R - l), cy + Math.sin(r) * (R - l));
      g.stroke();
    }
    g.save();
    g.translate(cx, cy);
    g.rotate(f.roll);
    g.fillStyle = "#ffb020";
    g.beginPath();
    g.moveTo(0, -R + 2);
    g.lineTo(-5, -R + 11);
    g.lineTo(5, -R + 11);
    g.fill();
    g.restore();
    // Aircraft symbol.
    g.strokeStyle = "#ffb020";
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(cx - R * 0.55, cy);
    g.lineTo(cx - R * 0.18, cy);
    g.lineTo(cx - R * 0.1, cy + 6);
    g.moveTo(cx + R * 0.55, cy);
    g.lineTo(cx + R * 0.18, cy);
    g.lineTo(cx + R * 0.1, cy + 6);
    g.stroke();
    g.fillStyle = "#ffb020";
    g.fillRect(cx - 2, cy - 2, 4, 4);
    g.strokeStyle = "#3a4148";
    g.lineWidth = 2;
    g.beginPath();
    g.arc(cx, cy, R, 0, Math.PI * 2);
    g.stroke();
    // Heading tape.
    const ty = h - 22;
    const hdg = ((deg(f.yaw) % 360) + 360) % 360;
    g.save();
    g.beginPath();
    g.rect(6, ty - 2, w - 12, 22);
    g.clip();
    g.fillStyle = "#14181b";
    g.fillRect(6, ty - 2, w - 12, 22);
    g.strokeStyle = "#9aa4ab";
    g.fillStyle = "#cfd6dc";
    g.lineWidth = 1;
    g.font = "10px ui-monospace, monospace";
    g.textAlign = "center";
    const pxPer = 2.2;
    for (let d = Math.floor((hdg - 60) / 5) * 5; d <= hdg + 60; d += 5) {
      const x = cx + (d - hdg) * pxPer;
      const v = ((d % 360) + 360) % 360;
      g.beginPath();
      g.moveTo(x, ty - 2);
      g.lineTo(x, ty + (v % 30 ? 4 : 8));
      g.stroke();
      if (!(v % 30)) g.fillText(v === 0 ? "N" : v === 90 ? "E" : v === 180 ? "S" : v === 270 ? "W" : String(v), x, ty + 17);
    }
    g.restore();
    g.fillStyle = "#ffb020";
    g.beginPath();
    g.moveTo(cx, ty + 1);
    g.lineTo(cx - 5, ty - 6);
    g.lineTo(cx + 5, ty - 6);
    g.fill();
    g.font = "600 11px ui-monospace, monospace";
    g.textAlign = "center";
    g.fillStyle = "#fff";
    g.fillText(`${hdg.toFixed(0).padStart(3, "0")}°`, cx, ty - 9);
    g.textAlign = "left";
  });
  return <canvas ref={ref} className="mc-adi" />;
}

// ------------------------------------------------------------------ 2D occupancy map

function OccMap({ mission, onSetTarget }: { mission: MissionSpec | null; onSetTarget: (x: number, y: number) => void }) {
  const { ref, size, ctx } = useCanvas();
  const img = useRef<{ key: string; canvas: HTMLCanvasElement; n: number } | null>(null);
  const view = useRef({ cx: 0, cy: 0, scale: 0, follow: false });
  const fitW = useRef(0);
  const [truth, setTruth] = useState(true);
  const [cones, setCones] = useState(true);
  const [follow, setFollow] = useState(false);
  const [mem, setMem] = useState(true);
  const [wind, setWind] = useState(false);
  const opts = useRef({ truth, cones, mem, wind });
  opts.current = { truth, cones, mem, wind };
  const openings = useRef<ReturnType<typeof buildWorld>["openings"]>([]);
  useEffect(() => {
    openings.current = mission ? buildWorld(mission.obstacles).openings : [];
  }, [mission]);
  view.current.follow = follow;

  const area = mission?.area ?? 10;
  const fit = useCallback(() => {
    const { w, h } = size.current;
    view.current.scale = Math.max(4, (Math.min(w, h) - 16) / area);
    view.current.cx = 0;
    view.current.cy = 0;
  }, [area, size]);
  useEffect(() => fit(), [fit]);

  /** Grid image: white free, black obstacle, grey unseen (cells known by time `upto`). */
  const gridImage = () => {
    const map = session.ap?.map;
    const n = Math.round(area / GRID_RES) + 1;
    const upto = session.viewT;
    const key = `${n}:${map?.version ?? -1}:${map?.freeAt.size ?? 0}:${upto === null ? "l" : upto.toFixed(1)}:${session.version}`;
    if (img.current?.key === key) return img.current;
    const c = img.current?.n === n ? img.current.canvas : document.createElement("canvas");
    c.width = c.height = n;
    const g = c.getContext("2d")!;
    const data = g.createImageData(n, n);
    const d = data.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = d[i + 1] = d[i + 2] = 118;
      d[i + 3] = 255;
    }
    const half = (n - 1) / 2;
    const put = (k: number, v: number) => {
      const [ci, cj] = unkey(k); // north, east cells
      const px = Math.round(cj + half);
      const py = Math.round(half - ci);
      if (px < 0 || py < 0 || px >= n || py >= n) return;
      const o = (py * n + px) * 4;
      d[o] = d[o + 1] = d[o + 2] = v;
    };
    if (map) {
      for (const [k, at] of map.freeAt) if (upto === null || at <= upto) put(k, 238);
      for (const [k, at] of map.occAt) {
        if (upto !== null ? at > upto : !map.isOccupied(k)) continue;
        put(k, 16);
      }
    }
    g.putImageData(data, 0, 0);
    img.current = { key, canvas: c, n };
    return img.current;
  };

  useFrameLoop((f) => {
    const g = ctx();
    if (!g) return;
    const { w, h } = size.current;
    if (w < 20 || h < 20) return;
    const v = view.current;
    if (!v.scale || size.current.w !== fitW.current) {
      if (!fitW.current) fit();
      fitW.current = size.current.w;
    }
    if (v.follow) {
      v.cx += (f.est.e - v.cx) * 0.15;
      v.cy += (f.est.n - v.cy) * 0.15;
    }
    const X = (e: number) => w / 2 + (e - v.cx) * v.scale;
    const Y = (n: number) => h / 2 - (n - v.cy) * v.scale;
    g.fillStyle = "#0d0f11";
    g.fillRect(0, 0, w, h);
    const im = gridImage();
    const halfM = ((im.n - 1) / 2) * GRID_RES + GRID_RES / 2;
    g.imageSmoothingEnabled = false;
    g.drawImage(im.canvas, X(-halfM), Y(halfM), 2 * halfM * v.scale, 2 * halfM * v.scale);

    // Floor patches (optical-flow texture): blue = uniform, green = textured.
    if (opts.current.truth && mission?.floor?.length) {
      for (const z of mission.floor) {
        g.fillStyle = `hsla(${(0.58 - 0.3 * z.texture) * 360}, 60%, 50%, 0.16)`;
        g.fillRect(X(z.pos[0] - z.size[0] / 2), Y(z.pos[1] + z.size[1] / 2), z.size[0] * v.scale, z.size[1] * v.scale);
        if (v.scale > 25 && z.name) {
          g.fillStyle = "#9fc6e0aa";
          g.font = "10px ui-monospace, monospace";
          g.fillText(`${z.name} (${z.texture})`, X(z.pos[0] - z.size[0] / 2) + 3, Y(z.pos[1] + z.size[1] / 2) + 11);
        }
      }
    }

    // Depth-camera obstacle memory (confidence → opacity) — part of what the drone knows.
    if (opts.current.mem && session.memory.cells.size) {
      const sz = Math.max(1.5, GRID_RES * v.scale);
      for (const [n, e, c, occ] of session.memory.draw()) {
        g.fillStyle = occ ? `rgba(255,140,40,${0.35 + 0.6 * c})` : `rgba(255,170,80,${0.5 * c})`;
        g.fillRect(X(e) - sz / 2, Y(n) - sz / 2, sz, sz);
      }
    }

    // Real obstacles (comparison only — the drone does not know them).
    if (opts.current.truth && mission) {
      g.strokeStyle = "#ff4d4d";
      g.lineWidth = 1.5;
      for (const o of mission.obstacles) {
        if (o.size[2] < (mission.altitude ?? 1.5)) g.setLineDash([4, 3]);
        else g.setLineDash([]);
        g.beginPath();
        if (o.shape === "cylinder") g.arc(X(o.pos[0]), Y(o.pos[1]), (o.size[0] / 2) * v.scale, 0, Math.PI * 2);
        else g.rect(X(o.pos[0] - o.size[0] / 2), Y(o.pos[1] + o.size[1] / 2), o.size[0] * v.scale, o.size[1] * v.scale);
        g.stroke();
      }
      g.setLineDash([]);
      // Doors (green: open, brown: closed) and windows (cyan: glass, dashed: open).
      for (const op of openings.current) {
        const a = [op.c[0] - (op.axis[0] * op.width) / 2, op.c[1] - (op.axis[1] * op.width) / 2];
        const b = [op.c[0] + (op.axis[0] * op.width) / 2, op.c[1] + (op.axis[1] * op.width) / 2];
        g.strokeStyle = op.kind === "door" ? (op.open ? "#3dd68c" : "#b07a4a") : "#5fd4ff";
        g.lineWidth = 3;
        g.setLineDash(op.open ? [4, 3] : []);
        g.beginPath();
        g.moveTo(X(a[1]), Y(a[0]));
        g.lineTo(X(b[1]), Y(b[0]));
        g.stroke();
        if (op.wind) {
          const s = Math.sign(op.wind);
          const cx = X(op.c[1]), cy = Y(op.c[0]);
          const tx = X(op.c[1] + op.normal[1] * s * 1.2), ty = Y(op.c[0] + op.normal[0] * s * 1.2);
          g.strokeStyle = "#a8e6ff";
          g.lineWidth = 1.5;
          g.setLineDash([2, 2]);
          g.beginPath();
          g.moveTo(cx, cy);
          g.lineTo(tx, ty);
          g.stroke();
        }
      }
      g.setLineDash([]);
    }

    // Wind field at flight altitude (live flight only).
    if (opts.current.wind && session.env && session.flying) {
      const env = session.env;
      const step = Math.max(0.5, 40 / v.scale);
      const e0 = v.cx - w / 2 / v.scale, e1 = v.cx + w / 2 / v.scale;
      const n0 = v.cy - h / 2 / v.scale, n1 = v.cy + h / 2 / v.scale;
      g.strokeStyle = "#7fd8ffaa";
      g.lineWidth = 1.2;
      for (let n = Math.ceil(n0 / step) * step; n < n1; n += step)
        for (let e = Math.ceil(e0 / step) * step; e < e1; e += step) {
          const ws = env.wind(n, e, mission?.altitude ?? 1.5).w;
          const sp = Math.hypot(ws[0], ws[1]);
          if (sp < 0.05) continue;
          const L = Math.min(step * 0.9, sp * step * 0.35) * v.scale;
          const x = X(e), y = Y(n);
          const dx = (ws[1] / sp) * L, dy = (-ws[0] / sp) * L;
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(x + dx, y + dy);
          g.lineTo(x + dx - dx * 0.3 - dy * 0.2, y + dy - dy * 0.3 + dx * 0.2);
          g.stroke();
        }
    }

    // Sensor cones.
    if (opts.current.cones && session.spec) {
      for (const s of session.spec.sensors) {
        if (!isRange(s) || Math.hypot(s.dir[0], s.dir[1]) < 0.3) continue;
        const a0 = Math.atan2(s.dir[0], s.dir[1]) + f.yaw; // clockwise from north
        const half = ((s.fov / 2) * Math.PI) / 180;
        const e = f.echoes[s.id];
        const r = Math.max(1, (e?.d ?? s.range) * v.scale);
        g.fillStyle = e?.d !== null && e?.d !== undefined && mission && e.d < mission.safety ? "#ff4d4d33" : "#4fc1ff1f";
        g.beginPath();
        g.moveTo(X(f.est.e), Y(f.est.n));
        // canvas angle: 0 = +x (east), clockwise (y down) — heading h → canvas angle h − 90°
        g.arc(X(f.est.e), Y(f.est.n), r, a0 - half - Math.PI / 2, a0 + half - Math.PI / 2);
        g.closePath();
        g.fill();
      }
    }

    // Trails: blue = where the drone believes it flew, faint white = where it really flew.
    const trail = (get: (fr: Frame) => [number, number], color: string, width: number, dash: number[]) => {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      let first = true;
      for (const fr of session.frames) {
        if (session.viewT !== null && fr.t > session.viewT) break;
        const [n, e] = get(fr);
        if (first) g.moveTo(X(e), Y(n));
        else g.lineTo(X(e), Y(n));
        first = false;
      }
      g.stroke();
      g.setLineDash([]);
    };
    const drifted = session.frames.some((fr) => fr.navErr > 0.03);
    if (drifted && opts.current.truth) trail((fr) => [fr.n, fr.e], "#ffffff66", 1.5, [3, 3]);
    trail((fr) => [fr.est.n, fr.est.e], "#19a7e0", 2, []);

    // Route.
    if (f.route >= 0 && (f.phase === "FLY" || f.phase === "HOLD" || f.phase === "TURN")) {
      const pts = session.routes[f.route];
      g.strokeStyle = "#3dd6f5";
      g.setLineDash([6, 4]);
      g.lineWidth = 1.8;
      g.beginPath();
      pts.forEach(([n, e], i) => (i ? g.lineTo(X(e), Y(n)) : g.moveTo(X(e), Y(n))));
      g.stroke();
      g.setLineDash([]);
      for (const [n, e] of pts.slice(1, -1)) {
        g.fillStyle = "#3dd6f5";
        g.fillRect(X(e) - 2.5, Y(n) - 2.5, 5, 5);
      }
      if (f.carrot) {
        g.beginPath();
        g.arc(X(f.carrot[1]), Y(f.carrot[0]), 4, 0, Math.PI * 2);
        g.fill();
      }
    }

    // Target.
    if (mission) {
      g.strokeStyle = "#ffb020";
      g.lineWidth = 2.5;
      g.beginPath();
      g.arc(X(mission.target[0]), Y(mission.target[1]), 8, 0, Math.PI * 2);
      g.stroke();
      g.beginPath();
      g.arc(X(mission.target[0]), Y(mission.target[1]), 0.1 * v.scale, 0, Math.PI * 2);
      g.stroke();
    }

    // Drone (at its estimate) and, if they differ, where it really is.
    if (f.navErr > 0.03 && opts.current.truth) {
      g.strokeStyle = "#ffffffcc";
      g.lineWidth = 1.5;
      g.setLineDash([2, 2]);
      g.beginPath();
      g.moveTo(X(f.est.e), Y(f.est.n));
      g.lineTo(X(f.e), Y(f.n));
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      g.arc(X(f.e), Y(f.n), 6, 0, Math.PI * 2);
      g.stroke();
    }
    const dx = X(f.est.e);
    const dy = Y(f.est.n);
    g.fillStyle = "#0b5fff";
    g.beginPath();
    g.arc(dx, dy, 6, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = "#0b5fff";
    g.lineWidth = 3.5;
    g.beginPath();
    g.moveTo(dx, dy);
    g.lineTo(dx + Math.sin(f.yaw) * 22, dy - Math.cos(f.yaw) * 22);
    g.stroke();

    // Scale bar & north.
    const m1 = Math.pow(10, Math.floor(Math.log10(80 / v.scale)));
    const len = [1, 2, 5].map((k) => k * m1).find((x) => x * v.scale > 50) ?? m1 * 10;
    g.fillStyle = "#fff";
    g.fillRect(12, h - 14, len * v.scale, 3);
    g.font = "10px ui-monospace, monospace";
    g.fillText(`${len} m`, 12, h - 19);
    g.textAlign = "center";
    g.fillText("N ↑", w - 20, 18);
    g.textAlign = "left";
  });

  // Pan, zoom, click to set the target.
  useEffect(() => {
    const c = ref.current!;
    let down: { x: number; y: number; moved: boolean } | null = null;
    const toWorld = (cx: number, cy: number) => {
      const r = c.getBoundingClientRect();
      const v = view.current;
      return { e: v.cx + (cx - r.left - r.width / 2) / v.scale, n: v.cy - (cy - r.top - r.height / 2) / v.scale };
    };
    const pd = (e: PointerEvent) => {
      down = { x: e.clientX, y: e.clientY, moved: false };
      c.setPointerCapture(e.pointerId);
    };
    const pm = (e: PointerEvent) => {
      if (!down) return;
      const dx = e.clientX - down.x;
      const dy = e.clientY - down.y;
      if (Math.hypot(dx, dy) > 3) down.moved = true;
      if (down.moved) {
        view.current.cx -= dx / view.current.scale;
        view.current.cy += dy / view.current.scale;
        down.x = e.clientX;
        down.y = e.clientY;
      }
    };
    const pu = (e: PointerEvent) => {
      if (down && !down.moved && !session.flying && session.viewT === null) {
        const p = toWorld(e.clientX, e.clientY);
        const h = area / 2;
        onSetTarget(Math.round(Math.max(-h, Math.min(h, p.e)) * 20) / 20, Math.round(Math.max(-h, Math.min(h, p.n)) * 20) / 20);
      }
      down = null;
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const before = toWorld(e.clientX, e.clientY);
      view.current.scale = Math.max(4, Math.min(600, view.current.scale * Math.exp(-e.deltaY * 0.0015)));
      const after = toWorld(e.clientX, e.clientY);
      view.current.cx += before.e - after.e;
      view.current.cy += before.n - after.n;
    };
    c.addEventListener("pointerdown", pd);
    c.addEventListener("pointermove", pm);
    c.addEventListener("pointerup", pu);
    c.addEventListener("wheel", wheel, { passive: false });
    c.addEventListener("dblclick", fit);
    return () => {
      c.removeEventListener("pointerdown", pd);
      c.removeEventListener("pointermove", pm);
      c.removeEventListener("pointerup", pu);
      c.removeEventListener("wheel", wheel);
      c.removeEventListener("dblclick", fit);
    };
  }, [area, fit, onSetTarget, ref]);

  return (
    <div className="mc-panel mc-occ">
      <div className="mc-ph">
        <span>Obstacle map — what the drone knows ({GRID_RES * 100} cm cells, flight altitude)</span>
        <span className="grow" />
        <label className="mc-chk">
          <input type="checkbox" checked={truth} onChange={(e) => setTruth(e.target.checked)} /> real obstacles
        </label>
        <label className="mc-chk">
          <input type="checkbox" checked={cones} onChange={(e) => setCones(e.target.checked)} /> sensor cones
        </label>
        <label className="mc-chk">
          <input type="checkbox" checked={mem} onChange={(e) => setMem(e.target.checked)} /> camera memory
        </label>
        <label className="mc-chk">
          <input type="checkbox" checked={wind} onChange={(e) => setWind(e.target.checked)} /> wind
        </label>
        <label className="mc-chk">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow
        </label>
      </div>
      <canvas ref={ref} className="mc-occ-canvas" />
      <div className="mc-legend">
        <i style={{ background: "#eee" }} /> free <i style={{ background: "#111", border: "1px solid #555" }} /> obstacle{" "}
        <i style={{ background: "#767676" }} /> not seen <i style={{ border: "1.5px solid #ff4d4d" }} /> real (the drone does not know)
        <i style={{ background: "#0b5fff", borderRadius: 9 }} /> drone (its estimate) <i style={{ border: "1.5px solid #fff", borderRadius: 9 }} /> real position{" "}
        <i style={{ background: "#ff8c28" }} /> camera memory <i style={{ background: "#5fd4ff" }} /> glass <i style={{ background: "#3dd68c" }} /> open door{" "}
        <i style={{ border: "2px dashed #3dd6f5" }} /> route · click: set target · wheel: zoom · drag: pan · double-click: fit
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ charts

function Charts({ mission }: { mission: MissionSpec | null }) {
  const { ref, size, ctx } = useCanvas();
  useSession();
  useFrameLoop((cur) => {
    const g = ctx();
    if (!g) return;
    const { w, h } = size.current;
    g.clearRect(0, 0, w, h);
    const fr = session.frames;
    const T = Math.max(10, session.duration);
    const X = (t: number) => 34 + (t / T) * (w - 42);
    const cells = session.spec?.battery.cells || 4;
    const maxErr = Math.max(0.3, ...fr.map((f) => f.navErr));
    const rows = [
      { name: "SPEED m/s", min: 0, max: Math.max(1.2, (mission?.speed ?? 1) * 1.3) },
      { name: "ALT m  (dashed: EKF)", min: 0, max: Math.max(2, (mission?.altitude ?? 1.5) * 1.3) },
      { name: "CLEARANCE m", min: 0, max: 3 },
      { name: "NAV ERROR m · FLOW Q", min: 0, max: maxErr },
      { name: "BATTERY V · LAG", min: cells * 3.0, max: cells * 4.2 },
    ];
    const rh = (h - 6) / rows.length;
    rows.forEach((r, i) => {
      const top = 3 + i * rh;
      const Y = (v: number) => top + rh - 4 - (Math.max(0, Math.min(v, r.max) - r.min) / (r.max - r.min)) * (rh - 14);
      g.fillStyle = "#14181b";
      g.fillRect(34, top, w - 42, rh - 3);
      g.fillStyle = "#7b858d";
      g.font = "9px ui-monospace, monospace";
      g.fillText(r.name, 38, top + 10);
      g.fillText(String(r.max.toFixed(1)), 2, top + 12);
      g.fillText(String(r.min.toFixed(r.min ? 1 : 0)), 2, top + rh - 4);
      const line = (get: (f: Frame) => number, color: string, dash?: number[]) => {
        g.strokeStyle = color;
        g.lineWidth = 1.4;
        g.setLineDash(dash ?? []);
        g.beginPath();
        fr.forEach((f, k) => {
          const v = get(f);
          const y = Y(Number.isFinite(v) ? v : r.max);
          if (k) g.lineTo(X(f.t), y);
          else g.moveTo(X(f.t), y);
        });
        g.stroke();
        g.setLineDash([]);
      };
      if (i === 0) {
        line((f) => f.vCap, "#f14c4c88", [3, 3]);
        line((f) => f.speedCmd, "#ffffff99", [5, 3]);
        line((f) => Math.hypot(f.vn, f.ve), "#4fc1ff");
      } else if (i === 1) {
        line((f) => f.u, "#3dd68c");
        if (fr.some((f) => Math.abs(f.est.u - f.u) > 0.02)) line((f) => f.est.u, "#3dd68c99", [4, 3]);
      } else if (i === 3) {
        line((f) => (f.flow.quality / 255) * r.max, "#8ef0bd66", [2, 2]);
        g.strokeStyle = "#8ef0bd33";
        g.setLineDash([1, 3]);
        g.beginPath();
        g.moveTo(34, Y((FLOW_FUSE_Q / 255) * r.max));
        g.lineTo(w - 8, Y((FLOW_FUSE_Q / 255) * r.max));
        g.stroke();
        g.setLineDash([]);
        line((f) => f.navErr, "#ff9d42");
      } else if (i === 4) {
        if (fr.some((f) => f.battV > 0)) {
          line((f) => cells * 3.0 + ((f.lagMs - 100) / 100) * (r.max - r.min), "#b48cff88", [3, 3]);
          line((f) => f.battV, "#ffd24a");
        }
      } else {
        if (mission) {
          g.strokeStyle = "#f14c4c";
          g.setLineDash([2, 3]);
          g.beginPath();
          g.moveTo(34, Y(mission.safety));
          g.lineTo(w - 8, Y(mission.safety));
          g.stroke();
          g.setLineDash([]);
        }
        line((f) => (f.u > 0.3 ? f.clearance : Infinity), "#ffb020");
      }
    });
    // Phase band + playhead.
    for (let k = 0; k < fr.length - 1; k++) {
      g.fillStyle = PHASE_COLOR[fr[k].phase] ?? "#555";
      g.fillRect(X(fr[k].t), h - 3, Math.max(1, X(fr[k + 1].t) - X(fr[k].t)), 3);
    }
    g.strokeStyle = "#fff";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(X(cur.t), 0);
    g.lineTo(X(cur.t), h);
    g.stroke();
  });
  useEffect(() => {
    const c = ref.current!;
    const click = (e: MouseEvent) => {
      if (!session.frames.length) return;
      const r = c.getBoundingClientRect();
      const T = Math.max(10, session.duration);
      session.seek(Math.max(0, ((e.clientX - r.left - 34) / (r.width - 42)) * T));
    };
    c.addEventListener("click", click);
    return () => c.removeEventListener("click", click);
  }, [ref]);
  return (
    <div className="mc-panel mc-charts">
      <div className="mc-ph">
        <span>Flight data</span>
        <span className="grow" />
        <span className="mc-key">
          <i style={{ background: "#4fc1ff" }} /> speed <i style={{ background: "#fff" }} /> command <i style={{ background: "#f14c4c" }} /> obstacle
          cap <i style={{ background: "#ffb020" }} /> clearance <i style={{ background: "#ff9d42" }} /> nav error <i style={{ background: "#8ef0bd" }} /> flow Q{" "}
          <i style={{ background: "#ffd24a" }} /> volts <i style={{ background: "#b48cff" }} /> lag
        </span>
      </div>
      <canvas ref={ref} className="mc-chart-canvas" />
    </div>
  );
}

// ------------------------------------------------------------------ main

export function MissionControl({
  spec,
  mission,
  onClose,
  onSetTarget,
}: {
  spec: DroneSpec | null;
  mission: MissionSpec | null;
  onClose: () => void;
  onSetTarget: (x: number, y: number) => void;
}) {
  useSession();
  const live = useStore(liveStore);
  const root = useRef<HTMLDivElement>(null);
  const glHost = useRef<HTMLDivElement>(null);
  const mapEl = useRef<HTMLDivElement>(null);
  const fpvEl = useRef<HTMLDivElement>(null);
  const depthEl = useRef<HTMLDivElement>(null);
  const scene = useRef<MissionControlScene | null>(null);
  const [mapCam, setMapCam] = useState<MapCam>("chase");
  const [layers, setLayers] = useState<McLayers>({ voxels: true, truth: false, route: true, rays: true, cut: 2.6, depthModel: true, camFx: true });
  const [replaying, setReplaying] = useState(false);
  const [realismOpen, setRealismOpen] = useState(false);
  const [boxes, setBoxes] = useState(true);
  const realism = useRealism();
  const activeFx = realism.master ? EFFECTS.filter((e) => realism.on[e.id]).length : 0;

  useEffect(() => {
    const s = new MissionControlScene(glHost.current!);
    s.setViews({ map: mapEl.current, fpv: fpvEl.current, depth: depthEl.current });
    scene.current = s;
    if (import.meta.env.DEV) (globalThis as any).__mcScene = s;
    return () => s.dispose();
  }, []);
  useEffect(() => scene.current?.setScene(spec, mission), [spec, mission]);
  useEffect(() => {
    if (scene.current) scene.current.layers = layers;
  }, [layers]);
  useEffect(() => scene.current?.setMapCam(mapCam), [mapCam]);

  // Replay playback.
  useEffect(() => {
    if (!replaying) return;
    let raf = 0;
    let last = performance.now();
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const now = performance.now();
      const dt = ((now - last) / 1000) * session.speed;
      last = now;
      const t = (session.viewT ?? 0) + dt;
      if (t >= session.duration) {
        session.seek(session.duration);
        setReplaying(false);
      } else session.seek(t);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [replaying]);

  const fly = () => {
    setReplaying(false);
    session.play();
  };
  const reset = () => {
    setReplaying(false);
    session.reset();
  };

  // Keyboard.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      if (e.key === "Escape") onClose();
      else if (e.key === " ") {
        e.preventDefault();
        if (session.flying && session.viewT === null) session.togglePause();
        else if (session.frames.length) {
          if (session.viewT === null || session.viewT >= session.duration) session.seek(0);
          setReplaying((r) => !r);
        }
      } else if (e.key === "f" || e.key === "F") fly();
      else if (e.key === "r" || e.key === "R") reset();
      else if (e.key === "l" || e.key === "L") session.seek(null);
      else if (e.key === "p" || e.key === "P") setRealismOpen((o) => !o);
      else if (e.key === "ArrowLeft" && session.frames.length) session.seek((session.viewT ?? session.duration) - (e.shiftKey ? 5 : 1));
      else if (e.key === "ArrowRight" && session.viewT !== null) session.seek(session.viewT + (e.shiftKey ? 5 : 1));
      else if (/^[1-5]$/.test(e.key)) session.setSpeed(SPEEDS[+e.key - 1]);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const f = session.view();
  const tg = session.target ?? [0, 0];
  const toTarget = Math.hypot(tg[0] - f.n, tg[1] - f.e);
  const phaseShown = f.phase;
  const sensors = (spec?.sensors ?? []).filter((s) => isRange(s));
  const map = session.ap?.map;
  const route = f.route >= 0 ? session.routes[f.route] : null;
  const routeLen = route ? route.reduce((a, p, i) => (i ? a + Math.hypot(p[0] - route[i - 1][0], p[1] - route[i - 1][1]) : 0), 0) : 0;
  const minRange = Math.min(...Object.values(f.echoes).map((e) => e.d ?? Infinity));
  const T = session.duration;
  const replay = session.viewT !== null;

  return (
    <div className="mc" ref={root}>
      <div className="mc-gl-host" ref={glHost} />
      <header className="mc-head">
        <span className="mc-brand">
          <IconRadar size={15} /> MISSION CONTROL
        </span>
        <span className="mc-sub">{spec?.name ?? "no drone"} · preview simulator</span>
        <span className={`mc-phase ${phaseShown}`}>
          <i /> {phaseShown}
          {replay ? " · REPLAY" : session.paused ? " · PAUSED" : ""}
        </span>
        <span className="mc-time">T+ {f.t.toFixed(1)} s</span>
        <span className="grow" />
        <button className="mc-btn primary" onClick={fly} disabled={!spec || !mission || !!live} title="Fly the mission (F)">
          <IconPlay size={11} /> Fly
        </button>
        <button className="mc-btn" onClick={() => session.togglePause()} disabled={!session.flying || replay} title="Pause / resume (Space)">
          {session.paused ? <IconPlay size={11} /> : <IconPause size={12} />} {session.paused ? "Resume" : "Pause"}
        </button>
        <button className="mc-btn" onClick={reset} title="Reset (R)">
          <IconReset size={13} />
        </button>
        <div className="mc-seg" title="Simulation speed (1–5)">
          {SPEEDS.map((x) => (
            <button key={x} className={session.speed === x ? "on" : ""} onClick={() => session.setSpeed(x)}>
              {x}×
            </button>
          ))}
        </div>
        <button className={`mc-btn${realismOpen ? " on" : ""}`} onClick={() => setRealismOpen(!realismOpen)} title="Realism: physical effects, environment, systems (P)">
          <IconSliders size={13} /> Realism <span className="mc-badge">{activeFx}/15</span>
        </button>
        <button className="mc-btn ghost" onClick={onClose} title="Close (Esc)">
          <IconClose size={14} />
        </button>
      </header>

      <div className="mc-grid">
        <section className="mc-panel mc-map">
          <div className="mc-ph">
            <span>3D map — depth-camera voxels coloured by height · yellow: flown path · cyan: route</span>
          </div>
          <div className="mc-view" ref={mapEl}>
            <div className="mc-tools">
              <div className="mc-seg">
                {(["chase", "orbit", "top"] as MapCam[]).map((m) => (
                  <button key={m} className={mapCam === m ? "on" : ""} onClick={() => setMapCam(m)}>
                    {m[0].toUpperCase() + m.slice(1)}
                  </button>
                ))}
              </div>
              {(["voxels", "route", "rays", "truth"] as const).map((k) => (
                <label key={k} className="mc-chk">
                  <input type="checkbox" checked={layers[k]} onChange={(e) => setLayers({ ...layers, [k]: e.target.checked })} />
                  {k === "truth" ? "real obstacles" : k}
                </label>
              ))}
              <label className="mc-chk">
                cut
                <input
                  type="range"
                  min={0.3}
                  max={6}
                  step={0.1}
                  value={layers.cut}
                  onChange={(e) => setLayers({ ...layers, cut: +e.target.value })}
                />
                {layers.cut.toFixed(1)} m
              </label>
            </div>
            <div className="mc-overlay-stats">
              {session.voxels.count.toLocaleString()} voxels · {map ? map.cells().length.toLocaleString() : 0} obstacle cells ·{" "}
              {session.routes.length} routes planned
            </div>
          </div>
        </section>

        <section className="mc-right">
          <div className="mc-cams">
            <div className="mc-panel">
              <div className="mc-ph">
                <IconCamera size={12} /> Drone camera
                <span className="grow" />
                <label className="mc-chk" title="Sensor effects: jello, blur, exposure, noise">
                  <input type="checkbox" checked={layers.camFx} onChange={(e) => setLayers({ ...layers, camFx: e.target.checked })} /> fx
                </label>
                <label className="mc-chk" title="Detector boxes (YOLO on the Hailo-8L, shown when its result arrives)">
                  <input type="checkbox" checked={boxes} onChange={(e) => setBoxes(e.target.checked)} /> boxes
                </label>
              </div>
              <div className="mc-view mc-cam" ref={fpvEl}>
                <span className="fpv-cross" />
                {boxes && <DetOverlay />}
                {f.phase !== "IDLE" && fx(session.cfg, "light") && (
                  <div className="mc-cam-chips">
                    <span className={Math.abs(f.cam.ev) > 1 ? "warn" : ""}>
                      {f.cam.ev >= 0 ? "+" : ""}
                      {f.cam.ev.toFixed(1)} EV
                    </span>
                    {f.cam.gain > 1.5 && <span>ISO ×{f.cam.gain.toFixed(0)}</span>}
                    {fx(session.cfg, "focus") && <span className={f.cam.defocusPx > 2 ? "warn" : ""}>AF {(1 / Math.max(0.03, f.cam.focusD)).toFixed(1)} m</span>}
                    {fx(session.cfg, "jello") && f.cam.jelloPx > 0.3 && <span>jello {f.cam.jelloPx.toFixed(1)} px</span>}
                  </div>
                )}
                <div className="mc-cam-hud">
                  <span>ALT {f.u.toFixed(2)} m</span>
                  <span>GS {Math.hypot(f.vn, f.ve).toFixed(2)} m/s</span>
                  <span>HDG {(((deg(f.yaw) % 360) + 360) % 360).toFixed(0)}°</span>
                </div>
              </div>
            </div>
            <div className="mc-panel">
              <div className="mc-ph">
                Depth (0 – 8 m)
                <span className="grow" />
                <div className="mc-seg mini">
                  <button className={layers.depthModel ? "on" : ""} onClick={() => setLayers({ ...layers, depthModel: true })} title="Output of the depth model on the Hailo-8L (late, noisy, sees through glass)">
                    model
                  </button>
                  <button className={!layers.depthModel ? "on" : ""} onClick={() => setLayers({ ...layers, depthModel: false })} title="Exact depth (simulator truth)">
                    true
                  </button>
                </div>
              </div>
              <div className="mc-view mc-cam" ref={depthEl}>
                {layers.depthModel && f.depth && f.edge && f.edge.latencyMs > 0 && (
                  <div className="mc-cam-chips">
                    <span>{f.edge.latencyMs.toFixed(0)} ms old</span>
                    <span>{f.edge.fps.toFixed(1)} fps</span>
                  </div>
                )}
                <div className="mc-depth-scale">
                  <span>0 m</span>
                  <span>8 m</span>
                </div>
              </div>
            </div>
          </div>
          <OccMap mission={mission} onSetTarget={onSetTarget} />
        </section>
      </div>

      <div className="mc-bottom">
        <div className="mc-panel mc-adi-panel">
          <div className="mc-ph">Attitude · heading</div>
          <Adi />
        </div>

        <div className="mc-panel mc-readouts">
          <div className="mc-ph">Flight</div>
          <div className="mc-ro-grid">
            <Ro k="ALT" v={f.u.toFixed(2)} u="m" />
            <Ro k="V/S" v={f.vu.toFixed(2)} u="m/s" />
            <Ro k="GROUND SPD" v={Math.hypot(f.vn, f.ve).toFixed(2)} u="m/s" />
            <Ro k="CMD SPD" v={f.speedCmd.toFixed(2)} u="m/s" />
            <Ro k="OBST. CAP" v={fmt(f.vCap)} u="m/s" warn={f.vCap < 0.3} />
            <Ro k="AHEAD" v={fmt(f.ahead)} u="m" warn={f.ahead < (mission?.safety ?? 0.5) + 0.3} />
            <Ro k="TO TARGET" v={toTarget.toFixed(2)} u="m" />
            <Ro k="CLEARANCE" v={fmt(f.u > 0.3 ? f.clearance : Infinity)} u="m" warn={f.u > 0.3 && f.clearance < (mission?.safety ?? 0.5)} />
            <Ro k="MIN RANGE" v={fmt(minRange)} u="m" warn={minRange < (mission?.safety ?? 0.5)} />
            <Ro k="PITCH / ROLL" v={`${deg(f.pitch).toFixed(1)} / ${deg(f.roll).toFixed(1)}`} u="°" />
            <Ro k="ROUTE" v={route ? `${route.length - 1} legs` : "—"} u={route ? `${routeLen.toFixed(1)} m` : ""} />
            <Ro k="CLOSEST" v={fmt(session.closest)} u="m" />
            <Ro k="NAV ERROR" v={f.navErr.toFixed(2)} u="m" warn={f.navErr > 0.3} />
            <Ro k="FLOW Q" v={String(f.flow.quality)} u={f.flow.fused ? "/255" : "DR"} warn={f.flow.quality < FLOW_FUSE_Q} />
            <Ro k="BATTERY" v={f.battV ? f.battV.toFixed(1) : "—"} u={f.battV ? `V ${(f.soc * 100).toFixed(0)}%` : ""} warn={!!f.battV && f.battV / (spec?.battery.cells || 4) < 3.3} />
          </div>
          <div className="mc-fsm">
            {PHASES.map((p) => {
              const on = p === f.phase || (p === "FLY" && f.phase === "HOLD");
              return (
                <span key={p} className={on ? `on ${f.phase}` : ""}>
                  {on && f.phase === "HOLD" ? "HOLD" : p}
                </span>
              );
            })}
          </div>
          {(f.blockedBy.length > 0 || f.notice) && (
            <div className={`mc-alert${f.blockedBy.length ? " err" : ""}`}>{f.blockedBy.length ? `Blocked: ${f.blockedBy.join(", ")}` : f.notice}</div>
          )}
        </div>

        <div className="mc-panel mc-sensors">
          <div className="mc-ph">Range sensors</div>
          {sensors.map((s) => {
            const e = f.echoes[s.id];
            const d = e?.d ?? null;
            const frac = d === null ? 1 : Math.min(1, d / s.range);
            const close = d !== null && mission && d < mission.safety;
            return (
              <div key={s.id} className="mc-bar">
                <span className="id">{s.id}</span>
                <span className="track">
                  <span className={`fill${close ? " close" : d === null ? " none" : ""}`} style={{ width: `${frac * 100}%` }} />
                  {mission && <span className="safety" style={{ left: `${(mission.safety / s.range) * 100}%` }} />}
                </span>
                <span className="val">{d === null ? "—" : d.toFixed(2)}</span>
                {e?.note && <span className={`note ${e.note}`}>{e.note}</span>}
              </div>
            );
          })}
        </div>

        <Charts mission={mission} />

        <div className="mc-panel mc-log">
          <div className="mc-ph">Events</div>
          <div className="mc-log-list">
            {session.events.length === 0 && <div className="mc-empty">Press Fly (F) — the flight is recorded, scrub it on the timeline.</div>}
            {session.events
              .slice()
              .reverse()
              .map((ev: SimEvent, i) => (
                <button key={i} className={`mc-ev ${ev.kind}`} onClick={() => session.seek(ev.t)}>
                  <b>{ev.t.toFixed(1)}s</b> {ev.text}
                </button>
              ))}
          </div>
        </div>
      </div>

      {realismOpen && <RealismPanel onClose={() => setRealismOpen(false)} />}

      <footer className="mc-timeline">
        <button
          className="mc-btn"
          disabled={!session.frames.length}
          onClick={() => {
            if (session.viewT === null || session.viewT >= session.duration) session.seek(0);
            setReplaying(!replaying);
          }}
          title="Replay (Space)"
        >
          {replaying ? <IconPause size={12} /> : <IconPlay size={11} />} Replay
        </button>
        <div className="mc-track">
          <PhaseBand />
          <input
            type="range"
            min={0}
            max={Math.max(0.1, T)}
            step={0.05}
            value={replay ? session.viewT! : T}
            disabled={!session.frames.length}
            onChange={(e) => {
              setReplaying(false);
              session.seek(+e.target.value);
            }}
          />
        </div>
        <span className="mc-time">
          {f.t.toFixed(1)} / {T.toFixed(1)} s
        </span>
        <button className={`mc-btn${!replay ? " live" : ""}`} onClick={() => (setReplaying(false), session.seek(null))} title="Back to live (L)">
          ● LIVE
        </button>
        <div className="mc-target">
          <TargetInput mission={mission} onSet={onSetTarget} onPlay={fly} compact />
        </div>
      </footer>
    </div>
  );
}

function Ro({ k, v, u, warn }: { k: string; v: string; u: string; warn?: boolean }) {
  return (
    <div className={`mc-ro${warn ? " warn" : ""}`}>
      <span>{k}</span>
      <b>
        {v}
        <small>{u}</small>
      </b>
    </div>
  );
}

const DET_COLOR: Record<string, string> = {
  wall: "#c9ced3", door: "#3dd68c", window: "#5fd4ff", building: "#b48cff", container: "#4fa3ff", box: "#ffb020",
  barrier: "#e0c060", fence: "#a0a8b0", pole: "#ffd24a", tree: "#6fd06f", pillar: "#d0a080", object: "#ffffff",
};

/** Detector output drawn over the drone camera (it arrives late: boxes lag a moving picture). */
function DetOverlay() {
  const { ref, size, ctx } = useCanvas();
  useFrameLoop((f) => {
    const g = ctx();
    if (!g) return;
    const { w, h } = size.current;
    g.clearRect(0, 0, w, h);
    if (f.phase === "IDLE") return;
    g.font = "600 10px ui-monospace, monospace";
    g.lineWidth = 1.5;
    for (const d of f.det) {
      const c = DET_COLOR[d.cls] ?? "#fff";
      const x = d.box[0] * w, y = d.box[1] * h, bw = (d.box[2] - d.box[0]) * w, bh = (d.box[3] - d.box[1]) * h;
      g.strokeStyle = c;
      g.globalAlpha = 0.35 + 0.65 * d.conf;
      g.strokeRect(x, y, bw, bh);
      const label = `${d.cls}${d.open !== undefined && (d.cls === "door" || d.cls === "window") ? (d.open ? " open" : d.cls === "window" ? " glass" : " closed") : ""} ${(d.conf * 100).toFixed(0)}% ${d.dist.toFixed(1)}m`;
      const tw = g.measureText(label).width + 6;
      const ly = y > 13 ? y - 13 : y;
      g.fillStyle = "#000a";
      g.fillRect(x, ly, tw, 13);
      g.fillStyle = c;
      g.fillText(label, x + 3, ly + 10);
    }
    g.globalAlpha = 1;
  });
  return <canvas ref={ref} className="mc-det" />;
}

function PhaseBand() {
  const { ref, size, ctx } = useCanvas();
  useSession();
  useFrameLoop(() => {
    const g = ctx();
    if (!g) return;
    const { w, h } = size.current;
    g.clearRect(0, 0, w, h);
    const fr = session.frames;
    const T = Math.max(0.1, session.duration);
    for (let k = 0; k < fr.length - 1; k++) {
      g.fillStyle = PHASE_COLOR[fr[k].phase] ?? "#555";
      g.fillRect((fr[k].t / T) * w, 0, Math.max(1, ((fr[k + 1].t - fr[k].t) / T) * w + 0.5), h);
    }
    for (const ev of session.events) {
      if (ev.kind === "route" || ev.kind === "hold" || ev.kind === "notice") {
        g.fillStyle = ev.kind === "hold" ? "#ff4d4d" : ev.kind === "notice" ? "#ffb020" : "#3dd6f5";
        g.fillRect((ev.t / T) * w - 1, 0, 2, h);
      }
    }
  });
  return <canvas ref={ref} className="mc-band" />;
}
