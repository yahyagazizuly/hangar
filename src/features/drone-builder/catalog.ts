/**
 * Drone Builder component catalog.
 *
 * All numbers are TYPICAL / APPROXIMATE values collected from manufacturer pages and public bench
 * tests (motor thrust tables are static, 100 % throttle, fresh pack). They are good enough to
 * compare builds and to catch mistakes; weigh and measure the real parts before trusting a figure.
 * Prices are rough street prices in USD per piece and only feed the BOM.
 *
 * Parts marked `team: true` are the ones on the team's drone (drone-project/drone.yaml).
 */

export type Category = "frame" | "motor" | "prop" | "battery" | "fc" | "companion" | "sensor";

interface PartBase {
  id: string;
  name: string;
  /** Short description shown under the name. */
  note?: string;
  massG: number; // per piece, g
  priceUsd?: number; // per piece, approximate
  team?: boolean;
  /** Extra lower-case words used to recognise the part in drone.yaml text (comments included). */
  aliases?: string[];
}

// ------------------------------------------------------------------ frames

export interface FramePart extends PartBase {
  layout: "x" | "h";
  /** Motor-to-motor spacing [left↔right, front↔back], mm. Wheelbase = hypot of both. */
  spanMm: [number, number];
  /** Manufacturer prop limit, inches (the geometric clearance is checked separately). */
  maxPropIn: number;
  /** Suggested all-up weight ceiling for the frame class, g. */
  maxAuwG: number;
  /** Body / stack box written to drone.yaml for new files [width, length, height], mm. */
  bodyMm: [number, number, number];
  sizeClass: 3 | 5 | 7;
}

const xSpan = (wb: number): [number, number] => [Math.round(wb / Math.SQRT2), Math.round(wb / Math.SQRT2)];

export const FRAMES: FramePart[] = [
  {
    id: "x3-140",
    name: '3" X 140 mm',
    note: "e.g. GEPRC / iFlight 3\" freestyle, 4 mm arms",
    layout: "x",
    spanMm: xSpan(140),
    maxPropIn: 3,
    maxAuwG: 350,
    bodyMm: [36, 60, 24],
    sizeClass: 3,
    massG: 45,
    priceUsd: 30,
  },
  {
    id: "x5-225",
    name: '5" X 225 mm freestyle',
    note: "e.g. ImpulseRC Apex / Source One class, 5 mm arms",
    layout: "x",
    spanMm: xSpan(225),
    maxPropIn: 5.1,
    maxAuwG: 750,
    bodyMm: [40, 90, 30],
    sizeClass: 5,
    massG: 110,
    priceUsd: 45,
    aliases: ["apex", "source one"],
  },
  {
    id: "aether-4xl",
    name: "Aether 4XL 254 mm X",
    note: "Team frame with printed body case (cad/Aether4XL.3mf)",
    layout: "x",
    spanMm: [186, 174], // from the CAD motor positions (±93, ±87)
    maxPropIn: 5.5,
    maxAuwG: 950,
    bodyMm: [84, 121, 64],
    sizeClass: 5,
    massG: 170, // TODO weigh: arms + plates + printed case + standoffs
    priceUsd: 60,
    team: true,
    aliases: ["aether", "4xl"],
  },
  {
    id: "h5-250",
    name: '5" H 250 mm',
    note: "Stretched H: long body, room for a companion computer",
    layout: "h",
    spanMm: [200, 150],
    maxPropIn: 5.1,
    maxAuwG: 900,
    bodyMm: [50, 140, 40],
    sizeClass: 5,
    massG: 135,
    priceUsd: 40,
  },
  {
    id: "x7-315",
    name: '7" X 315 mm long-range',
    note: "e.g. iFlight Chimera7 / GEPRC Mark4-7 class",
    layout: "x",
    spanMm: xSpan(315),
    maxPropIn: 7.5,
    maxAuwG: 1400,
    bodyMm: [46, 120, 36],
    sizeClass: 7,
    massG: 165,
    priceUsd: 70,
    aliases: ["chimera7", "mark4 7"],
  },
];

