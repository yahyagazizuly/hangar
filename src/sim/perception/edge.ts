/**
 * The Raspberry Pi 5 + Hailo-8L (AI HAT+) on the drone, simulated as a pipeline with timing:
 *
 *   camera frame ─► ISP / resize (A76 core 0) ─► Hailo-8L: depth model → context switch → YOLO
 *   detector ─► post-processing (core 1: NMS, back-projection) ─► mapping (core 1: obstacle memory)
 *   mission loop at 10 Hz + planner (core 2) · sensor I/O, HC-SR04 busy-wait timing (core 3)
 *
 * Every stage takes time (with jitter, slower when the CPU throttles). A frame that would wait too
 * long for the NPU is dropped. Results are applied when they are ready — with the pose estimate
 * from the moment the frame was taken, so a fast-moving drone maps with a lag.
 *
 * The models themselves:
 *  - depth: monocular metric depth — a few % noise, a slowly wandering scale, smeared edges
 *    ("flying pixels"), it sees through glass, worse on bad frames;
 *  - detector: walls, doors (open / closed), windows (open / glass), poles, trees, pillars, boxes …
 *    with confidences that depend on size, distance and frame quality, and occasional mix-ups.
 */
import { CAM_H, CAM_RANGE, CAM_TX, CAM_TY, CAM_W, pixelRay, type DepthCapture } from "../sensors/sensors";
import { clamp, hash2, OU, Rng, smooth } from "../rng";
import { bodyToWorld, raycastHit, worldToBody, type ObjClass, type World, type V3 } from "../world";

export interface Detection {
  cls: ObjClass | "object";
  open?: boolean;
  conf: number;
  box: [number, number, number, number]; // x0, y0, x1, y1 in 0..1 (y down)
  dist: number;
  group: number;
  opening?: number;
}

export interface EdgeStats {
  fps: number;
  latencyMs: number; // capture → map updated
  depthMs: number;
  detMs: number;
  postMs: number;
  mapMs: number;
  drops: number;
  frames: number;
  cpu: [number, number, number, number]; // per-core load 0..1
  npu: number;
  tempC: number;
  freqGHz: number;
  throttled: boolean;
  powerW: number;
}

export interface EdgeJob {
  cap: DepthCapture;
  estOff: V3; // estimated − true position at capture
  q: number; // frame quality 0..1
  tReady: number; // when mapping has used it
  tDet: number; // when detections are out
}

export interface DepthOut {
  t: number; // capture time
  ready: number;
  depth: Float32Array; // model output, m (Infinity = nothing)
  edge: Uint8Array; // 1 = depth discontinuity (smeared "flying pixel"); the mapper skips these
  q: number;
}

const CAP_HZ = 10; // frames handed to the pipeline per second
const MAX_WAIT_S = 0.15;
const BASE_CLASS: Record<string, number> = {
  wall: 0.86, door: 0.82, window: 0.7, building: 0.9, container: 0.86, box: 0.8, barrier: 0.72, fence: 0.7, pole: 0.62, tree: 0.85, pillar: 0.78,
};

type Iv = [number, number];

export class EdgePipeline {
  stats: EdgeStats;
  private cpuFree = [0, 0, 0, 0];
  private npuFree = 0;
  private busy: Iv[][] = [[], [], [], []];
  private npuBusy: Iv[] = [];
  private jobs: EdgeJob[] = [];
  private scale: OU;
  private fpsEma = 0;
  private lastOut = -1;
  private memCells = 0;
  nextCap = 0;
  readonly capPeriod = 1 / CAP_HZ;

  constructor(private rng: Rng, public ideal: boolean, ambientC: number, solarC: number, private world: World) {
    this.scale = new OU(rng, 0.05, 3);
    this.stats = {
      fps: 0, latencyMs: 0, depthMs: 0, detMs: 0, postMs: 0, mapMs: 0, drops: 0, frames: 0,
      cpu: [0, 0, 0, 0], npu: 0, tempC: ambientC + solarC + 18, freqGHz: 2.4, throttled: false, powerW: 0,
    };
    this.amb = ambientC + solarC;
  }
  private amb: number;

  private jit(ms: number) {
    return (ms / 1000) * Math.exp(0.16 * this.rng.g());
  }

