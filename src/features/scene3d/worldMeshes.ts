import * as THREE from "three";
import type { FloorZone, Obstacle } from "../../core/drone";
import { buildWorld, type Solid } from "../../sim/world";

/** Obstacles from mission.yaml as meshes that match the simulator's collision shapes exactly
 *  (walls are cut around their doors and windows; closed windows are glass, closed doors wood). */
export function buildObstacles(obstacles: Obstacle[], opts: { edges: boolean }) {
  const g = new THREE.Group();
  const mats = {
    concrete: new THREE.MeshStandardMaterial({ color: 0x4a4744, roughness: 0.92 }),
    wall: new THREE.MeshStandardMaterial({ color: 0x5b4b40, roughness: 0.85 }),
    low: new THREE.MeshStandardMaterial({ color: 0x6b5d3f, roughness: 0.8 }),
    metal: new THREE.MeshStandardMaterial({ color: 0x8a9096, roughness: 0.35, metalness: 0.6 }),
    container: new THREE.MeshStandardMaterial({ color: 0x3f5f78, roughness: 0.55, metalness: 0.45 }),
    pillar: new THREE.MeshStandardMaterial({ color: 0x55606a, roughness: 0.7 }),
    tree: new THREE.MeshStandardMaterial({ color: 0x3e5b34, roughness: 0.95 }),
    brick: new THREE.MeshStandardMaterial({ color: 0x6e4a3c, roughness: 0.9 }),
    wood: new THREE.MeshStandardMaterial({ color: 0x7a5a3a, roughness: 0.75 }),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0xbfd9e6, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide,
    }),
  };
  const edgeMat = new THREE.LineBasicMaterial({ color: 0xf25f5c, transparent: true, opacity: 0.55 });
  const glassEdge = new THREE.LineBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.8 });
  const pick = (s: Solid) => {
    if (s.mat === "glass") return mats.glass;
    if (s.cls === "door") return mats.wood;
    if (s.cls === "tree") return mats.tree;
    if (s.cls === "pole" || s.cls === "fence") return mats.metal;
    if (s.cls === "container") return mats.container;
    if (s.cls === "pillar") return mats.pillar;
    if (s.cls === "building") return s.mat === "brick" ? mats.brick : mats.concrete;
    if (s.cls === "barrier" || s.h < 1.2) return mats.low;
    if (s.cls === "wall") return mats.wall;
    return s.mat === "wood" ? mats.wood : mats.concrete;
  };
  for (const s of buildWorld(obstacles).solids) {
    const h = s.h - s.z0;
    let mesh: THREE.Mesh;
    if (s.shape === "cylinder") {
      const r = s.hn;
      mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, Math.max(16, Math.round(r * 60))), pick(s));
    } else mesh = new THREE.Mesh(new THREE.BoxGeometry(2 * s.he, h, 2 * s.hn), pick(s));
    mesh.position.set(s.e, s.z0 + h / 2, -s.n);
    const glass = s.mat === "glass";
    mesh.castShadow = !glass;
    mesh.receiveShadow = !glass;
    mesh.userData.cls = s.cls;
    if (opts.edges || glass) mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry, 30), glass ? glassEdge : edgeMat));
    if (glass) mesh.renderOrder = 2;
    g.add(mesh);
  }
  return g;
}

/** Floor zones (optical-flow texture) as tinted patches: blue = uniform (flow slips), green = textured. */
export function buildFloorZones(zones: FloorZone[]) {
  const g = new THREE.Group();
  for (const z of zones) {
    const c = new THREE.Color().setHSL(0.58 - 0.3 * z.texture, 0.55, 0.42);
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(z.size[0], z.size[1]),
      new THREE.MeshStandardMaterial({ color: c, roughness: z.texture < 0.3 ? 0.15 : 0.95, metalness: z.texture < 0.3 ? 0.2 : 0, transparent: true, opacity: 0.55 }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(z.pos[0], 0.004, -z.pos[1]);
    m.receiveShadow = true;
    g.add(m);
  }
  return g;
}

/** A light ground texture with a 1 m grid (FPV / depth views). */
export function groundTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  g.fillStyle = "#3a3d3f";
  g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 2000; i++) {
    const v = 50 + Math.random() * 20;
    g.fillStyle = `rgb(${v},${v + 2},${v + 3})`;
    g.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  g.strokeStyle = "#55595c";
  g.lineWidth = 3;
  g.strokeRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
