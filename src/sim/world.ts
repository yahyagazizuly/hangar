/**
 * The simulated world: ground plane + obstacles from mission.yaml, with exact ray casting.
 * Frame: north / east / up in metres (mission y = north, mission x = east, from the take-off point).
 *
 * Every obstacle becomes one or more solids with a material and a class. A wall with doors and
 * windows is cut into pieces around its openings: an open door / window is a real gap (rays and the
 * drone pass through it), a closed door is a wooden leaf, a closed window is a pane of glass —
 * which sonar reflects, but the VL53L0X (940 nm) and a monocular depth model mostly see through.
 */
import type { MissionSpec, Obstacle } from "../core/drone";

export type V3 = [number, number, number]; // north, east, up

export type Mat = "concrete" | "brick" | "wood" | "glass" | "metal" | "foliage" | "plastic";
export type ObjClass = "wall" | "door" | "window" | "building" | "container" | "box" | "barrier" | "fence" | "pole" | "tree" | "pillar";

/** Surface properties. us = 40 kHz acoustic reflectivity, usSpec = how mirror-like it is for sound
 *  (1 = echo only near normal incidence), ir = 940 nm reflectance, irTrans = 940 nm transmission. */
export const MATS: Record<Mat, { us: number; usSpec: number; ir: number; irTrans: number; tex: number }> = {
  concrete: { us: 0.92, usSpec: 0.55, ir: 0.35, irTrans: 0, tex: 0.7 },
  brick: { us: 0.88, usSpec: 0.4, ir: 0.3, irTrans: 0, tex: 0.85 },
  wood: { us: 0.82, usSpec: 0.5, ir: 0.5, irTrans: 0, tex: 0.75 },
  glass: { us: 0.98, usSpec: 1.0, ir: 0.06, irTrans: 0.88, tex: 0.05 },
  metal: { us: 0.97, usSpec: 0.85, ir: 0.55, irTrans: 0, tex: 0.4 },
  foliage: { us: 0.22, usSpec: 0.05, ir: 0.5, irTrans: 0, tex: 0.95 },
  plastic: { us: 0.85, usSpec: 0.7, ir: 0.6, irTrans: 0, tex: 0.5 },
};
export const GROUND_MAT = { us: 0.7, usSpec: 0.5, ir: 0.25, irTrans: 0, tex: 0.6 };

export interface Solid {
  shape: "box" | "cylinder";
  n: number; // centre
  e: number;
  hn: number; // half size along north / east (cylinder: radius in both)
  he: number;
  z0: number; // bottom
  h: number; // top
  mat: Mat;
  cls: ObjClass;
  group: number; // index of the mission.yaml obstacle it belongs to
  opening?: number; // index into World.openings for door leaves / glass panes
}

/** A door or window in the world (for detection, draughts and drawing). */
export interface OpeningGeom {
  kind: "door" | "window";
  open: boolean;
  group: number;
  c: V3; // centre
  axis: [number, number]; // unit (north, east) along the wall
  normal: [number, number]; // unit (north, east) across the wall
  width: number;
  z0: number;
  z1: number;
  wind: number; // m/s, sign = direction along `normal`
}

export interface World {
  solids: Solid[];
  openings: OpeningGeom[];
}

const TYPE_ALIAS: Record<string, ObjClass> = {
  wall: "wall", building: "building", house: "building", shed: "building", kiosk: "building",
  container: "container", crate: "box", box: "box", bench: "barrier", barrier: "barrier", fence: "fence",
  pole: "pole", mast: "pole", lamp: "pole", tree: "tree", pillar: "pillar", column: "pillar", door: "door", window: "window",
};
const CLASS_MAT: Record<ObjClass, Mat> = {
  wall: "concrete", door: "wood", window: "glass", building: "brick", container: "metal", box: "wood",
  barrier: "plastic", fence: "metal", pole: "metal", tree: "foliage", pillar: "concrete",
};

/** Class of an obstacle: its `type:` or a guess from its shape. */
export function classify(o: Obstacle): ObjClass {
  if (o.type && TYPE_ALIAS[o.type]) return TYPE_ALIAS[o.type];
  const [w, l, h] = o.size;
  if (o.shape === "cylinder") return w < 0.35 ? "pole" : w >= 0.45 && h >= 3.5 ? "tree" : "pillar";
  const thin = Math.min(w, l);
  if (thin < 0.45 && h >= 1.5) return Math.max(w, l) > 6 ? "fence" : "wall";
  if (h < 1.2) return "barrier";
  if (w * l > 8) return "building";
  if (Math.max(w, l) > 4) return "container";
  return "box";
}

const isMat = (m: string | undefined): m is Mat => !!m && m in MATS;

