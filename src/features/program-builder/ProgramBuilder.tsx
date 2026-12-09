/**
 * Program Builder: assemble a flight program from blocks, preview it in the simulator, save it as
 * program.yaml + mission/program.py and run it against ArduPilot SITL.
 *
 * Layout: block palette (left) · program list (middle, drag to reorder / nest into Repeat) ·
 * top-down map of the planned path with the live preview drone + the generated Python (right).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type JSX, type ReactNode } from "react";
import type { MissionSpec } from "../../core/drone";
import { fsApi, joinPath } from "../../core/ipc";
import { liveStore, useStore } from "../../core/store";
import { session } from "../../sim/session";
import { FrameGate } from "../../sim/frameGate";
import { IconClose, IconPlay, IconPlus, IconReset, IconRoute, IconTerminal } from "../../ui/Icons";
import { generatePython } from "./codegen";
import {
  BLOCK_INFO,
  PALETTE,
  TEMPLATES,
  cloneBlock,
  compileProgram,
  emptyProgram,
  findBlock,
  fmt,
  hasErrors,
  isInside,
  parseProgram,
  serializeProgram,
  type Block,
  type BlockKind,
  type Compiled,
  type Program,
} from "./program";
import "./program-builder.css";

const PY = `PY="$HOME/Hangar/venv/bin/python"; [ -x "$PY" ] || PY=python3;`;
const RUN_CMD = `${PY} HANGAR_TARGET=sim "$PY" -m mission.program`;
const DND_NEW = "application/x-hangar-block-new";
const DND_MOVE = "application/x-hangar-block-move";

/** Where a dragged block would land: list (null = top level, else a Repeat id) and index in it. */
type DropAt = { parent: string | null; index: number };

const listOf = (blocks: Block[], parent: string | null): Block[] | null => {
  if (parent === null) return blocks;
  const f = findBlock(blocks, parent);
  return f && f.block.kind === "repeat" ? f.block.body : null;
};

/** Program step being flown in the preview (re-renders only when it changes). */
function usePreviewStep() {
  return useSyncExternalStore(session.subscribe, () => (session.program ? session.stepIndex : -1));
}
const usePreviewRunning = () => useSyncExternalStore(session.subscribe, () => session.program !== null && session.flying);

// ------------------------------------------------------------------ small icons (monochrome, 16 px)

const Svg = ({ children, size = 14 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);
const IconGrip = () => (
  <Svg>
    <circle cx="9" cy="6" r="1" /><circle cx="15" cy="6" r="1" /><circle cx="9" cy="12" r="1" />
    <circle cx="15" cy="12" r="1" /><circle cx="9" cy="18" r="1" /><circle cx="15" cy="18" r="1" />
  </Svg>
);
const IconCopy = () => (
  <Svg>
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
  </Svg>
);
const IconTrash = () => (
  <Svg>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
  </Svg>
);
const IconSave = () => (
  <Svg>
    <path d="M5 4h11l3 3v13H5z" />
    <path d="M8 4v5h7V4M8 20v-6h8v6" />
  </Svg>
);

/** Glyph per block kind for the palette and the list. */
const KIND_GLYPH: Record<BlockKind, ReactNode> = {
  takeoff: <path d="M12 19V5M6 11l6-6 6 6" />,
  land: <path d="M12 5v14M6 13l6 6 6-6" />,
  goto: <><circle cx="12" cy="10" r="3" /><path d="M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11z" /></>,
  move: <path d="M5 12h14M13 6l6 6-6 6" />,
  turn: <><path d="M20 12a8 8 0 1 1-3-6.2" /><path d="M20 4v5h-5" /></>,
  hover: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>,
  speed: <><path d="M4 16a8 8 0 1 1 16 0" /><path d="M12 16l4-5" /></>,
  patrol: <><circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" /><path d="M8 6h8M17 8l-4 8M11 16 7 8" /></>,
  survey: <path d="M5 4v16h4V4h4v16h4V4h2" />,
  repeat: <><path d="M17 2l3 3-3 3" /><path d="M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3" /><path d="M20 13v2a4 4 0 0 1-4 4H4" /></>,
  home: <><path d="M4 11l8-7 8 7" /><path d="M6 10v10h12V10" /></>,
};
const KindIcon = ({ kind }: { kind: BlockKind }) => <Svg>{KIND_GLYPH[kind]}</Svg>;

// ------------------------------------------------------------------ inputs

/** Numeric input that keeps what is typed while focused and commits valid numbers. */
function NumField({
  value,
  onChange,
  unit,
  label,
  allowEmpty = false,
  width = 48,
  step = 0.1,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  unit?: string;
  label?: string;
  allowEmpty?: boolean;
  width?: number;
  step?: number;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(value === null ? "" : String(value));
  }, [value]);
  return (
    <label className="pb-field" title={label}>
      {label && <span className="pb-field-l">{label}</span>}
      <input
        className="pb-num"
        style={{ width }}
        value={text}
        inputMode="decimal"
        placeholder={allowEmpty ? "auto" : ""}
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          setText(value === null ? "" : String(value));
        }}
        onChange={(e) => {
          const t = e.target.value.replace(",", ".");
          setText(t);
          if (allowEmpty && t.trim() === "") onChange(null);
          else if (/^-?\d*\.?\d+$/.test(t.trim())) onChange(parseFloat(t));
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const v = (value ?? 0) + (e.key === "ArrowUp" ? step : -step) * (e.shiftKey ? 10 : 1);
          onChange(Math.round(v * 1000) / 1000);
        }}
      />
      {unit && <span className="pb-unit">{unit}</span>}
    </label>
  );
}