  private book(core: number, a: number, b: number) {
    this.busy[core].push([a, b]);
    if (this.busy[core].length > 80) this.busy[core].shift();
  }

  /** Hand a frame to the pipeline; returns false if it was dropped. */
  submit(t: number, cap: DepthCapture, estOff: V3, q: number, points: number): boolean {
    this.stats.frames++;
    if (this.ideal) {
      this.jobs.push({ cap, estOff, q, tReady: t, tDet: t });
      return true;
    }
    const f = 2.4 / this.stats.freqGHz;
    const isp = this.jit(3.0) * f;
    const depth = this.jit(17.5);
    const sw = this.jit(1.2);
    const det = this.jit(9.5);
    const post = this.jit(2.0 + 0.0012 * points) * f;
    const map = this.jit(1.4 + 0.004 * points + 0.0005 * this.memCells) * f;
    const i0 = Math.max(t, this.cpuFree[0]);
    const i1 = i0 + isp;
    const n0 = Math.max(i1, this.npuFree);
    if (n0 - t > MAX_WAIT_S) {
      this.stats.drops++;
      return false;
    }
    this.cpuFree[0] = i1;
    this.book(0, i0, i1);
    const n1 = n0 + depth + sw + det;
    this.npuFree = n1;
    this.npuBusy.push([n0, n1]);
    if (this.npuBusy.length > 80) this.npuBusy.shift();
    const p0 = Math.max(n1, this.cpuFree[1]);
    const p1 = p0 + post;
    const m1 = p1 + map;
    this.cpuFree[1] = m1;
    this.book(1, p0, m1);
    this.jobs.push({ cap, estOff, q, tReady: m1, tDet: p0 + post * 0.4 });
    const s = this.stats;
    s.depthMs = depth * 1000;
    s.detMs = det * 1000;
    s.postMs = post * 1000;
    s.mapMs = map * 1000;
    return true;
  }

  /** The mission loop ran (10 Hz); `planned` = the planner ran this tick. */
  missionTick(t: number, planned: boolean, sonarS: number) {
    if (this.ideal) return;
    const f = 2.4 / this.stats.freqGHz;
    const a = Math.max(t, this.cpuFree[2]);
    const b = a + this.jit(3.2 + (planned ? 9 : 0)) * f;
    this.cpuFree[2] = b;
    this.book(2, a, b);
    // HC-SR04 echoes: edge callbacks (lgpio) — ~30 % of the echo time is CPU, plus I²C ToF reads.
    const c = Math.max(t, this.cpuFree[3]);
    const d = c + 0.3 * sonarS + 0.0075 * f;
    this.cpuFree[3] = d;
    this.book(3, c, d);
  }

  /** Jobs whose results are ready by `t` (removed from the queue). */
  take(t: number): EdgeJob[] {
    const out: EdgeJob[] = [];
    this.jobs = this.jobs.filter((j) => {
      if (j.tReady <= t) {
        out.push(j);
        return false;
      }
      return true;
    });
    for (const j of out) {
      const lat = (j.tReady - j.cap.t) * 1000;
      this.stats.latencyMs = this.stats.latencyMs ? this.stats.latencyMs * 0.8 + lat * 0.2 : lat;
      if (this.lastOut >= 0 && j.tReady > this.lastOut) {
        const inst = 1 / (j.tReady - this.lastOut);
        this.fpsEma = this.fpsEma ? this.fpsEma * 0.85 + inst * 0.15 : inst;
      }
      this.lastOut = Math.max(this.lastOut, j.tReady);
    }
    this.stats.fps = this.ideal ? CAP_HZ : this.fpsEma;
    return out;
  }

  get queue() {
    return this.jobs.length;
  }

  setMemSize(n: number) {
    this.memCells = n;
  }

