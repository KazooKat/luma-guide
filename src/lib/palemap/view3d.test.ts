import { describe, expect, it } from 'vitest';
import {
  MAX_PITCH, MIN_PITCH, atHeight, basis, boxVisible, eyeDistance, frustumPlanes, pickColumn, project, rayThrough, selectPatches, viewProjection,
  type Camera, type PatchChoice, type TileRef, type Vec3,
} from './camera3d';
import { EVERY_DEPTH, firstLayer, heightStops, layerLabel, nearestStop } from './layers';
import type { LayerMeta } from './tile';

const cam = (over: Partial<Camera> = {}): Camera => ({ x: 1000, y: 70, z: -2000, scale: 2, yaw: 0, pitch: Math.PI / 3, width: 800, height: 600, ...over });
const matrix = (c: Camera) => viewProjection(c, 1, 100000);
const near = (got: number[] | null, want: number[], digits = 3) => {
  expect(got).not.toBeNull();
  got!.forEach((v, i) => expect(v).toBeCloseTo(want[i], digits));
};

describe('3D camera', () => {
  it('puts what it looks at in the middle of the canvas', () => {
    for (const c of [cam(), cam({ yaw: 2.2, pitch: MIN_PITCH }), cam({ yaw: 4, pitch: MAX_PITCH, scale: 0.05 })]) near(project(c, matrix(c), c.x, c.y, c.z), [400, 300]);
  });
  it('draws the ground at the target at the scale asked for', () => {
    const c = cam({ scale: 3 });
    const { right } = basis(c);
    near(project(c, matrix(c), c.x + right[0] * 10, c.y, c.z + right[2] * 10), [430, 300], 1);
  });
  it('looks straight down like the flat map: north up, east right', () => {
    const c = cam({ pitch: MAX_PITCH, scale: 4 });
    const m = matrix(c);
    const [ex, ey] = project(c, m, c.x + 5, c.y, c.z)!;
    const [nx, ny] = project(c, m, c.x, c.y, c.z - 5)!;
    expect(ex).toBeGreaterThan(410);
    expect(ey).toBeCloseTo(300, 3);
    expect(ny).toBeLessThan(290);
    expect(nx).toBeCloseTo(400, 3);
  });
  it('faces the compass bearing it is given', () => {
    const east = basis(cam({ yaw: Math.PI / 2 }));
    near(east.forward, [1, 0, 0]);
    near(east.right, [0, 0, 1]); // south is on the right when looking east
    expect(basis(cam()).eye[2]).toBeGreaterThan(-2000); // looking north, the eye stands south of the target
    expect(basis(cam()).eye[1]).toBeGreaterThan(70);
  });
  it('stands further back the further out it is zoomed', () => {
    expect(eyeDistance({ scale: 1, height: 600 })).toBeCloseTo(eyeDistance({ scale: 2, height: 600 }) * 2, 6);
  });
  it('finds the ground under a point of the canvas', () => {
    for (const c of [cam(), cam({ yaw: 5.1, pitch: 0.7, scale: 0.3 })]) {
      for (const [x, z] of [[c.x + 40, c.z - 25], [c.x - 130, c.z + 60]]) {
        const at = project(c, matrix(c), x, c.y, z)!;
        const ray = rayThrough(c, at[0], at[1]);
        near(atHeight(ray.origin, ray.dir, c.y), [x, c.y, z], 2);
      }
    }
  });
  it('has no ground to find when looking up from below it', () => {
    const ray = rayThrough(cam(), 400, 300);
    expect(atHeight(ray.origin, ray.dir, 10000)).toBeNull();
    expect(project(cam(), matrix(cam()), 1000, 70, 5000)).toBeNull(); // behind the camera
  });
});