// ------------------------------------------------------------------ propellers

export interface PropPart extends PartBase {
  diameterIn: number;
  pitchIn: number;
  blades: number;
}

export const PROPS: PropPart[] = [
  { id: "gf-3016-3", name: "Gemfan Hulkie 3016-3", diameterIn: 3.0, pitchIn: 1.6, blades: 3, massG: 2.0, priceUsd: 0.8 },
  { id: "hq-5x4.3x3", name: "HQProp 5x4.3x3 V1S", diameterIn: 5.0, pitchIn: 4.3, blades: 3, massG: 4.4, priceUsd: 0.9 },
  {
    id: "hq-5131",
    name: "HQProp 5.1x3.1x3 (5131)",
    note: "Low pitch, efficient — long-range / payload 5\"",
    diameterIn: 5.1,
    pitchIn: 3.1,
    blades: 3,
    massG: 4.0,
    priceUsd: 0.9,
    team: true,
    aliases: ["5131", "5.1x3.1"],
  },
  { id: "gf-51466", name: "Gemfan 51466 Hurricane", diameterIn: 5.1, pitchIn: 4.66, blades: 3, massG: 4.4, priceUsd: 0.8, aliases: ["51466"] },
  { id: "hq-7x3.5x2", name: "HQProp 7x3.5x2 LR", diameterIn: 7.0, pitchIn: 3.5, blades: 2, massG: 7.0, priceUsd: 1.5, aliases: ["7x3.5"] },
  { id: "gf-7040-3", name: "Gemfan 7040-3", diameterIn: 7.0, pitchIn: 4.0, blades: 3, massG: 8.5, priceUsd: 1.5, aliases: ["7040"] },
];

/**
 * Relative aerodynamic load of a prop (≈ power absorbed at a given rpm): D⁴ · pitch · √blades.
 * Only used to scale a motor's thrust table to a prop it was not tested with.
 */
export const propLoad = (p: PropPart) => p.diameterIn ** 4 * p.pitchIn * Math.sqrt(p.blades);

// ------------------------------------------------------------------ motors

/** One bench-test point: full throttle with `prop` at `cells` (≈ 4.0 V per cell on the bench supply). */
export interface ThrustPoint {
  prop: string;
  cells: number;
  thrustG: number; // per motor
  currentA: number; // per motor
}

export interface MotorPart extends PartBase {
  stator: string;
  kv: number;
  /** Rated peak current, A (≈ 10 s). */
  maxCurrentA: number;
  /** Loss current at hover rpm (iron + friction), A — roughly 60 % of the 10 V no-load figure. */
  lossA: number;
  propRangeIn: [number, number];
  cellRange: [number, number];
  table: ThrustPoint[];
  /** ArduPilot MOT_THST_EXPO that fits this size class (throttle → thrust curve). */
  thrustExpo: number;
}

