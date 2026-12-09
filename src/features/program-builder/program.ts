/**
 * Block programs for the Program Builder: model, program.yaml load/save, validation and flattening
 * into autopilot steps for the preview simulator (session.playProgram).
 *
 * Frame (same as mission.yaml): metres, x → right, y → forward from the take-off point and heading.
 * Headings: degrees clockwise from the take-off heading (0 = forward, 90 = right).
 *
 * "Move" is relative to the *program heading*: it starts at 0 and only Turn blocks change it (the
 * nose may point elsewhere while the drone follows a route — that does not change what "forward" means).
 * mission/program.py (codegen.ts) keeps exactly the same bookkeeping.
 */
import { dump as dumpYaml, load as loadYaml } from "js-yaml";
import type { MissionSpec } from "../../core/drone";
import type { ProgramStep } from "../../sim/session";

export type BlockKind = "takeoff" | "goto" | "move" | "turn" | "hover" | "speed" | "patrol" | "survey" | "repeat" | "land" | "home";

export type Block =
  | { id: string; kind: "takeoff"; alt: number }
  | { id: string; kind: "goto"; x: number; y: number; speed: number | null }
  | { id: string; kind: "move"; forward: number; right: number; up: number }
  | { id: string; kind: "turn"; deg: number; relative: boolean }
  | { id: string; kind: "hover"; seconds: number }
  | { id: string; kind: "speed"; speed: number }
  | { id: string; kind: "patrol"; points: [number, number][]; laps: number }
  | { id: string; kind: "survey"; x: number; y: number; width: number; length: number; spacing: number }
  | { id: string; kind: "repeat"; times: number; body: Block[] }
  | { id: string; kind: "land" }
  | { id: string; kind: "home" };

export interface Program {
  name: string;
  /** Default cruise speed, m/s (a Set speed block changes it from there on). */
  speed: number;
  blocks: Block[];
}

export const LIMITS = {
  alt: [0.3, 20] as const,
  speed: [0.1, 5] as const,
  hover: [0, 600] as const,
  repeat: [1, 100] as const,
  laps: [1, 50] as const,
  spacing: [0.3, 50] as const,
  maxSteps: 2000,
};

/** Palette entries: label, short description, and a fresh block with sensible defaults. */
export const BLOCK_INFO: Record<BlockKind, { label: string; hint: string; make: () => Block }> = {
  takeoff: { label: "Take off", hint: "Arm, climb to an altitude", make: () => ({ id: uid(), kind: "takeoff", alt: 1.5 }) },
  goto: { label: "Go to", hint: "Fly to a point (x, y), around obstacles", make: () => ({ id: uid(), kind: "goto", x: 2, y: 2, speed: null }) },
  move: { label: "Move", hint: "Forward / right / up from the planned position", make: () => ({ id: uid(), kind: "move", forward: 2, right: 0, up: 0 }) },
  turn: { label: "Turn", hint: "Yaw by / to a heading", make: () => ({ id: uid(), kind: "turn", deg: 90, relative: true }) },
  hover: { label: "Hover", hint: "Hold position for a while", make: () => ({ id: uid(), kind: "hover", seconds: 2 }) },
  speed: { label: "Set speed", hint: "Cruise speed for the next legs", make: () => ({ id: uid(), kind: "speed", speed: 1 }) },
  patrol: {
    label: "Patrol",
    hint: "Visit waypoints in a loop",
    make: () => ({ id: uid(), kind: "patrol", points: [[0, 3], [3, 3], [3, 0]], laps: 1 }),
  },
  survey: {
    label: "Survey",
    hint: "Lawnmower pattern over a rectangle",
    make: () => ({ id: uid(), kind: "survey", x: 0, y: 4, width: 4, length: 4, spacing: 1 }),
  },
  repeat: { label: "Repeat", hint: "Run the inner blocks n times", make: () => ({ id: uid(), kind: "repeat", times: 2, body: [] }) },
  land: { label: "Land", hint: "Land where it is", make: () => ({ id: uid(), kind: "land" }) },
  home: { label: "Return home", hint: "Fly back to the take-off point and land", make: () => ({ id: uid(), kind: "home" }) },
};