describe('picking a column in 3D', () => {
  // A plain at Y 64 with a wall of Y 100 along x = 20, nothing mapped east of x = 60.
  const heightAt = (x: number) => (x >= 60 ? null : x === 20 ? 100 : 64);
  it('stops at the first thing in the way, not the ground behind it', () => {
    // From the west, heading east and down: the ray would reach the plain at x = 46, but the wall is in the way.
    const dir: Vec3 = [Math.SQRT1_2, -Math.SQRT1_2, 0];
    expect(pickColumn([0, 110, 0.5], dir, heightAt, 0.25, 500, 101)).toEqual({ x: 20, z: 0, y: 100 });
    expect(pickColumn([-40, 110, 0.5], dir, heightAt, 0.25, 500, 101)).toEqual({ x: 6, z: 0, y: 64 });
  });
  it('finds nothing where nothing is mapped, or out of reach', () => {
    expect(pickColumn([70, 110, 0.5], [Math.SQRT1_2, -Math.SQRT1_2, 0], heightAt, 0.25, 500, 101)).toBeNull();
    expect(pickColumn([-40, 110, 0.5], [Math.SQRT1_2, -Math.SQRT1_2, 0], heightAt, 0.25, 30, 101)).toBeNull();
  });
});

describe('what is in view', () => {
  const c = cam();
  const planes = frustumPlanes(matrix(c));
  const box = (x: number, z: number, size = 16): [Vec3, Vec3] => [[x - c.x, -10, z - c.z], [x - c.x + size, 10, z - c.z + size]];
  it('keeps what is in front of the camera and drops what is behind or off to the side', () => {
    expect(boxVisible(planes, ...box(c.x, c.z))).toBe(true);
    expect(boxVisible(planes, ...box(c.x, c.z - 150))).toBe(true); // further north, up the screen
    expect(boxVisible(planes, ...box(c.x, c.z + 2000))).toBe(false); // behind
    expect(boxVisible(planes, ...box(c.x + 5000, c.z))).toBe(false); // far to the east
  });
  it('keeps a box that only partly shows', () => {
    expect(boxVisible(planes, ...box(c.x - 5000, c.z - 5000, 10000))).toBe(true);
  });
});

describe('choosing what to draw in 3D', () => {
  // Three levels of tiles, each tile 2 x 2 patches of 4 cells: one top-level tile over 32 x 32 blocks of ground,
  // in patches 16 blocks wide at the top level, 8 at the next and 4 at the finest.
  const keys = (n: number, skip = '') => new Set(Array.from({ length: n * n }, (_, i) => `${i % n}_${Math.floor(i / n)}`).filter((k) => k !== skip));
  const have = [keys(4), keys(2), keys(1)];
  const choose = (over: Partial<PatchChoice> = {}) =>
    selectPatches({ have, per: 2, cells: 4, eye: [1, 30, 1], ground: [0, 10], levelAt: () => 0, visible: () => true, ready: () => true, ...over });
  /** How many times each block of ground is drawn. */
  const covered = (patches: TileRef[]) => {
    const blocks = new Map<string, number>();
    for (const p of patches) {
      const size = 4 << p.level;
      for (let z = p.z * size; z < (p.z + 1) * size; z++) for (let x = p.x * size; x < (p.x + 1) * size; x++) blocks.set(`${x},${z}`, (blocks.get(`${x},${z}`) ?? 0) + 1);
    }
    return blocks;
  };
  const once = (patches: TileRef[]) => {
    const blocks = covered(patches);
    return blocks.size === 1024 && [...blocks.values()].every((n) => n === 1);
  };
  it('draws all the ground, and none of it twice, at whatever detail', () => {
    for (const levelAt of [() => 0, () => 1, () => 2, (d: number) => Math.min(2, Math.floor((d - 28) / 3))]) expect(once(choose({ levelAt }))).toBe(true);
    expect(choose({ levelAt: () => 2 }).length).toBe(4);
    expect(choose({ levelAt: () => 0 }).length).toBe(64);
  });
  it('is fine near the eye and coarse far from it, patch by patch', () => {
    // The eye is over the north-west corner: only the patches right under it are wanted at full detail.
    const patches = choose({ levelAt: (d) => (d < 21 ? 0 : d < 23 ? 1 : 2) });
    expect(once(patches)).toBe(true);
    expect(patches).toContainEqual({ level: 0, x: 0, z: 0 });
    expect(patches).toContainEqual({ level: 2, x: 1, z: 1 });
    expect(new Set(patches.map((p) => p.level)).size).toBe(3);
  });
  it('draws the coarser patch while a finer tile is not ready, and asks for that tile', () => {
    const asked: string[] = [];
    const patches = choose({ ready: (level, x, z) => (asked.push(`${level}/${x}_${z}`), level > 0 || x > 0) });
    expect(once(patches)).toBe(true);
    // The level-0 tiles down the west edge are not ready: that strip is drawn from level 1.
    expect(patches.filter((p) => p.level === 1).map((p) => `${p.x},${p.z}`).sort()).toEqual(['0,0', '0,1', '0,2', '0,3']);
    expect(patches.filter((p) => p.level === 0).length).toBe(48);
    expect(new Set(asked)).toContain('0/0_0');
    expect(new Set(asked)).toContain('2/0_0');
  });
  it('draws nothing until the coarsest tile is there', () => {
    expect(choose({ ready: (level) => level < 2 })).toEqual([]);
  });
  it('keeps the coarser patch where no finer tile exists', () => {
    const patches = choose({ have: [keys(4, '1_1'), keys(2), keys(1)] });
    expect(once(patches)).toBe(true);
    expect(patches.filter((p) => p.level === 1)).toEqual([{ level: 1, x: 1, z: 1 }]);
  });
  it('leaves out what cannot be seen, without looking any closer at it', () => {
    const looked: number[] = [];
    const patches = choose({ visible: (level, x) => (looked.push(level), x * (4 << level) < 8) });
    expect(patches.every((p) => p.x < 2 && p.level === 0)).toBe(true);
    expect(covered(patches).size).toBe(256);
    expect(looked.filter((l) => l === 2).length).toBe(4);
    expect(looked.filter((l) => l === 1).length).toBe(8); // only under the two top-level patches that can be seen
  });
});