  /** Loads, temperature and clock (call a few times per second). */
  thermal(t: number, dt: number) {
    if (this.ideal) return;
    const load = (iv: Iv[]) => {
      let b = 0;
      for (const [a, c] of iv) b += Math.max(0, Math.min(c, t) - Math.max(a, t - 1));
      return clamp(b, 0, 1);
    };
    const s = this.stats;
    s.cpu = [load(this.busy[0]), load(this.busy[1]), load(this.busy[2]), clamp(load(this.busy[3]) + 0.08, 0, 1)];
    s.npu = load(this.npuBusy);
    const pCpu = 2.7 + 1.6 * (s.cpu[0] + s.cpu[1] + s.cpu[2] + s.cpu[3]) * (s.freqGHz / 2.4);
    const pNpu = 0.6 + 1.7 * s.npu;
    s.powerW = pCpu + pNpu + 0.35; // + camera
    const tss = this.amb + 6.5 * pCpu + 2.2 * pNpu;
    s.tempC += ((tss - s.tempC) * dt) / 40;
    s.freqGHz = s.tempC < 80 ? 2.4 : s.tempC > 85 ? 1.5 : 2.4 - ((s.tempC - 80) / 5) * 0.9;
    s.throttled = s.tempC >= 80;
  }

  /** Monocular depth model output for a capture. */
  modelDepth(job: EdgeJob): DepthOut {
    const c = job.cap;
    const out = new Float32Array(CAM_W * CAM_H);
    const edgeMask = new Uint8Array(CAM_W * CAM_H);
    if (this.ideal) {
      out.set(c.depth);
      return { t: c.t, ready: job.tReady, depth: out, edge: edgeMask, q: 1 };
    }
    const sc = Math.exp(this.scale.step(this.capPeriod));
    const q = job.q;
    const rel = 0.03 * (1 + 2.2 * (1 - q));
    for (let k = 0; k < out.length; k++) {
      let d = c.depth[k];
      const b = c.behind[k];
      if (!Number.isNaN(b)) d = b; // the model sees through glass
      if (!(d < CAM_RANGE)) {
        out[k] = Infinity;
        continue;
      }
      const near = d < 0.35 ? 1 + 3 * (0.35 - d) : 1;
      out[k] = Math.max(0.05, d * sc * (1 + rel * near * this.rng.g()));
    }
    // Flying pixels: depth discontinuities get smeared between the two surfaces.
    const src = out.slice();
    for (let j = 1; j < CAM_H - 1; j++)
      for (let i = 1; i < CAM_W - 1; i++) {
        const k = j * CAM_W + i;
        const d = src[k];
        if (!Number.isFinite(d)) continue;
        let sum = 0, n = 0, edge = false;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            const v = src[k + dj * CAM_W + di];
            if (!Number.isFinite(v)) {
              edge = true;
              continue;
            }
            if (Math.abs(v - d) > 0.18 * d) edge = true;
            sum += v;
            n++;
          }
        if (edge && n) {
          out[k] = 0.5 * d + 0.5 * (sum / n);
          edgeMask[k] = 1;
        }
      }
    return { t: c.t, ready: job.tReady, depth: out, edge: edgeMask, q };
  }

  /** Model depth → world points in the drone's (estimated) frame, with their ray lengths. */
  points(job: EdgeJob, d: DepthOut): { pts: V3[]; ds: number[]; origin: V3 } {
    const c = job.cap;
    const o: V3 = [c.origin[0] + job.estOff[0], c.origin[1] + job.estOff[1], c.origin[2] + job.estOff[2]];
    const p = c.pose;
    const pts: V3[] = [];
    const ds: number[] = [];
    for (let j = 0; j < CAM_H; j++)
      for (let i = 0; i < CAM_W; i++) {
        const t = d.depth[j * CAM_W + i];
        // Mapping keeps only trustworthy pixels: no depth edges, not too far for a monocular model.
        if (!(t < (this.ideal ? CAM_RANGE : 6)) || d.edge[j * CAM_W + i]) continue;
        const b = pixelRay(i, j);
        const l = Math.hypot(b[0], b[1], b[2]);
        const w = bodyToWorld([b[0] / l, b[1] / l, b[2] / l], p.yaw, p.pitch, p.roll);
        pts.push([o[0] + w[0] * t, o[1] + w[1] * t, o[2] + w[2] * t]);
        ds.push(t);
      }
    return { pts, ds, origin: o };
  }

  /** Object detector on a capture. */
  detect(job: EdgeJob, semantic: boolean): Detection[] {
    const c = job.cap;
    const W = this.world;
    const q = this.ideal ? 1 : job.q;
    const frame = Math.floor(c.t * 4);
    const groups = new Map<number, { i0: number; j0: number; i1: number; j1: number; n: number; d: number; cls: ObjClass }>();
    for (let j = 0; j < CAM_H; j++)
      for (let i = 0; i < CAM_W; i++) {
        const id = c.ids[j * CAM_W + i];
        if (id < 0) continue;
        const s = W.solids[id];
        if (!s || s.opening !== undefined) continue;
        let g = groups.get(s.group);
        if (!g) groups.set(s.group, (g = { i0: i, j0: j, i1: i, j1: j, n: 0, d: 0, cls: s.cls }));
        g.i0 = Math.min(g.i0, i);
        g.j0 = Math.min(g.j0, j);
        g.i1 = Math.max(g.i1, i);
        g.j1 = Math.max(g.j1, j);
        g.n++;
        g.d += c.depth[j * CAM_W + i];
      }
    const out: Detection[] = [];
    const noise = (a: number, b: number) => (hash2(a, b, frame) - 0.5) * (this.ideal ? 0 : 0.14);
    for (const [gi, g] of groups) {
      if (g.n < 6) continue;
      const dist = g.d / g.n;
      const conf = clamp((BASE_CLASS[g.cls] ?? 0.7) * smooth(5, 50, g.n) * Math.exp(-dist / 16) * (0.5 + 0.5 * q) + noise(gi, 1), 0, 0.99);
      if (conf < 0.3) continue;
      out.push({
        cls: semantic ? g.cls : "object",
        conf,
        box: [g.i0 / CAM_W, g.j0 / CAM_H, (g.i1 + 1) / CAM_W, (g.j1 + 1) / CAM_H],
        dist,
        group: gi,
      });
    }
    // Doors and windows: project the opening's corners into the picture, check it is not hidden.
    W.openings.forEach((op, oi) => {
      const corners: V3[] = [];
      for (const a of [-0.5, 0.5])
        for (const z of [op.z0, op.z1])
          corners.push([op.c[0] + op.axis[0] * op.width * a, op.c[1] + op.axis[1] * op.width * a, z]);
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (const p of corners) {
        const b = worldToBody([p[0] - c.origin[0], p[1] - c.origin[1], p[2] - c.origin[2]], c.pose.yaw, c.pose.pitch, c.pose.roll);
        if (b[1] < 0.2) return;
        const x = 0.5 + (b[0] / b[1] / CAM_TX) * 0.5;
        const y = 0.5 - (b[2] / b[1] / CAM_TY) * 0.5;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      if (cx < 0 || cx > 1 || cy < 0 || cy > 1) return;
      const area = (Math.min(1, x1) - Math.max(0, x0)) * (Math.min(1, y1) - Math.max(0, y0));
      if (area < 0.004) return;
      const to: V3 = [op.c[0] - c.origin[0], op.c[1] - c.origin[1], op.c[2] - c.origin[2]];
      const dist = Math.hypot(...to);
      if (dist > CAM_RANGE + 2) return;
      const h = raycastHit(W.solids, c.origin, [to[0] / dist, to[1] / dist, to[2] / dist], dist + 1);
      const own = h.s && h.s.opening === oi;
      if (h.t < dist - 0.08 && !own) return; // something in front of it
      let cls: ObjClass = op.kind;
      const base = op.kind === "door" ? 0.82 : op.open ? 0.72 : 0.66;
      let conf = base * smooth(0.004, 0.05, area) * Math.exp(-dist / 18) * (op.kind === "window" && !op.open ? 0.4 + 0.6 * q : 0.55 + 0.45 * q);
      conf = clamp(conf + noise(1000 + oi, 2), 0, 0.99);
      // Occasional mix-ups: door ↔ window; a dark glass pane looks like wall.
      const r = hash2(oi, frame, 77);
      if (!this.ideal) {
        if (r < 0.035) cls = cls === "door" ? "window" : "door";
        else if (op.kind === "window" && !op.open && r < 0.035 + 0.18 * (1 - q)) cls = "wall";
      }
      if (conf < 0.3) return;
      out.push({
        cls: semantic ? cls : "object",
        open: op.open,
        conf,
        box: [Math.max(0, x0), Math.max(0, y0), Math.min(1, x1), Math.min(1, y1)],
        dist,
        group: op.group,
        opening: oi,
      });
    });
    return out.sort((a, b) => b.conf - a.conf);
  }
}