export const MOTORS: MotorPart[] = [
  {
    id: "xing-1404-3800",
    name: "iFlight XING 1404 3800KV",
    stator: "1404",
    kv: 3800,
    massG: 9.5,
    maxCurrentA: 15,
    lossA: 0.3,
    propRangeIn: [2.5, 3.5],
    cellRange: [3, 4],
    thrustExpo: 0.5,
    priceUsd: 16,
    table: [
      { prop: "gf-3016-3", cells: 4, thrustG: 380, currentA: 13 },
      { prop: "gf-3016-3", cells: 3, thrustG: 250, currentA: 9.5 },
    ],
    aliases: ["1404"],
  },
  {
    id: "f60-2207-1750",
    name: "T-Motor F60 Pro IV 2207 1750KV",
    stator: "2207",
    kv: 1750,
    massG: 34.6,
    maxCurrentA: 45,
    lossA: 0.6,
    propRangeIn: [4.5, 5.5],
    cellRange: [5, 6],
    thrustExpo: 0.65,
    priceUsd: 26,
    table: [
      { prop: "gf-51466", cells: 6, thrustG: 1420, currentA: 36 },
      { prop: "hq-5x4.3x3", cells: 6, thrustG: 1380, currentA: 34 },
      { prop: "hq-5131", cells: 6, thrustG: 1120, currentA: 25 },
    ],
    aliases: ["f60", "1750kv"],
  },
  {
    id: "eco2-2207-1900",
    name: "Emax ECO II 2207 1900KV",
    stator: "2207",
    kv: 1900,
    massG: 33,
    maxCurrentA: 40,
    lossA: 0.6,
    propRangeIn: [4.5, 5.5],
    cellRange: [5, 6],
    thrustExpo: 0.65,
    priceUsd: 15,
    table: [
      { prop: "gf-51466", cells: 6, thrustG: 1450, currentA: 38 },
      { prop: "hq-5x4.3x3", cells: 6, thrustG: 1400, currentA: 36 },
      { prop: "hq-5131", cells: 6, thrustG: 1150, currentA: 27 },
    ],
    aliases: ["1900kv"],
  },
  {
    id: "eco2-2207-2400",
    name: "Emax ECO II 2207 2400KV",
    stator: "2207",
    kv: 2400,
    massG: 33,
    maxCurrentA: 42,
    lossA: 0.7,
    propRangeIn: [4.5, 5.5],
    cellRange: [3, 4],
    thrustExpo: 0.65,
    priceUsd: 15,
    team: true,
    table: [
      { prop: "hq-5131", cells: 4, thrustG: 1080, currentA: 28 },
      { prop: "hq-5x4.3x3", cells: 4, thrustG: 1250, currentA: 37 },
      { prop: "gf-51466", cells: 4, thrustG: 1300, currentA: 40 },
    ],
    aliases: ["eco ii", "eco2", "2400kv"],
  },
  {
    id: "xing2-2806.5-1300",
    name: "iFlight XING2 2806.5 1300KV",
    stator: "2806.5",
    kv: 1300,
    massG: 49,
    maxCurrentA: 45,
    lossA: 0.6,
    propRangeIn: [6, 7.5],
    cellRange: [5, 6],
    thrustExpo: 0.7,
    priceUsd: 25,
    table: [
      { prop: "gf-7040-3", cells: 6, thrustG: 2100, currentA: 38 },
      { prop: "hq-7x3.5x2", cells: 6, thrustG: 1650, currentA: 26 },
    ],
    aliases: ["2806"],
  },
];

// ------------------------------------------------------------------ batteries

export interface BatteryPart extends PartBase {
  chemistry: "lipo" | "liion";
  cells: number; // in series
  parallel: number;
  capacityMah: number;
  /** Continuous discharge rating of the pack, A (LiPo: label C × Ah, usually optimistic). */
  maxContA: number;
  /** DC internal resistance per series group (cells in parallel combined), mΩ. */
  irMohm: number;
  cRating?: number;
}

const lipo = (id: string, name: string, cells: number, mah: number, c: number, massG: number, ir: number, price: number): BatteryPart => ({
  id,
  name,
  chemistry: "lipo",
  cells,
  parallel: 1,
  capacityMah: mah,
  cRating: c,
  // Label C ratings are marketing numbers; ~60 % of the label is a realistic continuous figure.
  maxContA: Math.round((c * mah * 0.6) / 1000),
  irMohm: ir,
  massG,
  priceUsd: price,
});