/** "x, y; x, y; …" editor for patrol waypoints. */
function PointsField({ points, onChange }: { points: [number, number][]; onChange: (p: [number, number][]) => void }) {
  const show = (p: [number, number][]) => p.map(([x, y]) => `${fmt(x)}, ${fmt(y)}`).join("; ");
  const [text, setText] = useState(show(points));
  const [bad, setBad] = useState(false);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(show(points));
  }, [points]);
  return (
    <label className="pb-field pb-grow" title="Waypoints as x, y pairs separated by ;">
      <span className="pb-field-l">points</span>
      <input
        className={`pb-text${bad ? " bad" : ""}`}
        value={text}
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          setBad(false);
          setText(show(points));
        }}
        onChange={(e) => {
          setText(e.target.value);
          const parts = e.target.value.split(";").map((s) => s.trim()).filter(Boolean);
          const pts = parts.map((s) => s.split(/[\s,]+/).filter(Boolean).map(Number));
          const ok = pts.length > 0 && pts.every((p) => p.length === 2 && p.every(Number.isFinite));
          setBad(!ok);
          if (ok) onChange(pts as [number, number][]);
        }}
      />
    </label>
  );
}

// ------------------------------------------------------------------ program list

interface ListCtx {
  compiled: Compiled;
  selected: string | null;
  current: string | null;
  drop: DropAt | null;
  dragging: string | null;
  setDrop: (d: DropAt | null) => void;
  select: (id: string) => void;
  edit: (id: string, f: (b: Block) => void) => void;
  remove: (id: string) => void;
  duplicate: (id: string) => void;
  onDrop: (e: DragEvent, at: DropAt) => void;
  startDrag: (e: DragEvent, id: string) => void;
  endDrag: () => void;
}

