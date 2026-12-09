/**
 * Mission Control's 3D views, all drawn by one WebGL canvas into the rectangles of their panels:
 *  - map:   what the drone has seen — depth-camera voxels coloured by height, flown path, route,
 *           sensor rays, the drone, and (optionally) the true obstacles as ghosts;
 *  - fpv:   the forward camera;
 *  - depth: the same camera as a depth image (turbo colours, 0 – 8 m).
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { FrameGate } from "../../sim/frameGate";
import type { DroneSpec, MissionSpec } from "../../core/drone";
import { session, type Frame } from "../../sim/session";
import { CAM_H, CAM_RANGE, CAM_W, sensePose, sensorOrigin } from "../../sim/sensors/sensors";
import { DAY_LUX, LIGHTS } from "../../sim/physics/env";
import { fx as fxOn, realismStore } from "../../sim/realism";
import { bodyToWorld } from "../../sim/world";
import { buildFloorZones, buildObstacles, groundTexture } from "../scene3d/worldMeshes";

export type MapCam = "chase" | "orbit" | "top";

export interface McLayers {
  voxels: boolean;
  truth: boolean;
  route: boolean;
  rays: boolean;
  cut: number; // hide voxels above this height, m
  depthModel: boolean; // depth panel: Hailo model output (true) or exact depth
  camFx: boolean; // drone camera: jello / blur / exposure / noise
}

/** Drone camera after the sensor: rolling-shutter jello, blur, exposure, noise, mains flicker. */
const POST_VERT = /* glsl */ `
varying vec2 vUv;
void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const POST_FRAG = /* glsl */ `
uniform sampler2D tex;
uniform vec2 res;
uniform float jAmp, jCycles, jPhase, blur, expo, noise, time, flicker;
varying vec2 vUv;
float rnd(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main(){
  vec2 uv = vUv;
  float row = 1.0 - uv.y; // the sensor reads top → bottom
  float ph = 6.2831853 * jCycles * row + jPhase;
  uv.x += jAmp * sin(ph);
  uv.y += 0.6 * jAmp * res.x / res.y * sin(ph * 0.93 + 1.1);
  vec3 c = vec3(0.0);
  if (blur < 0.35) c = texture2D(tex, uv).rgb;
  else {
    vec2 px = blur / res;
    float w = 0.0;
    for (int i = 0; i < 16; i++) {
      float a = float(i) * 2.39996;
      float r = sqrt((float(i) + 0.5) / 16.0);
      vec2 o = vec2(cos(a), sin(a)) * r * px;
      c += texture2D(tex, uv + o).rgb;
      w += 1.0;
    }
    c /= w;
  }
  c *= expo;
  c *= 1.0 - flicker * 0.22 * (0.5 + 0.5 * sin(row * 6.2831853 * 2.5 - time * 9.0));
  c += (rnd(floor(vUv * res) + fract(time) * 91.7) - 0.5) * noise * 2.0;
  c = c / (1.0 + max(c - 1.0, 0.0)); // soft highlight roll-off
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
  #include <colorspace_fragment>
}`;
const MODEL_DEPTH_FRAG = /* glsl */ `
uniform sampler2D tex;
varying vec2 vUv;
vec3 turbo(float x){
  const vec4 kR = vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234);
  const vec4 kG = vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333);
  const vec4 kB = vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771);
  const vec2 kR2 = vec2(-152.94239396, 59.28637943);
  const vec2 kG2 = vec2(4.27729857, 2.82956604);
  const vec2 kB2 = vec2(-89.90310912, 27.34824973);
  x = clamp(x, 0.0, 1.0);
  vec4 v4 = vec4(1.0, x, x * x, x * x * x);
  vec2 v2 = v4.zw * v4.z;
  return vec3(dot(v4, kR) + dot(v2, kR2), dot(v4, kG) + dot(v2, kG2), dot(v4, kB) + dot(v2, kB2));
}
void main(){
  vec4 t = texture2D(tex, vUv);
  vec3 c = t.g < 0.5 ? vec3(0.03, 0.03, 0.05) : turbo(1.0 - t.r);
  gl_FragColor = vec4(c, 1.0);
  #include <colorspace_fragment>
}`;

const VOXEL_VERT = /* glsl */ `
attribute float vtime;
uniform float tNow, cut, scale;
varying vec3 col;
vec3 hue(float x){return clamp(vec3(1.6*x+.15,1.2-abs(2.0*x-1.0)*.9,1.15-1.5*x),0.,1.);}
void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  if (vtime > tNow || position.y > cut) gl_Position = vec4(9.0, 9.0, 9.0, 1.0);
  gl_PointSize = clamp(scale * 0.1 / -mv.z, 1.0, 40.0);
  float sh = .72 + .28 * fract(sin(dot(floor(position * 10.0), vec3(12.9, 78.2, 37.7))) * 4375.5);
  col = hue(position.y / 2.6) * sh;
}`;
const VOXEL_FRAG = /* glsl */ `
varying vec3 col;
void main(){ gl_FragColor = vec4(col, 1.0); }`;

const DEPTH_VERT = /* glsl */ `
varying vec3 vView;
void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vView = mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;
const DEPTH_FRAG = /* glsl */ `
varying vec3 vView;
uniform float range;
vec3 turbo(float x){
  const vec4 kR = vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234);
  const vec4 kG = vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333);
  const vec4 kB = vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771);
  const vec2 kR2 = vec2(-152.94239396, 59.28637943);
  const vec2 kG2 = vec2(4.27729857, 2.82956604);
  const vec2 kB2 = vec2(-89.90310912, 27.34824973);
  x = clamp(x, 0.0, 1.0);
  vec4 v4 = vec4(1.0, x, x * x, x * x * x);
  vec2 v2 = v4.zw * v4.z;
  return vec3(dot(v4, kR) + dot(v2, kR2), dot(v4, kG) + dot(v2, kG2), dot(v4, kB) + dot(v2, kB2));
}
void main(){
  float x = length(vView) / range; // per fragment: large triangles (the ground) stay correct
  gl_FragColor = x > 1.0 ? vec4(0.03, 0.03, 0.05, 1.0) : vec4(turbo(1.0 - x), 1.0);
}`;

