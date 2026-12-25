/**
 * The objects at the top of each page, modelled from the same parts as the planning board.
 * `node art/render.mjs` renders them to public/art. They are pictures at run time, so a page
 * costs a few kilobytes and no 3D.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import {
  addLight,
  createRenderer,
  createTray,
  enamel,
  ENAMEL,
  INK,
  KEY_LIGHT,
  matt,
  metal,
  tileGeometry,
  TRAY,
  TRAY_FLOOR,
} from '../src/lib/board/parts';
import { BoardScene } from '../src/lib/board/scene';

type Theme = 'light' | 'dark';
interface Kit {
  tray: THREE.Material;
  floor: THREE.Material;
  ink: THREE.Material;
  steel: THREE.Material;
  color: Record<keyof typeof ENAMEL, THREE.Material>;
}

const at = <T extends THREE.Object3D>(object: T, x = 0, y = 0, z = 0): T => {
  object.position.set(x, y, z);
  return object;
};
const turn = <T extends THREE.Object3D>(object: T, x = 0, y = 0, z = 0): T => {
  object.rotation.set(x, y, z);
  return object;
};
const mesh = (geometry: THREE.BufferGeometry, material: THREE.Material) =>
  new THREE.Mesh(geometry, material);
const block = (w: number, h: number, d: number, material: THREE.Material, r = 0.05) =>
  mesh(new RoundedBoxGeometry(w, h, d, 4, r), material);
const cylinder = (r: number, h: number, material: THREE.Material, r2 = r) =>
  mesh(new THREE.CylinderGeometry(r2, r, h, 64), material);
const lathe = (points: Array<[number, number]>, material: THREE.Material) => {
  const curve = new THREE.CatmullRomCurve3(points.map(([x, y]) => new THREE.Vector3(x, y, 0)));
  // Always from the bottom up, or the surface faces inwards
  if (points[0]![1] > points.at(-1)![1]) curve.points.reverse();
  const smooth = curve.getPoints(90).map((p) => new THREE.Vector2(Math.max(p.x, 0), p.y));
  return mesh(new THREE.LatheGeometry(smooth, 72), material);
};
const group = (...children: THREE.Object3D[]) => new THREE.Group().add(...children);

const tile = (material: THREE.Material, scale = 1) => {
  const t = mesh(tileGeometry(), material);
  t.scale.setScalar(scale);
  return t;
};
const person = (material: THREE.Material) =>
  group(
    lathe(
      [
        [0, 0],
        [0.3, 0],
        [0.33, 0.05],
        [0.3, 0.12],
        [0.24, 0.3],
        [0.15, 0.55],
        [0.1, 0.66],
        [0, 0.68],
      ],
      material,
    ),
    at(mesh(new THREE.SphereGeometry(0.2, 48, 32), material), 0, 0.82, 0),
  );
const smallTray = (kit: Kit, width: number, depth: number, height = 0.3) =>
  createTray(
    width,
    depth,
    [{ x: 0, z: 0, width: width - 0.36, depth: depth - 0.36 }],
    kit.tray,
    kit.floor,
    height,
  );

const OBJECTS: Record<string, (kit: Kit) => THREE.Object3D> = {
  tasks: ({ color, ...kit }) =>
    group(
      smallTray({ color, ...kit }, 2.6, 1.7),
      ...[0, 1, 2].map((i) => at(tile(color.DONE, 1.05), -0.55, 0.18 + i * 0.22, -0.02)),
      at(tile(color.IN_PROGRESS, 1.05), 0.55, 0.18, -0.02),
      turn(at(tile(color.IN_REVIEW, 1.05), 0.62, 0.86, 0.1), 0.16, -0.35, -0.2),
    ),
  projects: (kit) =>
    group(
      ...(['DONE', 'IN_PROGRESS', 'TODO'] as const).flatMap((status, i) => [
        turn(at(smallTray(kit, 2.3, 1.55, 0.34), 0, i * 0.42, 0), 0, (i - 1) * 0.1, 0),
        ...(i === 2
          ? [
              at(tile(kit.color.DONE), -0.45, 0.42 * i + 0.2, 0.02),
              at(tile(kit.color.IN_PROGRESS), 0.5, 0.42 * i + 0.2, -0.05),
            ]
          : [
              turn(
                at(block(0.5, 0.14, 0.05, kit.color[status], 0.02), 0.4, i * 0.42 + 0.18, 0.79),
                0,
                (i - 1) * 0.1,
                0,
              ),
            ]),
      ]),
    ),
  analytics: (kit) => {
    const dial = group(
      cylinder(1.05, 0.24, kit.tray),
      at(cylinder(0.9, 0.02, kit.floor), 0, 0.125, 0),
    );
    for (let i = 0; i <= 24; i += 1) {
      const a = Math.PI * (1.25 - (i / 24) * 1.5);
      const long = i % 6 === 0;
      const mark = block(
        long ? 0.2 : 0.12,
        0.03,
        0.035,
        i > 18 ? kit.color.BLOCKED : kit.ink,
        0.01,
      );
      mark.position.set(Math.cos(a) * 0.76, 0.145, -Math.sin(a) * 0.76);
      mark.rotation.y = a;
      dial.add(mark);
    }
    const needle = block(0.72, 0.05, 0.06, kit.color.IN_PROGRESS, 0.02);
    const a = Math.PI * 0.36;
    needle.position.set(Math.cos(a) * 0.28, 0.2, -Math.sin(a) * 0.28);
    needle.rotation.y = a;
    dial.add(needle, at(cylinder(0.11, 0.14, kit.steel), 0, 0.2, 0));
    return group(
      at(turn(dial, 0.62, 0.25, 0), 0, 0.72, 0),
      at(turn(block(1.3, 0.2, 0.9, kit.tray), 0, 0.25, 0), 0, 0.1, -0.1),
    );
  },
  notifications: (kit) =>
    group(
      smallTray(kit, 2.1, 1.6),
      turn(
        at(
          group(
            lathe(
              [
                [0, 1.02],
                [0.2, 1],
                [0.34, 0.86],
                [0.39, 0.6],
                [0.43, 0.32],
                [0.58, 0.12],
                [0.62, 0.05],
                [0.57, 0],
                [0.4, 0.02],
              ],
              kit.color.IN_REVIEW,
            ),
            at(mesh(new THREE.SphereGeometry(0.15, 32, 24), kit.steel), 0, -0.03, 0),
            at(mesh(new THREE.TorusGeometry(0.11, 0.045, 20, 40), kit.steel), 0, 1.1, 0),
          ),
          -0.12,
          0.38,
          0,
        ),
        0,
        0.4,
        0.14,
      ),
      at(tile(kit.color.IN_PROGRESS, 0.6), 0.6, 0.14, 0.35),
    ),
  workflows: (kit) => {
    const rail = group(
      block(3.1, 0.12, 0.09, kit.steel, 0.03),
      at(block(3.1, 0.12, 0.09, kit.steel, 0.03), 0, 0, 0.62),
    );
    const arch = new THREE.Shape();
    arch.moveTo(-0.62, 0);
    arch.lineTo(-0.62, 0.55);
    arch.absarc(0, 0.55, 0.62, Math.PI, 0, true);
    arch.lineTo(0.62, 0);
    arch.lineTo(0.42, 0);
    arch.lineTo(0.42, 0.55);
    arch.absarc(0, 0.55, 0.42, 0, Math.PI, false);
    arch.lineTo(-0.42, 0);
    const gate = new THREE.ExtrudeGeometry(arch, {
      depth: 0.3,
      bevelSize: 0.03,
      bevelThickness: 0.03,
      bevelSegments: 4,
      curveSegments: 32,
    });
    return group(
      at(block(3.3, 0.12, 1.1, kit.tray), 0, 0.06, 0),
      at(rail, 0, 0.18, -0.31),
      turn(at(mesh(gate, kit.color.IN_PROGRESS), -0.15, 0.1, 0), 0, Math.PI / 2, 0),
      at(tile(kit.color.TODO, 0.9), -1.05, 0.34, 0),
      at(tile(kit.color.DONE, 0.9), 0.98, 0.34, 0),
    );
  },
  webhooks: (kit) => {
    const plug = group(
      turn(cylinder(0.3, 0.62, kit.color.IN_PROGRESS, 0.34), 0, 0, Math.PI / 2),
      at(turn(cylinder(0.05, 0.42, kit.steel), 0, 0, Math.PI / 2), 0.48, 0, 0.13),
      at(turn(cylinder(0.05, 0.42, kit.steel), 0, 0, Math.PI / 2), 0.48, 0, -0.13),
    );
    const cord = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.72, 0.46, 0.1),
      new THREE.Vector3(-1.1, 0.42, 0.12),
      new THREE.Vector3(-1.42, 0.12, 0.4),
      new THREE.Vector3(-1.05, 0.07, 0.85),
      new THREE.Vector3(-0.3, 0.07, 0.8),
    ]);
    return group(
      at(plug, -0.42, 0.46, 0.1),
      mesh(new THREE.TubeGeometry(cord, 80, 0.065, 20), kit.ink),
      at(mesh(new THREE.SphereGeometry(0.065, 24, 16), kit.ink), -0.3, 0.07, 0.8),
      at(block(0.62, 0.95, 1.15, kit.tray, 0.1), 0.95, 0.475, 0.02),
      ...[0.13, -0.13].map((z) =>
        at(turn(cylinder(0.075, 0.04, kit.ink), 0, 0, Math.PI / 2), 0.635, 0.46, 0.1 + z),
      ),
      at(block(0.16, 0.06, 0.16, kit.color.DONE, 0.02), 0.95, 0.97, -0.25),
    );
  },
  organization: (kit) =>
    group(
      createTray(
        2.9,
        1.6,
        [-0.66, 0.66].map((x) => ({ x, z: 0, width: 1.14, depth: 1.24 })),
        kit.tray,
        kit.floor,
      ),
      at(person(kit.color.IN_PROGRESS), -0.88, 0.07, -0.18),
      at(person(kit.color.DONE), -0.42, 0.07, 0.2),
      at(person(kit.color.IN_REVIEW), 0.66, 0.07, -0.06),
    ),
  audit: (kit) => {
    const stamp = group(
      at(cylinder(0.3, 0.12, kit.steel), 0, 0.06, 0),
      lathe(
        [
          [0, 0.98],
          [0.16, 0.95],
          [0.21, 0.82],
          [0.13, 0.62],
          [0.1, 0.4],
          [0.2, 0.2],
          [0.27, 0.12],
          [0, 0.12],
        ],
        kit.color.BLOCKED,
      ),
    );
    return group(
      ...Array.from({ length: 7 }, (_, i) =>
        turn(
          at(
            block(1.75, 0.055, 1.25, i === 6 ? kit.tray : i % 2 ? kit.floor : kit.tray, 0.02),
            0,
            0.03 + i * 0.062,
            0,
          ),
          0,
          Math.sin(i * 2.3) * 0.05,
          0,
        ),
      ),
      ...[0, 1, 2].map((i) =>
        at(block(i === 2 ? 0.4 : 0.7, 0.012, 0.06, kit.ink, 0.005), -0.35, 0.436, -0.32 + i * 0.2),
      ),
      at(
        mesh(new THREE.TorusGeometry(0.24, 0.02, 12, 48), kit.color.BLOCKED),
        -0.35,
        0.435,
        0.4,
      ).rotateX(Math.PI / 2),
      turn(at(stamp, 0.5, 0.45, 0.05), 0, 0, -0.14),
    );
  },
  profile: (kit) =>
    group(
      at(block(1.7, 0.2, 1.2, kit.tray, 0.09), 0, 0.1, 0),
      at(person(kit.color.IN_PROGRESS), -0.32, 0.2, 0),
      ...[0, 1].map((i) =>
        at(
          block(i ? 0.34 : 0.52, 0.03, 0.09, kit.ink, 0.012),
          0.42 - i * 0.09,
          0.21,
          -0.08 + i * 0.22,
        ),
      ),
    ),
  platform: (kit) => {
    const key = group(
      turn(mesh(new THREE.TorusGeometry(0.42, 0.12, 28, 64), kit.color.IN_REVIEW), Math.PI / 2),
      at(block(1.35, 0.18, 0.2, kit.color.IN_REVIEW, 0.06), 1.05, 0, 0),
      at(block(0.16, 0.16, 0.38, kit.color.IN_REVIEW, 0.04), 1.32, 0, 0.22),
      at(block(0.16, 0.16, 0.28, kit.color.IN_REVIEW, 0.04), 1.6, 0, 0.17),
    );
    return group(smallTray(kit, 3, 1.5), turn(at(key, -0.72, 0.4, 0.05), 0, 0.12, 0.1));
  },
  empty: (kit) =>
    group(
      createTray(
        3,
        1.5,
        [-0.92, 0, 0.92].map((x) => ({ x, z: 0, width: 0.8, depth: 1.12 })),
        kit.tray,
        kit.floor,
      ),
    ),
  missing: (kit) =>
    group(
      createTray(
        3,
        1.5,
        [-0.92, 0, 0.92].map((x) => ({ x, z: 0, width: 0.8, depth: 1.12 })),
        kit.tray,
        kit.floor,
      ),
      at(turn(tile(kit.color.TODO, 0.74), 0, Math.PI / 2, 0), -0.92, 0.15, 0),
      at(turn(tile(kit.color.TODO, 0.74), 0, Math.PI / 2, 0), 0.92, 0.15, 0),
      turn(at(tile(kit.color.BLOCKED, 0.74), 0.55, 0.075, 1.35), 0, 0.5, 0),
    ),
};

function kitFor(theme: Theme): Kit {
  return {
    tray: matt(TRAY[theme]),
    floor: matt(TRAY_FLOOR[theme]),
    ink: enamel(theme === 'dark' ? 0xe9ebe6 : INK),
    steel: metal(),
    color: Object.fromEntries(
      Object.entries(ENAMEL).map(([name, value]) => [name, enamel(value)]),
    ) as Kit['color'],
  };
}

/** Averages many slightly different lights into one large soft one, which casts true soft shadows. */
export function renderObject(
  name: string,
  theme: Theme,
  width: number,
  height: number,
  samples: number,
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const renderer = createRenderer(canvas);
  renderer.setSize(width, height, false);
  const scene = new THREE.Scene();
  const key = addLight(scene, renderer, 3.2);
  key.shadow.radius = 1.5;
  const object = OBJECTS[name]!(kitFor(theme));
  object.traverse((child) => {
    child.castShadow = child.receiveShadow = true;
  });
  scene.add(object);
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 40),
    new THREE.ShadowMaterial({
      color: theme === 'dark' ? 0x000000 : 0x1b211f,
      opacity: theme === 'dark' ? 0.55 : 0.4,
    }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const camera = new THREE.PerspectiveCamera(16, width / height, 1, 60);
  const box = new THREE.Box3().setFromObject(object, true);
  const centre = box.getCenter(new THREE.Vector3());
  const direction = new THREE.Vector3(
    Math.sin(-0.5) * Math.cos(0.58),
    Math.sin(0.58),
    Math.cos(-0.5) * Math.cos(0.58),
  );
  const corners = [box.min.x, box.max.x].flatMap((x) =>
    [box.min.y, box.max.y].flatMap((y) =>
      [box.min.z, box.max.z].map((z) => new THREE.Vector3(x, y, z)),
    ),
  );
  // The shadow has to fit in the picture too
  for (const c of [...corners]) {
    corners.push(
      c
        .clone()
        .addScaledVector(KEY_LIGHT, -c.y / KEY_LIGHT.y)
        .add(new THREE.Vector3(c.y ? 0.35 : 0, 0, 0)),
    );
  }
  let distance = 4;
  do {
    distance += 0.1;
    camera.position.copy(direction).multiplyScalar(distance).add(centre);
    camera.lookAt(centre);
    camera.updateMatrixWorld();
  } while (
    corners.some((c) => {
      const p = c.clone().project(camera);
      return Math.abs(p.x) > 0.94 || Math.abs(p.y) > 0.9;
    })
  );

  const gl = renderer.getContext();
  const sum = new Float32Array(width * height * 4);
  const pixels = new Uint8Array(width * height * 4);
  const side = new THREE.Vector3(0, 1, 0).cross(KEY_LIGHT).normalize();
  const up = KEY_LIGHT.clone().cross(side);
  for (let i = 0; i < samples; i += 1) {
    const r = Math.sqrt((i + 0.5) / samples) * 1.5;
    const a = i * 2.39996;
    key.position
      .copy(KEY_LIGHT)
      .multiplyScalar(6.4)
      .addScaledVector(side, Math.cos(a) * r)
      .addScaledVector(up, Math.sin(a) * r);
    camera.setViewOffset(
      width,
      height,
      ((i * 0.618) % 1) - 0.5,
      ((i * 0.382) % 1) - 0.5,
      width,
      height,
    );
    renderer.render(scene, camera);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    for (let p = 0; p < sum.length; p += 1) sum[p]! += pixels[p]!;
  }
  renderer.dispose();

  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const context = out.getContext('2d')!;
  const image = context.createImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = ((height - 1 - y) * width + x) * 4;
      const to = (y * width + x) * 4;
      const alpha = sum[from + 3]! / samples;
      for (let c = 0; c < 3; c += 1)
        image.data[to + c] = alpha ? (sum[from + c]! / samples / alpha) * 255 : 0;
      image.data[to + 3] = alpha;
    }
  }
  context.putImageData(image, 0, 0);
  return out.toDataURL('image/webp', 0.86);
}

export const NAMES = Object.keys(OBJECTS);
Object.assign(window, { renderObject, NAMES });

/** The sign-in board, for screens that get a picture instead of the live one. */
export async function renderBoard(width: number, height: number): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.style.cssText = `position:fixed;inset:0;width:${width}px;height:${height}px`;
  document.body.append(canvas);
  const board = new BoardScene(canvas, {
    bench: 0x17454d,
    view: { azimuth: -0.3, elevation: 0.8, margin: 1.12 },
    reducedMotion: true,
  });
  board.setTiles(
    [0, 0, 0, 0, 0, 1, 1, 1, 2, 3, 3, 4, 4, 4, 4].map((lane, i) => ({
      id: `${i}`,
      lane,
      overdue: i === 8,
    })),
  );
  return new Promise((resolve) => {
    // Copied in the frame it was drawn, before the browser clears it
    requestAnimationFrame(() => {
      const copy = document.createElement('canvas');
      copy.width = width;
      copy.height = height;
      copy.getContext('2d')!.drawImage(canvas, 0, 0, width, height);
      resolve(copy.toDataURL('image/webp', 0.82));
    });
  });
}
Object.assign(window, { renderBoard });