export const PALETTE: BlockKind[] = ["takeoff", "goto", "move", "turn", "hover", "speed", "patrol", "survey", "repeat", "home", "land"];

let seq = 0;
export function uid() {
  seq = (seq + 1) % 1e9;
  return `b${Date.now().toString(36)}${seq.toString(36)}`;
}

/** Deep copy with new ids (Duplicate, templates). */
export function cloneBlock(b: Block): Block {
  const c = structuredClone(b);
  const fresh = (x: Block) => {
    x.id = uid();
    if (x.kind === "repeat") x.body.forEach(fresh);
  };
  fresh(c);
  return c;
}

// ------------------------------------------------------------------ tree helpers

/** Find a block and the list it lives in. */
export function findBlock(list: Block[], id: string): { list: Block[]; index: number; block: Block } | null {
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (b.id === id) return { list, index: i, block: b };
    if (b.kind === "repeat") {
      const r = findBlock(b.body, id);
      if (r) return r;
    }
  }
  return null;
}

/** True if `id` is `ancestor` or nested inside it. */
export function isInside(ancestor: Block, id: string): boolean {
  if (ancestor.id === id) return true;
  return ancestor.kind === "repeat" && ancestor.body.some((b) => isInside(b, id));
}

// ------------------------------------------------------------------ survey pattern

/**
 * Lawnmower over a rectangle centred at (x, y): `width` along x, `length` along y, passes parallel to y,
 * `spacing` apart, starting at the left/back corner. Same algorithm as Flight.survey in program.py.
 */
