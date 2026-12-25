import * as THREE from 'three';
import {
  addLight,
  createRenderer,
  createTray,
  enamel,
  ENAMEL,
  IVORY,
  matt,
  metal,
  TILE,
  tileGeometry,
  TRAY,
  TRAY_FLOOR,
} from './parts';
import { MARKS, STATUS_TONES, type Tone } from '../status';

export interface BoardTile {
  id: string;
  /** Index into LANES. */
  lane: number;
  overdue?: boolean;
}

export const LANES = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'DONE'] as const;

export interface BoardOptions {
  /** Colour of the bench under the board. Without one the page shows through and only the shadow is drawn. */
  bench?: number;
  /** Lane names cut into the front edge of the tray. */
  engraved?: readonly string[];
  /** A second, empty-handed board behind the first. */
  neighbour?: boolean;
  view: { azimuth: number; elevation: number; margin: number; shiftX?: number; shiftY?: number };
  reducedMotion: boolean;
  onHover?: (id: string | null, x: number, y: number) => void;
  onPick?: (id: string) => void;
  /** Where the front of each lane is on screen, in CSS pixels. */
  onLayout?: (lanes: Array<{ x: number; y: number }>) => void;
  /** This device cannot keep up. The caller should take the board away. */
  onSlow?: () => void;
}

/** Out of the first frames, this many slower than this means the board is a burden here. */
const TRIAL_FRAMES = 30;
const SLOW_FRAME_MS = 70;
const SLOW_FRAMES_ALLOWED = 6;

const COLUMNS = 3;
const ROWS = 3;
const PITCH = { x: 0.99, y: TILE.height + 0.012, z: 0.68 };
const WELL = { width: COLUMNS * PITCH.x + 0.12, depth: ROWS * PITCH.z + 0.1 };
const GAP = 0.24;
const LIP = 0.62;
const BOARD = {
  width: LANES.length * WELL.width + (LANES.length - 1) * GAP + 0.76,
  depth: WELL.depth + 0.38 + LIP,
};
const WELL_Z = -(LIP - 0.38) / 2 - 0.0;
const FLOOR_Y = 0.07;

const laneX = (lane: number) => (lane - (LANES.length - 1) / 2) * (WELL.width + GAP);

function slotPosition(lane: number, slot: number): THREE.Vector3 {
  const column = slot % COLUMNS;
  const row = Math.floor(slot / COLUMNS) % ROWS;
  const layer = Math.floor(slot / (COLUMNS * ROWS));
  return new THREE.Vector3(
    laneX(lane) + (column - (COLUMNS - 1) / 2) * PITCH.x,
    FLOOR_Y + TILE.height / 2 + layer * PITCH.y,
    WELL_Z + ((ROWS - 1) / 2 - row) * PITCH.z,
  );
}

interface Piece {
  tile: BoardTile;
  group: THREE.Group;
  body: THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
  face: THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
  pin: THREE.Object3D | null;
  from: THREE.Vector3;
  to: THREE.Vector3;
  /** 0 to 1 along the current move, or 1 when resting. Negative while it waits its turn. */
  t: number;
  duration: number;
  arc: number;
  lift: number;
}

const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * The planning board. It draws only when something changes, so an idle board costs nothing.
 */
