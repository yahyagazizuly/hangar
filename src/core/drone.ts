import { load as loadYaml } from "js-yaml";

/** Body frame used in drone.yaml: millimetres, x → right, y → forward, z → up. */
export type Vec3 = [number, number, number];

export interface Motor {
  id: number;
  pos: Vec3;
  spin: "cw" | "ccw";
}

export type SensorKind = "ultrasonic" | "tof" | "flow" | "camera" | "other";

export interface Sensor {
  id: string;
  type: string;
  kind: SensorKind;
  pos: Vec3;
  dir: Vec3;
  fov: number; // degrees, full cone angle
  range: number; // metres
  bus?: string;
}

export interface DroneSpec {
  name: string;
  /** Centre of gravity relative to the frame centre, mm (x right, y forward); unknown = [0, 0]. */
  cog?: [number, number];
  wheelbase: number; // mm
  body: Vec3; // mm (width, length, height)
  mass: number; // g
  propIn: number;
  battery: { cells: number; capacity: number };
  motors: Motor[];
  sensors: Sensor[];
  model?: string;
}

/** A door or window in a wall (only for walls: thin boxes). */
export interface Opening {
  kind: "door" | "window";
  at: number; // centre along the wall's long side, m from the wall centre (+ = east / north)
  width: number; // m
  sill: number; // bottom above the ground, m (doors: 0)
  height: number; // m
  open: boolean; // closed door = wooden leaf, closed window = glass
  wind: number; // m/s of draught through an open opening (+ blows toward +normal, − the other way)
}

export interface Obstacle {
  pos: [number, number]; // centre, x right / y forward, metres
  size: Vec3; // box: [width (x), length (y), height]; cylinder: [diameter, diameter, height]
  shape: "box" | "cylinder";
  type?: string; // wall, building, container, crate, bench, barrier, fence, pole, tree, pillar, … (guessed if missing)
  mat?: string; // concrete, brick, wood, metal, glass, foliage, plastic
  openings?: Opening[];
}

/** Floor patch with its own surface texture (optical flow needs texture to measure motion). */
export interface FloorZone {
  pos: [number, number];
  size: [number, number];
  texture: number; // 0 = mirror-smooth / uniform, 1 = strongly textured
  name?: string;
}

