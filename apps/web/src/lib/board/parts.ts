import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/** The materials every WorkSphere object is made of. The board and the page objects share them. */
export const ENAMEL = {
  TODO: 0x7b8581,
  IN_PROGRESS: 0x2f62c9,
  BLOCKED: 0xc8402f,
  IN_REVIEW: 0xe0a021,
  DONE: 0x2a8a56,
} as const;

export const TRAY = { light: 0xdfe1dc, dark: 0x474d51 };
export const TRAY_FLOOR = { light: 0xb4b8b1, dark: 0x25292c };
export const INK = 0x23282a;

/** Fired enamel: solid colour under a thin clear coat. */
export function enamel(color: number): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color,
    roughness: 0.42,
    clearcoat: 0.7,
    clearcoatRoughness: 0.22,
  });
}

/** The tray: matt, slightly grained, never shiny. */
export function matt(color: number): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: 0.82 });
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
  const base = new THREE.Mesh(new THREE.BoxGeometry(width - 0.5, 0.06, depth - 0.5), floor);
  base.position.y = 0.04;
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

  const key = new THREE.DirectionalLight(0xffffff, 2.3);
  key.position.copy(KEY_LIGHT).multiplyScalar(radius * 2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  const camera = key.shadow.camera;
  camera.left = camera.bottom = -radius;
  camera.right = camera.top = radius;
  camera.near = 0.1;
  camera.far = radius * 4;
  scene.add(key, key.target);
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
