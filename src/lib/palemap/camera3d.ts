// Camera maths for the 3D view of the Pale Side map: no WebGL in here, so it can be tested.
// World axes are Minecraft's: x east, y up, z south. The camera orbits a target on the ground.
import { MIN_TILT } from './link';

export type Vec3 = [number, number, number];

/** Vertical field of view. */
export const FOV = Math.PI / 4;
/** Pitch is how far the view points below the horizon: a right angle looks straight down, like the flat map. */
export const MIN_PITCH = (MIN_TILT * Math.PI) / 180;
export const MAX_PITCH = Math.PI / 2;

export interface Camera {
  /** The point looked at. */
  x: number;
  y: number;
  z: number;
  /** CSS pixels per block at the target, as in the flat map. */
  scale: number;
  /** Compass bearing of the view in radians: 0 looks north, a quarter turn looks east. */
  yaw: number;
  pitch: number;
  /** Size of the canvas in CSS pixels. */
  width: number;
  height: number;
}

const HALF = Math.tan(FOV / 2);
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** How far the eye is from the target, in blocks, for the target to be drawn at `scale`. */
export const eyeDistance = (cam: Pick<Camera, 'scale' | 'height'>) => cam.height / 2 / HALF / cam.scale;

/** The camera's axes (unit vectors) and where its eye is. `forward` is the view direction flattened onto the ground. */
export function basis(cam: Camera): { eye: Vec3; right: Vec3; up: Vec3; dir: Vec3; forward: Vec3; distance: number } {
  const sy = Math.sin(cam.yaw);
  const cy = Math.cos(cam.yaw);
  const sp = Math.sin(cam.pitch);
  const cp = Math.cos(cam.pitch);
  const forward: Vec3 = [sy, 0, -cy];
  const dir: Vec3 = [sy * cp, -sp, -cy * cp];
  const distance = eyeDistance(cam);
  return {
    eye: [cam.x - dir[0] * distance, cam.y - dir[1] * distance, cam.z - dir[2] * distance],
    right: [cy, 0, sy],
    up: [sy * sp, cp, -cy * sp],
    dir,
    forward,
    distance,
  };
}

/**
 * View and projection in one matrix (column-major, as WebGL wants it), for positions given relative to the target:
 * the target is at the origin, which keeps the numbers small however far from 0,0 the map is looked at.
 */
export function viewProjection(cam: Camera, near: number, far: number): Float32Array {
  const { right, up, dir, distance } = basis(cam);
  const eye: Vec3 = [-dir[0] * distance, -dir[1] * distance, -dir[2] * distance];
  const back: Vec3 = [-dir[0], -dir[1], -dir[2]];
  const sx = 1 / (HALF * (cam.width / cam.height));
  const sy = 1 / HALF;
  const a = (far + near) / (near - far);
  const b = (2 * far * near) / (near - far);
  const tx = -dot(right, eye);
  const ty = -dot(up, eye);
  const tz = -dot(back, eye);
  // clip = P * V * p, with V's rows right / up / back.
  return new Float32Array([
    sx * right[0], sy * up[0], a * back[0], -back[0],
    sx * right[1], sy * up[1], a * back[1], -back[1],
    sx * right[2], sy * up[2], a * back[2], -back[2],
    sx * tx, sy * ty, a * tz + b, -tz,
  ]);
}

/** Where a world position lands on the canvas, in CSS pixels; null when it is behind the camera. */
export function project(cam: Camera, m: Float32Array, x: number, y: number, z: number): [number, number] | null {
  const px = x - cam.x;
  const py = y - cam.y;
  const pz = z - cam.z;
  const w = m[3] * px + m[7] * py + m[11] * pz + m[15];
  if (w <= 1e-6) return null;
  const cx = (m[0] * px + m[4] * py + m[8] * pz + m[12]) / w;
  const cy = (m[1] * px + m[5] * py + m[9] * pz + m[13]) / w;
  return [(cx * 0.5 + 0.5) * cam.width, (0.5 - cy * 0.5) * cam.height];
}

/** The ray from the eye through a canvas point (CSS pixels). */
export function rayThrough(cam: Camera, px: number, py: number): { origin: Vec3; dir: Vec3 } {
  const { eye, right, up, dir } = basis(cam);
  const nx = ((px / cam.width) * 2 - 1) * HALF * (cam.width / cam.height);
  const ny = (1 - (py / cam.height) * 2) * HALF;
  const d: Vec3 = [dir[0] + right[0] * nx + up[0] * ny, dir[1] + right[1] * nx + up[1] * ny, dir[2] + right[2] * nx + up[2] * ny];
  const len = Math.hypot(d[0], d[1], d[2]);
  return { origin: eye, dir: [d[0] / len, d[1] / len, d[2] / len] };
}