/** Solids + openings for the mission. */
export function buildWorld(obstacles: Obstacle[]): World {
  const out: Solid[] = [];
  const openings: OpeningGeom[] = [];
  obstacles.forEach((o, gi) => {
    const cls = classify(o);
    const mat: Mat = isMat(o.mat) ? o.mat : CLASS_MAT[cls];
    if (o.shape === "cylinder") {
      const r = o.size[0] / 2;
      out.push({ shape: "cylinder", n: o.pos[1], e: o.pos[0], hn: r, he: r, z0: 0, h: o.size[2], mat, cls, group: gi });
      return;
    }
    const base: Solid = { shape: "box", n: o.pos[1], e: o.pos[0], hn: o.size[1] / 2, he: o.size[0] / 2, z0: 0, h: o.size[2], mat, cls, group: gi };
    if (!o.openings?.length || Math.min(base.hn, base.he) * 2 > 0.6) {
      out.push(base);
      return;
    }
    // Wall with openings: the long side is the wall axis.
    const alongN = base.hn >= base.he;
    const half = alongN ? base.hn : base.he;
    const thick = alongN ? base.he : base.hn; // half thickness
    const axis: [number, number] = alongN ? [1, 0] : [0, 1];
    const normal: [number, number] = alongN ? [0, 1] : [1, 0];
    const piece = (a0: number, a1: number, z0: number, z1: number, extra?: { mat: Mat; cls: ObjClass; opening: number; thick: number }) => {
      if (a1 - a0 < 1e-3 || z1 - z0 < 1e-3) return;
      const c = (a0 + a1) / 2;
      const hl = (a1 - a0) / 2;
      const th = extra?.thick ?? thick;
      out.push({
        ...base,
        n: alongN ? base.n + c : base.n,
        e: alongN ? base.e : base.e + c,
        hn: alongN ? hl : th,
        he: alongN ? th : hl,
        z0,
        h: z1,
        ...(extra ? { mat: extra.mat, cls: extra.cls, opening: extra.opening } : {}),
      });
    };
    const ops = o.openings
      .map((op) => ({ ...op, a0: Math.max(-half, op.at - op.width / 2), a1: Math.min(half, op.at + op.width / 2) }))
      .filter((op) => op.a1 - op.a0 > 0.05)
      .sort((a, b) => a.a0 - b.a0);
    let cursor = -half;
    for (const op of ops) {
      const a0 = Math.max(cursor, op.a0);
      const a1 = op.a1;
      if (a1 <= a0) continue;
      piece(cursor, a0, 0, base.h);
      const z0 = Math.min(op.sill, base.h);
      const z1 = Math.min(op.sill + op.height, base.h);
      piece(a0, a1, 0, z0);
      piece(a0, a1, z1, base.h);
      const oi = openings.length;
      const c = (a0 + a1) / 2;
      openings.push({
        kind: op.kind,
        open: op.open,
        group: gi,
        c: [alongN ? base.n + c : base.n, alongN ? base.e : base.e + c, (z0 + z1) / 2],
        axis,
        normal,
        width: a1 - a0,
        z0,
        z1,
        wind: op.open ? op.wind : 0,
      });
      if (!op.open) {
        if (op.kind === "door") piece(a0, a1, z0, z1, { mat: "wood", cls: "door", opening: oi, thick: Math.min(thick, 0.025) });
        else piece(a0, a1, z0, z1, { mat: "glass", cls: "window", opening: oi, thick: 0.006 });
      }
      cursor = a1;
    }
    piece(cursor, half, 0, base.h);
  });
  return { solids: out, openings };
}

/** Back-compat: only the solids. */
export function solids(obstacles: Obstacle[]): Solid[] {
  return buildWorld(obstacles).solids;
}

export function missionWorld(m: MissionSpec | null): World {
  return m ? buildWorld(m.obstacles) : { solids: [], openings: [] };
}

export interface Hit {
  t: number; // distance, Infinity = nothing
  s: Solid | null; // null = ground (when t is finite)
  nrm: V3; // surface normal (unit, facing the ray origin's side)
}

const NO_HIT: Hit = { t: Infinity, s: null, nrm: [0, 0, 1] };

/** Distance along the unit ray to the first hit within `max`, or Infinity (ground included). */
export function raycast(world: Solid[], o: V3, d: V3, max = Infinity): number {
  return raycastHit(world, o, d, max).t;
}

/** First surface hit along the unit ray (ground included), with its solid and normal.
 *  `skip` ignores one solid (used to continue a ray through a glass pane). */
export function raycastHit(world: Solid[], o: V3, d: V3, max = Infinity, skip: Solid | null = null): Hit {
  let best = Infinity;
  let bs: Solid | null = null;
  let bn: V3 = [0, 0, 1];
  if (d[2] < -1e-9) {
    const t = -o[2] / d[2];
    if (t >= 0) best = t;
  }
  const nrm: V3 = [0, 0, 0];
  for (const s of world) {
    if (s === skip) continue;
    const t = s.shape === "box" ? rayBox(s, o, d, nrm) : rayCylinder(s, o, d, nrm);
    if (t < best) {
      best = t;
      bs = s;
      bn = [nrm[0], nrm[1], nrm[2]];
    }
  }
  if (best > max) return NO_HIT;
  return { t: best, s: bs, nrm: bn };
}

