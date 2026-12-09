/**
 * Drone Builder ↔ drone.yaml.
 *
 * buildToYaml() merges a build into the existing drone.yaml TEXT rather than regenerating it, so
 * comments, unknown keys, `name:`, `model:` and sensor mounts survive. Only what the user changed is
 * rewritten:
 *   frame changed    → frame type / wheelbase, motor positions (signs and heights kept)
 *   prop changed     → propeller_in
 *   battery changed  → battery
 *   sensor counts    → sensors list (existing entries kept in order, extras dropped from the end,
 *                      new ones appended with default mounts)
 *   mass             → mass_g = parts sum (misc mass is calibrated on load, so an untouched build
 *                      keeps the measured mass)
 * and a `parts:` block records the catalog ids so the builder can read the selection back.
 *
 * yamlToBuild() reads `parts:` when present, otherwise matches parts best-effort by names in the
 * text (comments included), sizes and sensor types.
 */
import { load as loadYaml } from "js-yaml";
import { parseDrone, type Vec3 } from "../../core/drone";
import {
  BATTERIES,
  COMPANIONS,
  FCS,
  FRAMES,
  MOTORS,
  PROPS,
  SENSORS,
  TEAM_BUILD,
  findBattery,
  findCompanion,
  findFc,
  findFrame,
  findMotor,
  findProp,
  findSensor,
  wheelbaseOf,
  type Build,
  type FramePart,
  type Mount,
  type SensorPart,
} from "./catalog";
import { computeStats } from "./calc";

const DEFAULT_MISC_G = 40;

// ------------------------------------------------------------------ small text helpers

/** Split a YAML line into code and trailing `# comment` (quotes respected). */
function splitComment(line: string): [string, string] {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return [line.slice(0, i).trimEnd(), line.slice(i)];
  }
  return [line.trimEnd(), ""];
}

const withComment = (code: string, comment: string) => (comment ? `${code}   ${comment}` : code);

interface Range {
  start: number;
  end: number; // exclusive
}