export interface MissionSpec {
  altitude: number;
  target: [number, number]; // metres, x right / y forward from take-off point
  safety: number;
  speed: number;
  holdTimeout: number;
  brakeTime: number;
  area: number;
  obstacles: Obstacle[];
  floor: FloorZone[];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const num = (v: unknown, d: number) => (typeof v === "number" && isFinite(v) ? v : d);
const vec = (v: unknown, d: Vec3): Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number") ? (v as Vec3) : d;

export function sensorKind(type: string): SensorKind {
  const t = type.toLowerCase();
  if (/hc-?sr04|ultra|sonar/.test(t)) return "ultrasonic";
  if (/vl53|tof|lidar(?!.*flow)/.test(t)) return "tof";
  if (/mtf|flow|px4flow/.test(t)) return "flow";
  if (/cam/.test(t)) return "camera";
  return "other";
}

export function parseDrone(src: string): Parsed<DroneSpec> {
  try {
    const d = (loadYaml(src) ?? {}) as Record<string, any>;
    const frame = d.frame ?? {};
    const wheelbase = num(frame.wheelbase_mm, 250);
    const half = wheelbase / 2 / Math.SQRT2;
    const motors: Motor[] = Array.isArray(d.motors)
      ? d.motors.map((m: any, i: number) => ({
          id: num(m?.id, i + 1),
          pos: vec(m?.pos_mm, [0, 0, 0]),
          spin: m?.spin === "cw" ? "cw" : "ccw",
        }))
      : [
          { id: 1, pos: [half, half, 0], spin: "ccw" },
          { id: 2, pos: [-half, -half, 0], spin: "ccw" },
          { id: 3, pos: [-half, half, 0], spin: "cw" },
          { id: 4, pos: [half, -half, 0], spin: "cw" },
        ];
    const sensors: Sensor[] = Array.isArray(d.sensors)
      ? d.sensors.map((s: any, i: number) => {
          const type = String(s?.type ?? "sensor");
          return {
            id: String(s?.id ?? `sensor_${i + 1}`),
            type,
            kind: sensorKind(type),
            pos: vec(s?.pos_mm, [0, 0, 0]),
            dir: vec(s?.dir, [0, 1, 0]),
            fov: num(s?.fov_deg, 20),
            range: num(s?.range_m, 2),
            bus: s?.bus ? String(s.bus) : undefined,
          };
        })
      : [];
    return {
      ok: true,
      value: {
        name: String(d.name ?? "Untitled drone"),
        wheelbase,
        body: vec(frame.body_mm, [64, 96, 30]),
        mass: num(d.mass_g, 0),
        propIn: num(d.propeller_in, 5),
        battery: { cells: num(d.battery?.cells, 4), capacity: num(d.battery?.capacity_mah, 0) },
        motors,
        sensors,
        model: typeof d.model === "string" && d.model ? d.model : undefined,
        cog:
          Array.isArray(d.cog_offset_mm) && d.cog_offset_mm.length >= 2
            ? [num(d.cog_offset_mm[0], 0), num(d.cog_offset_mm[1], 0)]
            : undefined,
      },
    };
  } catch (e: any) {
    return { ok: false, error: String(e?.reason ?? e?.message ?? e) + (e?.mark ? ` (line ${e.mark.line + 1})` : "") };
  }
}

export function parseMission(src: string): Parsed<MissionSpec> {
  try {
    const d = (loadYaml(src) ?? {}) as Record<string, any>;
    const t = Array.isArray(d.target_m) ? d.target_m : [3, 3];
    return {
      ok: true,
      value: {
        altitude: num(d.altitude_m, 1.5),
        target: [num(t[0], 3), num(t[1], 3)],
        safety: num(d.safety_limit_m, 0.5),
        speed: num(d.cruise_speed_ms, 1),
        holdTimeout: num(d.hold_timeout_s, 8),
        brakeTime: Math.max(0.1, num(d.brake_time_s, 2.0)),
        area: num(d.area_m, 10),
        obstacles: Array.isArray(d.obstacles)
          ? d.obstacles.map((o: any) => ({
              pos: [num(o?.pos_m?.[0], 0), num(o?.pos_m?.[1], 0)] as [number, number],
              size: vec(o?.size_m, [0.5, 0.5, 1.5]),
              shape: /^cyl/i.test(String(o?.shape ?? "")) ? ("cylinder" as const) : ("box" as const),
              type: typeof o?.type === "string" ? o.type.toLowerCase() : undefined,
              mat: typeof o?.mat === "string" ? o.mat.toLowerCase() : undefined,
              openings: Array.isArray(o?.openings) ? o.openings.map(parseOpening) : undefined,
            }))
          : [],
        floor: Array.isArray(d.floor)
          ? d.floor.map((z: any) => ({
              pos: [num(z?.pos_m?.[0], 0), num(z?.pos_m?.[1], 0)] as [number, number],
              size: [Math.abs(num(z?.size_m?.[0], 2)), Math.abs(num(z?.size_m?.[1], 2))] as [number, number],
              texture: Math.max(0, Math.min(1, num(z?.texture, 0.5))),
              name: typeof z?.name === "string" ? z.name : undefined,
            }))
          : [],
      },
    };
  } catch (e: any) {
    return { ok: false, error: String(e?.reason ?? e?.message ?? e) };
  }
}

function parseOpening(o: any): Opening {
  const kind = /^win/i.test(String(o?.kind ?? "")) ? "window" : "door";
  return {
    kind,
    at: num(o?.at_m, 0),
    width: Math.max(0.2, num(o?.width_m, kind === "door" ? 0.9 : 1.2)),
    sill: Math.max(0, num(o?.sill_m, kind === "door" ? 0 : 0.9)),
    height: Math.max(0.2, num(o?.height_m, kind === "door" ? 2.1 : 1.2)),
    open: o?.open === true,
    wind: num(o?.wind_ms, 0),
  };
}

/** Rewrite only the `target_m:` line so comments and formatting survive. */
export function setMissionTarget(src: string, x: number, y: number) {
  const line = `target_m: [${x.toFixed(2)}, ${y.toFixed(2)}]`;
  const re = /^target_m:[^#\n]*(#.*)?$/m;
  return re.test(src)
    ? src.replace(re, (_m, comment?: string) => (comment ? `${line}   ${comment}` : line))
    : `${src.trimEnd()}\n${line}\n`;
}

/**
 * Target typed by the user → [x right, y forward] metres, or null if it can't be read.
 * Accepts "3.3, 4.1" / "3.3 4.1" or directions in English or Russian with numbers before or after:
 * "forward 2 left 3", "2 вперёд 3 влево", "вправо 1.5 назад 2".
 */
export function parseTargetText(text: string): [number, number] | null {
  const t = text.toLowerCase().replace(/ё/g, "е").replace(/(\d),(\d)/g, "$1.$2").trim();
  if (!t) return null;
  const plain = t.match(/^\(?\s*(-?\d+(?:\.\d+)?)\s*[;,\s]\s*(-?\d+(?:\.\d+)?)\s*\)?$/);
  if (plain) return [parseFloat(plain[1]), parseFloat(plain[2])];
  const dirs: [RegExp, number, number][] = [
    [/^(forward|fwd|ahead|front|f|вперед|прямо|вперёд)$/, 0, 1],
    [/^(back|backward|backwards|b|назад)$/, 0, -1],
    [/^(left|l|влево|налево|лево)$/, -1, 0],
    [/^(right|r|вправо|направо|право)$/, 1, 0],
  ];
  const words = t.split(/[\s,;]+/).filter((w) => w && !/^(m|м|метр|метра|метров|meters?|and|и|на)$/.test(w));
  let x = 0;
  let y = 0;
  let found = false;
  let num: number | null = null;
  let dir: [number, number] | null = null;
  const flush = () => {
    if (num !== null && dir) {
      x += dir[0] * num;
      y += dir[1] * num;
      found = true;
      num = null;
      dir = null;
    }
  };
  for (const w0 of words) {
    const w = w0.replace(/(m|м)$/, "");
    if (/^-?\d+(\.\d+)?$/.test(w)) {
      if (num !== null) return null;
      num = parseFloat(w);
    } else {
      const d = dirs.find(([re]) => re.test(w0));
      if (!d) return null;
      if (dir) return null;
      dir = [d[1], d[2]];
    }
    flush();
  }
  if (num !== null || dir) return null;
  return found ? [x, y] : null;
}
