import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { DroneSpec, MissionSpec, Sensor, SensorKind, Vec3 } from "../../core/drone";
import { session, type Frame } from "../../sim/session";
import { sense, sensorOrigin, type Echo, type Pose, sensePose } from "../../sim/sensors/sensors";
import { bodyToWorld, solids, type Solid } from "../../sim/world";
import { buildFloorZones, buildObstacles } from "../scene3d/worldMeshes";

const MM = 0.001;
const TRAIL_MAX = 6000;
/** drone.yaml body frame (x right, y forward, z up) → three.js (x right, y up, z back). */
const b2t = (v: Vec3, s = 1) => new THREE.Vector3(v[0] * s, v[2] * s, -v[1] * s);

export const KIND_COLOR: Record<SensorKind, number> = {
  ultrasonic: 0x3dd6f5,
  tof: 0xb48cff,
  flow: 0x4ade80,
  camera: 0xd7a24a,
  other: 0x9aa4b2,
};

export type Phase = "IDLE" | "TAKEOFF" | "TURN" | "FLY" | "HOLD" | "LAND" | "LANDED";
export type View = "iso" | "top" | "front" | "side";

/** Live state from ArduPilot (MAVLink), NED metres / radians. */
export interface LiveState {
  armed: boolean;
  mode: string;
  north: number;
  east: number;
  down: number;
  vn: number;
  ve: number;
  roll: number;
  pitch: number;
  yaw: number;
  battery_v: number;
  rangefinder: number | null;
  true_north: number | null;
  true_east: number | null;
}

export interface Telemetry {
  source: "preview" | "live";
  phase: string;
  mode?: string;
  armed?: boolean;
  battery?: number;
  drift?: number | null;
  t: number;
  alt: number;
  dist: number;
  heading: number;
  speed: number;
  x: number;
  y: number;
  ranges: Record<string, number | null>;
  blockedBy: string[];
  notice?: string | null;
}

export interface CadPart {
  name: string;
  kind: string;
}

interface SensorRig {
  sensor: Sensor;
  mount: THREE.Object3D;
  body: THREE.Mesh;
  cone: THREE.Mesh;
  ray: THREE.Line;
}

const CAD_KEYWORDS: [RegExp, string][] = [
  [/motor|2207|2306|emax|brushless/i, "motor"],
  [/prop|hqprop|5131/i, "propeller"],
  [/vl53|tof/i, "ToF sensor"],
  [/hc-?sr04|ultra|sonar/i, "ultrasonic"],
  [/mtf|flow/i, "optical flow"],
  [/raspberry|rpi|pi ?5/i, "mission computer"],
  [/f405|speedybee|fc\b|flight ?contr/i, "flight controller"],
  [/cam/i, "camera"],
  [/batt|21700|lipo|li-?ion|cell/i, "battery"],
  [/frame|arm|body|plate|chassis/i, "frame"],
];

