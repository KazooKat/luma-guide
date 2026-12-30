import { describe, expect, it } from 'vitest';
import { formatLink, parseLink, type LinkState } from './link';
import { biomeColour, buildPalette, paintTile, shadeCode, type Style } from './paint';
import { biomeName, blockName, entries, findKey, parseCoords, places, suggest, type IndexKey, type SearchIndex } from './search';
import { NO_HEIGHT, TILE, type MapMeta, type Tile } from './tile';
import { MAX_SCALE, MIN_SCALE, fitView, pickLevel, tileRange } from './view';

const meta: MapMeta = {
  format: 2,
  mapped: ['2026-12-23', '2026-12-25'],
  tile: 512,
  cellShift: 6,
  maxDepth: 15,
  shade: [1, 0.6, 1.05, 1.16, 0.85, 0.8, 0.75, 0.7, 0.65],
  shadeSteps: [1, 2, 2, 4],
  blocks: ['', 'minecraft:stone', 'minecraft:grass_block', 'minecraft:water', 'minecraft:ice', 'minecraft:chest'],
  biomes: ['', 'lumaevents:wyck/plains', 'lumaevents:wyck/verdigris_hollow', 'foliage:winter/beach'],
  water: 3,
  colours: {
    block: ['', '919191', '7a7582', '3f76e4', 'a0b4e6', '805020'],
    byBiome: { 2: { 2: '345e53' } },
    water: { default: ['524346', '4a3f44', '403a42'], byBiome: { 2: ['294346', '253d40', '203539'] } },
    overlay: { 4: 'b4c8ff' },
  },
  layers: [],
};
const palette = buildPalette(meta);

function blank(): Tile {
  return {
    block: new Uint16Array(TILE * TILE),
    biome: new Uint8Array(TILE * TILE),
    height: new Int16Array(TILE * TILE),
    overlay: new Uint16Array(TILE * TILE),
    depth: new Uint8Array(TILE * TILE),
    north: new Int16Array(TILE + 1).fill(NO_HEIGHT),
    west: new Int16Array(TILE).fill(NO_HEIGHT),
  };
}
const plain: Style = { mode: 'map', matchBlock: null, matchBiome: 0, heights: [0, 100] };
function paint(tile: Tile, style: Style = plain, step = 1) {
  const out = new Uint8ClampedArray(TILE * TILE * 4);
  paintTile(tile, palette, style, step, out);
  return (x: number, z: number) => [...out.subarray((z * TILE + x) * 4, (z * TILE + x) * 4 + 4)];
}
const rgb = (hex: string) => [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4), 16)];
const shaded = (hex: string, factor: number) => rgb(hex).map((v) => Math.min(255, Math.round(v * factor)));
/** Puts one column on a tile. */
function set(tile: Tile, x: number, z: number, block: number, height: number, more: { biome?: number; overlay?: number; depth?: number } = {}) {
  const i = z * TILE + x;
  tile.block[i] = block;
  tile.height[i] = height;
  tile.biome[i] = more.biome ?? 1;
  tile.overlay[i] = more.overlay ?? 0;
  tile.depth[i] = more.depth ?? 0;
}

describe('relief shading', () => {
  it('follows what Xaero draws: north first, then north-west', () => {
    expect(shadeCode(64, 64, 64, 1)).toBe(0);
    expect(shadeCode(63, 64, 64, 1)).toBe(1); // below north: dark
    expect(shadeCode(65, 64, 65, 1)).toBe(2); // above north: light
    expect(shadeCode(65, 64, 64, 1)).toBe(3); // above north and north-west: lightest
    expect([1, 2, 3, 4, 5, 9].map((d) => shadeCode(64, 64, 64 - d, 1))).toEqual([4, 5, 6, 7, 8, 8]);
    expect(shadeCode(64, 64, 66, 1)).toBe(5); // level with north: only the size of the north-west step counts
  });
  it('treats unknown neighbours as level', () => {
    expect(shadeCode(64, NO_HEIGHT, NO_HEIGHT, 1)).toBe(0);
    expect(shadeCode(64, NO_HEIGHT, 60, 1)).toBe(7);
    expect(shadeCode(64, 60, NO_HEIGHT, 1)).toBe(2);
  });
  it('needs bigger steps on zoomed-out tiles', () => {
    expect(shadeCode(65, 64, 64, 2)).toBe(0);
    expect(shadeCode(66, 64, 64, 2)).toBe(3);
    expect(shadeCode(61, 64, 64, 4)).toBe(0);
    expect(shadeCode(60, 64, 64, 4)).toBe(1);
  });
});