export function surveyPoints(x: number, y: number, width: number, length: number, spacing: number): [number, number][] {
  const left = x - width / 2;
  const back = y - length / 2;
  const front = y + length / 2;
  const passes = Math.max(1, Math.floor(width / spacing + 1e-9) + 1);
  const pts: [number, number][] = [];
  for (let i = 0; i < passes; i++) {
    const px = round(Math.min(left + i * spacing, x + width / 2));
    const [a, b] = i % 2 === 0 ? [back, front] : [front, back];
    pts.push([px, round(a)], [px, round(b)]);
  }
  return pts;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ flatten + validate

/** One flattened step with the block it came from and the planned position after it. */
export interface FlatStep {
  step: ProgramStep;
  block: string;
  x: number;
  y: number;
  alt: number;
}

export interface Compiled {
  steps: FlatStep[];
  /** Errors per block id (shown under the block). */
  errors: Map<string, string[]>;
  /** Errors not tied to one block. */
  global: string[];
  /** Warnings per block id (the preview still flies, e.g. a waypoint next to an obstacle). */
  warnings: Map<string, string[]>;
  /** Planned path length (m) and rough flight time (s). */
  length: number;
  duration: number;
}

const finite = (...v: number[]) => v.every((x) => typeof x === "number" && Number.isFinite(x));

/**
 * Walk the program like the drone would (Repeat unrolled) and collect the autopilot steps.
 * `mission` gives the area (|x|, |y| ≤ area / 2) and the default speed when the program has none.
 */
export function compileProgram(p: Program, mission: MissionSpec | null): Compiled {
  const errors = new Map<string, string[]>();
  const global: string[] = [];
  const warnings = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, id: string, text: string) => {
    const l = m.get(id) ?? [];
    if (!l.includes(text)) l.push(text);
    m.set(id, l);
  };
  const err = (id: string, text: string) => add(errors, id, text);
  const obstacles = mission?.obstacles ?? [];
  const margin = (mission?.safety ?? 0.5) + 0.2; // = the planner clearance (safety_limit_m + 0.2)
  const steps: FlatStep[] = [];
  const half = (mission?.area ?? 1000) / 2;
  const st = { x: 0, y: 0, alt: 0, heading: 0, speed: p.speed > 0 ? p.speed : (mission?.speed ?? 1), ended: false, airborne: false };
  let length = 0;
  let duration = 0;
  let overflow = false;

  const push = (block: string, step: ProgramStep) => {
    if (steps.length >= LIMITS.maxSteps) {
      overflow = true;
      return;
    }
    steps.push({ step, block, x: st.x, y: st.y, alt: st.alt });
  };
  const inRange = (v: number, [a, b]: readonly [number, number]) => v >= a && v <= b;
  const checkAlt = (id: string) => {
    if (!inRange(st.alt, LIMITS.alt)) err(id, `Altitude ${st.alt.toFixed(2)} m is outside ${LIMITS.alt[0]}–${LIMITS.alt[1]} m`);
  };
  const goTo = (id: string, x: number, y: number, speed: number, label: string) => {
    if (Math.abs(x) > half + 1e-9 || Math.abs(y) > half + 1e-9)
      err(id, `Point (${fmt(x)}, ${fmt(y)}) is outside the mission area (±${fmt(half)} m)`);
    // Waypoints inside (or within the safety limit of) an obstacle taller than the flight altitude.
    for (const o of obstacles) {
      if (o.size[2] < st.alt) continue; // flown over
      const dx = Math.abs(x - o.pos[0]);
      const dy = Math.abs(y - o.pos[1]);
      const hit =
        o.shape === "cylinder"
          ? Math.hypot(dx, dy) < o.size[0] / 2 + margin
          : dx < o.size[0] / 2 + margin && dy < o.size[1] / 2 + margin;
      if (hit) {
        add(warnings, id, `Point (${fmt(x)}, ${fmt(y)}) is inside or too close to ${o.type ? `a ${o.type}` : "an obstacle"} — the drone will stop at the nearest safe point`);
        break;
      }
    }
    const d = Math.hypot(x - st.x, y - st.y);
    length += d;
    duration += d / Math.max(0.1, speed) + 2; // + settling at the waypoint
    st.x = x;
    st.y = y;
    push(id, { kind: "goto", n: y, e: x, alt: st.alt, speed, label });
  };

  const run = (list: Block[]) => {
    for (const b of list) {
      if (overflow) return;
      if (st.ended) {
        err(b.id, "Never runs: the drone has already landed");
        continue;
      }
      if (!st.airborne && b.kind !== "takeoff") {
        err(b.id, "The program must start with Take off");
        continue;
      }
      switch (b.kind) {
        case "takeoff": {
          if (st.airborne) {
            err(b.id, "Take off only as the first block");
            break;
          }
          if (!finite(b.alt)) err(b.id, "Altitude must be a number");
          st.alt = b.alt;
          st.airborne = true;
          checkAlt(b.id);
          duration += b.alt / 0.8 + 2;
          push(b.id, { kind: "takeoff", alt: b.alt, label: `Take off to ${fmt(b.alt)} m` });
          break;
        }
        case "goto": {
          const sp = b.speed ?? st.speed;
          if (!finite(b.x, b.y)) {
            err(b.id, "x and y must be numbers");
            break;
          }
          if (b.speed !== null && (!finite(b.speed) || !inRange(b.speed, LIMITS.speed)))
            err(b.id, `Speed must be ${LIMITS.speed[0]}–${LIMITS.speed[1]} m/s`);
          goTo(b.id, b.x, b.y, sp, `Go to (${fmt(b.x)}, ${fmt(b.y)})`);
          break;
        }
        case "move": {
          if (!finite(b.forward, b.right, b.up)) {
            err(b.id, "Distances must be numbers");
            break;
          }
          const h = (st.heading * Math.PI) / 180;
          const x = st.x + b.forward * Math.sin(h) + b.right * Math.cos(h);
          const y = st.y + b.forward * Math.cos(h) - b.right * Math.sin(h);
          st.alt += b.up;
          checkAlt(b.id);
          duration += Math.abs(b.up) / 0.6;
          goTo(b.id, round(x), round(y), st.speed, `Move ${moveText(b)}`);
          break;
        }
        case "turn": {
          if (!finite(b.deg)) {
            err(b.id, "Angle must be a number");
            break;
          }
          st.heading = (((b.relative ? st.heading + b.deg : b.deg) % 360) + 360) % 360;
          duration += Math.abs(b.relative ? b.deg : 90) / 45 + 1;
          push(b.id, { kind: "turn", yaw: (st.heading * Math.PI) / 180, label: `Turn ${b.relative ? "by" : "to"} ${fmt(b.deg)}° (heading ${fmt(st.heading)}°)` });
          break;
        }
        case "hover": {
          if (!finite(b.seconds) || !inRange(b.seconds, LIMITS.hover)) err(b.id, `Time must be ${LIMITS.hover[0]}–${LIMITS.hover[1]} s`);
          duration += Math.max(0, b.seconds);
          push(b.id, { kind: "hover", seconds: Math.max(0, b.seconds || 0), label: `Hover ${fmt(b.seconds)} s` });
          break;
        }
        case "speed": {
          if (!finite(b.speed) || !inRange(b.speed, LIMITS.speed)) err(b.id, `Speed must be ${LIMITS.speed[0]}–${LIMITS.speed[1]} m/s`);
          else st.speed = b.speed;
          break;
        }
        case "patrol": {
          if (!b.points.length) err(b.id, "Add at least one waypoint");
          if (!finite(b.laps) || !Number.isInteger(b.laps) || !inRange(b.laps, LIMITS.laps)) {
            err(b.id, `Laps must be a whole number ${LIMITS.laps[0]}–${LIMITS.laps[1]}`);
            break;
          }
          for (let lap = 0; lap < b.laps; lap++)
            b.points.forEach(([x, y], i) => {
              if (!finite(x, y)) err(b.id, `Waypoint ${i + 1} is not a number`);
              else goTo(b.id, x, y, st.speed, `Patrol lap ${lap + 1}/${b.laps}, point ${i + 1}/${b.points.length}`);
            });
          break;
        }
        case "survey": {
          if (!finite(b.x, b.y, b.width, b.length, b.spacing)) {
            err(b.id, "All fields must be numbers");
            break;
          }
          if (b.width < 0 || b.length <= 0) {
            err(b.id, "Width must be ≥ 0 and length > 0");
            break;
          }
          if (!inRange(b.spacing, LIMITS.spacing)) {
            err(b.id, `Spacing must be ${LIMITS.spacing[0]}–${LIMITS.spacing[1]} m`);
            break;
          }
          const pts = surveyPoints(b.x, b.y, b.width, b.length, b.spacing);
          pts.forEach(([x, y], i) => goTo(b.id, x, y, st.speed, `Survey point ${i + 1}/${pts.length}`));
          break;
        }
        case "repeat": {
          if (!finite(b.times) || !Number.isInteger(b.times) || !inRange(b.times, LIMITS.repeat)) {
            err(b.id, `Repeat count must be a whole number ${LIMITS.repeat[0]}–${LIMITS.repeat[1]}`);
            break;
          }
          if (!b.body.length) {
            err(b.id, "Drop blocks into the Repeat");
            break;
          }
          for (let i = 0; i < b.times && !st.ended && !overflow; i++) run(b.body);
          break;
        }
        case "home": {
          goTo(b.id, 0, 0, st.speed, "Return home");
          push(b.id, { kind: "land", label: "Land at home" });
          duration += st.alt / 0.5;
          st.ended = true;
          break;
        }
        case "land": {
          push(b.id, { kind: "land", label: "Land" });
          duration += st.alt / 0.5;
          st.ended = true;
          break;
        }
      }
    }
  };

  if (!p.blocks.length) global.push("The program is empty — add a Take off block");
  run(p.blocks);
  if (overflow) global.push(`The program unrolls to more than ${LIMITS.maxSteps} steps — use fewer repeats`);
  if (!Number.isFinite(p.speed) || !(p.speed >= LIMITS.speed[0] && p.speed <= LIMITS.speed[1]))
    global.push(`Default speed must be ${LIMITS.speed[0]}–${LIMITS.speed[1]} m/s`);
  if (p.blocks.length && !st.ended) duration += st.alt / 0.5; // lands after the last block
  return { steps, errors, global, warnings, length, duration };
}

