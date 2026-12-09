/**
 * Depth-dependent obstacle memory (2D, flight-altitude band, 10 cm cells like the nav grid).
 *
 * A depth point adds evidence that depends on how far away it was seen: a close sighting is precise
 * and is trusted (and remembered for ~45 s), a far one is noisy and fades in a few seconds unless it
 * is seen again. Rays that pass through a cell erase evidence (moved / phantom obstacles disappear).
 * Cells above OCC_ON become obstacles for the planner, and stop being obstacles below OCC_OFF.
 */
import { key, unkey, GRID_RES } from "../flight/nav";
import type { V3 } from "../world";

export const OCC_ON = 0.5;
export const OCC_OFF = 0.3;
const BAND = 0.4; // m above / below the flight altitude
const MIN_U = 0.25; // ignore points this close to the ground

export interface MemCell {
  c: number; // confidence 0..1
  seenD: number; // closest distance it was seen from, m
  last: number;
  occ: boolean;
  sem: boolean; // put there by the window detector
}

const cellOf = (n: number, e: number) => key(Math.round(n / GRID_RES), Math.round(e / GRID_RES));

export class DepthMemory {
  cells = new Map<number, MemCell>();
  occupied = new Set<number>();
  version = 0;
  added = 0;
  forgotten = 0;

  clear() {
    this.cells.clear();
    this.occupied.clear();
    this.version++;
  }

  private setOcc(k: number, m: MemCell) {
    const was = m.occ;
    if (!m.occ && m.c >= OCC_ON) m.occ = true;
    else if (m.occ && m.c < OCC_OFF) m.occ = false;
    if (m.occ !== was) {
      if (m.occ) {
        this.occupied.add(k);
        this.added++;
      } else {
        this.occupied.delete(k);
        this.forgotten++;
      }
      this.version++;
    }
  }

  /** Points seen by the depth model (estimated world frame), from camera origin `o`, with the
   *  distance along the ray `d` for each and the frame quality q (0..1). */
  integrate(pts: V3[], ds: number[], o: V3, alt: number, t: number, q: number) {
    const lo = Math.max(MIN_U, alt - BAND);
    const hi = alt + BAND;
    const touched = new Set<number>();
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const d = ds[i];
      if (d > 7) continue;
      // Free space along the horizontal ray before the hit (only rays near the flight altitude).
      if (Math.abs(p[2] - o[2]) < 0.6) {
        const len = Math.hypot(p[0] - o[0], p[1] - o[1]);
        const steps = Math.floor((len - 0.25) / GRID_RES);
        for (let s = 2; s < steps; s++) {
          const f = (s * GRID_RES) / len;
          const k = cellOf(o[0] + (p[0] - o[0]) * f, o[1] + (p[1] - o[1]) * f);
          const m = this.cells.get(k);
          if (!m || m.sem || touched.has(k)) continue;
          m.c *= 1 - 0.22 * Math.exp(-(s * GRID_RES) / 3) * q;
          this.setOcc(k, m);
        }
      }
      if (p[2] < lo || p[2] > hi) continue;
      const k = cellOf(p[0], p[1]);
      touched.add(k);
      const w = 0.38 * Math.exp(-d / 2.5) * q;
      let m = this.cells.get(k);
      if (!m) this.cells.set(k, (m = { c: 0, seenD: d, last: t, occ: false, sem: false }));
      m.c = 1 - (1 - m.c) * (1 - w);
      m.seenD = Math.min(m.seenD, d);
      m.last = t;
      this.setOcc(k, m);
    }
  }

  /** A detected window: a segment of cells that must never be flown through. */
  markSegment(a: [number, number], b: [number, number], seenD: number, t: number) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / (GRID_RES / 2)));
    for (let i = 0; i <= n; i++) {
      const k = cellOf(a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n);
      let m = this.cells.get(k);
      if (!m) this.cells.set(k, (m = { c: 0, seenD, last: t, occ: false, sem: true }));
      m.c = Math.max(m.c, 0.97);
      m.sem = true;
      m.seenD = Math.min(m.seenD, seenD);
      m.last = t;
      this.setOcc(k, m);
    }
  }

  /** A detected open door: clear phantom cells in its gap. */
  clearSegment(a: [number, number], b: [number, number]) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / (GRID_RES / 2)));
    for (let i = 1; i < n; i++) {
      const k = cellOf(a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n);
      const m = this.cells.get(k);
      if (!m || m.sem) continue;
      m.c *= 0.5;
      this.setOcc(k, m);
    }
  }

  /** Forget with a half-life that depends on how close the cell was seen from. */
  decay(dt: number) {
    for (const [k, m] of this.cells) {
      const half = m.sem ? 600 : 3 + 45 * Math.exp(-m.seenD / 1.5);
      m.c *= Math.pow(0.5, dt / half);
      this.setOcc(k, m);
      if (m.c < 0.04 && !m.occ) this.cells.delete(k);
    }
  }

  /** (north, east, confidence, occupied) of every remembered cell, for drawing. */
  draw(): [number, number, number, boolean][] {
    const out: [number, number, number, boolean][] = [];
    for (const [k, m] of this.cells) {
      const [i, j] = unkey(k);
      out.push([i * GRID_RES, j * GRID_RES, m.c, m.occ]);
    }
    return out;
  }
}