describe('painting a tile', () => {
  it('leaves unexplored columns transparent', () => {
    const at = paint(blank());
    expect(at(0, 0)[3]).toBe(0);
    expect(at(300, 200)[3]).toBe(0);
  });
  it('colours blocks, with the biome tint where there is one', () => {
    const tile = blank();
    set(tile, 10, 10, 1, 64);
    set(tile, 12, 10, 2, 64, { biome: 1 });
    set(tile, 14, 10, 2, 64, { biome: 2 });
    const at = paint(tile);
    expect(at(10, 10)).toEqual([...rgb('919191'), 255]);
    expect(at(12, 10)).toEqual([...rgb('7a7582'), 255]);
    expect(at(14, 10)).toEqual([...rgb('345e53'), 255]);
  });
  it('colours water by depth and biome, and other overlays by their own colour', () => {
    const tile = blank();
    set(tile, 0, 0, 1, 62, { overlay: 3, depth: 1 });
    set(tile, 2, 0, 1, 62, { overlay: 3, depth: 15 });
    set(tile, 4, 0, 1, 62, { overlay: 3, depth: 2, biome: 2 });
    set(tile, 6, 0, 1, 62, { overlay: 4, depth: 1 });
    const at = paint(tile);
    expect(at(0, 0).slice(0, 3)).toEqual(rgb('524346'));
    expect(at(2, 0).slice(0, 3)).toEqual(rgb('403a42')); // deeper than the table goes: its last entry
    expect(at(4, 0).slice(0, 3)).toEqual(rgb('253d40'));
    expect(at(6, 0).slice(0, 3)).toEqual(rgb('b4c8ff'));
  });
  it('shades from the neighbours inside the tile', () => {
    const tile = blank();
    for (let z = 20; z < 23; z++) for (let x = 20; x < 23; x++) set(tile, x, z, 1, 64);
    set(tile, 21, 21, 1, 70); // a pillar
    const at = paint(tile);
    expect(at(21, 21).slice(0, 3)).toEqual(shaded('919191', 1.16));
    expect(at(21, 22).slice(0, 3)).toEqual(shaded('919191', 0.6)); // south of it: in its shadow
    expect(at(22, 22).slice(0, 3)).toEqual(shaded('919191', 0.65)); // south-east: level with north, far below north-west
    expect(at(22, 21).slice(0, 3)).toEqual(rgb('919191'));
  });
  it('shades the first row and column from the border the neighbours left', () => {
    const tile = blank();
    set(tile, 0, 0, 1, 64);
    set(tile, 5, 0, 1, 64);
    set(tile, 0, 5, 1, 64);
    tile.north[0] = 64; // north-west of (0, 0)
    tile.north[1] = 70; // north of (0, 0)
    tile.north[6] = 60; // north of (5, 0)
    tile.north[5] = 60; // north-west of (5, 0)
    tile.west[4] = 61; // north-west of (0, 5); nothing is known to its north
    const at = paint(tile);
    expect(at(0, 0).slice(0, 3)).toEqual(shaded('919191', 0.6));
    expect(at(5, 0).slice(0, 3)).toEqual(shaded('919191', 1.16));
    expect(at(0, 5).slice(0, 3)).toEqual(shaded('919191', 0.75));
  });
  it('highlights what is searched for and dims the rest', () => {
    const tile = blank();
    set(tile, 0, 0, 5, 64);
    set(tile, 2, 0, 1, 64);
    set(tile, 4, 0, 1, 62, { overlay: 3, depth: 3 });
    const chest = new Uint8Array(meta.blocks.length);
    chest[5] = 1;
    const at = paint(tile, { ...plain, matchBlock: chest });
    expect(at(0, 0)).toEqual([0xff, 0xdd, 0x33, 255]);
    expect(Math.max(...at(2, 0).slice(0, 3))).toBeLessThan(0x91 / 2);
    const water = new Uint8Array(meta.blocks.length);
    water[3] = 1;
    expect(paint(tile, { ...plain, matchBlock: water })(4, 0)).toEqual([0xff, 0xdd, 0x33, 255]); // found through the overlay
    const biome = paint(tile, { ...plain, matchBiome: 1 });
    expect(biome(2, 0)).toEqual([0xff, 0xdd, 0x33, 255]);
  });
  it('has a biome view and a height view', () => {
    const tile = blank();
    set(tile, 0, 0, 1, 0, { biome: 1 });
    set(tile, 2, 0, 1, 0, { biome: 2 });
    set(tile, 0, 2, 1, 100, { biome: 1 });
    const biome = paint(tile, { ...plain, mode: 'biome' });
    const first = biomeColour(1, 3);
    expect(biome(0, 0)).toEqual([first >> 16, (first >> 8) & 255, first & 255, 255]);
    expect(biome(2, 0)).not.toEqual(biome(0, 0));
    const height = paint(tile, { ...plain, mode: 'height' });
    expect(height(0, 0).slice(0, 3)).toEqual(rgb('1c2b4a'));
    expect(height(0, 2).slice(0, 3)).toEqual(rgb('f4f1ea'));
  });
  it('gives every biome a colour no other biome is close to', () => {
    for (const count of [3, 28, 60]) {
      const colours = Array.from({ length: count }, (_, i) => biomeColour(i + 1, count));
      let closest = Infinity;
      for (let a = 0; a < count; a++) {
        for (let b = a + 1; b < count; b++) {
          const d = Math.hypot(((colours[a] >> 16) & 255) - ((colours[b] >> 16) & 255), ((colours[a] >> 8) & 255) - ((colours[b] >> 8) & 255), (colours[a] & 255) - (colours[b] & 255));
          closest = Math.min(closest, d);
        }
      }
      expect(closest, `${count} biomes`).toBeGreaterThan(count > 40 ? 12 : 30);
    }
  });
});