export const hasErrors = (c: Compiled) => c.global.length > 0 || c.errors.size > 0;

export const fmt = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : "?");

function moveText(b: Extract<Block, { kind: "move" }>) {
  const parts: string[] = [];
  if (b.forward) parts.push(`${b.forward > 0 ? "forward" : "back"} ${fmt(Math.abs(b.forward))}`);
  if (b.right) parts.push(`${b.right > 0 ? "right" : "left"} ${fmt(Math.abs(b.right))}`);
  if (b.up) parts.push(`${b.up > 0 ? "up" : "down"} ${fmt(Math.abs(b.up))}`);
  return parts.length ? parts.join(", ") + " m" : "0 m";
}

/** One-line description of a block (codegen comments, map labels). */
export function describe(b: Block): string {
  switch (b.kind) {
    case "takeoff":
      return `Take off to ${fmt(b.alt)} m`;
    case "goto":
      return `Go to (${fmt(b.x)}, ${fmt(b.y)})${b.speed !== null ? ` at ${fmt(b.speed)} m/s` : ""}`;
    case "move":
      return `Move ${moveText(b)}`;
    case "turn":
      return b.relative ? `Turn by ${fmt(b.deg)}°` : `Turn to heading ${fmt(b.deg)}°`;
    case "hover":
      return `Hover ${fmt(b.seconds)} s`;
    case "speed":
      return `Set speed ${fmt(b.speed)} m/s`;
    case "patrol":
      return `Patrol ${b.points.length} waypoints × ${b.laps}`;
    case "survey":
      return `Survey ${fmt(b.width)} × ${fmt(b.length)} m at (${fmt(b.x)}, ${fmt(b.y)}), ${fmt(b.spacing)} m spacing`;
    case "repeat":
      return `Repeat ${b.times}×`;
    case "land":
      return "Land";
    case "home":
      return "Return home and land";
  }
}

