/**
 * Realism settings of the preview simulator: which physical effects are on, and their parameters.
 * Kept in localStorage; most changes apply to a flight in progress, the rest from the next Fly.
 */
import { createStore, useStore } from "../core/store";

export type EffectId =
  | "tofNoise"
  | "usAtten"
  | "jello"
  | "focus"
  | "light"
  | "windowWind"
  | "propWash"
  | "flowDrift"
  | "flowHeight"
  | "voltage"
  | "altMiss"
  | "semantic"
  | "depthMemory"
  | "edge"
  | "cog";

export interface EffectInfo {
  id: EffectId;
  title: string;
  tr: string; // the name in the original Turkish list
  what: string;
}

/** The 15 effects, in the order of the list they come from. */
export const EFFECTS: EffectInfo[] = [
  { id: "tofNoise", title: "ToF noise", tr: "ToF gürültüsü", what: "VL53L0X: σ grows with distance², ambient IR (sun) shortens range, dark surfaces drop out, signal-weighted mixed pixels, glass is transparent at 940 nm." },
  { id: "usAtten", title: "Ultrasonic attenuation", tr: "Ultrasonik sönümlenmesi", what: "HC-SR04: spreading + 1.3 dB/m air absorption, beam pattern, oblique smooth walls reflect the ping away, foliage absorbs, prop noise raises the threshold, speed of sound vs temperature, rare ghost echoes." },
  { id: "jello", title: "Camera jello", tr: "Kamera jöle etkisi", what: "Rolling shutter (row readout ~25 ms) × motor vibration (~300 Hz, aliased): rows are captured at different moments, the image wobbles and depth points smear." },
  { id: "focus", title: "Focus error", tr: "Odak bozukluğu", what: "Camera Module 3 autofocus lags and hunts after depth changes, the VCM lens shakes with vibration; defocus blurs the image and lowers model confidence." },
  { id: "light", title: "Light change", tr: "Işık değişimi", what: "Sun / shadows of buildings / passing clouds / dusk / indoor flicker. Auto-exposure lags (over/under-exposure), sensor noise in the dark, sunlight blinds the ToF, flow quality drops." },
  { id: "windowWind", title: "Window draughts", tr: "Camlardan gelen rüzgar", what: "Open windows and doors blow turbulent jets (width grows with distance), plus ambient wind with a height profile and gusts. Drag pushes the drone; the velocity loop fights it with a lag." },
  { id: "propWash", title: "Own prop wash", tr: "Pervane rüzgarının etkisi", what: "Ground effect (more thrust near the ground → bounce), recirculation turbulence at take-off and landing, wall suction, descending into its own wake (vortex ring) and prop noise on the sonars." },
  { id: "flowDrift", title: "MTF-02P flat-floor slip", tr: "MTF-02P düz zemin kayması", what: "Optical flow needs texture. On uniform floors it under-reads and its bias wanders, so the EKF position drifts: the drone believes it hovers while it slides." },
  { id: "flowHeight", title: "MTF-02P quality vs height", tr: "Yüksekliğe bağlı güven skoru", what: "Flow quality 0–255: bad below 8 cm, noise grows with height, beyond the lidar range the scale comes from the baro. Low quality → EKF stops fusing flow → dead reckoning → failsafe LAND." },
  { id: "voltage", title: "Voltage sag → lag", tr: "Voltaj düşüşü – tepki gecikmesi", what: "4S 21700 pack: OCV curve, internal resistance + polarisation sag under load. Lower voltage = slower motor spin-up (longer response lag) and less thrust headroom; battery failsafe lands." },
  { id: "altMiss", title: "Height-difference target miss", tr: "Yükseklik farkından şaşma", what: "Flow speed = angular rate × height: the lidar spot and the flow field of view see different heights over objects / edges, baro height drifts, wind grows with height — the landing point misses the target." },
  { id: "semantic", title: "Door / wall / window", tr: "Kapı – duvar – pencere ayrımı", what: "The detector tells walls, doors (open = passable) and windows (glass = invisible to ToF and depth) apart. Windows are written into the obstacle map so the drone never tries to fly through glass." },
  { id: "depthMemory", title: "Depth-based obstacle memory", tr: "Derinliğe bağlı engel belleği", what: "Depth-camera obstacles are remembered with a confidence that depends on the distance they were seen from: close sightings are trusted and kept long, far ones fade fast unless seen again; free space erases." },
  { id: "edge", title: "Pi 5 + Hailo pipeline", tr: "ARM işlemci + Hailo modelleri", what: "Depth model and YOLO detector on the Hailo-8L, mapping and planning on the Cortex-A76 cores: latencies with jitter, dropped frames, CPU load, temperature and throttling. Results arrive late and are applied with the old pose." },
  { id: "cog", title: "CoG shift at take-off", tr: "Ağırlık merkezi kayması – kalkış", what: "An off-centre centre of gravity tilts the drone at lift-off until the attitude I-term catches up — it slides sideways. Correction: I-term (ArduPilot) or a trim learned on the previous flight." },
];