// ---------- search ----------
const pack = (cx: number, cz: number) => (((cx + 0x8000) << 16) | (cz + 0x8000)) >>> 0;
const key = (kind: 'block' | 'biome', index: number, cells: [number, number, number][]): IndexKey => {
  const sorted = cells.map(([cx, cz, n]) => [pack(cx, cz), n]).sort((a, b) => a[0] - b[0]);
  return { kind, index, total: cells.reduce((sum, c) => sum + c[2], 0), cells: Uint32Array.from(sorted.flat()) };
};

describe('places', () => {
  it('groups touching cells, corners included, biggest first', () => {
    const found = places(key('block', 5, [[0, 0, 10], [1, 1, 30], [2, 1, 5], [10, 10, 100], [-5, -5, 1]]), 6);
    expect(found.map((p) => p.count)).toEqual([100, 45, 1]);
    expect(found[0].bounds).toEqual([640, 640, 703, 703]);
    expect(found[1].bounds).toEqual([0, 0, 191, 127]);
    expect(found[2].bounds).toEqual([-320, -320, -257, -257]);
  });
  it('points at where most of a place is', () => {
    const [place] = places(key('block', 5, [[0, 0, 1], [1, 0, 1], [2, 0, 98]]), 6);
    expect(place.x).toBeGreaterThan(128);
    expect(place.x).toBeLessThan(192);
    expect(place.z).toBe(32);
  });
  it('counts every cell once however a blob is shaped', () => {
    const ring: [number, number, number][] = [];
    for (let i = 0; i < 12; i++) ring.push([i, 0, 1], [i, 11, 1], [0, i, 1], [11, i, 1]);
    const unique = [...new Map(ring.map((c) => [`${c[0]},${c[1]}`, c])).values()];
    const found = places(key('block', 1, unique), 6);
    expect(found).toHaveLength(1);
    expect(found[0].count).toBe(unique.length);
  });
  it('is empty for nothing', () => {
    expect(places(key('block', 1, []), 6)).toEqual([]);
  });
});