// ------------------------------------------------------------------ program.yaml

const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});

function parseBlock(raw: unknown): Block | null {
  // Each block is a one-key map: `- goto: { x_m: 2, y_m: 3 }`; a bare string (`- land`) is also accepted.
  const [kind, a] = typeof raw === "string" ? [raw, {}] : (Object.entries(obj(raw))[0] ?? ["", {}]);
  const o = obj(a);
  const id = uid();
  switch (kind) {
    case "takeoff":
      return { id, kind, alt: num(o.alt_m, 1.5) };
    case "goto":
      return { id, kind, x: num(o.x_m, 0), y: num(o.y_m, 0), speed: typeof o.speed_ms === "number" ? o.speed_ms : null };
    case "move":
      return { id, kind, forward: num(o.forward_m, 0), right: num(o.right_m, 0), up: num(o.up_m, 0) };
    case "turn":
      return { id, kind, deg: num(o.deg, 90), relative: o.relative !== false };
    case "hover":
      return { id, kind, seconds: num(o.s, 2) };
    case "speed":
      return { id, kind, speed: num(o.ms, 1) };
    case "patrol":
      return {
        id,
        kind,
        points: Array.isArray(o.points_m)
          ? o.points_m.filter((p: unknown) => Array.isArray(p) && p.length >= 2).map((p: unknown[]) => [num(p[0], 0), num(p[1], 0)] as [number, number])
          : [],
        laps: num(o.laps, 1),
      };
    case "survey":
      return { id, kind, x: num(o.x_m, 0), y: num(o.y_m, 0), width: num(o.width_m, 4), length: num(o.length_m, 4), spacing: num(o.spacing_m, 1) };
    case "repeat":
      return { id, kind, times: num(o.times, 2), body: parseBlocks(o.do) };
    case "land":
    case "home":
      return { id, kind };
    default:
      return null;
  }
}

function parseBlocks(v: unknown): Block[] {
  return Array.isArray(v) ? v.map(parseBlock).filter((b): b is Block => b !== null) : [];
}

export function parseProgram(src: string): { ok: true; value: Program } | { ok: false; error: string } {
  try {
    const d = obj(loadYaml(src));
    return {
      ok: true,
      value: { name: typeof d.name === "string" ? d.name : "Program", speed: num(d.speed_ms, 1), blocks: parseBlocks(d.blocks) },
    };
  } catch (e: any) {
    return { ok: false, error: String(e?.reason ?? e?.message ?? e) + (e?.mark ? ` (line ${e.mark.line + 1})` : "") };
  }
}

