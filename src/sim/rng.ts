/** Seeded random numbers, so a flight with the same settings is the same flight. */
export class Rng {
  private s: number;
  private spare: number | null = null;
  constructor(seed: number) {
    this.s = (seed >>> 0) || 0x9e3779b9;
  }
  /** Uniform in (0, 1). */
  u() {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x >>> 0;
    return (this.s + 0.5) / 4294967296;
  }
  /** Standard normal. */
  g() {
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return v;
    }
    const r = Math.sqrt(-2 * Math.log(this.u()));
    const a = 2 * Math.PI * this.u();
    this.spare = r * Math.sin(a);
    return r * Math.cos(a);
  }
  range(a: number, b: number) {
    return a + (b - a) * this.u();
  }
}

/** Ornstein–Uhlenbeck process: time-correlated noise with standard deviation `sigma` and
 *  correlation time `tau` (gusts, drifts, biases). */
export class OU {
  x = 0;
  constructor(private rng: Rng, public sigma: number, public tau: number) {}
  step(dt: number) {
    const a = Math.exp(-dt / this.tau);
    this.x = this.x * a + this.sigma * Math.sqrt(Math.max(0, 1 - a * a)) * this.rng.g();
    return this.x;
  }
}

/** Deterministic hash noise in [0, 1) for integer coordinates (textures, per-object randomness). */
export function hash2(i: number, j: number, k = 0) {
  let h = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263) + Math.imul(k | 0, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth 2D value noise in [0, 1). */
export function valueNoise(x: number, y: number, k = 0) {
  const i = Math.floor(x), j = Math.floor(y);
  const fx = x - i, fy = y - j;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash2(i, j, k), b = hash2(i + 1, j, k), c = hash2(i, j + 1, k), d = hash2(i + 1, j + 1, k);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
