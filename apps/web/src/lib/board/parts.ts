import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/** The materials every WorkSphere object is made of. The board and the page objects share them. */
export const ENAMEL = {
  TODO: 0x7d7e8b,
  IN_PROGRESS: 0x466fe5,
  BLOCKED: 0xc0444c,
  IN_REVIEW: 0xf2ca81,
  DONE: 0x59c09a,
} as const;

/** The board is midnight in both themes, so the statuses look the same wherever it stands. */
export const TRAY = 0x3d3d4a;
export const TRAY_FLOOR = 0x141419;
export const IVORY = 0xf4f0e8;

/** Fired enamel: solid colour under a thin clear coat. */
export function enamel(color: number): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.6,
    clearcoat: 0.35,
    clearcoatRoughness: 0.5,
  });
}

/** The tray: matt, slightly grained, never shiny. */
export function matt(color: number): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.68 });
}

export function metal(color = 0xc9ccc8): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.28, metalness: 0.9 });
}

export const TILE = { width: 0.92, height: 0.2, depth: 0.6 };

export function tileGeometry(): THREE.BufferGeometry {
  return new RoundedBoxGeometry(TILE.width, TILE.height, TILE.depth, 3, 0.05);
}

export function roundedRect(
  path: THREE.Shape | THREE.Path,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  path.moveTo(x + r, y);
  path.lineTo(x + w - r, y);
  path.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
  path.lineTo(x + w, y + h - r);
  path.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2, false);
  path.lineTo(x + r, y + h);
  path.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI, false);
  path.lineTo(x, y + r);
  path.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
}

export interface Well {
  x: number;
  z: number;
  width: number;
  depth: number;
}

/** A slab with wells milled into it, sitting on y = 0. */
export function createTray(
  width: number,
  depth: number,
  wells: Well[],
  body: THREE.Material,
  floor: THREE.Material,
  height = 0.36,
): THREE.Group {
  const shape = new THREE.Shape();
  roundedRect(shape, -width / 2, -depth / 2, width, depth, 0.32);
  for (const well of wells) {
    const hole = new THREE.Path();
    roundedRect(
      hole,
      well.x - well.width / 2,
      -well.z - well.depth / 2,
      well.width,
      well.depth,
      0.14,
    );
    shape.holes.push(hole);
  }
  const bevel = 0.06;
  const slab = new THREE.ExtrudeGeometry(shape, {
    depth: height - bevel * 2,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelOffset: -bevel,
    bevelSegments: 3,
    curveSegments: 10,
  });
  slab.rotateX(-Math.PI / 2);
  slab.translate(0, bevel, 0);
  const group = new THREE.Group();
  const top = new THREE.Mesh(slab, body);
  // Reaches almost to the edge and down to the ground, so no light shows under a dark tray
  const plate = new THREE.Shape();
  roundedRect(plate, -width / 2 + 0.03, -depth / 2 + 0.03, width - 0.06, depth - 0.06, 0.3);
  const base = new THREE.Mesh(
    new THREE.ExtrudeGeometry(plate, { depth: 0.07, bevelEnabled: false, curveSegments: 10 }),
    floor,
  );
  base.rotation.x = -Math.PI / 2;
  for (const mesh of [top, base]) {
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return group;
}

/** One key light from the back left, everywhere, so every object agrees on where the light is. */
export const KEY_LIGHT = new THREE.Vector3(-0.55, 1, -0.42).normalize();

export function addLight(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  radius: number,
): THREE.DirectionalLight {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.04).texture;
  room.dispose();
  pmrem.dispose();
  scene.environmentIntensity = 0.42;

  const key = new THREE.DirectionalLight(0xfff4e6, 1.9);
  key.position.copy(KEY_LIGHT).multiplyScalar(radius * 2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.012;
  const camera = key.shadow.camera;
  camera.left = camera.bottom = -radius;
  camera.right = camera.top = radius;
  camera.near = 0.1;
  camera.far = radius * 4;
  // A faint lavender edge from behind, so graphite stands off a near-black page
  const edge = new THREE.DirectionalLight(0xb9addf, 0.9);
  edge.position.set(0.8, 0.45, -1);
  scene.add(key, key.target, edge);
  return key;
}

export function createRenderer(canvas: HTMLCanvasElement): THREE.WebGLRenderer {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'low-power',
  });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.NeutralToneMapping;
  return renderer;
}