/** Lines of a top-level key: the key line plus following indented / blank lines (trailing blanks excluded). */
function findBlock(lines: string[], key: string): Range | null {
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`);
  const start = lines.findIndex((l) => re.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === "" || /^\s/.test(lines[end]))) end++;
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return { start, end };
}

const TOP_ORDER = ["name", "frame", "mass_g", "propeller_in", "battery", "motors", "sensors", "model", "parts"];

/** Insert a new top-level block in the canonical key order (after the closest preceding key). */
function insertBlock(lines: string[], key: string, block: string[], blankBefore = false) {
  const idx = TOP_ORDER.indexOf(key);
  let at = -1;
  for (let i = idx - 1; i >= 0 && at < 0; i--) {
    const b = findBlock(lines, TOP_ORDER[i]);
    if (b) at = b.end;
  }
  if (at < 0) {
    // After the leading comment header.
    at = 0;
    while (at < lines.length && (lines[at].startsWith("#") || lines[at].trim() === "")) at++;
  }
  lines.splice(at, 0, ...(blankBefore ? ["", ...block] : block));
}

/** Replace a whole top-level block (or insert it). */
function setBlock(lines: string[], key: string, block: string[], blankBefore = false) {
  const b = findBlock(lines, key);
  if (b) lines.splice(b.start, b.end - b.start, ...block);
  else insertBlock(lines, key, block, blankBefore);
}

/** Set a one-line top-level `key: value`, keeping the old comment unless a new one is given. */
function setScalar(lines: string[], key: string, value: string, comment?: string) {
  const b = findBlock(lines, key);
  const old = b && b.end - b.start === 1 ? splitComment(lines[b.start])[1] : "";
  setBlock(lines, key, [withComment(`${key}: ${value}`, comment ?? old)]);
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const fmtNum = (v: number) => String(r1(v));
const vecText = (v: Vec3) => `[${v.map((x) => fmtNum(x)).join(", ")}]`;

// ------------------------------------------------------------------ sensors

type Piece = { kind: "text"; lines: string[] } | { kind: "item"; lines: string[]; obj: Record<string, any> | null };

/** Split the sensors block body into list items and loose lines (comments, blanks). */
function splitItems(body: string[]): { pieces: Piece[]; indent: string } {
  const pieces: Piece[] = [];
  let indent = "";
  let cur: { lines: string[]; ind: number } | null = null;
  const flush = () => {
    if (!cur) return;
    const dedent = cur.lines.map((l) => l.slice(cur!.ind)).join("\n");
    let obj: Record<string, any> | null = null;
    try {
      const v = loadYaml(dedent);
      if (Array.isArray(v) && v[0] && typeof v[0] === "object") obj = v[0] as Record<string, any>;
    } catch {
      obj = null;
    }
    pieces.push({ kind: "item", lines: cur.lines, obj });
    cur = null;
  };
  for (const l of body) {
    const m = l.match(/^(\s*)-(\s|$)/);
    if (m) {
      flush();
      if (!indent) indent = m[1];
      cur = { lines: [l], ind: m[1].length };
    } else if (cur && l.trim() && !l.trim().startsWith("#") && l.search(/\S/) > cur.ind) {
      cur.lines.push(l);
    } else {
      flush();
      pieces.push({ kind: "text", lines: [l] });
    }
  }
  flush();
  return { pieces, indent: indent || "  " };
}

/** Catalog sensor for a drone.yaml `type:` string. */
export function matchSensorType(type: string): SensorPart | undefined {
  const t = type.toLowerCase().trim();
  const withType = SENSORS.filter((s) => s.yamlType);
  return (
    withType.find((s) => s.yamlType === t) ??
    [...withType].sort((a, b) => b.yamlType!.length - a.yamlType!.length).find((s) => t.startsWith(s.yamlType!)) ??
    SENSORS.find((s) => s.aliases?.some((a) => t.includes(a)))
  );
}

const MOUNT_DIR: Record<Mount, Vec3> = {
  front: [0, 1, 0],
  back: [0, -1, 0],
  left: [-1, 0, 0],
  right: [1, 0, 0],
  up: [0, 0, 1],
  down: [0, 0, -1],
  fl: [-1, 1, 0],
  fr: [1, 1, 0],
  bl: [-1, -1, 0],
  br: [1, -1, 0],
};

function mountPos(m: Mount, body: Vec3): Vec3 {
  const [w, l, h] = body.map((v) => v / 2);
  const d = MOUNT_DIR[m];
  return [Math.round(d[0] * w), Math.round(d[1] * l), Math.round(d[2] * h)];
}

const ID_PREFIX = (p: SensorPart) =>
  p.id === "hc-sr04" ? "us" : p.id.startsWith("vl53") ? "tof" : p.id === "tf-luna" ? "lidar" : p.id === "mtf-02p" ? "flow" : "camera";

const sameDir = (a: unknown, b: Vec3) => {
  if (!Array.isArray(a) || a.length !== 3) return false;
  const la = Math.hypot(a[0], a[1], a[2]);
  const lb = Math.hypot(...b);
  return la > 0 && (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb) > 0.95;
};

/** Rewrite the sensors block for the wanted counts. Returns false if nothing changed. */
function mergeSensors(lines: string[], want: Record<string, number>, body: Vec3) {
  const b = findBlock(lines, "sensors");
  const bodyLines = b ? lines.slice(b.start + 1, b.end) : [];
  const header = b ? splitComment(lines[b.start]) : ["sensors:", ""];
  const { pieces, indent } = splitItems(bodyLines);

  const kept: Record<string, number> = {};
  const keptObjs: { part: SensorPart | undefined; obj: Record<string, any> }[] = [];
  const out: string[] = [];
  for (const p of pieces) {
    if (p.kind === "text") {
      out.push(...p.lines);
      continue;
    }
    const part = p.obj ? matchSensorType(String(p.obj.type ?? "")) : undefined;
    if (part) {
      if ((kept[part.id] ?? 0) >= (want[part.id] ?? 0)) continue; // dropped
      kept[part.id] = (kept[part.id] ?? 0) + 1;
    }
    if (p.obj) keptObjs.push({ part, obj: p.obj });
    out.push(...p.lines);
  }

  const ids = new Set(keptObjs.map((k) => String(k.obj.id ?? "")));
  const usedMux = new Set(
    keptObjs.map((k) => String(k.obj.bus ?? "")).filter((s) => s.startsWith("mux:")).map((s) => parseInt(s.slice(4), 10)),
  );
  const added: string[] = [];
  for (const part of SENSORS) {
    if (!part.yamlType) continue;
    const missing = (want[part.id] ?? 0) - (kept[part.id] ?? 0);
    for (let i = 0; i < missing; i++) {
      const mine = keptObjs.filter((k) => k.part === part);
      const free = part.mounts.find((m) => !mine.some((k) => sameDir(k.obj.dir, MOUNT_DIR[m])));
      const mount = free ?? part.mounts[(mine.length + i) % Math.max(1, part.mounts.length)] ?? "front";
      const prefix = ID_PREFIX(part);
      let id = prefix === "flow" || prefix === "camera" ? prefix : `${prefix}_${mount}`;
      for (let n = 2; ids.has(id); n++) id = `${prefix}_${mount}_${n}`;
      ids.add(id);
      let bus = part.bus ?? "";
      let note = "";
      if (bus.startsWith("mux:")) {
        let ch = 0;
        while (usedMux.has(ch)) ch++;
        usedMux.add(ch);
        bus = `mux:${ch}`;
      } else if (bus.startsWith("gpio:")) {
        bus = "";
        note = "# set bus: gpio:<trigger>/<echo>";
      }
      const pos = mountPos(mount, body);
      const dir = MOUNT_DIR[mount];
      const fields = [
        `id: ${id}`,
        `type: ${part.yamlType}`,
        `pos_mm: ${vecText(pos)}`,
        `dir: ${vecText(dir)}`,
        `fov_deg: ${part.fovDeg ?? 20}`,
        `range_m: ${part.rangeM ?? 2}`,
        ...(bus ? [`bus: "${bus}"`] : []),
      ];
      added.push(withComment(`${indent}- { ${fields.join(", ")} }`, note || "# added by Drone Builder, check the mount"));
      keptObjs.push({ part, obj: { id, dir, bus } });
    }
  }
  // Put new entries right after the last list item (before trailing comments).
  let lastItem = out.length;
  while (lastItem > 0 && (out[lastItem - 1].trim() === "" || out[lastItem - 1].trim().startsWith("#"))) lastItem--;
  out.splice(lastItem, 0, ...added);
  const head = withComment(out.some((l) => /^\s*-/.test(l)) ? "sensors:" : "sensors: []", header[1]);
  setBlock(lines, "sensors", [head, ...out], true);
}

// ------------------------------------------------------------------ build → yaml

const frameType = (f: FramePart) => (f.layout === "h" ? "quad-h" : "quad-x");

function motorsBlock(f: FramePart): string[] {
  const [x, y] = [f.spanMm[0] / 2, f.spanMm[1] / 2].map((v) => Math.round(v));
  return [
    "motors:",
    `  - { id: 1, pos_mm: [${x}, ${y}, 0], spin: ccw }    # front right`,
    `  - { id: 2, pos_mm: [${-x}, ${-y}, 0], spin: ccw }  # back left`,
    `  - { id: 3, pos_mm: [${-x}, ${y}, 0], spin: cw }    # front left`,
    `  - { id: 4, pos_mm: [${x}, ${-y}, 0], spin: cw }    # back right`,
  ];
}

