/**
 * Environment of the preview simulator: wind (height profile, gusts, draughts from open windows
 * and doors), light (sun, shadows of the obstacles, passing clouds, dusk, indoor flicker) and the
 * texture of the floor that the optical-flow sensor looks at.
 */
import type { FloorZone } from "../../core/drone";
import type { LightPreset, RealismParams } from "../realism";
import { clamp, OU, Rng, smooth, valueNoise } from "../rng";
import { raycast, type OpeningGeom, type Solid, type V3 } from "../world";

const Z0 = 0.05; // ground roughness length, m
const ZREF = 3; // wind speed is given at this height

export interface LightSpec {
  sun: number; // direct sun on a surface facing it, lux
  sky: number; // diffuse, lux
  elev: number; // sun elevation, deg
  az: number; // sun azimuth, deg clockwise from north
  flicker: number; // 0..1 mains flicker (rolling-shutter banding)
}
export const LIGHTS: Record<LightPreset, LightSpec> = {
  day: { sun: 85000, sky: 14000, elev: 52, az: 205, flicker: 0 },
  overcast: { sun: 0, sky: 11000, elev: 40, az: 205, flicker: 0 },
  dusk: { sun: 2200, sky: 350, elev: 6, az: 262, flicker: 0 },
  indoor: { sun: 0, sky: 320, elev: 60, az: 0, flicker: 0.5 },
};
export const DAY_LUX = 85000 * Math.sin((52 * Math.PI) / 180) + 14000;

export interface LightSample {
  lux: number;
  shadow: boolean; // the sun is blocked here
  cloud: number; // 0 = clear sun, 1 = fully covered
  flicker: number;
}

export interface WindSample {
  w: V3; // m/s north, east, up
  jet: number; // part of |w| that comes from open windows / doors
}

export class Environment {
  private gust: OU[];
  private jets: { op: OpeningGeom; puls: OU; tn: OU; tu: OU }[] = [];
  readonly sunDir: V3;
  readonly lightSpec: LightSpec;

  constructor(
    private world: Solid[],
    openings: OpeningGeom[],
    private floor: FloorZone[],
    private p: RealismParams,
    seed: number,
    private windOn: boolean,
    private lightOn: boolean,
  ) {
    const rng = new Rng(seed * 7919 + 11);
    const gs = 0.1 + 0.45 * p.gust * p.windMs;
    this.gust = [new OU(rng, gs, 2.6), new OU(rng, gs, 2.6), new OU(rng, gs * 0.35, 1.1)];
    for (const op of openings) {
      if (!op.open || !op.wind) continue;
      this.jets.push({ op, puls: new OU(rng, 0.35, 1.3), tn: new OU(rng, 0.22, 0.4), tu: new OU(rng, 0.15, 0.4) });
    }
    this.lightSpec = LIGHTS[lightOn ? p.light : "day"];
    const el = (this.lightSpec.elev * Math.PI) / 180;
    const az = (this.lightSpec.az * Math.PI) / 180;
    this.sunDir = [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)];
  }

  /** Advance the time-correlated parts (call once per physics step). */
  step(dt: number) {
    if (!this.windOn) return;
    for (const g of this.gust) g.step(dt);
    for (const j of this.jets) {
      j.puls.step(dt);
      j.tn.step(dt);
      j.tu.step(dt);
    }
  }

  /** Wind at a point. */
  wind(n: number, e: number, u: number): WindSample {
    if (!this.windOn) return { w: [0, 0, 0], jet: 0 };
    const z = Math.max(0.12, u);
    const prof = Math.log(z / Z0) / Math.log(ZREF / Z0);
    const from = (this.p.windDirDeg * Math.PI) / 180;
    const sp = this.p.windMs * prof;
    const gf = clamp(prof, 0.3, 1.3);
    let wn = -Math.cos(from) * sp + this.gust[0].x * gf;
    let we = -Math.sin(from) * sp + this.gust[1].x * gf;
    let wu = this.gust[2].x * clamp(u / 1.5, 0, 1);
    let jet = 0;
    for (const j of this.jets) {
      const op = j.op;
      const s = Math.sign(op.wind);
      const dn = n - op.c[0], de = e - op.c[1], dz = u - op.c[2];
      const x = (dn * op.normal[0] + de * op.normal[1]) * s; // downstream distance
      if (x < -0.1) continue;
      const y = dn * op.axis[0] + de * op.axis[1];
      const xd = Math.max(0, x);
      const h = op.z1 - op.z0;
      const D = Math.sqrt(op.width * h);
      const by = op.width / 2 + 0.11 * xd;
      const bz = h / 2 + 0.11 * xd;
      const r = Math.hypot(y / by, dz / bz);
      if (r > 3) continue;
      const core = Math.abs(op.wind) * Math.min(1, (2.2 * D) / Math.max(1e-3, xd)) * Math.max(0.15, 1 + j.puls.x);
      const v = core * Math.exp(-0.8 * Math.pow(r, 2.4)) * (x < 0 ? smooth(-0.1, 0, x) : 1);
      wn += op.normal[0] * s * v + op.axis[0] * j.tn.x * v;
      we += op.normal[1] * s * v + op.axis[1] * j.tn.x * v;
      wu += j.tu.x * v;
      jet += v;
    }
    return { w: [wn, we, wu], jet };
  }

  /** Light at a point and time. */
  light(n: number, e: number, u: number, t: number): LightSample {
    const L = this.lightSpec;
    if (!this.lightOn) return { lux: DAY_LUX, shadow: false, cloud: 0, flicker: 0 };
    let cloud = 0;
    let sun = L.sun * Math.sin((L.elev * Math.PI) / 180);
    let shadow = false;
    if (sun > 0) {
      // Clouds drift over the scene: a moving noise field.
      const c = valueNoise(n / 14 + t * 0.045, e / 14 + t * 0.03, 3);
      cloud = this.p.clouds * smooth(0.35, 0.7, c);
      sun *= 1 - 0.88 * cloud;
      shadow = raycast(this.world, [n, e, Math.max(0.05, u)], this.sunDir, 60) < 60;
      if (shadow) sun = 0;
    }
    const flicker = L.flicker;
    return { lux: L.sky * (1 - 0.35 * cloud) + sun, shadow, cloud, flicker };
  }

  /** Texture of the floor at (n, e), 0..1. */
  floorTexture(n: number, e: number): number {
    for (let i = this.floor.length - 1; i >= 0; i--) {
      const z = this.floor[i];
      if (Math.abs(e - z.pos[0]) <= z.size[0] / 2 && Math.abs(n - z.pos[1]) <= z.size[1] / 2) return z.texture;
    }
    const v = valueNoise(n / 2.5, e / 2.5, 9);
    return clamp(this.p.floorTexture * (0.7 + 0.6 * v), 0, 1);
  }
}