describe('search', () => {
  const index: SearchIndex = {
    cellShift: 6,
    keys: [key('block', 1, [[0, 0, 500]]), key('block', 2, [[0, 0, 900]]), key('block', 5, [[3, 3, 2]]), key('biome', 1, [[0, 0, 700]]), key('biome', 3, [[1, 0, 50]]), key('block', 99, [[0, 0, 1]])],
  };
  const all = entries(meta, index);

  it('names blocks and biomes', () => {
    expect(blockName('minecraft:oak_leaves')).toBe('Oak Leaves');
    expect(biomeName('lumaevents:wyck/crystal_cave')).toBe('Crystal Cave');
    expect(biomeName('foliage:winter/beach')).toBe('Winter Beach');
  });
  it('lists what the layer holds, most common first, skipping what the palette does not know', () => {
    expect(all.map((e) => e.name)).toEqual(['Grass Block', 'Plains', 'Stone', 'Winter Beach', 'Chest']);
    expect(findKey(all[1])).toBe('biome:lumaevents:wyck/plains');
  });
  it('ranks names that start with the query first', () => {
    expect(suggest(all, 'ch').map((e) => e.name)).toEqual(['Chest', 'Winter Beach']);
    expect(suggest(all, 'beach').map((e) => e.name)).toEqual(['Winter Beach']);
    expect(suggest(all, 'grass_block').map((e) => e.name)).toEqual(['Grass Block']);
    expect(suggest(all, 'wyck').map((e) => e.name)).toEqual(['Plains']);
    expect(suggest(all, '  ')).toEqual([]);
    expect(suggest(all, 'zzz')).toEqual([]);
  });
  it('reads coordinates in the ways people type them', () => {
    expect(parseCoords('120 -340')).toEqual({ x: 120, z: -340 });
    expect(parseCoords('120, 64, -340')).toEqual({ x: 120, z: -340 });
    expect(parseCoords(' x: -12.6 z: 7 ')).toEqual({ x: -13, z: 7 });
    expect(parseCoords('X=5 Y=70 Z=-9')).toEqual({ x: 5, z: -9 });
    expect(parseCoords('-1200/880')).toEqual({ x: -1200, z: 880 });
  });
  it('does not mistake other text for coordinates', () => {
    for (const text of ['', 'stone', '12', '1 2 3 4', 'oak 12 5', '99999999999 5', '1-2 3']) expect(parseCoords(text), text).toBeNull();
  });
});