export const BATTERIES: BatteryPart[] = [
  lipo("lipo-4s-650", "LiPo 4S 650 mAh 95C", 4, 650, 95, 80, 7, 14),
  lipo("lipo-4s-1300", "LiPo 4S 1300 mAh 100C", 4, 1300, 100, 155, 4, 22),
  lipo("lipo-4s-1500", "LiPo 4S 1500 mAh 100C", 4, 1500, 100, 180, 3.5, 25),
  lipo("lipo-4s-2200", "LiPo 4S 2200 mAh 75C", 4, 2200, 75, 245, 3.5, 30),
  lipo("lipo-6s-1300", "LiPo 6S 1300 mAh 120C", 6, 1300, 120, 220, 4, 35),
  lipo("lipo-6s-1800", "LiPo 6S 1800 mAh 100C", 6, 1800, 100, 290, 3.5, 45),
  {
    id: "liion-4s1p-50xg",
    name: "Li-ion 4S1P 21700 Tenpower 50XG",
    note: "5000 mAh · 35 A continuous per cell",
    chemistry: "liion",
    cells: 4,
    parallel: 1,
    capacityMah: 5000,
    maxContA: 35,
    irMohm: 14,
    massG: 290,
    priceUsd: 32,
    team: true,
    aliases: ["50xg", "tenpower"],
  },
  {
    id: "liion-4s1p-p45b",
    name: "Li-ion 4S1P 21700 Molicel P45B",
    note: "4500 mAh · 45 A continuous per cell",
    chemistry: "liion",
    cells: 4,
    parallel: 1,
    capacityMah: 4500,
    maxContA: 45,
    irMohm: 11,
    massG: 295,
    priceUsd: 36,
    aliases: ["p45b", "molicel"],
  },
  {
    id: "liion-4s2p-50xg",
    name: "Li-ion 4S2P 21700 Tenpower 50XG",
    note: "10000 mAh · 70 A continuous",
    chemistry: "liion",
    cells: 4,
    parallel: 2,
    capacityMah: 10000,
    maxContA: 70,
    irMohm: 7,
    massG: 580,
    priceUsd: 62,
  },
  {
    id: "liion-4s2p-p45b",
    name: "Li-ion 4S2P 21700 Molicel P45B",
    note: "9000 mAh · 90 A continuous",
    chemistry: "liion",
    cells: 4,
    parallel: 2,
    capacityMah: 9000,
    maxContA: 90,
    irMohm: 5.5,
    massG: 585,
    priceUsd: 70,
  },
  {
    id: "liion-6s1p-p45b",
    name: "Li-ion 6S1P 21700 Molicel P45B",
    note: "4500 mAh · 45 A continuous",
    chemistry: "liion",
    cells: 6,
    parallel: 1,
    capacityMah: 4500,
    maxContA: 45,
    irMohm: 11,
    massG: 440,
    priceUsd: 54,
  },
];

// ------------------------------------------------------------------ flight controller + ESC

export interface FcPart extends PartBase {
  kind: "aio" | "stack";
  /** ESC continuous current per motor, A. */
  escContA: number;
  escBurstA: number;
  cellRange: [number, number];
  /** FC + receiver + ESC logic draw, W. */
  powerW: number;
  /** On-board 5 V BEC rating, A. */
  becA: number;
}

export const FCS: FcPart[] = [
  {
    id: "betafpv-f405-20a",
    name: "BetaFPV F405 20A AIO",
    note: "Toothpick / 3\" AIO, 26 mm mount",
    kind: "aio",
    escContA: 20,
    escBurstA: 25,
    cellRange: [2, 4],
    powerW: 1.0,
    becA: 2,
    massG: 6,
    priceUsd: 45,
  },
  {
    id: "sb-f405-aio-40a",
    name: "SpeedyBee F405 AIO 40A",
    note: "F405 FC + 40 A 4-in-1 ESC on one board",
    kind: "aio",
    escContA: 40,
    escBurstA: 45,
    cellRange: [3, 6],
    powerW: 1.5,
    becA: 2,
    massG: 11,
    priceUsd: 55,
    team: true,
    aliases: ["speedybee", "f405 aio"],
  },
  {
    id: "sb-f405-v4-55a",
    name: "SpeedyBee F405 V4 + 55A stack",
    note: "30×30 stack, BLHeli_S 4-in-1",
    kind: "stack",
    escContA: 55,
    escBurstA: 70,
    cellRange: [3, 6],
    powerW: 1.6,
    becA: 3,
    massG: 24,
    priceUsd: 70,
    aliases: ["f405 v4"],
  },
  {
    id: "kakute-h7-tekko32",
    name: "Holybro Kakute H7 + Tekko32 F4 50A",
    note: "H7 FC (ArduPilot friendly) + 50 A 4-in-1",
    kind: "stack",
    escContA: 50,
    escBurstA: 65,
    cellRange: [3, 6],
    powerW: 1.8,
    becA: 2,
    massG: 23,
    priceUsd: 140,
    aliases: ["kakute", "tekko"],
  },
];