function BlockFields({ b, edit }: { b: Block; edit: (f: (b: Block) => void) => void }) {
  const set = <K extends Block["kind"]>(kind: K, f: (x: Extract<Block, { kind: K }>) => void) =>
    edit((x) => {
      if (x.kind === kind) f(x as Extract<Block, { kind: K }>);
    });
  switch (b.kind) {
    case "takeoff":
      return <NumField label="alt" unit="m" value={b.alt} onChange={(v) => set("takeoff", (x) => (x.alt = v ?? 0))} />;
    case "goto":
      return (
        <>
          <NumField label="x" unit="m" value={b.x} onChange={(v) => set("goto", (x) => (x.x = v ?? 0))} />
          <NumField label="y" unit="m" value={b.y} onChange={(v) => set("goto", (x) => (x.y = v ?? 0))} />
          <NumField label="speed" unit="m/s" allowEmpty value={b.speed} onChange={(v) => set("goto", (x) => (x.speed = v))} />
        </>
      );
    case "move":
      return (
        <>
          <NumField label="fwd" unit="m" value={b.forward} onChange={(v) => set("move", (x) => (x.forward = v ?? 0))} />
          <NumField label="right" unit="m" value={b.right} onChange={(v) => set("move", (x) => (x.right = v ?? 0))} />
          <NumField label="up" unit="m" value={b.up} onChange={(v) => set("move", (x) => (x.up = v ?? 0))} />
        </>
      );
    case "turn":
      return (
        <>
          <select className="pb-select" value={b.relative ? "by" : "to"} onChange={(e) => set("turn", (x) => (x.relative = e.target.value === "by"))}>
            <option value="by">by</option>
            <option value="to">to heading</option>
          </select>
          <NumField unit="°" step={15} value={b.deg} onChange={(v) => set("turn", (x) => (x.deg = v ?? 0))} />
        </>
      );
    case "hover":
      return <NumField label="for" unit="s" step={1} value={b.seconds} onChange={(v) => set("hover", (x) => (x.seconds = v ?? 0))} />;
    case "speed":
      return <NumField unit="m/s" value={b.speed} onChange={(v) => set("speed", (x) => (x.speed = v ?? 0))} />;
    case "patrol":
      return (
        <>
          <PointsField points={b.points} onChange={(p) => set("patrol", (x) => (x.points = p))} />
          <NumField label="laps" step={1} width={36} value={b.laps} onChange={(v) => set("patrol", (x) => (x.laps = v ?? 1))} />
        </>
      );
    case "survey":
      return (
        <>
          <NumField label="x" unit="m" value={b.x} onChange={(v) => set("survey", (x) => (x.x = v ?? 0))} />
          <NumField label="y" unit="m" value={b.y} onChange={(v) => set("survey", (x) => (x.y = v ?? 0))} />
          <NumField label="w" unit="m" value={b.width} onChange={(v) => set("survey", (x) => (x.width = v ?? 0))} />
          <NumField label="l" unit="m" value={b.length} onChange={(v) => set("survey", (x) => (x.length = v ?? 0))} />
          <NumField label="spacing" unit="m" value={b.spacing} onChange={(v) => set("survey", (x) => (x.spacing = v ?? 1))} />
        </>
      );
    case "repeat":
      return <NumField label="times" step={1} width={36} value={b.times} onChange={(v) => set("repeat", (x) => (x.times = v ?? 1))} />;
    case "land":
      return <span className="pb-note">where it is</span>;
    case "home":
      return <span className="pb-note">fly to (0, 0), land</span>;
  }
}

function DropLine({ ctx, at }: { ctx: ListCtx; at: DropAt }) {
  const on = ctx.drop && ctx.drop.parent === at.parent && ctx.drop.index === at.index;
  return <div className={`pb-dropline${on ? " on" : ""}`} />;
}