const n2t = (n: number, e: number, u: number) => new THREE.Vector3(e, u, -n);

export class MissionControlScene {
  private renderer: THREE.WebGLRenderer;
  private raf = 0;
  private views: { map?: HTMLElement; fpv?: HTMLElement; depth?: HTMLElement } = {};
  layers: McLayers = { voxels: true, truth: false, route: true, rays: true, cut: 2.6, depthModel: true, camFx: true };
  mapCam: MapCam = "chase";

  // Map scene: what the drone knows.
  private map = new THREE.Scene();
  private mapCamera = new THREE.PerspectiveCamera(50, 1, 0.05, 400);
  private controls: OrbitControls | null = null;
  private voxels: THREE.Points;
  private voxelMat: THREE.ShaderMaterial;
  private voxelVer = -1;
  private truth = new THREE.Group();
  private trail: THREE.Line;
  private trueTrail: THREE.Line;
  private ghost: THREE.Mesh;
  private route: THREE.Line;
  private routeIdx = -2;
  private carrot: THREE.Mesh;
  private marker = new THREE.Group();
  private rays: THREE.LineSegments;
  private target = new THREE.Group();
  private grid = new THREE.Group();
  private trailKey = "";

  // World scene: what is really there (FPV and depth).
  private world = new THREE.Scene();
  private fpvCam = new THREE.PerspectiveCamera(59, 16 / 9, 0.03, 200);
  private depthMat = new THREE.ShaderMaterial({ vertexShader: DEPTH_VERT, fragmentShader: DEPTH_FRAG, uniforms: { range: { value: CAM_RANGE } } });
  private worldObstacles = new THREE.Group();
  private ground: THREE.Mesh;
  private hemi: THREE.HemisphereLight;
  private sun: THREE.DirectionalLight;
  private lightKey = "";
  // Camera post-processing and the model-depth view.
  private rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
  private post = new THREE.Scene();
  private postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private postMat: THREE.ShaderMaterial;
  private depthScene = new THREE.Scene();
  private depthTex: THREE.DataTexture;
  private depthData = new Uint8Array(CAM_W * CAM_H * 4);
  private depthRef: unknown = null;

  private spec: DroneSpec | null = null;
  private mission: MissionSpec | null = null;
  private lastCamPos = new THREE.Vector3();
  private chaseYaw = 0;