// ------------------------------------------------------------------ companion computers

export interface CompanionPart extends PartBase {
  /** Typical draw while running the flight stack + vision, W. */
  powerW: number;
  peakW: number;
}

export const COMPANIONS: CompanionPart[] = [
  {
    id: "rpi-zero2w",
    name: "Raspberry Pi Zero 2 W",
    note: "4× A53 · light scripting, MAVLink bridge",
    powerW: 1.5,
    peakW: 3,
    massG: 11,
    priceUsd: 15,
    aliases: ["zero 2", "pi zero"],
  },
  {
    id: "rpi5",
    name: "Raspberry Pi 5 + active cooler",
    note: "4× A76 · 4/8 GB · runs the mission code",
    powerW: 6.5,
    peakW: 12,
    massG: 55,
    priceUsd: 80,
    team: true,
    aliases: ["raspberry pi 5", "pi 5", "rpi5", "rpi 5"],
  },
  {
    id: "jetson-orin-nano",
    name: "Jetson Orin Nano 8 GB (compact carrier)",
    note: "GPU · 40 TOPS · 7–15 W modes",
    powerW: 10,
    peakW: 15,
    massG: 95,
    priceUsd: 300,
    aliases: ["jetson", "orin"],
  },
];

// ------------------------------------------------------------------ sensors

export interface SensorPart extends PartBase {
  /** `type:` written to drone.yaml; null = accessory that is not a range sensor (not written). */
  yamlType: string | null;
  powerW: number;
  rangeM?: number;
  fovDeg?: number;
  bus?: string;
  /** Default mount directions for the 1st, 2nd, … unit. */
  mounts: Mount[];
}

/** Where the n-th unit of a sensor goes by default (relative to the body box). */
export type Mount = "front" | "back" | "left" | "right" | "up" | "down" | "fl" | "fr" | "bl" | "br";

export const SENSORS: SensorPart[] = [
  {
    id: "mtf-02p",
    name: "MicoAir MTF-02P flow + lidar",
    note: "Optical flow + 1-D lidar, UART to the FC",
    yamlType: "mtf-02p",
    powerW: 0.4,
    rangeM: 2.5,
    fovDeg: 42,
    bus: "fc:uart5",
    massG: 5,
    priceUsd: 25,
    team: true,
    mounts: ["down", "down"],
    aliases: ["mtf-02p", "mtf02p", "micoair"],
  },
  {
    id: "vl53l0x",
    name: "VL53L0X ToF",
    note: "I²C, fixed address 0x29 → mux or XSHUT",
    yamlType: "vl53l0x",
    powerW: 0.1,
    rangeM: 2,
    fovDeg: 25,
    bus: "mux:0",
    massG: 1.5,
    priceUsd: 3,
    team: true,
    mounts: ["fl", "fr", "bl", "br", "up", "down", "front", "back"],
  },
  {
    id: "vl53l1x",
    name: "VL53L1X ToF",
    note: "I²C, long-distance mode",
    yamlType: "vl53l1x",
    powerW: 0.1,
    rangeM: 4,
    fovDeg: 27,
    bus: "mux:0",
    massG: 1.5,
    priceUsd: 8,
    mounts: ["front", "back", "left", "right", "up", "down"],
  },
  {
    id: "hc-sr04",
    name: "HC-SR04 ultrasonic",
    note: "GPIO trigger/echo, 40 kHz",
    yamlType: "hc-sr04",
    powerW: 0.08,
    rangeM: 4,
    fovDeg: 15,
    bus: "gpio:23/24",
    massG: 8.5,
    priceUsd: 2,
    team: true,
    mounts: ["front", "back", "left", "right", "up", "down"],
  },
  {
    id: "tf-luna",
    name: "Benewake TF-Luna lidar",
    note: "UART / I²C single-point lidar",
    yamlType: "tf-luna", // sensorKind() → "other", which the simulator still treats as a range sensor
    powerW: 0.35,
    rangeM: 8,
    fovDeg: 2,
    bus: "uart:0",
    massG: 5,
    priceUsd: 20,
    mounts: ["down", "front", "back", "up"],
    aliases: ["tf-luna", "tfluna"],
  },
  {
    id: "picam3",
    name: "Pi Camera Module 3",
    note: "12 MP IMX708, 75° FOV",
    yamlType: "camera-module-3",
    powerW: 0.5,
    rangeM: 0.5,
    fovDeg: 75,
    bus: "csi:0",
    massG: 4,
    priceUsd: 25,
    mounts: ["front", "down"],
  },
  {
    id: "picam3-wide",
    name: "Pi Camera Module 3 Wide",
    note: "12 MP IMX708, 102° FOV",
    yamlType: "camera-module-3-wide",
    powerW: 0.5,
    rangeM: 0.5,
    fovDeg: 102,
    bus: "csi:0",
    massG: 4,
    priceUsd: 35,
    team: true,
    mounts: ["front", "down"],
  },
  {
    id: "hailo-8l",
    name: "Hailo-8L AI HAT+ (13 TOPS)",
    note: "NPU for the Raspberry Pi 5 (PCIe)",
    yamlType: null,
    powerW: 2.0,
    massG: 18,
    priceUsd: 70,
    mounts: [],
    aliases: ["hailo"],
  },
];