export class DroneScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private ro: ResizeObserver;
  private raf = 0;
  private last = performance.now();
  private lastEmit = 0;

  private world = new THREE.Group();
  private obstacles = new THREE.Group();
  private ground!: THREE.Mesh;
  private grid = new THREE.Group();
  private targetMarker = new THREE.Group();
  private trail: THREE.Line;
  private trailPts: THREE.Vector3[] = [];

  private drone = new THREE.Group(); // position + yaw
  private tilt = new THREE.Group(); // pitch/roll while moving
  private frame = new THREE.Group();
  private cad = new THREE.Group();
  private rigs: SensorRig[] = [];
  private props: { mesh: THREE.Object3D; dir: number }[] = [];
  private cadProps: { mesh: THREE.Object3D; dir: number }[] = [];
  private gear = 0.045; // height of the frame origin above the ground when landed, m
  private motorMeshes = new Map<number, THREE.Mesh>();

  private spec: DroneSpec | null = null;
  private mission: MissionSpec | null = null;
  private selected: string | null = null;
  private showCones = true;
  private follow = true;

  // Displayed drone state (three.js coordinates). The preview flight itself lives in `session`.
  private pos = new THREE.Vector3();
  private yaw = 0;
  private vel = new THREE.Vector3();
  private t = 0;
  private ranges: Record<string, number | null> = {};
  private raycaster = new THREE.Raycaster();
  private solids: Solid[] = [];
  private sun!: THREE.DirectionalLight;

  // Route, look-ahead point and the obstacle cells the drone has mapped.
  private routeLine: THREE.Line;
  private carrotMesh: THREE.Mesh;
  private cells: THREE.InstancedMesh;
  private cellsKey = "";
  private trailKey = "";
  private routeKey = -2;

  // First-person view from the drone camera, drawn into `fpvEl`'s rectangle.
  private fpvCam = new THREE.PerspectiveCamera(59, 16 / 9, 0.03, 150);
  private fpvEl: HTMLElement | null = null;

  // Live (SITL / real FC) state. Mission frame = take-off heading, like mission/main.py.
  private live: LiveState | null = null;
  private liveYaw0 = 0;
  private liveWasArmed = false;
  private truth = new THREE.Group();
  private lastRangesOut = 0;
  onRanges: (r: Record<string, number | null>) => void = () => {};

  onTelemetry: (t: Telemetry) => void = () => {};

  // On-demand rendering: an idle viewport draws nothing until something changes.
  private dirty = true;
  private animUntil = 0;
  private unsubSession: () => void;
  /** Ask for one redraw (after any change made from outside the loop). */
  invalidate = () => {
    this.dirty = true;
  };
  onPickTarget: (x: number, y: number) => void = () => {};
  onSelect: (id: string | null) => void = () => {};

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    host.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color(0x1f1f1f);
    this.scene.fog = new THREE.Fog(0x1f1f1f, 30, 110);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 300);
    this.camera.layers.enable(1); // layer 1: helpers (sensor cones, rays, trail) — hidden from the FPV camera
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.minDistance = 0.15;
    this.controls.maxDistance = 60;

    this.scene.add(new THREE.HemisphereLight(0xe8e8e8, 0x202020, 0.95));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(4, 9, 3);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera as THREE.OrthographicCamera;
    sc.left = sc.bottom = -12;
    sc.right = sc.top = 12;
    sc.far = 60;
    this.sun = sun;
    this.scene.add(sun.target);
    sun.shadow.bias = -0.0004;
    this.scene.add(sun);
    const rim = new THREE.DirectionalLight(0x9cc8ff, 0.25);
    rim.position.set(-5, 3, -6);
    this.scene.add(rim);

    this.scene.add(this.world);
    this.world.add(this.grid, this.obstacles, this.targetMarker);
    this.buildGround(10);
    this.buildTarget();

    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(TRAIL_MAX * 3), 3));
    trailGeo.setDrawRange(0, 0);
    this.trail = new THREE.Line(
      trailGeo,
      new THREE.LineBasicMaterial({ color: 0xd7a24a, transparent: true, opacity: 0.7 }),
    );
    this.trail.layers.set(1);
    this.trail.frustumCulled = false;
    this.world.add(this.trail);

    this.routeLine = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineDashedMaterial({ color: 0x3dd6f5, dashSize: 0.12, gapSize: 0.08, transparent: true, opacity: 0.9 }),
    );
    this.routeLine.frustumCulled = false;
    this.carrotMesh = new THREE.Mesh(new THREE.SphereGeometry(0.035, 16, 10), new THREE.MeshBasicMaterial({ color: 0x3dd6f5 }));
    this.carrotMesh.visible = false;
    this.cells = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(0.1, 0.1).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xf25f5c, transparent: true, opacity: 0.55, depthWrite: false }),
      20000,
    );
    this.cells.count = 0;
    this.cells.frustumCulled = false;
    this.world.add(this.routeLine, this.carrotMesh, this.cells);

    // Ghost of the true SITL position: shows how far the optical-flow estimate drifts.
    const ghost = new THREE.Mesh(
      new THREE.RingGeometry(0.12, 0.15, 40),
      new THREE.MeshBasicMaterial({ color: 0x4ade80, transparent: true, opacity: 0.8, side: THREE.DoubleSide }),
    );
    ghost.rotation.x = -Math.PI / 2;
    const ghostDot = new THREE.Mesh(new THREE.SphereGeometry(0.02, 12, 8), new THREE.MeshBasicMaterial({ color: 0x4ade80 }));
    this.truth.add(ghost, ghostDot);
    this.truth.visible = false;
    this.world.add(this.truth);

    this.tilt.add(this.frame, this.cad, this.fpvCam);
    this.drone.add(this.tilt);
    this.scene.add(this.drone);

    this.setView("iso", true);
    this.bindPointer();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.unsubSession = session.subscribe(this.invalidate);
    this.loop();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.unsubSession();
    this.ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ---------------------------------------------------------------- building

  private buildGround(area: number) {
    this.grid.clear();
    if (this.ground) this.world.remove(this.ground);
    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(120, 120),
      new THREE.MeshStandardMaterial({ color: 0x232323, roughness: 1 }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.world.add(this.ground);

    const far = new THREE.GridHelper(60, 60, 0x2a2a2a, 0x2a2a2a);
    far.position.y = 0.001;
    const near = new THREE.GridHelper(area, area * 2, 0x464646, 0x313131);
    near.position.y = 0.002;
    // Mission area border.
    const h = area / 2;
    const border = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-h, 0.003, -h),
        new THREE.Vector3(h, 0.003, -h),
        new THREE.Vector3(h, 0.003, h),
        new THREE.Vector3(-h, 0.003, h),
      ]),
      new THREE.LineBasicMaterial({ color: 0xd7a24a, transparent: true, opacity: 0.45 }),
    );
    // Take-off pad and forward arrow.
    const pad = new THREE.Mesh(
      new THREE.RingGeometry(0.2, 0.21, 64),
      new THREE.MeshBasicMaterial({ color: 0x3dd6f5, transparent: true, opacity: 0.35 }),
    );
    pad.rotation.x = -Math.PI / 2;
    pad.position.y = 0.004;
    const arrow = new THREE.Mesh(
      new THREE.ConeGeometry(0.06, 0.16, 3),
      new THREE.MeshBasicMaterial({ color: 0x3dd6f5, transparent: true, opacity: 0.6 }),
    );
    arrow.rotation.set(-Math.PI / 2, 0, 0);
    arrow.position.set(0, 0.004, -0.3);
    this.grid.add(far, near, border, pad, arrow);
  }

  private buildTarget() {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.14, 0.18, 48),
      new THREE.MeshBasicMaterial({ color: 0xd7a24a, side: THREE.DoubleSide }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.005;
    const tol = new THREE.Mesh(
      new THREE.RingGeometry(0.095, 0.1, 48),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }),
    );
    tol.rotation.x = -Math.PI / 2;
    tol.position.y = 0.006;
    const pulse = ring.clone();
    pulse.material = new THREE.MeshBasicMaterial({ color: 0xd7a24a, transparent: true, opacity: 0.5 });
    pulse.name = "pulse";
    const stem = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
      new THREE.LineDashedMaterial({ color: 0xd7a24a, dashSize: 0.06, gapSize: 0.05, transparent: true, opacity: 0.6 }),
    );
    stem.name = "stem";
    stem.computeLineDistances();
    this.targetMarker.add(ring, tol, pulse, stem);
  }

  setMission(m: MissionSpec) {
    this.dirty = true;
    const areaChanged = !this.mission || this.mission.area !== m.area;
    this.mission = m;
    if (areaChanged) this.buildGround(m.area);
    this.targetMarker.position.set(m.target[0], 0, -m.target[1]);
    const stem = this.targetMarker.getObjectByName("stem") as THREE.Line;
    stem.scale.y = m.altitude;

    this.obstacles.clear();
    this.obstacles.add(...buildObstacles(m.obstacles, { edges: true }).children);
    this.obstacles.add(...buildFloorZones(m.floor ?? []).children);
    this.solids = solids(m.obstacles);
  }

  setSpec(spec: DroneSpec) {
    this.dirty = true;
    this.spec = spec;
    this.frame.clear();
    this.props = [];
    this.motorMeshes.clear();
    for (const r of this.rigs) this.tilt.remove(r.mount), this.scene.remove(r.ray);
    this.rigs = [];

    const carbon = new THREE.MeshStandardMaterial({ color: 0x1b2029, roughness: 0.55, metalness: 0.25 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x252c37, roughness: 0.4, metalness: 0.5 });
    const shadow = (m: THREE.Mesh) => ((m.castShadow = true), m);

    const [bw, bl, bh] = spec.body.map((v) => v * MM) as Vec3;
    const plate = shadow(new THREE.Mesh(new THREE.BoxGeometry(bw, 0.004, bl), carbon));
    const stack = shadow(new THREE.Mesh(new THREE.BoxGeometry(bw * 0.82, bh * 0.55, bl * 0.8), dark));
    stack.position.y = bh * 0.3;
    const pcb = shadow(
      new THREE.Mesh(
        new THREE.BoxGeometry(Math.min(0.056, bw * 0.95), 0.003, Math.min(0.085, bl * 0.95)),
        new THREE.MeshStandardMaterial({ color: 0x1f5d3f, roughness: 0.5 }),
      ),
    );
    pcb.position.y = bh * 0.62;
    const battery = shadow(
      new THREE.Mesh(
        new THREE.BoxGeometry(bw * 1.05, 0.022, bl * 0.9),
        new THREE.MeshStandardMaterial({ color: 0x2f62c4, roughness: 0.45 }),
      ),
    );
    battery.position.y = -0.016;
    const nose = new THREE.Mesh(
      new THREE.ConeGeometry(0.008, 0.016, 3),
      new THREE.MeshBasicMaterial({ color: 0xd7a24a }),
    );
    nose.rotation.x = -Math.PI / 2;
    nose.position.set(0, 0.004, -bl / 2 - 0.006);
    this.frame.add(plate, stack, pcb, battery, nose);

    const propR = (spec.propIn * 0.0254) / 2;
    for (const m of spec.motors) {
      const p = b2t(m.pos, MM);
      const len = Math.hypot(p.x, p.z);
      const arm = shadow(new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.006, len), carbon));
      arm.position.set(p.x / 2, p.y, p.z / 2);
      arm.rotation.y = Math.atan2(p.x, p.z);
      const motor = shadow(
        new THREE.Mesh(
          new THREE.CylinderGeometry(0.0135, 0.0135, 0.017, 28),
          new THREE.MeshStandardMaterial({ color: 0x2b313b, roughness: 0.35, metalness: 0.7, emissive: 0x000000 }),
        ),
      );
      motor.position.set(p.x, p.y + 0.011, p.z);
      motor.userData.pick = `motor:${m.id}`;
      this.motorMeshes.set(m.id, motor);
      const cap = new THREE.Mesh(
        new THREE.CylinderGeometry(0.006, 0.006, 0.004, 16),
        new THREE.MeshStandardMaterial({ color: m.spin === "cw" ? 0xd7a24a : 0x3dd6f5, roughness: 0.4 }),
      );
      cap.position.set(p.x, p.y + 0.021, p.z);

      const disc = new THREE.Mesh(
        new THREE.RingGeometry(0.014, propR, 48),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.05, side: THREE.DoubleSide, depthWrite: false }),
      );
      disc.rotation.x = -Math.PI / 2;
      disc.position.set(p.x, p.y + 0.024, p.z);
      const blades = new THREE.Group();
      blades.position.set(p.x, p.y + 0.024, p.z);
      const bladeMat = new THREE.MeshStandardMaterial({ color: 0xe8edf3, roughness: 0.5, transparent: true, opacity: 0.92 });
      for (let i = 0; i < 3; i++) {
        const b = shadow(new THREE.Mesh(new THREE.BoxGeometry(propR * 0.92, 0.0015, 0.011), bladeMat));
        b.position.x = propR * 0.46;
        const pivot = new THREE.Group();
        pivot.rotation.y = (i * Math.PI * 2) / 3;
        pivot.add(b);
        blades.add(pivot);
      }
      this.props.push({ mesh: blades, dir: m.spin === "cw" ? -1 : 1 });
      this.frame.add(arm, motor, cap, disc, blades);
    }

    for (const s of spec.sensors) this.rigs.push(this.buildSensor(s));
    const cam = spec.sensors.find((s) => s.kind === "camera");
    this.fpvCam.position.copy(b2t(cam?.pos ?? [0, 46, 22], MM)).add(new THREE.Vector3(0, 0, -0.012));
    this.fpvCam.rotation.set(0, 0, 0);
    this.applySelection();
    this.place();
  }

  private buildSensor(s: Sensor): SensorRig {
    const color = KIND_COLOR[s.kind];
    const mount = new THREE.Group();
    mount.position.copy(b2t(s.pos, MM));
    const dir = b2t(s.dir).normalize();
    if (dir.lengthSq() === 0) dir.set(0, 0, -1);
    mount.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.016, 0.006, 0.012),
      new THREE.MeshStandardMaterial({ color, roughness: 0.5, emissive: color, emissiveIntensity: 0.15 }),
    );
    body.userData.pick = `sensor:${s.id}`;
    body.castShadow = true;

    const half = THREE.MathUtils.degToRad(Math.min(s.fov, 170) / 2);
    const h = s.range;
    const geo = new THREE.ConeGeometry(Math.tan(half) * h, h, s.kind === "camera" ? 4 : 32, 1, true);
    geo.translate(0, -h / 2, 0); // apex at the sensor, opening along -Y (the mount turns -Y onto `dir`)
    if (s.kind === "camera") geo.rotateY(Math.PI / 4);
    const cone = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.035, side: THREE.DoubleSide, depthWrite: false }),
    );
    cone.renderOrder = 2;
    cone.layers.set(1);
    mount.add(body, cone);
    this.tilt.add(mount);

    const ray = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }),
    );
    ray.visible = false;
    ray.layers.set(1);
    ray.frustumCulled = false;
    this.scene.add(ray);
    return { sensor: s, mount, body, cone, ray };
  }

  // ---------------------------------------------------------------- options

  select(id: string | null) {
    this.dirty = true;
    this.selected = id;
    this.applySelection();
  }

  private applySelection() {
    const sel = this.selected;
    for (const r of this.rigs) {
      const on = sel === `sensor:${r.sensor.id}`;
      (r.cone.material as THREE.MeshBasicMaterial).opacity = !this.showCones ? 0 : on ? 0.22 : sel ? 0.015 : 0.035;
      r.cone.visible = this.showCones || on;
      (r.body.material as THREE.MeshStandardMaterial).emissiveIntensity = on ? 1.2 : 0.15;
      if (on && !this.showCones) (r.cone.material as THREE.MeshBasicMaterial).opacity = 0.28;
    }
    for (const [id, m] of this.motorMeshes) {
      (m.material as THREE.MeshStandardMaterial).emissive.setHex(sel === `motor:${id}` ? 0xd7a24a : 0x000000);
    }
  }

  setCones(on: boolean) {
    this.dirty = true;
    this.showCones = on;
    this.applySelection();
  }

  setFollow(on: boolean) {
    this.dirty = true;
    this.follow = on;
  }

  setView(v: View, instant = false) {
    this.dirty = true;
    if (!instant) this.animUntil = performance.now() + 500;
    const c = this.drone.position.clone();
    const offsets: Record<View, THREE.Vector3> = {
      iso: new THREE.Vector3(0.42, 0.32, 0.5),
      top: new THREE.Vector3(0, 0.75, 0.0001),
      front: new THREE.Vector3(0, 0.05, -0.65),
      side: new THREE.Vector3(0.65, 0.05, 0),
    };
    const to = c.clone().add(offsets[v]);
    if (instant) {
      this.camera.position.copy(to);
      this.controls.target.copy(c);
      return;
    }
    const from = this.camera.position.clone();
    const tFrom = this.controls.target.clone();
    const start = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 450);
      const e = 1 - Math.pow(1 - k, 3);
      this.camera.position.lerpVectors(from, to, e);
      this.controls.target.lerpVectors(tFrom, c, e);
      if (k < 1) requestAnimationFrame(step);
    };
    step();
  }

  frameMission() {
    this.dirty = true;
    const a = this.mission?.area ?? 10;
    this.camera.position.set(a * 0.55, a * 0.6, a * 0.75);
    this.controls.target.set(0, 0, -a * 0.1);
  }

  // ---------------------------------------------------------------- CAD model

  async loadModel(url: string, ext: string): Promise<CadPart[]> {
    let obj: THREE.Object3D;
    let zUp = false;
    if (ext === "stl") {
      const geo = await new STLLoader().loadAsync(url);
      geo.computeVertexNormals();
      obj = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x8a94a3, roughness: 0.55, metalness: 0.3 }));
      zUp = true;
    } else if (ext === "obj") {
      obj = await new OBJLoader().loadAsync(url);
      zUp = true;
    } else {
      obj = (await new GLTFLoader().loadAsync(url)).scene;
    }
    obj.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = o.receiveShadow = true;
    });
    const wrap = new THREE.Group();
    if (zUp) obj.rotation.x = -Math.PI / 2;
    wrap.add(obj);
    // GLBs from tools/cad_to_glb.py are already in metres with the origin at the frame centre.
    const aligned = !!obj.userData?.hangarAligned;
    let box = new THREE.Box3().setFromObject(wrap);
    if (!aligned) {
      const size = box.getSize(new THREE.Vector3());
      if (Math.max(size.x, size.y, size.z) > 5) wrap.scale.setScalar(MM); // CAD exports are usually in mm
      box = new THREE.Box3().setFromObject(wrap);
      wrap.position.sub(box.getCenter(new THREE.Vector3()));
      box = new THREE.Box3().setFromObject(wrap);
    }
    this.gear = Math.max(0.01, -box.min.y);

    // Propellers exported as their own nodes spin with their motor's direction.
    this.cadProps = [];
    obj.traverse((o) => {
      if (!o.userData?.prop) return;
      const p = o.position;
      const m = this.spec?.motors.reduce((best, mm) => {
        const q = b2t(mm.pos, MM);
        const d = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
        return d < best.d ? { d, spin: mm.spin } : best;
      }, { d: Infinity, spin: "ccw" as "cw" | "ccw" });
      this.cadProps.push({ mesh: o, dir: m?.spin === "cw" ? -1 : 1 });
    });

    this.cad.clear();
    this.cad.add(wrap);
    this.frame.visible = false;

    const parts: CadPart[] = [];
    const seen = new Set<string>();
    obj.traverse((o) => {
      const name = (typeof o.userData?.label === "string" ? o.userData.label : o.name)?.trim();
      if (!name || seen.has(name)) return;
      seen.add(name);
      const hit = CAD_KEYWORDS.find(([re]) => re.test(name));
      if (hit) parts.push({ name, kind: hit[1] });
    });
    this.dirty = true;
    return parts;
  }

  clearModel() {
    this.dirty = true;
    this.cad.clear();
    this.cadProps = [];
    this.gear = 0.045;
    this.frame.visible = true;
  }

  // ---------------------------------------------------------------- flight preview

  /** Feed MAVLink state; `null` returns to the kinematic preview. */
  setLive(l: LiveState | null) {
    this.dirty = true;
    if (!l) {
      if (this.live) {
        this.live = null;
        this.truth.visible = false;
        this.reset();
      }
      return;
    }
    if (!this.live) {
      session.reset();
      this.trailPts = [];
      this.updateTrail();
    }
    // While disarmed the current heading becomes the mission frame (same as mission/main.py).
    if (!l.armed) this.liveYaw0 = l.yaw;
    if (l.armed && !this.liveWasArmed) {
      this.trailPts = [];
      this.t = 0;
    }
    this.liveWasArmed = l.armed;
    this.live = l;
  }

  private updateTrail() {
    if (this.trailPts.length > TRAIL_MAX) this.trailPts.splice(0, this.trailPts.length - TRAIL_MAX);
    const attr = this.trail.geometry.getAttribute("position") as THREE.BufferAttribute;
    this.trailPts.forEach((p, i) => attr.setXYZ(i, p.x, p.y, p.z));
    attr.needsUpdate = true;
    this.trail.geometry.setDrawRange(0, this.trailPts.length);
    this.trail.geometry.computeBoundingSphere();
  }

  get isLive() {
    return this.live !== null;
  }

  /** NED → mission frame (x right, y forward of the take-off heading) → three.js. */
  private nedToWorld(n: number, e: number, up: number) {
    const c = Math.cos(this.liveYaw0);
    const s = Math.sin(this.liveYaw0);
    const y = n * c + e * s;
    const x = -n * s + e * c;
    return new THREE.Vector3(x, up, -y);
  }

  private stepLive(dt: number) {
    const l = this.live!;
    const target = this.nedToWorld(l.north, l.east, Math.max(0, -l.down));
    const k = 1 - Math.exp(-12 * dt);
    this.pos.lerp(target, k);
    const yaw = -(l.yaw - this.liveYaw0);
    const dy = Math.atan2(Math.sin(yaw - this.yaw), Math.cos(yaw - this.yaw));
    this.yaw += dy * k;
    this.tilt.rotation.x = l.pitch;
    this.tilt.rotation.z = -l.roll;
    const v = this.nedToWorld(l.vn, l.ve, 0);
    this.vel.set(v.x, 0, v.z);
    if (l.armed) this.t += dt;

    if (l.true_north !== null && l.true_east !== null) {
      this.truth.position.copy(this.nedToWorld(l.true_north, l.true_east, 0.006));
      this.truth.visible = true;
    }
    if (l.armed && this.t % 0.05 < dt) {
      this.trailPts.push(this.pos.clone().setY(this.pos.y + this.gear));
      this.updateTrail();
    }
  }

  play() {
    if (this.live || !this.spec || !this.mission) return;
    session.play();
  }

  reset() {
    this.dirty = true;
    session.reset();
    this.trailPts = [];
    this.updateTrail();
    this.place();
  }

  get flying() {
    return !this.live && session.flying;
  }

  /** Show the drone camera in this element's rectangle (null hides it). */
  setFpvElement(el: HTMLElement | null) {
    this.dirty = true;
    this.fpvEl = el;
  }

  private livePose(): Pose {
    return { n: -this.pos.z, e: this.pos.x, u: this.pos.y, yaw: -this.yaw, pitch: -this.tilt.rotation.x, roll: -this.tilt.rotation.z };
  }

  /** Put the drone where the session (preview) or the flight controller (live) says it is. */
  private place(f?: Frame) {
    if (!this.live) {
      f ??= session.view();
      this.pos.set(f.e, f.u, -f.n);
      this.yaw = -f.yaw;
      this.vel.set(f.ve, f.vu, -f.vn);
      this.t = f.t;
      this.tilt.rotation.set(-f.pitch, 0, -f.roll);
    }
    this.drone.position.copy(this.pos);
    this.drone.position.y += this.gear; // frame origin above the skids
    this.drone.rotation.y = this.yaw;
  }

  /** Sensor rays from the current pose, using the echoes of the last reading. */
  private drawRays(p: Pose, echoes: Record<string, Echo>, active: boolean) {
    const out: Record<string, number | null> = {};
    for (const r of this.rigs) {
      const s = r.sensor;
      const e = echoes[s.id];
      if (s.kind === "camera" || !e) {
        r.ray.visible = false;
        continue;
      }
      out[s.id] = e.d;
      const o = sensorOrigin(s, p);
      const w = bodyToWorld(e.dir, p.yaw, p.pitch, p.roll);
      const len = e.d ?? s.range;
      const from = new THREE.Vector3(o[1], o[2], -o[0]);
      const to = new THREE.Vector3(o[1] + w[1] * len, o[2] + w[2] * len, -(o[0] + w[0] * len));
      r.ray.geometry.setFromPoints([from, to]);
      const close = e.d !== null && this.mission && s.kind !== "flow" && e.d < this.mission.safety;
      const mat = r.ray.material as THREE.LineBasicMaterial;
      mat.color.setHex(close ? 0xf25f5c : KIND_COLOR[s.kind]);
      mat.opacity = e.d !== null ? 0.95 : 0.25;
      r.ray.visible = active || this.selected === `sensor:${s.id}`;
    }
    return out;
  }

  /** Trail, route, look-ahead point and mapped obstacle cells of the preview flight. */
  private drawFlight(f: Frame) {
    const frames = session.frames;
    const upto = session.viewT;
    // Trail.
    const tKey = `${frames.length}:${upto === null ? "live" : upto.toFixed(1)}`;
    if (tKey !== this.trailKey) {
      this.trailKey = tKey;
      this.trailPts = [];
      for (const fr of frames) {
        if (upto !== null && fr.t > upto) break;
        this.trailPts.push(new THREE.Vector3(fr.e, fr.u + this.gear, -fr.n));
      }
      this.updateTrail();
    }
    // Route.
    const showRoute = f.route >= 0 && (f.phase === "FLY" || f.phase === "HOLD" || f.phase === "TURN");
    const ri = showRoute ? f.route : -1;
    if (ri !== this.routeKey) {
      this.routeKey = ri;
      const pts = ri >= 0 ? session.routes[ri].map(([n, e]) => new THREE.Vector3(e, (this.mission?.altitude ?? 1.5) + this.gear, -n)) : [];
      this.routeLine.geometry.dispose();
      this.routeLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
      this.routeLine.computeLineDistances();
    }
    this.routeLine.visible = ri >= 0;
    this.carrotMesh.visible = showRoute && !!f.carrot;
    if (f.carrot) this.carrotMesh.position.set(f.carrot[1], f.u + this.gear, -f.carrot[0]);
    // Mapped obstacle cells (what the drone knows).
    const map = session.ap?.map;
    const cKey = `${map?.version ?? -1}:${upto === null ? "live" : upto.toFixed(1)}`;
    if (cKey !== this.cellsKey) {
      this.cellsKey = cKey;
      const m = new THREE.Matrix4();
      let i = 0;
      if (map) {
        for (const [k, at] of map.occAt) {
          if (i >= 20000) break;
          if (upto !== null ? at > upto : !map.isOccupied(k)) continue;
          const n = (Math.floor(k / 65536) - 32768) * 0.1;
          const e = ((k % 65536) - 32768) * 0.1;
          m.makeTranslation(e, 0.008, -n);
          this.cells.setMatrixAt(i++, m);
        }
      }
      this.cells.count = i;
      this.cells.instanceMatrix.needsUpdate = true;
    }
  }

  // ---------------------------------------------------------------- loop & input

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;

    // Skip the frame entirely when nothing moves: no flight, no live FC, no camera motion.
    const busy = !!this.live || (session.flying && !session.paused) || now < this.animUntil;
    let controlsDone = false;
    if (!busy && !this.dirty) {
      if (!this.controls.update()) return;
      controlsDone = true;
    }
    this.dirty = false;

    let echoes: Record<string, Echo>;
    let active: boolean;
    if (this.live) {
      this.stepLive(dt);
      this.place();
      const p = this.livePose();
      echoes = this.spec ? sense(this.spec.sensors, sensePose(p), this.solids, false) : {};
      active = this.live.armed;
      this.ranges = this.drawRays(p, echoes, active);
      this.routeLine.visible = this.carrotMesh.visible = false;
      this.cells.count = 0;
    } else {
      const f = session.view();
      this.place(f);
      echoes = f.echoes;
      active = session.flying || session.viewT !== null;
      this.ranges = this.drawRays(f, echoes, active);
      this.drawFlight(f);
    }

    if (this.live && now - this.lastRangesOut > 100) {
      this.lastRangesOut = now;
      this.onRanges(this.ranges);
    }

    const spin = (this.live ? this.live.armed : session.flying && this.pos.y > 0.001 || session.phase === "TAKEOFF") ? 55 : 0;
    for (const p of this.props) p.mesh.rotation.y += p.dir * spin * dt;
    for (const p of this.cadProps) p.mesh.rotation.y += p.dir * spin * dt;

    const pulse = this.targetMarker.getObjectByName("pulse");
    if (pulse && busy) {
      const k = (now / 1400) % 1;
      pulse.scale.setScalar(1 + k * 1.6);
      ((pulse as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.5 * (1 - k);
    }

    // Shadows follow the drone, so a large mission area still gets crisp shadows near it.
    this.sun.target.position.set(this.pos.x, 0, this.pos.z);
    this.sun.position.set(this.pos.x + 4, 9, this.pos.z + 3);

    if (this.follow) {
      const goal = this.drone.position;
      const delta = goal.clone().sub(this.controls.target);
      this.controls.target.add(delta);
      this.camera.position.add(delta);
    }
    if (!controlsDone) this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.renderFpv();

    if (this.live && now - this.lastEmit > 100) {
      this.lastEmit = now;
      const m = this.mission;
      const dx = m ? m.target[0] - this.pos.x : 0;
      const dy = m ? m.target[1] + this.pos.z : 0;
      const l = this.live;
      const drift =
        l.true_north !== null && l.true_east !== null ? Math.hypot(l.north - l.true_north, l.east - l.true_east) : null;
      this.onTelemetry({
        source: "live",
        phase: l.armed ? l.mode : "DISARMED",
        mode: l.mode,
        armed: l.armed,
        battery: l.battery_v,
        drift,
        t: this.t,
        alt: this.pos.y,
        dist: Math.hypot(dx, dy),
        heading: ((-THREE.MathUtils.radToDeg(this.yaw) % 360) + 360) % 360,
        speed: Math.hypot(this.vel.x, this.vel.z),
        x: this.pos.x,
        y: -this.pos.z,
        ranges: this.ranges,
        blockedBy: [],
      });
    }
  };

  private renderFpv() {
    const el = this.fpvEl;
    if (!el || !el.isConnected || !this.spec) return;
    const cr = this.renderer.domElement.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return;
    const x = r.left - cr.left;
    const y = cr.bottom - r.bottom;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(x, y, r.width, r.height);
    this.renderer.setViewport(x, y, r.width, r.height);
    this.fpvCam.aspect = r.width / r.height;
    this.fpvCam.updateProjectionMatrix();
    this.renderer.render(this.scene, this.fpvCam);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, cr.width, cr.height);
  }

  private resize() {
    this.dirty = true;
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private bindPointer() {
    const el = this.renderer.domElement;
    let down: { x: number; y: number } | null = null;
    el.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
    el.addEventListener("pointerup", (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
      const r = el.getBoundingClientRect();
      const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      this.raycaster.setFromCamera(ndc, this.camera);
      this.raycaster.far = Infinity;

      const pickables: THREE.Object3D[] = [...this.rigs.map((x) => x.body), ...this.motorMeshes.values()];
      const hit = this.raycaster.intersectObjects(pickables, false)[0];
      if (hit) {
        const id = hit.object.userData.pick as string;
        this.select(id);
        this.onSelect(id);
        return;
      }
      if (this.flying || !this.mission) {
        this.select(null);
        this.onSelect(null);
        return;
      }
      const g = this.raycaster.intersectObject(this.ground, false)[0];
      if (g) {
        const h = this.mission.area / 2;
        const x = THREE.MathUtils.clamp(g.point.x, -h, h);
        const y = THREE.MathUtils.clamp(-g.point.z, -h, h);
        this.onPickTarget(Math.round(x * 20) / 20, Math.round(y * 20) / 20);
      }
    });
  }
}