  constructor(private canvasHost: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.setClearColor(0x000000, 0);
    const c = this.renderer.domElement;
    c.className = "mc-gl";
    canvasHost.appendChild(c);

    // --- map scene
    this.map.background = new THREE.Color(0x0d0f11);
    this.voxelMat = new THREE.ShaderMaterial({
      vertexShader: VOXEL_VERT,
      fragmentShader: VOXEL_FRAG,
      uniforms: { tNow: { value: 0 }, cut: { value: 2.6 }, scale: { value: 600 } },
    });
    const vg = new THREE.BufferGeometry();
    vg.setAttribute("position", new THREE.BufferAttribute(session.voxels.pos, 3));
    vg.setAttribute("vtime", new THREE.BufferAttribute(session.voxels.time, 1));
    vg.setDrawRange(0, 0);
    this.voxels = new THREE.Points(vg, this.voxelMat);
    this.voxels.frustumCulled = false;

    const tg = new THREE.BufferGeometry();
    tg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(8000 * 3), 3));
    tg.setDrawRange(0, 0);
    this.trail = new THREE.Line(tg, new THREE.LineBasicMaterial({ color: 0xffd24a }));
    this.trail.frustumCulled = false;
    const ttg = new THREE.BufferGeometry();
    ttg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(8000 * 3), 3));
    ttg.setDrawRange(0, 0);
    this.trueTrail = new THREE.Line(ttg, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }));
    this.trueTrail.frustumCulled = false;
    this.ghost = new THREE.Mesh(
      new THREE.RingGeometry(0.12, 0.16, 32).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthTest: false }),
    );
    this.route = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: 0x3dd6f5, dashSize: 0.15, gapSize: 0.1 }));
    this.route.frustumCulled = false;
    this.carrot = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 10), new THREE.MeshBasicMaterial({ color: 0x3dd6f5 }));
    this.rays = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9 }),
    );
    this.rays.frustumCulled = false;

    // Drone marker: body cross + heading arrow.
    const mk = new THREE.MeshBasicMaterial({ color: 0x4fc1ff });
    const arm1 = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.02, 0.03), mk);
    arm1.rotation.y = Math.PI / 4;
    const arm2 = arm1.clone();
    arm2.rotation.y = -Math.PI / 4;
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.22, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    nose.rotation.x = -Math.PI / 2;
    nose.position.z = -0.25;
    const halo = new THREE.Mesh(
      new THREE.RingGeometry(0.22, 0.25, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x4fc1ff, transparent: true, opacity: 0.6, side: THREE.DoubleSide }),
    );
    this.marker.add(arm1, arm2, nose, halo);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.16, 0.22, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffb020, side: THREE.DoubleSide }),
    );
    ring.position.y = 0.01;
    const stem = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
      new THREE.LineDashedMaterial({ color: 0xffb020, dashSize: 0.08, gapSize: 0.06 }),
    );
    stem.computeLineDistances();
    stem.name = "stem";
    this.target.add(ring, stem);

    this.map.add(this.grid, this.voxels, this.truth, this.trail, this.trueTrail, this.route, this.carrot, this.rays, this.marker, this.ghost, this.target);

    // --- world scene
    this.world.background = new THREE.Color(0x9fb2c4);
    this.world.fog = new THREE.Fog(0x9fb2c4, 25, 120);
    this.hemi = new THREE.HemisphereLight(0xdfe9f3, 0x3b3a36, 1.1);
    this.world.add(this.hemi);
    const sun = new THREE.DirectionalLight(0xfff1dc, 1.8);
    this.sun = sun;
    sun.position.set(20, 40, 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera as THREE.OrthographicCamera;
    sc.left = sc.bottom = -25;
    sc.right = sc.top = 25;
    sc.far = 120;
    this.world.add(sun);
    const tex = groundTexture();
    tex.repeat.set(200, 200);
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardMaterial({ map: tex, roughness: 1 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.world.add(this.ground, this.worldObstacles, this.fpvCam, sun.target);

    this.postMat = new THREE.ShaderMaterial({
      vertexShader: POST_VERT,
      fragmentShader: POST_FRAG,
      uniforms: {
        tex: { value: this.rt.texture },
        res: { value: new THREE.Vector2(640, 360) },
        jAmp: { value: 0 },
        jCycles: { value: 0 },
        jPhase: { value: 0 },
        blur: { value: 0 },
        expo: { value: 1 },
        noise: { value: 0 },
        time: { value: 0 },
        flicker: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMat);
    quad.frustumCulled = false;
    this.post.add(quad);
    this.depthTex = new THREE.DataTexture(this.depthData, CAM_W, CAM_H, THREE.RGBAFormat);
    this.depthTex.magFilter = this.depthTex.minFilter = THREE.LinearFilter;
    this.depthTex.needsUpdate = true;
    const dq = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({ vertexShader: POST_VERT, fragmentShader: MODEL_DEPTH_FRAG, uniforms: { tex: { value: this.depthTex } }, depthTest: false, depthWrite: false }),
    );
    dq.frustumCulled = false;
    this.depthScene.add(dq);

    this.loop();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.controls?.dispose();
    this.rt.dispose();
    this.depthTex.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  setViews(v: { map?: HTMLElement | null; fpv?: HTMLElement | null; depth?: HTMLElement | null }) {
    this.poke();
    const map = v.map ?? undefined;
    if (map && map !== this.views.map) {
      this.controls?.dispose();
      this.controls = new OrbitControls(this.mapCamera, map);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.1;
      this.controls.maxPolarAngle = Math.PI * 0.49;
      this.controls.enabled = this.mapCam === "orbit";
      for (const ev of ["pointerdown", "wheel"]) map.addEventListener(ev, this.poke, { passive: true });
      map.addEventListener("pointermove", (e) => e.buttons && this.poke(), { passive: true });
      map.addEventListener(
        "wheel",
        (e) => {
          if (this.mapCam !== "orbit") this.zoom = Math.max(0.3, Math.min(6, this.zoom * Math.exp(e.deltaY * 0.001)));
        },
        { passive: true },
      );
    }
    this.views = { map, fpv: v.fpv ?? undefined, depth: v.depth ?? undefined };
  }

  setScene(spec: DroneSpec | null, mission: MissionSpec | null) {
    this.spec = spec;
    if (mission !== this.mission) {
      this.mission = mission;
      this.truth.clear();
      this.worldObstacles.clear();
      this.grid.clear();
      if (mission) {
        const ghosts = buildObstacles(mission.obstacles, { edges: true });
        ghosts.traverse((o) => {
          if ((o as THREE.Mesh).isMesh)
            (o as THREE.Mesh).material = new THREE.MeshBasicMaterial({ color: 0xf25f5c, transparent: true, opacity: 0.08, depthWrite: false });
        });
        this.truth.add(...ghosts.children);
        this.worldObstacles.add(...buildObstacles(mission.obstacles, { edges: false }).children);
        this.worldObstacles.add(...buildFloorZones(mission.floor ?? []).children);
        const a = mission.area;
        const g = new THREE.GridHelper(a, a, 0x2c3238, 0x1c2024);
        const h = a / 2;
        const border = new THREE.LineLoop(
          new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(-h, 0, -h),
            new THREE.Vector3(h, 0, -h),
            new THREE.Vector3(h, 0, h),
            new THREE.Vector3(-h, 0, h),
          ]),
          new THREE.LineBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.35 }),
        );
        this.grid.add(g, border);
        this.target.position.set(mission.target[0], 0, -mission.target[1]);
        (this.target.getObjectByName("stem") as THREE.Line).scale.y = mission.altitude;
      }
    }
    const cam = spec?.sensors.find((s) => s.kind === "camera");
    this.camPos = cam?.pos ?? [0, 46, 22];
  }
  private camPos: [number, number, number] = [0, 46, 22];

  setMapCam(m: MapCam) {
    this.poke();
    this.mapCam = m;
    if (!this.controls) return;
    this.controls.enabled = m === "orbit";
    if (m === "orbit") {
      const f = session.view();
      this.controls.target.set(f.e, f.u, -f.n);
    }
  }

  private zoom = 1;

  private updateMap(f: Frame) {
    const tNow = session.viewT ?? Infinity;
    const vx = session.voxels;
    if (vx.version !== this.voxelVer) {
      this.voxelVer = vx.version;
      const g = this.voxels.geometry;
      (g.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
      (g.getAttribute("vtime") as THREE.BufferAttribute).needsUpdate = true;
      g.setDrawRange(0, vx.count);
    }
    this.voxelMat.uniforms.tNow.value = tNow;
    this.voxelMat.uniforms.cut.value = this.layers.cut;
    this.voxels.visible = this.layers.voxels;
    this.truth.visible = this.layers.truth;

    // Trail up to now.
    const key = `${session.frames.length}:${session.viewT === null ? "l" : session.viewT.toFixed(1)}`;
    if (key !== this.trailKey) {
      this.trailKey = key;
      // Yellow: where the drone believes it flew (its map is built in this frame); white: the truth.
      const attr = this.trail.geometry.getAttribute("position") as THREE.BufferAttribute;
      const tattr = this.trueTrail.geometry.getAttribute("position") as THREE.BufferAttribute;
      let i = 0;
      for (const fr of session.frames) {
        if (fr.t > tNow || i >= 8000) break;
        attr.setXYZ(i, fr.est.e, fr.est.u, -fr.est.n);
        tattr.setXYZ(i++, fr.e, fr.u, -fr.n);
      }
      attr.needsUpdate = true;
      tattr.needsUpdate = true;
      this.trail.geometry.setDrawRange(0, i);
      this.trueTrail.geometry.setDrawRange(0, i);
    }

    // Route & look-ahead.
    const flyingPhase = f.phase === "FLY" || f.phase === "HOLD" || f.phase === "TURN";
    const ri = flyingPhase && this.layers.route ? f.route : -1;
    if (ri !== this.routeIdx) {
      this.routeIdx = ri;
      const alt = this.mission?.altitude ?? 1.5;
      const pts = ri >= 0 ? session.routes[ri].map(([n, e]) => n2t(n, e, alt)) : [];
      this.route.geometry.dispose();
      this.route.geometry = new THREE.BufferGeometry().setFromPoints(pts);
      this.route.computeLineDistances();
    }
    this.route.visible = ri >= 0;
    this.carrot.visible = ri >= 0 && !!f.carrot;
    if (f.carrot) this.carrot.position.copy(n2t(f.carrot[0], f.carrot[1], f.u));

    // Sensor rays.
    this.rays.visible = this.layers.rays && !!this.spec;
    if (this.rays.visible && this.spec) {
      const pos: number[] = [];
      const col: number[] = [];
      for (const s of this.spec.sensors) {
        const e = f.echoes[s.id];
        if (!e || s.kind === "camera" || s.kind === "flow") continue;
        const o = sensorOrigin(s, f);
        const w = bodyToWorld(e.dir, f.yaw, f.pitch, f.roll);
        const len = e.d ?? s.range;
        pos.push(o[1], o[2], -o[0], o[1] + w[1] * len, o[2] + w[2] * len, -(o[0] + w[0] * len));
        const close = e.d !== null && this.mission && e.d < this.mission.safety;
        const c = close ? [1, 0.3, 0.3] : e.d !== null ? [0.3, 0.85, 1] : [0.3, 0.4, 0.5];
        col.push(...c, ...c);
      }
      const g = this.rays.geometry;
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    }

    // Drone: at its own estimate (the map is in that frame); the ring shows where it really is.
    this.marker.position.set(f.est.e, f.est.u, -f.est.n);
    this.marker.rotation.set(0, -f.yaw, 0);
    this.ghost.visible = f.navErr > 0.03;
    this.ghost.position.set(f.e, f.u, -f.n);
    this.trueTrail.visible = session.frames.some((fr) => fr.navErr > 0.03);
  }

  private placeMapCamera(f: Frame, dt: number) {
    const drone = new THREE.Vector3(f.est.e, f.est.u, -f.est.n);
    if (this.mapCam === "orbit") {
      this.controls?.update();
      return;
    }
    if (this.mapCam === "top") {
      const want = drone.clone().add(new THREE.Vector3(0, 14 * this.zoom, 0.001));
      this.mapCamera.position.lerp(want, 1 - Math.exp(-6 * dt));
      this.mapCamera.lookAt(this.mapCamera.position.x, 0, this.mapCamera.position.z - 0.001);
      return;
    }
    // Chase: behind and above the drone, turning smoothly with its heading.
    const d = Math.atan2(Math.sin(f.yaw - this.chaseYaw), Math.cos(f.yaw - this.chaseYaw));
    this.chaseYaw += d * (1 - Math.exp(-2.5 * dt));
    // Forward in three.js coordinates for a heading clockwise from north.
    const fwd = new THREE.Vector3(Math.sin(this.chaseYaw), 0, -Math.cos(this.chaseYaw));
    const want = drone.clone().addScaledVector(fwd, -5.5 * this.zoom).add(new THREE.Vector3(0, 3.6 * this.zoom, 0));
    this.lastCamPos.lerp(want, this.lastCamPos.lengthSq() ? 1 - Math.exp(-4 * dt) : 1);
    this.mapCamera.position.copy(this.lastCamPos);
    this.mapCamera.lookAt(drone.clone().addScaledVector(fwd, 1.5));
  }

  private placeFpv(f: Frame) {
    const o = sensorOrigin({ pos: this.camPos } as never, sensePose(f));
    this.fpvCam.position.set(o[1], o[2], -o[0]);
    // Camera looks along body forward with the drone's attitude.
    const fw = bodyToWorld([0, 1, 0], f.yaw, f.pitch, f.roll);
    const up = bodyToWorld([0, 0, 1], f.yaw, f.pitch, f.roll);
    this.fpvCam.up.set(up[1], up[2], -up[0]);
    this.fpvCam.lookAt(o[1] + fw[1], o[2] + fw[2], -(o[0] + fw[0]));
  }

  private renderInto(el: HTMLElement | undefined, scene: THREE.Scene, cam: THREE.PerspectiveCamera, cr: DOMRect, aspect = true) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < cr.top || r.top > cr.bottom) return false;
    const x = r.left - cr.left;
    const y = cr.bottom - r.bottom;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(x, y, r.width, r.height);
    this.renderer.setViewport(x, y, r.width, r.height);
    if (aspect) {
      cam.aspect = r.width / r.height;
      cam.updateProjectionMatrix();
    }
    this.renderer.render(scene, cam);
    return true;
  }

  private last = performance.now();
  private gate = new FrameGate(250);
  /** Pointer/wheel activity on the map keeps it at full frame rate for a moment. */
  private interactUntil = 0;
  private poke = () => {
    this.interactUntil = performance.now() + 1200;
  };
  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    if (!this.gate.due(now, now < this.interactUntil)) return;
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const c = this.renderer.domElement;
    const host = this.canvasHost.getBoundingClientRect();
    if (c.width !== Math.round(host.width * this.renderer.getPixelRatio()) || c.height !== Math.round(host.height * this.renderer.getPixelRatio()))
      this.renderer.setSize(host.width, host.height, false);
    const cr = c.getBoundingClientRect();

    const f = session.view();
    this.updateMap(f);
    this.placeMapCamera(f, dt);
    this.placeFpv(f);

    // Scene backgrounds change the GL clear colour: reset it so everything outside the views stays transparent.
    this.renderer.setScissorTest(false);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.setScissorTest(true);
    this.renderInto(this.views.map, this.map, this.mapCamera, cr);
    this.world.overrideMaterial = null;
    this.updateLights(f);
    this.renderCamera(this.views.fpv, f, cr);
    if (this.layers.depthModel && this.updateModelDepth(f)) {
      this.renderInto(this.views.depth, this.depthScene, this.postCam as never, cr, false);
    } else {
      this.world.overrideMaterial = this.depthMat;
      const bg = this.world.background;
      const fog = this.world.fog;
      this.world.background = new THREE.Color(0x08080c);
      this.world.fog = null;
      this.renderInto(this.views.depth, this.world, this.fpvCam, cr);
      this.world.background = bg;
      this.world.fog = fog;
      this.world.overrideMaterial = null;
    }
    this.renderer.setScissorTest(false);
  };

  /** Light preset of the flight (or of the settings before a flight): sun, sky, colours, clouds. */
  private updateLights(f: Frame) {
    const cfg = session.flying || session.frames.length ? session.cfg : realismStore.get();
    const on = fxOn(cfg, "light");
    const preset = on ? cfg.p.light : "day";
    const L = LIGHTS[preset];
    const cloud = on ? f.light.cloud : 0;
    const key = `${preset}:${cloud.toFixed(2)}`;
    if (key === this.lightKey) return;
    this.lightKey = key;
    const el = (L.elev * Math.PI) / 180;
    const az = (L.az * Math.PI) / 180;
    const sunLux = L.sun * Math.sin(el) * (1 - 0.88 * cloud);
    const skyLux = L.sky * (1 - 0.35 * cloud);
    const rel = (sunLux + skyLux) / DAY_LUX;
    // Render physically relative to a sunny day; the camera's exposure brings it back (see renderCamera).
    this.sun.intensity = 1.8 * (sunLux / (DAY_LUX * 0.75));
    this.hemi.intensity = 1.1 * (skyLux / (DAY_LUX * 0.25));
    this.sun.position.set(Math.sin(az) * Math.cos(el) * 40, Math.sin(el) * 40, -Math.cos(az) * Math.cos(el) * 40);
    this.sun.color.set(preset === "dusk" ? 0xffa45c : 0xfff1dc);
    this.hemi.color.set(preset === "indoor" ? 0xf4f0e6 : preset === "dusk" ? 0x8a7aa8 : 0xdfe9f3);
    const bg = preset === "day" ? 0x9fb2c4 : preset === "overcast" ? 0xa3abb2 : preset === "dusk" ? 0x4c3f55 : 0x2a2b2e;
    const c = new THREE.Color(bg).multiplyScalar(Math.min(1, preset === "indoor" ? 1 : 0.35 + 0.65 * Math.min(1, rel)));
    (this.world.background as THREE.Color).copy(c);
    (this.world.fog as THREE.Fog).color.copy(c);
    this.sceneRel = Math.max(1e-4, rel);
  }
  private sceneRel = 1;

  /** The drone camera: render the world into a texture, then apply the sensor's effects. */
  private renderCamera(el: HTMLElement | undefined, f: Frame, cr: DOMRect) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < cr.top || r.top > cr.bottom) return;
    const pr = this.renderer.getPixelRatio();
    const w = Math.max(2, Math.round(r.width * pr));
    const h = Math.max(2, Math.round(r.height * pr));
    if (this.rt.width !== w || this.rt.height !== h) this.rt.setSize(w, h);
    this.fpvCam.aspect = r.width / r.height;
    this.fpvCam.updateProjectionMatrix();
    this.renderer.setScissorTest(false);
    this.renderer.setRenderTarget(this.rt);
    this.renderer.clear();
    this.renderer.render(this.world, this.fpvCam);
    this.renderer.setRenderTarget(null);
    const u = this.postMat.uniforms;
    const c = f.cam;
    const fxOnNow = this.layers.camFx;
    const k = r.width / 640; // effects are in pixels of a 640-px frame
    u.res.value.set(r.width, r.height);
    u.jAmp.value = fxOnNow ? (c.jelloPx * 1.0) / 640 : 0;
    u.jCycles.value = c.jelloCycles;
    u.jPhase.value = c.jelloPhase;
    u.blur.value = fxOnNow ? Math.min(14, c.blurPx * k * 1.2) : 0;
    // Auto-exposure can make up for down to ~1/1700 of daylight (1/30 s, gain 16); the rest stays dark.
    const gainMax = Math.max(1 / 1700, this.sceneRel);
    u.expo.value = (fxOnNow ? Math.min(12, Math.pow(2, c.ev)) : 1) / gainMax;
    u.noise.value = fxOnNow ? c.noise : 0;
    u.flicker.value = fxOnNow ? c.flicker : 0;
    u.time.value = f.t;
    const x = r.left - cr.left;
    const y = cr.bottom - r.bottom;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(x, y, r.width, r.height);
    this.renderer.setViewport(x, y, r.width, r.height);
    this.renderer.render(this.post, this.postCam);
  }

  /** Upload the latest model depth image; false if there is none yet. */
  private updateModelDepth(f: Frame) {
    const d = f.depth;
    if (!d) return false;
    if (d !== this.depthRef) {
      this.depthRef = d;
      const px = this.depthData;
      for (let j = 0; j < CAM_H; j++)
        for (let i = 0; i < CAM_W; i++) {
          const v = d.depth[j * CAM_W + i];
          const o = ((CAM_H - 1 - j) * CAM_W + i) * 4; // texture rows go bottom → top
          const ok = v < CAM_RANGE;
          px[o] = ok ? Math.round((v / CAM_RANGE) * 255) : 255;
          px[o + 1] = ok ? 255 : 0;
          px[o + 2] = 0;
          px[o + 3] = 255;
        }
      this.depthTex.needsUpdate = true;
    }
    return true;
  }
}