const FRESH_HEADER = [
  "# Hangar drone description.",
  "# Units: millimetres. Body frame: x → right, y → forward, z → up, origin = frame centre.",
  "# Generated by the Drone Builder. Edit this file and the 3D view updates live.",
  "",
  "name: Custom build",
];

/** Parts sum = AUW the builder writes as mass_g. */
export const buildMassG = (b: Build) => computeStats(b)?.auwG ?? 0;

/**
 * Merge `build` into the drone.yaml text `base` (null → a fresh file).
 * The result always parses with parseDrone().
 */
export function buildToYaml(build: Build, base: string | null): string {
  const fresh = !base || !base.trim();
  const lines = (fresh ? FRESH_HEADER.join("\n") : base!).replace(/\r\n/g, "\n").split("\n");
  const was = fresh ? null : yamlToBuild(base);
  const oldSpec = fresh ? null : parseDrone(base!);
  const frame = findFrame(build.frame);
  const prop = findProp(build.prop);
  const bat = findBattery(build.battery);
  if (!frame || !prop || !bat) return base ?? "";

  // Frame (+ motor positions) only when the frame part changed.
  if (!was || was.frame !== build.frame || !findBlock(lines, "frame")) {
    const fb = findBlock(lines, "frame");
    const typeLine = `  type: ${frameType(frame)}`;
    const wbLine = withComment(`  wheelbase_mm: ${wheelbaseOf(frame)}`, `# ${frame.name}`);
    if (fb && fb.end - fb.start > 1) {
      const body = lines.slice(fb.start + 1, fb.end);
      const set = (key: string, line: string) => {
        const i = body.findIndex((l) => new RegExp(`^\\s+${key}\\s*:`).test(l));
        if (i >= 0) body[i] = line;
        else body.unshift(line);
      };
      set("wheelbase_mm", wbLine);
      set("type", typeLine);
      lines.splice(fb.start + 1, fb.end - fb.start - 1, ...body);
    } else {
      const bodyMm = oldSpec?.ok && fb ? oldSpec.value.body : frame.bodyMm;
      setBlock(lines, "frame", ["frame:", typeLine, wbLine, `  body_mm: ${vecText(bodyMm as Vec3)}`]);
    }
    const mb = findBlock(lines, "motors");
    if (mb) {
      // Keep the motor order, spin, heights and comments; move x/y onto the new frame span.
      const [hx, hy] = [frame.spanMm[0] / 2, frame.spanMm[1] / 2];
      for (let i = mb.start; i < mb.end; i++) {
        lines[i] = lines[i].replace(
          /pos_mm:\s*\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]/,
          (_m, x: string, y: string, z: string) =>
            `pos_mm: [${Math.sign(+x || 1) * Math.round(hx)}, ${Math.sign(+y || 1) * Math.round(hy)}, ${z}]`,
        );
      }
    }
  }
  if (!findBlock(lines, "motors")) {
    insertBlock(lines, "motors", ["# ArduPilot Quad-X motor order.", ...motorsBlock(frame)], true);
  }

  if (!was || was.prop !== build.prop || !findBlock(lines, "propeller_in"))
    setScalar(lines, "propeller_in", fmtNum(prop.diameterIn), `# ${prop.name}`);

  if (!was || was.battery !== build.battery || !findBlock(lines, "battery"))
    setBlock(lines, "battery", [withComment(`battery: { cells: ${bat.cells}, capacity_mah: ${bat.capacityMah} }`, `# ${bat.name}`)]);

  const mass = Math.round(buildMassG(build));
  const oldMass = oldSpec?.ok ? oldSpec.value.mass : 0;
  if (mass !== Math.round(oldMass) || !findBlock(lines, "mass_g")) setScalar(lines, "mass_g", String(mass));

  // Sensors: only rewrite when the counts differ (keeps hand-edited mounts and comments untouched).
  const wantYaml: Record<string, number> = {};
  for (const [id, n] of Object.entries(build.sensors)) if (findSensor(id)?.yamlType && n > 0) wantYaml[id] = n;
  const haveYaml: Record<string, number> = {};
  if (oldSpec?.ok)
    for (const s of oldSpec.value.sensors) {
      const p = matchSensorType(s.type);
      if (p) haveYaml[p.id] = (haveYaml[p.id] ?? 0) + 1;
    }
  const sensorsDiffer = SENSORS.some((s) => (wantYaml[s.id] ?? 0) !== (haveYaml[s.id] ?? 0));
  if (sensorsDiffer || !findBlock(lines, "sensors")) {
    const body = (oldSpec?.ok && !fresh ? oldSpec.value.body : frame.bodyMm) as Vec3;
    mergeSensors(lines, wantYaml, body);
  }

  // Selection record.
  const extras = SENSORS.filter((s) => !s.yamlType && (build.sensors[s.id] ?? 0) > 0)
    .map((s) => `${s.id}: ${build.sensors[s.id]}`)
    .join(", ");
  const parts = [
    "parts:",
    `  frame: ${build.frame}`,
    `  motor: ${build.motor}`,
    `  prop: ${build.prop}`,
    `  battery: ${build.battery}`,
    `  fc: ${build.fc}`,
    `  companion: ${build.companion ?? "none"}`,
    ...(extras ? [`  extras: { ${extras} }`] : []),
    `  misc_g: ${fmtNum(build.miscG)}           # wiring, receiver, buck converter, straps`,
  ];
  if (findBlock(lines, "parts")) setBlock(lines, "parts", parts);
  else {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", "# Drone Builder selection (catalog ids). The 3D view and the simulator ignore this block.", ...parts);
  }

  let out = lines.join("\n");
  if (!out.endsWith("\n")) out += "\n";
  return out;
}