const n = (v: number) => String(Math.round(v * 1000) / 1000);

function blockYaml(b: Block, ind: string): string {
  const flow = (kind: string, fields: [string, number | boolean | null][]) => {
    const f = fields.filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${typeof v === "number" ? n(v) : v}`);
    return `${ind}- ${kind}: { ${f.join(", ")} }`;
  };
  switch (b.kind) {
    case "takeoff":
      return flow("takeoff", [["alt_m", b.alt]]);
    case "goto":
      return flow("goto", [["x_m", b.x], ["y_m", b.y], ["speed_ms", b.speed]]);
    case "move":
      return flow("move", [["forward_m", b.forward], ["right_m", b.right], ["up_m", b.up]]);
    case "turn":
      return flow("turn", [["deg", b.deg], ["relative", b.relative]]);
    case "hover":
      return flow("hover", [["s", b.seconds]]);
    case "speed":
      return flow("speed", [["ms", b.speed]]);
    case "patrol":
      return `${ind}- patrol: { laps: ${n(b.laps)}, points_m: [${b.points.map(([x, y]) => `[${n(x)}, ${n(y)}]`).join(", ")}] }`;
    case "survey":
      return flow("survey", [["x_m", b.x], ["y_m", b.y], ["width_m", b.width], ["length_m", b.length], ["spacing_m", b.spacing]]);
    case "repeat":
      return [
        `${ind}- repeat:`,
        `${ind}    times: ${n(b.times)}`,
        b.body.length ? `${ind}    do:` : `${ind}    do: []`,
        ...b.body.map((c) => blockYaml(c, ind + "      ")),
      ].join("\n");
    case "land":
      return `${ind}- land`;
    case "home":
      return `${ind}- home`;
  }
}

export function serializeProgram(p: Program): string {
  return [
    "# Flight program for Hangar's Program Builder. Hangar generates mission/program.py from this file.",
    "# Units: metres, m/s, seconds, degrees. x → right, y → forward from the take-off point and heading.",
    "# Blocks: takeoff, goto, move, turn, hover, speed, patrol, survey, repeat, home, land.",
    "",
    `name: ${dumpYaml(p.name).trim()}`,
    `speed_ms: ${n(p.speed)}         # default cruise speed`,
    "blocks:",
    ...p.blocks.map((b) => blockYaml(b, "  ")),
    "",
  ].join("\n");
}

// ------------------------------------------------------------------ templates

export const TEMPLATES: { name: string; make: () => Program }[] = [
  {
    name: "Square patrol",
    make: () => ({
      name: "Square patrol",
      speed: 1,
      blocks: [
        { id: uid(), kind: "takeoff", alt: 1.5 },
        {
          id: uid(),
          kind: "repeat",
          times: 4,
          body: [
            { id: uid(), kind: "move", forward: 3, right: 0, up: 0 },
            { id: uid(), kind: "turn", deg: 90, relative: true },
          ],
        },
        { id: uid(), kind: "land" },
      ],
    }),
  },
  {
    name: "Survey 6×6 m",
    make: () => ({
      name: "Survey 6×6 m",
      speed: 1,
      blocks: [
        { id: uid(), kind: "takeoff", alt: 2 },
        { id: uid(), kind: "survey", x: 0, y: -4, width: 6, length: 6, spacing: 1.5 },
        { id: uid(), kind: "home" },
      ],
    }),
  },
  {
    name: "Go there and back",
    make: () => ({
      name: "Go there and back",
      speed: 1,
      blocks: [
        { id: uid(), kind: "takeoff", alt: 1.5 },
        { id: uid(), kind: "goto", x: 2, y: 4, speed: null },
        { id: uid(), kind: "hover", seconds: 3 },
        { id: uid(), kind: "home" },
      ],
    }),
  },
];

export const emptyProgram = (): Program => ({ name: "My program", speed: 1, blocks: [{ id: uid(), kind: "takeoff", alt: 1.5 }] });