export type LightPreset = "day" | "overcast" | "dusk" | "indoor";
export type CogComp = "off" | "iterm" | "trim";

export interface RealismParams {
  windMs: number; // ambient wind at 3 m
  windDirDeg: number; // direction the wind blows FROM, degrees clockwise from north
  gust: number; // 0..1
  light: LightPreset;
  clouds: number; // 0..1
  floorTexture: number; // 0..1, the ground outside the mission's floor zones
  batteryPct: number; // state of charge at take-off
  batteryAge: number; // internal-resistance multiplier (1 = new)
  ambientC: number;
  cogX: number; // mm, right (overrides drone.yaml when cogFromYaml is false)
  cogY: number; // mm, forward
  cogFromYaml: boolean;
  cogComp: CogComp;
  vibration: number; // 0..1, prop / motor imbalance
  ghostRate: number; // sonar ghost echoes per reading
}

export interface RealismCfg {
  master: boolean;
  on: Record<EffectId, boolean>;
  p: RealismParams;
  seed: number;
  learnedTrim: [number, number]; // rad (pitch, roll), saved at the end of a flight in "trim" mode
}

export const DEFAULT_PARAMS: RealismParams = {
  windMs: 1.2,
  windDirDeg: 250,
  gust: 0.4,
  light: "day",
  clouds: 0.5,
  floorTexture: 0.65,
  batteryPct: 60,
  batteryAge: 1.3,
  ambientC: 24,
  cogX: 4,
  cogY: 9,
  cogFromYaml: true,
  cogComp: "iterm",
  vibration: 0.35,
  ghostRate: 0.002,
};

const allOn = () => Object.fromEntries(EFFECTS.map((e) => [e.id, true])) as Record<EffectId, boolean>;

export function defaultRealism(): RealismCfg {
  return { master: true, on: allOn(), p: { ...DEFAULT_PARAMS }, seed: 1, learnedTrim: [0, 0] };
}

const KEY = "hangar.realism.v1";

function load(): RealismCfg {
  const d = defaultRealism();
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    if (!raw) return d;
    const v = JSON.parse(raw);
    return {
      master: v.master !== false,
      on: { ...d.on, ...(v.on ?? {}) },
      p: { ...d.p, ...(v.p ?? {}) },
      seed: Number.isFinite(v.seed) ? v.seed : 1,
      learnedTrim: Array.isArray(v.learnedTrim) && v.learnedTrim.length === 2 ? [+v.learnedTrim[0] || 0, +v.learnedTrim[1] || 0] : [0, 0],
    };
  } catch {
    return d;
  }
}

export const realismStore = createStore<RealismCfg>(load());
realismStore.subscribe(() => {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(realismStore.get()));
  } catch {
    /* private mode etc. */
  }
});

export const useRealism = () => useStore(realismStore);

export function setRealism(f: (c: RealismCfg) => RealismCfg) {
  realismStore.set(f(realismStore.get()));
}

/** Is this effect active now? */
export const fx = (c: RealismCfg, id: EffectId) => c.master && c.on[id];