// ------------------------------------------------------------------ yaml → build

/** Find a part whose aliases or name appear in the (lower-case) text. */
function byText<T extends { id: string; name: string; aliases?: string[] }>(list: T[], text: string): T | undefined {
  return list.find((p) => p.aliases?.some((a) => text.includes(a)) || text.includes(p.name.toLowerCase()));
}

/**
 * Best-effort build for a drone.yaml text (null → the team build).
 * Misc mass is calibrated so the parts sum equals the file's mass_g when that is plausible.
 */
export function yamlToBuild(src: string | null): Build {
  if (!src || !src.trim()) return { ...TEAM_BUILD, sensors: { ...TEAM_BUILD.sensors } };
  let raw: Record<string, any> = {};
  try {
    raw = (loadYaml(src) ?? {}) as Record<string, any>;
  } catch {
    raw = {};
  }
  const parsed = parseDrone(src);
  const spec = parsed.ok ? parsed.value : null;
  const text = src.toLowerCase();
  const parts = raw.parts && typeof raw.parts === "object" ? (raw.parts as Record<string, any>) : {};
  const cells = spec?.battery.cells ?? 4;
  const cap = spec?.battery.capacity ?? 0;

  // Frame: recorded id → name in the text → nearest wheelbase.
  const wb = spec?.wheelbase ?? 250;
  const frame =
    findFrame(parts.frame) ??
    byText(FRAMES, text) ??
    [...FRAMES].sort((a, b) => Math.abs(wheelbaseOf(a) - wb) - Math.abs(wheelbaseOf(b) - wb) || (b.team ? 1 : 0) - (a.team ? 1 : 0))[0];

  // Battery: recorded → name → same cells, nearest capacity (team pack preferred on ties).
  const battery =
    findBattery(parts.battery) ??
    byText(BATTERIES, text) ??
    [...BATTERIES].sort(
      (a, b) =>
        (a.cells === cells ? 0 : 1) - (b.cells === cells ? 0 : 1) ||
        Math.abs(a.capacityMah - cap) - Math.abs(b.capacityMah - cap) ||
        (b.team ? 1 : 0) - (a.team ? 1 : 0),
    )[0];

  // Prop: recorded → name → nearest diameter the frame allows (within 0.25" prefer the team prop).
  const d = spec?.propIn ?? 5;
  const fits = PROPS.filter((p) => p.diameterIn <= frame.maxPropIn + 0.05);
  const pool = fits.length ? fits : PROPS;
  const best = Math.min(...pool.map((p) => Math.abs(p.diameterIn - d)));
  const near = pool.filter((p) => Math.abs(p.diameterIn - d) <= best + 0.25);
  const prop = findProp(parts.prop) ?? byText(PROPS, text) ?? near.find((p) => p.team) ?? near[0];

  // Motor: recorded → name → suits the prop and the cell count.
  const suits = MOTORS.filter(
    (m) =>
      prop.diameterIn >= m.propRangeIn[0] &&
      prop.diameterIn <= m.propRangeIn[1] &&
      cells >= m.cellRange[0] &&
      cells <= m.cellRange[1],
  );
  const motor =
    findMotor(parts.motor) ??
    byText(MOTORS, text) ??
    suits.find((m) => m.team) ??
    suits[0] ??
    MOTORS.find((m) => prop.diameterIn >= m.propRangeIn[0] && prop.diameterIn <= m.propRangeIn[1]) ??
    MOTORS[0];

  // FC: recorded → name → rated for the cells, prefer the team board, small boards for 3".
  const fcOk = FCS.filter((f) => cells >= f.cellRange[0] && cells <= f.cellRange[1]);
  const fc =
    findFc(parts.fc) ??
    byText(FCS, text) ??
    (frame.sizeClass === 3 ? fcOk.find((f) => f.escContA <= 25) : undefined) ??
    fcOk.find((f) => f.team) ??
    fcOk[0] ??
    FCS[0];

  // Companion: recorded ("none" allowed) → name → Pi 5 if sensors are wired to a Pi (gpio / mux / csi).
  let companion: string | null;
  if (typeof parts.companion === "string") companion = findCompanion(parts.companion)?.id ?? null;
  else
    companion =
      byText(COMPANIONS, text)?.id ??
      (spec?.sensors.some((s) => /^(gpio|mux|csi):/.test(s.bus ?? "")) ? "rpi5" : null);

  // Sensors: count by type; accessories (no yaml type) from parts.extras.
  const sensors: Record<string, number> = {};
  for (const s of spec?.sensors ?? []) {
    const p = matchSensorType(s.type);
    if (p) sensors[p.id] = (sensors[p.id] ?? 0) + 1;
  }
  if (parts.extras && typeof parts.extras === "object")
    for (const [id, n] of Object.entries(parts.extras as Record<string, unknown>))
      if (findSensor(id) && typeof n === "number" && n > 0) sensors[id] = Math.round(n);

  const build: Build = {
    frame: frame.id,
    motor: motor.id,
    prop: prop.id,
    battery: battery.id,
    fc: fc.id,
    companion,
    sensors,
    miscG: DEFAULT_MISC_G,
  };
  if (typeof parts.misc_g === "number" && parts.misc_g >= 0) build.miscG = parts.misc_g;
  else if (spec && spec.mass > 0) {
    // Calibrate: whatever the listed parts don't explain is wiring & misc.
    const rest = spec.mass - buildMassG({ ...build, miscG: 0 });
    if (rest >= 0 && rest <= 300) build.miscG = r1(rest);
  }
  return build;
}