// ---------- links ----------
describe('links', () => {
  const state: LinkState = { dim: 'overworld', x: -1380.4, z: 1792.6, zoom: 0.84, layer: 'c-2', mode: 'biome', find: 'biome:lumaevents:wyck/crystal_cave', pin: [-100, 64], tilt: null };
  /** What the router hands the tab: the hash split on "/" and decoded. */
  const route = (link: string) => link.slice(2).split('/').map(decodeURIComponent).slice(1);

  it('round-trips a full state', () => {
    const link = formatLink(state);
    expect(link).toBe('#/paleside/@-1380,1793,0.8/layer=c-2/view=biome/find=biome:lumaevents:wyck%2Fcrystal_cave/pin=-100,64');
    const { tilt: _flat, dim: _overworld, ...flat } = state;
    expect(parseLink(route(link))).toEqual({ ...flat, x: -1380, z: 1793, zoom: 0.8 });
  });
  it('carries the bearing and tilt of a 3D view', () => {
    const link = formatLink({ ...state, find: null, pin: null, tilt: [404.6, 54.5] });
    expect(link).toBe('#/paleside/@-1380,1793,0.8/layer=c-2/view=biome/3d=45,55');
    expect(parseLink(route(link)).tilt).toEqual([45, 55]);
  });
  it('keeps a 3D view within what the camera can do', () => {
    expect(parseLink(['3d=-90,5']).tilt).toEqual([270, 30]);
    expect(parseLink(['3d=720,120']).tilt).toEqual([0, 90]);
    expect(parseLink(['3d=north']).tilt).toBeUndefined();
  });
  it('leaves defaults out', () => {
    expect(formatLink({ dim: 'overworld', x: 0, z: 0, zoom: -3, layer: 'surface', mode: 'map', find: null, pin: null, tilt: null })).toBe('#/paleside/@0,0,-3');
    expect(parseLink([])).toEqual({});
  });
  it('names the dimension, except for the overworld, so links from before there were three still work', () => {
    const at = { ...state, layer: 'surface', mode: 'map' as const, find: null, pin: null };
    expect(formatLink({ ...at, dim: 'end' })).toBe('#/paleside/dim=end/@-1380,1793,0.8');
    expect(parseLink(['dim=nether', '@1,2,0'])).toEqual({ dim: 'nether', x: 1, z: 2, zoom: 0 });
    expect(parseLink(['dim=aether'])).toEqual({});
  });
  it('always names the layer in the Nether, where the roof is not the layer shown first', () => {
    const at = { ...state, dim: 'nether' as const, mode: 'map' as const, find: null, pin: null };
    expect(formatLink({ ...at, layer: 'surface' })).toBe('#/paleside/dim=nether/@-1380,1793,0.8/layer=surface');
  });
  it('ignores parts it cannot read', () => {
    expect(parseLink(['@1,2', 'view=xray', 'find=stone', 'pin=a,b', 'nonsense', 'layer=c4'])).toEqual({ layer: 'c4' });
    expect(parseLink(['@5,6,99']).zoom).toBe(5);
    expect(parseLink(['find=block:minecraft:chest']).find).toBe('block:minecraft:chest');
  });
});

// ---------- view maths ----------
describe('view', () => {
  it('picks the zoom level nearest one sample per pixel', () => {
    expect(pickLevel(1, 6)).toBe(0);
    expect(pickLevel(8, 6)).toBe(0);
    expect(pickLevel(0.5, 6)).toBe(1);
    expect(pickLevel(0.26, 6)).toBe(2);
    expect(pickLevel(1 / 1024, 6)).toBe(5);
    expect(pickLevel(0.5, 1)).toBe(0);
  });
  it('finds the tiles covering an area, across the origin', () => {
    expect(tileRange(0, -1, -1, 0, 0)).toEqual([-1, -1, 0, 0]);
    expect(tileRange(0, 0, 0, 511, 511)).toEqual([0, 0, 0, 0]);
    expect(tileRange(2, -2049, 100, 2048, 4000)).toEqual([-2, 0, 1, 1]);
  });
  it('fits an area in the window without zooming past the limits', () => {
    expect(fitView([0, 0, 999, 499], 500, 500)).toEqual({ x: 500, z: 250, scale: 0.5 });
    expect(fitView([10, 10, 10, 10], 500, 500).scale).toBe(MAX_SCALE);
    expect(fitView([10, 10, 10, 10], 500, 500, 4).scale).toBe(4);
    expect(fitView([0, 0, 1e7, 1e7], 500, 500).scale).toBe(MIN_SCALE);
  });
});