// ------------------------------------------------------------------ lookup

export interface Catalog {
  frame: FramePart[];
  motor: MotorPart[];
  prop: PropPart[];
  battery: BatteryPart[];
  fc: FcPart[];
  companion: CompanionPart[];
  sensor: SensorPart[];
}

export const CATALOG: Catalog = {
  frame: FRAMES,
  motor: MOTORS,
  prop: PROPS,
  battery: BATTERIES,
  fc: FCS,
  companion: COMPANIONS,
  sensor: SENSORS,
};

export const CATEGORY_LABEL: Record<Category, string> = {
  frame: "Frame",
  motor: "Motors",
  prop: "Propellers",
  battery: "Battery",
  fc: "Flight controller / ESC",
  companion: "Companion computer",
  sensor: "Sensors",
};

const byId = <T extends PartBase>(list: T[], id: string | null | undefined): T | undefined =>
  id ? list.find((p) => p.id === id) : undefined;

export const findFrame = (id?: string | null) => byId(FRAMES, id);
export const findMotor = (id?: string | null) => byId(MOTORS, id);
export const findProp = (id?: string | null) => byId(PROPS, id);
export const findBattery = (id?: string | null) => byId(BATTERIES, id);
export const findFc = (id?: string | null) => byId(FCS, id);
export const findCompanion = (id?: string | null) => byId(COMPANIONS, id);
export const findSensor = (id?: string | null) => byId(SENSORS, id);

export const wheelbaseOf = (f: FramePart) => Math.round(Math.hypot(f.spanMm[0], f.spanMm[1]));

// ------------------------------------------------------------------ build

/** A selection of catalog parts (ids). */
export interface Build {
  frame: string;
  motor: string;
  prop: string;
  battery: string;
  fc: string;
  companion: string | null;
  /** Sensor id → count. */
  sensors: Record<string, number>;
  /** Wiring, receiver, buck converter, straps, mounts, g. */
  miscG: number;
}

/** The team's drone (Aether 4XL). */
export const TEAM_BUILD: Build = {
  frame: "aether-4xl",
  motor: "eco2-2207-2400",
  prop: "hq-5131",
  battery: "liion-4s1p-50xg",
  fc: "sb-f405-aio-40a",
  companion: "rpi5",
  sensors: { "hc-sr04": 4, vl53l0x: 5, "mtf-02p": 1, "picam3-wide": 1 },
  miscG: 40,
};