function rayBox(s: Solid, o: V3, d: V3, nrm: V3): number {
  const lo = [s.n - s.hn, s.e - s.he, s.z0];
  const hi = [s.n + s.hn, s.e + s.he, s.h];
  let t0 = 0;
  let t1 = Infinity;
  let axis = -1;
  let sign = 0;
  for (let k = 0; k < 3; k++) {
    if (Math.abs(d[k]) < 1e-12) {
      if (o[k] < lo[k] || o[k] > hi[k]) return Infinity;
    } else {
      let a = (lo[k] - o[k]) / d[k];
      let b = (hi[k] - o[k]) / d[k];
      let sg = -1;
      if (a > b) {
        [a, b] = [b, a];
        sg = 1;
      }
      if (a > t0) {
        t0 = a;
        axis = k;
        sign = sg;
      }
      if (b < t1) t1 = b;
      if (t0 > t1) return Infinity;
    }
  }
  nrm[0] = nrm[1] = nrm[2] = 0;
  if (axis >= 0) nrm[axis] = sign;
  else nrm[2] = 1; // origin inside the box
  return t0;
}

function rayCylinder(s: Solid, o: V3, d: V3, nrm: V3): number {
  const r = s.hn;
  const fn = o[0] - s.n;
  const fe = o[1] - s.e;
  const a = d[0] * d[0] + d[1] * d[1];
  let best = Infinity;
  if (a > 1e-12) {
    const b = fn * d[0] + fe * d[1];
    const c = fn * fn + fe * fe - r * r;
    const disc = b * b - a * c;
    if (disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / a;
      if (t >= 0) {
        const u = o[2] + d[2] * t;
        if (u >= s.z0 && u <= s.h) {
          best = t;
          nrm[0] = (fn + d[0] * t) / r;
          nrm[1] = (fe + d[1] * t) / r;
          nrm[2] = 0;
        }
      } else if (c <= 0 && o[2] >= s.z0 && o[2] <= s.h) {
        nrm[0] = nrm[1] = 0;
        nrm[2] = 1;
        return 0;
      }
    }
  }
  // Top cap.
  if (Math.abs(d[2]) > 1e-12) {
    const t = (s.h - o[2]) / d[2];
    if (t >= 0 && t < best) {
      const pn = fn + d[0] * t;
      const pe = fe + d[1] * t;
      if (pn * pn + pe * pe <= r * r) {
        best = t;
        nrm[0] = nrm[1] = 0;
        nrm[2] = 1;
      }
    }
  }
  return best;
}

/** Horizontal distance from (n, e) to the nearest obstacle that spans height `u`. */
export function clearanceAt(world: Solid[], n: number, e: number, u: number) {
  return nearestSurface(world, n, e, u).d;
}

/** Nearest obstacle at height `u`: distance and the unit (north, east) direction toward it. */
export function nearestSurface(world: Solid[], n: number, e: number, u: number): { d: number; dir: [number, number] } {
  let best = Infinity;
  let dir: [number, number] = [0, 0];
  for (const s of world) {
    if (s.h < u || s.z0 > u) continue;
    let d: number;
    let dn: number;
    let de: number;
    if (s.shape === "cylinder") {
      dn = s.n - n;
      de = s.e - e;
      const c = Math.hypot(dn, de);
      d = Math.max(0, c - s.hn);
    } else {
      const qn = Math.max(s.n - s.hn, Math.min(n, s.n + s.hn));
      const qe = Math.max(s.e - s.he, Math.min(e, s.e + s.he));
      dn = qn - n;
      de = qe - e;
      d = Math.hypot(dn, de);
    }
    if (d < best) {
      best = d;
      const l = Math.hypot(dn, de);
      dir = l > 1e-9 ? [dn / l, de / l] : [0, 0];
    }
  }
  return { d: best, dir };
}

/** Body vector (right, forward, up) → world (north, east, up), for yaw (clockwise from north),
 *  pitch (nose down > 0) and roll (right side down > 0). */
export function bodyToWorld(b: V3, yaw: number, pitch: number, roll: number): V3 {
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const r1 = b[0] * cr + b[2] * sr;
  const u1 = -b[0] * sr + b[2] * cr;
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const f2 = b[1] * cp + u1 * sp;
  const u2 = -b[1] * sp + u1 * cp;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  return [f2 * cy - r1 * sy, f2 * sy + r1 * cy, u2];
}

/** World (north, east, up) → body (right, forward, up): the inverse of bodyToWorld. */
export function worldToBody(w: V3, yaw: number, pitch: number, roll: number): V3 {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const f2 = w[0] * cy + w[1] * sy;
  const r1 = -w[0] * sy + w[1] * cy;
  const u2 = w[2];
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const by = f2 * cp - u2 * sp;
  const u1 = f2 * sp + u2 * cp;
  const cr = Math.cos(roll), sr = Math.sin(roll);
  return [r1 * cr - u1 * sr, by, r1 * sr + u1 * cr];
}