describe('the height slider', () => {
  const layer = (id: string, y: [number, number] | null, sparse = false) => ({ id, y, sparse } as unknown as LayerMeta);
  const layers = [layer('surface', null), layer('c4', [64, 79]), layer('c10', [160, 175], true), layer('c-1', [-16, -1]), layer('c0', [0, 15]), layer(EVERY_DEPTH, null)];
  const ids = (list: LayerMeta[]) => list.map((l) => l.id);
  it('runs from the deepest caves up to the surface', () => {
    expect(ids(heightStops(layers, 'surface'))).toEqual(['c-1', 'c0', 'c4', 'surface']);
  });
  it('has a stop for a barely-mapped layer only while it is the one shown', () => {
    expect(ids(heightStops(layers, 'c10'))).toEqual(['c-1', 'c0', 'c4', 'c10', 'surface']);
  });
  it('never has a stop for every depth at once, which is not a height', () => {
    expect(ids(heightStops(layers, EVERY_DEPTH))).not.toContain(EVERY_DEPTH);
  });
  it('finds where a layer sits on the slider', () => {
    const stops = heightStops(layers, 'surface');
    expect(nearestStop(stops, layers[4])).toBe(1);
    expect(nearestStop(stops, layers[0])).toBe(3);
    expect(nearestStop(stops, layers[2])).toBe(2); // not a stop: the nearest in height
    expect(nearestStop(stops, layers[5])).toBe(3); // no height: the top
  });
  it('says how high a layer reaches', () => {
    expect(layers.map((l) => layerLabel(l))).toEqual(['Surface', 'Caves, Y 79 and below', 'Caves, Y 175 and below', 'Caves, Y -1 and below', 'Caves, Y 15 and below', 'Caves, every depth']);
  });
});

describe('the Nether', () => {
  const layer = (id: string, columns: number) => ({ id, y: id === 'surface' ? null : [48, 63], columns, chunks: 100, bounds: [0, 0, 1, 1], heights: [0, 1], levels: [[]] }) as LayerMeta;
  const layers = [layer('surface', 900), layer('c4', 500), layer('c3', 700)];
  it('opens on the fullest cave layer instead of its bedrock roof', () => {
    expect(firstLayer(layers, 'nether').id).toBe('c3');
    expect(firstLayer(layers, 'overworld').id).toBe('surface');
    expect(firstLayer(layers, 'end').id).toBe('surface');
    expect(firstLayer([layers[0]], 'nether').id).toBe('surface');
  });
  it('calls the top layer what it is', () => {
    expect(layerLabel(layers[0], 'nether')).toBe('Bedrock roof');
    expect(layerLabel(layers[0], 'end')).toBe('Surface');
  });
});