function BlockList({ blocks, parent, ctx, depth }: { blocks: Block[]; parent: string | null; ctx: ListCtx; depth: number }) {
  const over = (e: DragEvent, i: number) => {
    if (!e.dataTransfer.types.includes(DND_NEW) && !e.dataTransfer.types.includes(DND_MOVE)) return;
    e.preventDefault();
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const index = e.clientY < r.top + r.height / 2 ? i : i + 1;
    if (!ctx.drop || ctx.drop.parent !== parent || ctx.drop.index !== index) ctx.setDrop({ parent, index });
  };
  return (
    <div className="pb-list">
      {blocks.map((b, i) => {
        const errs = ctx.compiled.errors.get(b.id);
        const warns = ctx.compiled.warnings.get(b.id);
        const cls = [
          "pb-block",
          b.kind,
          ctx.selected === b.id ? "sel" : "",
          ctx.current === b.id ? "cur" : "",
          ctx.current && b.kind === "repeat" && ctx.current !== b.id && isInside(b, ctx.current) ? "cur-in" : "",
          errs ? "err" : "",
          ctx.dragging === b.id ? "dragging" : "",
        ].join(" ");
        return (
          <div key={b.id}>
            <DropLine ctx={ctx} at={{ parent, index: i }} />
            <div
              className={cls}
              onDragOver={(e) => over(e, i)}
              onDrop={(e) => ctx.onDrop(e, ctx.drop ?? { parent, index: i })}
              onMouseDown={() => ctx.select(b.id)}
            >
              <div className="pb-row">
                <span className="pb-grip" draggable onDragStart={(e) => ctx.startDrag(e, b.id)} onDragEnd={ctx.endDrag} title="Drag to move">
                  <IconGrip />
                </span>
                <span className="pb-kind">
                  <KindIcon kind={b.kind} />
                  {BLOCK_INFO[b.kind].label}
                </span>
                <div className="pb-fields">
                  <BlockFields b={b} edit={(f) => ctx.edit(b.id, f)} />
                </div>
                <span className="pb-acts">
                  <button className="pb-icon" title="Duplicate" onClick={() => ctx.duplicate(b.id)}>
                    <IconCopy />
                  </button>
                  <button className="pb-icon" title="Delete" onClick={() => ctx.remove(b.id)}>
                    <IconTrash />
                  </button>
                </span>
              </div>
              {errs?.map((t) => (
                <div key={t} className="pb-msg err">{t}</div>
              ))}
              {warns?.map((t) => (
                <div key={t} className="pb-msg warn">{t}</div>
              ))}
              {b.kind === "repeat" && (
                <div
                  className="pb-body"
                  onDragOver={(e) => {
                    if (b.body.length) return;
                    over(e, 0);
                    ctx.setDrop({ parent: b.id, index: 0 });
                  }}
                >
                  {b.body.length ? (
                    <BlockList blocks={b.body} parent={b.id} ctx={ctx} depth={depth + 1} />
                  ) : (
                    <div className={`pb-empty${ctx.drop?.parent === b.id ? " on" : ""}`}>Drop blocks here</div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      <DropLine ctx={ctx} at={{ parent, index: blocks.length }} />
    </div>
  );
}

// ------------------------------------------------------------------ map

/** Top-down map: mission area, obstacles, planned path with numbered waypoints, live preview drone. */
function PathMap({ compiled, mission, current, selected }: { compiled: Compiled; mission: MissionSpec | null; current: number; selected: string | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const props = useRef({ compiled, mission, current, selected });
  props.current = { compiled, mission, current, selected };
  const dirty = useRef(true);
  dirty.current = true;

  useEffect(() => {
    const c = ref.current!;
    let w = 1;
    let h = 1;
    let dpr = 1;
    const ro = new ResizeObserver(() => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      const r = c.getBoundingClientRect();
      w = Math.max(1, r.width);
      h = Math.max(1, r.height);
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      dirty.current = true;
    });
    ro.observe(c);
    const gate = new FrameGate(500);
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      // Not laid out yet (or hidden): wait, a negative scale would break canvas arcs.
      if (w < 40 || h < 40) return;
      if (!gate.due(performance.now(), dirty.current)) return;
      dirty.current = false;
      const { compiled, mission, current, selected } = props.current;
      const g = c.getContext("2d")!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const half = (mission?.area ?? 20) / 2;
      // View: the path (and home) plus a margin, at least 6 m, at most the mission area.
      let x0 = -1, x1 = 1, y0 = -1, y1 = 1;
      for (const s of compiled.steps) {
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x);
        y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
      }
      const span = Math.min(2 * half, Math.max(6, x1 - x0 + 3, y1 - y0 + 3));
      const cx = Math.max(-half + span / 2, Math.min(half - span / 2, (x0 + x1) / 2));
      const cy = Math.max(-half + span / 2, Math.min(half - span / 2, (y0 + y1) / 2));
      const k = (Math.min(w, h) - 24) / span;
      const X = (x: number) => w / 2 + (x - cx) * k;
      const Y = (y: number) => h / 2 - (y - cy) * k;

      // Grid (1 m) and mission area.
      g.lineWidth = 1;
      g.strokeStyle = "#262626";
      g.beginPath();
      const step = span > 30 ? 5 : 1;
      for (let v = Math.ceil((cx - span) / step) * step; v <= cx + span; v += step) {
        g.moveTo(X(v), 0);
        g.lineTo(X(v), h);
      }
      for (let v = Math.ceil((cy - span) / step) * step; v <= cy + span; v += step) {
        g.moveTo(0, Y(v));
        g.lineTo(w, Y(v));
      }
      g.stroke();
      g.strokeStyle = "#4d4d4d";
      g.setLineDash([4, 4]);
      g.strokeRect(X(-half), Y(half), 2 * half * k, 2 * half * k);
      g.setLineDash([]);

      // Obstacles (lighter when the flight altitude passes over them).
      const alt = compiled.steps[0]?.alt ?? mission?.altitude ?? 1.5;
      for (const o of mission?.obstacles ?? []) {
        const low = o.size[2] < alt;
        g.fillStyle = low ? "#2a2a2a" : "#3a3d41";
        g.strokeStyle = low ? "#333" : "#55595e";
        g.beginPath();
        if (o.shape === "cylinder") g.arc(X(o.pos[0]), Y(o.pos[1]), (o.size[0] / 2) * k, 0, Math.PI * 2);
        else g.rect(X(o.pos[0] - o.size[0] / 2), Y(o.pos[1] + o.size[1] / 2), o.size[0] * k, o.size[1] * k);
        g.fill();
        g.stroke();
      }

      // Planned path.
      const pts: { x: number; y: number; i: number; block: string }[] = [];
      let px = 0, py = 0;
      compiled.steps.forEach((s, i) => {
        if (s.step.kind !== "goto") return;
        if (Math.hypot(s.x - px, s.y - py) < 1e-6 && pts.length) return;
        pts.push({ x: s.x, y: s.y, i, block: s.block });
        px = s.x;
        py = s.y;
      });
      g.strokeStyle = "#0078d4";
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(X(0), Y(0));
      for (const p of pts) g.lineTo(X(p.x), Y(p.y));
      g.stroke();
      // Active leg.
      const cur = current >= 0 ? compiled.steps[current] : null;
      if (cur && cur.step.kind === "goto") {
        const prev = compiled.steps.slice(0, current).reverse().find((s) => s.step.kind === "goto");
        g.strokeStyle = "#4daafc";
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(X(prev?.x ?? 0), Y(prev?.y ?? 0));
        g.lineTo(X(cur.x), Y(cur.y));
        g.stroke();
      }

      // Flown track of the preview.
      if (session.program && session.frames.length) {
        g.strokeStyle = "#4ec9b0aa";
        g.lineWidth = 1.2;
        g.beginPath();
        const fr = session.frames;
        const every = Math.max(1, Math.floor(fr.length / 1500));
        for (let i = 0; i < fr.length; i += every) (i ? g.lineTo(X(fr[i].e), Y(fr[i].n)) : g.moveTo(X(fr[i].e), Y(fr[i].n)));
        g.stroke();
      }

      // Home + numbered waypoints.
      g.fillStyle = "#cccccc";
      g.beginPath();
      g.moveTo(X(0), Y(0) - 7);
      g.lineTo(X(0) + 6, Y(0) + 5);
      g.lineTo(X(0) - 6, Y(0) + 5);
      g.closePath();
      g.fill();
      g.font = "600 9.5px ui-monospace, Menlo, monospace";
      g.textAlign = "center";
      g.textBaseline = "middle";
      pts.forEach((p, n) => {
        const hot = cur?.block === p.block && cur.step.kind === "goto" && cur.x === p.x && cur.y === p.y;
        const sel = selected === p.block;
        g.fillStyle = hot ? "#0078d4" : sel ? "#04395e" : "#1f1f1f";
        g.strokeStyle = hot || sel ? "#4daafc" : "#8a8a8a";
        g.lineWidth = 1.2;
        g.beginPath();
        g.arc(X(p.x), Y(p.y), 8, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = "#e6e6e6";
        g.fillText(String(n + 1), X(p.x), Y(p.y) + 0.5);
      });

      // Live preview drone.
      if (session.program && (session.flying || session.frames.length)) {
        const f = session.view();
        const dx = X(f.e), dy = Y(f.n);
        g.save();
        g.translate(dx, dy);
        g.rotate(f.yaw);
        g.fillStyle = "#4ec9b0";
        g.beginPath();
        g.moveTo(0, -9);
        g.lineTo(6, 6);
        g.lineTo(0, 3);
        g.lineTo(-6, 6);
        g.closePath();
        g.fill();
        g.restore();
      }

      // Scale bar.
      g.fillStyle = "#6e7681";
      g.textAlign = "left";
      g.font = "10px ui-monospace, Menlo, monospace";
      g.fillText(`${step} m grid · area ${fmt(2 * half)} m`, 8, h - 10);
    };
    draw();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  return <canvas ref={ref} className="pb-map" />;
}

// ------------------------------------------------------------------ main component

export function ProgramBuilder(props: {
  workspace: string;
  mission: MissionSpec | null;
  onClose: () => void;
  onRunInSitl: (command: string) => void;
  onOpenFile: (path: string) => void;
}): JSX.Element {
  const { workspace, mission, onClose, onRunInSitl, onOpenFile } = props;
  const [prog, setProg] = useState<Program>(() => emptyProgram());
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<{ text: string; kind: "ok" | "err" | "info" } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropAt | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const history = useRef<Program[]>([]);
  const live = useStore(liveStore);
  const stepIdx = usePreviewStep();
  const running = usePreviewRunning();

  const yamlPath = joinPath(workspace, "program.yaml");
  const pyPath = joinPath(workspace, "mission/program.py");

  // Load program.yaml (or start with a one-block program).
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (await fsApi.exists(yamlPath)) {
          const r = parseProgram(await fsApi.read(yamlPath));
          if (!alive) return;
          if (r.ok) setProg(r.value);
          else setStatus({ text: `program.yaml: ${r.error} — Save will overwrite it`, kind: "err" });
        }
      } catch (e) {
        if (alive) setStatus({ text: `Could not read program.yaml: ${String(e)}`, kind: "err" });
      }
      if (alive) setLoaded(true);
    })();
    return () => {
      alive = false;
    };
  }, [yamlPath]);

  const compiled = useMemo(() => compileProgram(prog, mission), [prog, mission]);
  const code = useMemo(() => generatePython(prog), [prog]);
  const invalid = hasErrors(compiled);
  // The preview's step → block (only while the preview flies this exact program).
  const flownSteps = useRef<Compiled["steps"] | null>(null);
  const currentBlock = stepIdx >= 0 && flownSteps.current ? (flownSteps.current[stepIdx]?.block ?? null) : null;
  const mapCompiled = flownSteps.current && session.program ? { ...compiled, steps: flownSteps.current } : compiled;

  /** Apply a change to a copy of the program (with undo). */
  const update = useCallback((f: (p: Program) => void) => {
    setProg((p) => {
      history.current.push(p);
      if (history.current.length > 100) history.current.shift();
      const next = structuredClone(p);
      f(next);
      return next;
    });
    setDirty(true);
  }, []);

  const undo = useCallback(() => {
    const p = history.current.pop();
    if (p) {
      setProg(p);
      setDirty(true);
    }
  }, []);

  const insert = useCallback(
    (block: Block, at?: DropAt) => {
      update((p) => {
        let target = at;
        if (!target) {
          // Click in the palette: after the selected block (into it if it is an empty Repeat), else at the end.
          const f = selected ? findBlock(p.blocks, selected) : null;
          if (f && f.block.kind === "repeat" && !f.block.body.length) target = { parent: f.block.id, index: 0 };
          else if (f) {
            target = { parent: findParent(p.blocks, f.block.id) ?? null, index: f.index + 1 };
          } else target = { parent: null, index: p.blocks.length };
        }
        const list = listOf(p.blocks, target.parent) ?? p.blocks;
        list.splice(Math.min(target.index, list.length), 0, block);
      });
      setSelected(block.id);
    },
    [selected, update],
  );

  const move = useCallback(
    (id: string, at: DropAt) => {
      update((p) => {
        const f = findBlock(p.blocks, id);
        if (!f) return;
        if (at.parent !== null && isInside(f.block, at.parent)) return; // not into itself
        const from = f.list;
        const to = listOf(p.blocks, at.parent);
        if (!to) return;
        let index = at.index;
        if (from === to && f.index < index) index--;
        from.splice(f.index, 1);
        to.splice(index, 0, f.block);
      });
    },
    [update],
  );

  const ctx: ListCtx = {
    compiled,
    selected,
    current: currentBlock,
    drop,
    dragging,
    setDrop,
    select: setSelected,
    edit: (id, f) =>
      update((p) => {
        const b = findBlock(p.blocks, id);
        if (b) f(b.block);
      }),
    remove: (id) => {
      update((p) => {
        const b = findBlock(p.blocks, id);
        if (b) b.list.splice(b.index, 1);
      });
      if (selected === id) setSelected(null);
    },
    duplicate: (id) => {
      const f = findBlock(prog.blocks, id);
      if (!f) return;
      const c = cloneBlock(f.block);
      update((p) => {
        const b = findBlock(p.blocks, id);
        if (b) b.list.splice(b.index + 1, 0, c);
      });
      setSelected(c.id);
    },
    onDrop: (e, at) => {
      e.preventDefault();
      e.stopPropagation();
      const kind = e.dataTransfer.getData(DND_NEW) as BlockKind;
      const id = e.dataTransfer.getData(DND_MOVE);
      if (kind && BLOCK_INFO[kind]) insert(BLOCK_INFO[kind].make(), at);
      else if (id) move(id, at);
      setDrop(null);
      setDragging(null);
    },
    startDrag: (e, id) => {
      e.dataTransfer.setData(DND_MOVE, id);
      e.dataTransfer.effectAllowed = "move";
      setDragging(id);
    },
    endDrag: () => {
      setDragging(null);
      setDrop(null);
    },
  };

  // --- toolbar actions
  const preview = () => {
    if (invalid || live) return;
    if (!session.spec || !session.mission) {
      setStatus({ text: "Open a project with drone.yaml and mission.yaml to preview", kind: "err" });
      return;
    }
    flownSteps.current = compiled.steps;
    session.playProgram(compiled.steps.map((s) => s.step));
    setStatus({ text: `Preview: ${compiled.steps.length} steps`, kind: "info" });
  };
  const stop = () => {
    session.reset();
    flownSteps.current = null;
  };
  const save = async () => {
    try {
      await fsApi.write(yamlPath, serializeProgram(prog));
      if (!(await fsApi.exists(joinPath(workspace, "mission")))) await fsApi.mkdir(joinPath(workspace, "mission"));
      await fsApi.write(pyPath, code);
      setDirty(false);
      setStatus({ text: "Saved program.yaml and mission/program.py", kind: "ok" });
      return true;
    } catch (e) {
      setStatus({ text: `Save failed: ${String(e)}`, kind: "err" });
      return false;
    }
  };
  const runSitl = async () => {
    if (invalid) return;
    if (await save()) onRunInSitl(RUN_CMD);
  };
  const applyTemplate = (i: number) => {
    const t = TEMPLATES[i];
    if (!t) return;
    history.current.push(prog);
    setProg(t.make());
    setSelected(null);
    setDirty(true);
    setStatus({ text: `Template "${t.name}" loaded (⌘Z to undo)`, kind: "info" });
  };
  const copyCode = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  // Keyboard: Esc closes, ⌘S saves, ⌘Z undoes, Delete removes the selected block.
  const keyRef = useRef({ save, undo, onClose, remove: ctx.remove, selected });
  keyRef.current = { save, undo, onClose, remove: ctx.remove, selected };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = ["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName);
      const k = keyRef.current;
      if (e.key === "Escape") {
        if (typing) (e.target as HTMLElement).blur();
        else k.onClose();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation(); // not the editor's ⌘S
        void k.save();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !typing) {
        e.preventDefault();
        e.stopPropagation();
        k.undo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && k.selected) {
        e.preventDefault();
        k.remove(k.selected);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  const firstError = compiled.global[0] ?? (compiled.errors.size ? [...compiled.errors.values()][0][0] : null);

  return (
    <div className="pb">
      <header className="pb-head">
        <span className="pb-brand">
          <IconRoute size={15} /> PROGRAM BUILDER
        </span>
        <input
          className="pb-name"
          value={prog.name}
          onChange={(e) => {
            const v = e.target.value;
            update((p) => void (p.name = v));
          }}
          title="Program name"
        />
        {dirty && <span className="pb-dirty" title="Unsaved changes" />}
        <span className="grow" />
        <select className="pb-select pb-templates" value="" onChange={(e) => applyTemplate(Number(e.target.value))} title="Start from a template">
          <option value="" disabled>
            Templates…
          </option>
          {TEMPLATES.map((t, i) => (
            <option key={t.name} value={i}>
              {t.name}
            </option>
          ))}
        </select>
        <button className="pb-btn primary" onClick={preview} disabled={invalid || !!live || !loaded} title={live ? "A flight controller is connected" : invalid ? (firstError ?? "") : "Fly the program in the preview simulator"}>
          <IconPlay size={13} /> Preview flight
        </button>
        <button className="pb-btn" onClick={stop} disabled={!running && !session.program} title="Stop the preview">
          <IconReset size={13} /> Stop
        </button>
        <button className="pb-btn" onClick={() => void save()} disabled={!loaded} title="Write program.yaml and mission/program.py (⌘S)">
          <IconSave /> Save
        </button>
        <button className="pb-btn" onClick={() => void runSitl()} disabled={invalid || !loaded} title={`Save, then run in a terminal: ${RUN_CMD}`}>
          <IconTerminal size={13} /> Run in SITL
        </button>
        <button className="pb-btn ghost" onClick={onClose} title="Close (Esc)">
          <IconClose size={14} />
        </button>
      </header>

      <div className="pb-main">
        {/* Palette */}
        <aside className="pb-palette">
          <div className="section-title">Blocks</div>
          {PALETTE.map((k) => (
            <div
              key={k}
              className="pb-pal-item"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DND_NEW, k);
                e.dataTransfer.effectAllowed = "copy";
              }}
              onDragEnd={() => setDrop(null)}
              onClick={() => insert(BLOCK_INFO[k].make())}
              title="Click to add after the selected block, or drag into the program"
            >
              <span className="pb-pal-icon">
                <KindIcon kind={k} />
              </span>
              <span className="pb-pal-text">
                <b>{BLOCK_INFO[k].label}</b>
                <small>{BLOCK_INFO[k].hint}</small>
              </span>
              <IconPlus size={12} />
            </div>
          ))}
          <div className="pb-help">
            x → right, y → forward from the take-off point (like mission.yaml). Move and Turn are relative to the program heading. The drone lands after the last block.
          </div>
        </aside>

        {/* Program */}
        <section
          className="pb-program"
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes(DND_NEW) && !e.dataTransfer.types.includes(DND_MOVE)) return;
            e.preventDefault();
            if (!drop) setDrop({ parent: null, index: prog.blocks.length });
          }}
          onDragLeave={(e) => {
            if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDrop(null);
          }}
          onDrop={(e) => ctx.onDrop(e, drop ?? { parent: null, index: prog.blocks.length })}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSelected(null);
          }}
        >
          <div className="pb-prog-head">
            <span className="section-title">Program</span>
            <NumField label="default speed" unit="m/s" value={prog.speed} onChange={(v) => update((p) => void (p.speed = v ?? 1))} />
            <span className="grow" />
            <span className="pb-stats">
              {compiled.steps.length} steps · {compiled.length.toFixed(1)} m · ~{Math.round(compiled.duration)} s
            </span>
          </div>
          {compiled.global.map((t) => (
            <div key={t} className="pb-msg err pb-global">{t}</div>
          ))}
          <BlockList blocks={prog.blocks} parent={null} ctx={ctx} depth={0} />
          {!prog.blocks.length && <div className="pb-empty big">Drag blocks here from the palette</div>}
        </section>

        {/* Map + code */}
        <aside className="pb-side">
          <div className="pb-panel pb-map-panel">
            <div className="pb-ph">
              Path
              <span className="grow" />
              {session.program && stepIdx >= 0 && flownSteps.current && (
                <span className="pb-live">
                  <i /> {session.phase} · step {stepIdx + 1}/{flownSteps.current.length}
                </span>
              )}
            </div>
            <PathMap compiled={mapCompiled} mission={mission} current={session.program ? stepIdx : -1} selected={selected} />
          </div>
          <div className="pb-panel pb-code-panel">
            <div className="pb-ph">
              mission/program.py
              <span className="grow" />
              <button className="pb-link" onClick={copyCode}>
                {copied ? "Copied" : "Copy"}
              </button>
              <button className="pb-link" onClick={() => onOpenFile(pyPath)} title="Open the saved file in the editor">
                Open
              </button>
            </div>
            <pre className="pb-code">{code}</pre>
          </div>
        </aside>
      </div>

      <footer className={`pb-status ${status?.kind ?? ""}`}>
        {status?.text ?? (invalid ? firstError : "Ready")}
        <span className="grow" />
        <span className="pb-path">{yamlPath}</span>
      </footer>
    </div>
  );
}

/** Id of the Repeat that contains `id` (null = top level), or undefined if it is not in `blocks`. */
function findParent(blocks: Block[], id: string, parent: string | null = null): string | null | undefined {
  for (const b of blocks) {
    if (b.id === id) return parent;
    if (b.kind === "repeat") {
      const r = findParent(b.body, id, b.id);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}