/** Where a ray meets the level plane at height `y`; null when it points away from it. */
export function atHeight(origin: Vec3, dir: Vec3, y: number): Vec3 | null {
  if (Math.abs(dir[1]) < 1e-9) return null;
  const t = (y - origin[1]) / dir[1];
  return t > 0 ? [origin[0] + dir[0] * t, y, origin[2] + dir[2] * t] : null;
}

/**
 * The first column a ray hits. `heightAt(x, z)` gives the surface height of a column, or null where nothing is mapped.
 * Walks the ray in steps of `step` blocks from where it drops below `top` (the highest the terrain gets).
 */
export function pickColumn(
  origin: Vec3,
  dir: Vec3,
  heightAt: (x: number, z: number) => number | null,
  step: number,
  maxDistance: number,
  top: number,
): { x: number; z: number; y: number } | null {
  let t = origin[1] > top && dir[1] < 0 ? (top - origin[1]) / dir[1] : 0;
  for (; t <= maxDistance; t += step) {
    const x = Math.floor(origin[0] + dir[0] * t);
    const z = Math.floor(origin[2] + dir[2] * t);
    const h = heightAt(x, z);
    if (h !== null && origin[1] + dir[1] * t <= h) return { x, z, y: h };
  }
  return null;
}

/** The six planes of the view volume as [a, b, c, d] with ax + by + cz + d >= 0 inside. */
export function frustumPlanes(m: Float32Array): number[][] {
  const row = (i: number) => [m[i], m[i + 4], m[i + 8], m[i + 12]];
  const [r0, r1, r2, r3] = [row(0), row(1), row(2), row(3)];
  const add = (a: number[], b: number[], s: number) => a.map((v, i) => v + s * b[i]);
  return [add(r3, r0, 1), add(r3, r0, -1), add(r3, r1, 1), add(r3, r1, -1), add(r3, r2, 1), add(r3, r2, -1)];
}

/** False when the box lies wholly outside one of the planes (so some boxes just outside a corner still pass). */
export function boxVisible(planes: number[][], min: Vec3, max: Vec3): boolean {
  for (const [a, b, c, d] of planes) {
    if (a * (a >= 0 ? max[0] : min[0]) + b * (b >= 0 ? max[1] : min[1]) + c * (c >= 0 ? max[2] : min[2]) + d < 0) return false;
  }
  return true;
}

export interface TileRef {
  level: number;
  x: number;
  z: number;
}

export interface PatchChoice {
  /** Tiles that exist at each level, as "x_z" keys. */
  have: Set<string>[];
  /** Patches along the side of a tile (a power of two), and cells along the side of a patch. */
  per: number;
  cells: number;
  eye: Vec3;
  /** Lowest and highest the ground gets. */
  ground: [number, number];
  /** The level wanted at a distance from the eye. */
  levelAt(distance: number): number;
  /** Whether any of a patch can be seen. */
  visible(level: number, x: number, z: number): boolean;
  /** Whether a tile can be drawn yet. It is asked for every tile the view would use, so it is also how to learn which to load. */
  ready(level: number, tileX: number, tileZ: number): boolean;
}

/**
 * Chooses what to draw: a tile is cut into patches, and each bit of ground is drawn from one patch, coarse far
 * from the eye and finer near it. A patch is named by its level and its position counted in patches of that level,
 * so patch (x, z) of level n covers `cells << n` blocks from (x, z) times that, and is part of tile (x / per, z / per).
 * Where the finer tile is not ready, the coarser patch is drawn in its place.
 */
export function selectPatches(o: PatchChoice): TileRef[] {
  const out: TileRef[] = [];
  const shift = Math.log2(o.per);
  const visit = (level: number, x: number, z: number) => {
    if (!o.visible(level, x, z)) return;
    const size = o.cells << level;
    const dx = Math.max(x * size - o.eye[0], 0, o.eye[0] - (x + 1) * size);
    const dz = Math.max(z * size - o.eye[2], 0, o.eye[2] - (z + 1) * size);
    const dy = Math.max(o.ground[0] - o.eye[1], 0, o.eye[1] - o.ground[1]);
    if (level > 0 && level > o.levelAt(Math.hypot(dx, dy, dz))) {
      // The four patches that cover this one at the next level are all part of the same tile.
      const tileX = (x * 2) >> shift;
      const tileZ = (z * 2) >> shift;
      if (o.have[level - 1].has(`${tileX}_${tileZ}`) && o.ready(level - 1, tileX, tileZ)) {
        for (let cz = z * 2; cz < z * 2 + 2; cz++) for (let cx = x * 2; cx < x * 2 + 2; cx++) visit(level - 1, cx, cz);
        return;
      }
    }
    out.push({ level, x, z });
  };
  const top = o.have.length - 1;
  for (const key of o.have[top]) {
    const [tileX, tileZ] = key.split('_').map(Number);
    if (!o.ready(top, tileX, tileZ)) continue;
    for (let z = tileZ * o.per; z < (tileZ + 1) * o.per; z++) for (let x = tileX * o.per; x < (tileX + 1) * o.per; x++) visit(top, x, z);
  }
  return out;
}