export class BoardScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(20, 1, 1, 200);
  private readonly pieces = new Map<string, Piece>();
  private readonly geometry = tileGeometry();
  private readonly materials = LANES.map((status) => enamel(ENAMEL[status]));
  private readonly body = matt(TRAY);
  private readonly floor = matt(TRAY_FLOOR);
  private readonly pinHead = enamel(IVORY);
  private readonly pinStem = metal();
  private readonly faces = LANES.map((status) => faceMaterial(STATUS_TONES[status]));
  private readonly faceGeometry = new THREE.PlaneGeometry(0.76, 0.38);
  private readonly pointer = new THREE.Vector2(0, 0);
  private readonly look = new THREE.Vector2(0, 0);
  private readonly raycaster = new THREE.Raycaster();
  private readonly resizeObserver: ResizeObserver;
  private distance = 30;
  private pointerInside = false;
  private hovered: string | null = null;
  private highlighted: number | null = null;
  private shadowsStale = true;
  private framesDrawn = 0;
  private slowFrames = 0;
  private frame = 0;
  private last = 0;
  private filled = false;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: BoardOptions,
  ) {
    this.renderer = createRenderer(canvas);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.autoUpdate = false;
    addLight(this.scene, this.renderer, options.neighbour ? 15 : 11);

    const wells = LANES.map((_, lane) => ({
      x: laneX(lane),
      z: WELL_Z,
      width: WELL.width,
      depth: WELL.depth,
    }));
    this.scene.add(createTray(BOARD.width, BOARD.depth, wells, this.body, this.floor));
    if (options.neighbour) {
      const other = createTray(BOARD.width, BOARD.depth, wells, this.body, this.floor);
      other.position.set(4.6, 0, -6.4);
      this.scene.add(other);
      // Another organization's work: there, and plainly not on your board
      [0, 0, 1, 1, 1, 3, 4, 4].forEach((lane, i, all) => {
        const slot = all.slice(0, i).filter((l) => l === lane).length;
        const tile = new THREE.Mesh(this.geometry, this.body);
        tile.position.copy(slotPosition(lane, slot)).add(other.position);
        tile.castShadow = tile.receiveShadow = true;
        this.scene.add(tile);
      });
    }

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      options.bench === undefined
        ? new THREE.ShadowMaterial({ color: 0x09090c, opacity: 0.42 })
        : new THREE.MeshStandardMaterial({ color: options.bench, roughness: 0.95 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    if (options.engraved) this.engrave(options.engraved);

    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('click', this.onClick);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
  }

  /** Tiles already on the board slide to their new place. New ones are set down. */
  public setTiles(tiles: BoardTile[]): void {
    const counts = LANES.map(() => 0);
    const seen = new Set<string>();
    tiles.forEach((tile, index) => {
      seen.add(tile.id);
      const to = slotPosition(tile.lane, counts[tile.lane]!++);
      const piece = this.pieces.get(tile.id);
      if (!piece) {
        const added = this.addPiece(tile, to);
        if (!this.options.reducedMotion) {
          added.from.copy(to).add(new THREE.Vector3(0, this.filled ? 1.4 : 3.2, 0));
          added.t = this.filled ? 0 : -Math.min(index * 0.05, 0.9);
          added.duration = 0.42;
        }
      } else if (!piece.to.equals(to)) {
        piece.from.copy(piece.group.position);
        piece.to.copy(to);
        piece.arc = piece.tile.lane === tile.lane ? 0.12 : 1.5;
        piece.duration = piece.tile.lane === tile.lane ? 0.3 : 0.75;
        piece.t = this.options.reducedMotion ? 1 : 0;
      }
      const current = this.pieces.get(tile.id)!;
      current.tile = tile;
      // Recoloured half way through a move, at the top of the arc
      if (current.t >= 1 || current.t < 0) this.paint(current);
      this.setPin(current, Boolean(tile.overdue));
    });
    for (const [id, piece] of this.pieces) {
      if (!seen.has(id)) {
        this.scene.remove(piece.group);
        this.pieces.delete(id);
      }
    }
    this.filled = true;
    this.shadowsStale = true;
    this.requestDraw();
  }

  /** Raises one lane, for example while its caption is pointed at. */
  public highlight(lane: number | null): void {
    this.highlighted = lane;
    this.shadowsStale = true;
    this.requestDraw();
  }

  /** Lets a larger area than the canvas steer the view. Both values run from -1 to 1. */
  public steer(x: number, y: number): void {
    if (this.options.reducedMotion) return;
    this.pointer.set(x, y);
    this.requestDraw();
  }

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('click', this.onClick);
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        for (const material of [object.material].flat() as THREE.Material[]) {
          (material as THREE.MeshBasicMaterial).map?.dispose();
          material.dispose();
        }
      }
    });
    this.materials.forEach((material) => material.dispose());
    this.faces.forEach((face) => {
      face.map?.dispose();
      face.dispose();
    });
    this.scene.environment?.dispose();
    this.renderer.dispose();
  }

  private addPiece(tile: BoardTile, at: THREE.Vector3): Piece {
    const group = new THREE.Group();
    const body = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(
      this.geometry,
      this.materials[tile.lane]!,
    );
    body.castShadow = true;
    body.receiveShadow = true;
    body.userData.id = tile.id;
    const face = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(
      this.faceGeometry,
      this.faces[tile.lane]!,
    );
    face.rotation.x = -Math.PI / 2;
    face.position.set(0, TILE.height / 2 + 0.002, 0);
    group.add(body, face);
    group.position.copy(at);
    this.scene.add(group);
    const piece: Piece = {
      tile,
      group,
      body,
      face,
      pin: null,
      from: at.clone(),
      to: at.clone(),
      t: 1,
      duration: 0.4,
      arc: 0,
      lift: 0,
    };
    this.pieces.set(tile.id, piece);
    return piece;
  }

  private paint(piece: Piece): void {
    piece.body.material = this.materials[piece.tile.lane]!;
    piece.face.material = this.faces[piece.tile.lane]!;
  }

  private setPin(piece: Piece, overdue: boolean): void {
    if (overdue === Boolean(piece.pin)) return;
    if (piece.pin) {
      piece.group.remove(piece.pin);
      piece.pin = null;
      return;
    }
    const pin = new THREE.Group();
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.26, 8), this.pinStem);
    stem.position.y = 0.13;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.075, 20, 14), this.pinHead);
    head.position.y = 0.28;
    stem.castShadow = head.castShadow = true;
    pin.add(stem, head);
    pin.position.set(0.33, TILE.height / 2, -0.16);
    pin.rotation.z = -0.16;
    piece.group.add(pin);
    piece.pin = pin;
  }

  private engrave(names: readonly string[]): void {
    names.forEach((name, lane) => {
      const label = new THREE.Mesh(
        new THREE.PlaneGeometry(WELL.width, WELL.width / 8),
        new THREE.MeshBasicMaterial({
          map: labelTexture(name),
          transparent: true,
          depthWrite: false,
        }),
      );
      label.rotation.x = -Math.PI / 2;
      label.position.set(laneX(lane), 0.364, BOARD.depth / 2 - LIP / 2 - 0.04);
      this.scene.add(label);
    });
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    const box = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - box.left) / box.width) * 2 - 1,
      -(((event.clientY - box.top) / box.height) * 2 - 1),
    );
    this.pointerInside = true;
    this.requestDraw();
  };

  private readonly onPointerLeave = (): void => {
    this.pointerInside = false;
    this.pointer.set(0, 0);
    this.setHovered(null);
    this.requestDraw();
  };

  private readonly onClick = (event: MouseEvent): void => {
    const box = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - box.left) / box.width) * 2 - 1,
      -(((event.clientY - box.top) / box.height) * 2 - 1),
    );
    const id = this.tileUnderPointer();
    if (id) this.options.onPick?.(id);
  };

  private tileUnderPointer(): string | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const bodies = [...this.pieces.values()].map((piece) => piece.body);
    const hit = this.raycaster.intersectObjects(bodies, false)[0];
    return (hit?.object.userData.id as string | undefined) ?? null;
  }

  private setHovered(id: string | null): void {
    if (id === this.hovered) return;
    this.hovered = id;
    this.canvas.style.cursor = id ? 'pointer' : '';
    if (!id) this.options.onHover?.(null, 0, 0);
  }

  private resize(): void {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.fit();
    this.requestDraw();
  }

  /** Steps back until the whole board is in view. */
  private fit(): void {
    const { margin } = this.options.view;
    let near = 5;
    let far = 160;
    const corners = [-1, 1].flatMap((x) =>
      [-1, 1].flatMap((z) =>
        [0, 0.9].map((y) => new THREE.Vector3((x * BOARD.width) / 2, y, (z * BOARD.depth) / 2)),
      ),
    );
    for (let i = 0; i < 24; i += 1) {
      this.distance = (near + far) / 2;
      this.aim(0, 0);
      const fits = corners.every((corner) => {
        const p = corner.clone().project(this.camera);
        return Math.abs(p.x) < margin && Math.abs(p.y) < margin;
      });
      if (fits) far = this.distance;
      else near = this.distance;
    }
  }

  private aim(x: number, y: number): void {
    const { azimuth, elevation, shiftX = 0, shiftY = 0 } = this.options.view;
    const a = azimuth + x * 0.13;
    const e = elevation + y * 0.07;
    this.camera.position.set(
      Math.sin(a) * Math.cos(e) * this.distance,
      Math.sin(e) * this.distance,
      Math.cos(a) * Math.cos(e) * this.distance,
    );
    this.camera.lookAt(0, 0.1, 0);
    // Moves the picture, not the viewpoint, to leave room for text above it
    const { clientWidth: w, clientHeight: h } = this.canvas;
    this.camera.setViewOffset(w, h, shiftX * w, shiftY * h, w, h);
    this.camera.updateMatrixWorld();
  }

  private requestDraw(): void {
    if (this.frame || this.disposed) return;
    this.last = 0;
    this.frame = requestAnimationFrame(this.draw);
  }

  private readonly draw = (now: number): void => {
    if (this.isTooSlow(now)) return;
    let shadowsMoved = false;
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.05) : 1 / 60;
    this.last = now;
    let moving = false;
    const still = this.options.reducedMotion;

    if (!still) {
      const settle = 1 - Math.exp(-dt * 6);
      this.look.lerp(this.pointer, settle);
      if (this.look.distanceTo(this.pointer) > 0.002) moving = true;
    }
    this.aim(this.look.x, this.look.y);

    if (this.pointerInside) this.setHovered(this.tileUnderPointer());

    for (const [id, piece] of this.pieces) {
      if (piece.t < 1) {
        piece.t = Math.min(1, piece.t + dt / piece.duration);
        moving = shadowsMoved = true;
      }
      const t = ease(Math.max(0, piece.t));
      const raised = id === this.hovered || piece.tile.lane === this.highlighted;
      const lift = raised ? 0.26 : 0;
      piece.lift = still ? lift : piece.lift + (lift - piece.lift) * (1 - Math.exp(-dt * 16));
      if (Math.abs(lift - piece.lift) > 0.002) moving = shadowsMoved = true;
      if (piece.t > 0.5) this.paint(piece);
      piece.group.visible = piece.t >= 0;
      piece.group.position.lerpVectors(piece.from, piece.to, t);
      piece.group.position.y += Math.sin(t * Math.PI) * piece.arc + piece.lift;
      piece.group.rotation.x = -Math.sin(t * Math.PI) * piece.arc * 0.12;
      piece.group.rotation.z =
        piece.arc > 1 ? Math.sin(t * Math.PI) * 0.14 * Math.sign(piece.from.x - piece.to.x) : 0;
      if (piece.t >= 1) piece.arc = 0;
    }

    // Looking around does not move a shadow, so only moving tiles pay for new ones
    if (shadowsMoved || this.shadowsStale) this.renderer.shadowMap.needsUpdate = true;
    this.shadowsStale = shadowsMoved;
    this.renderer.render(this.scene, this.camera);
    this.reportPositions();
    this.frame = moving ? requestAnimationFrame(this.draw) : 0;
  };

  private isTooSlow(now: number): boolean {
    if (this.framesDrawn >= TRIAL_FRAMES) return false;
    this.framesDrawn += 1;
    if (this.last && now - this.last > SLOW_FRAME_MS) this.slowFrames += 1;
    if (this.slowFrames <= SLOW_FRAMES_ALLOWED) return false;
    this.frame = 0;
    this.options.onSlow?.();
    return true;
  }

  private toScreen(point: THREE.Vector3): { x: number; y: number } {
    const p = point.project(this.camera);
    return {
      x: ((p.x + 1) / 2) * this.canvas.clientWidth,
      y: ((1 - p.y) / 2) * this.canvas.clientHeight,
    };
  }

  private reportPositions(): void {
    this.options.onLayout?.(
      LANES.map((_, lane) =>
        this.toScreen(new THREE.Vector3(laneX(lane), 0.36, BOARD.depth / 2 - LIP / 2)),
      ),
    );
    const piece = this.hovered ? this.pieces.get(this.hovered) : undefined;
    if (piece) {
      const top = piece.group.position.clone();
      top.y += 0.2;
      const { x, y } = this.toScreen(top);
      this.options.onHover?.(this.hovered, x, y);
    }
  }
}

/** What is engraved in a tile: the status mark, then two lines, so it reads as a card. */
function faceMaterial(tone: Tone): THREE.MeshBasicMaterial {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const g = canvas.getContext('2d')!;
  g.fillStyle = g.strokeStyle = '#0f0f13';
  g.beginPath();
  g.roundRect(134, 38, 112, 16, 8);
  g.roundRect(134, 74, 72, 16, 8);
  g.fill();
  g.scale(8, 8);
  g.lineWidth = 2;
  g.lineCap = g.lineJoin = 'round';
  g.stroke(new Path2D(MARKS[tone]));
  const map = new THREE.CanvasTexture(canvas);
  map.anisotropy = 8;
  return new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, opacity: 0.8 });
}

function labelTexture(text: string): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 128;
  const g = canvas.getContext('2d')!;
  g.font = '600 86px "Archivo Variable", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = 'rgba(0,0,0,0.7)';
  g.fillText(text, 512, 62);
  g.fillStyle = '#e8e3da';
  g.fillText(text, 512, 66);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}
