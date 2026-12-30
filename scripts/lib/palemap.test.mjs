import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeRegion, readZipEntry, stateKey } from './xaero-region.mjs';
import {
  CELL_SHIFT, NO_HEIGHT, TILE, blankTile, decodeStamps, decodeTile, downsampleInto, edgesOf, encodeIndex, encodeStamps, encodeTile, packCell,
  setBorder,
} from './palemap-format.mjs';
import { resolveColours } from './palemap-colours.mjs';
import { decodeTile as decodeTileInBrowser, inflate } from '../../src/lib/palemap/tile.ts';
import { decodeIndex, unpackCell } from '../../src/lib/palemap/search.ts';
import { HAS_BIOME, HAS_OVERLAYS, HAS_TOP, NEW_BIOME, NEW_STATE, NOT_GRASS, SAVE_VERSION, heightBits, i32, regionOf, stateNbt, u8, utf, zipOf } from './palemap-fixtures.mjs';

// ---------- a region.xaero with one of everything ----------
function syntheticRegion(version = SAVE_VERSION) {
  const parts = [u8(0xff), i32(version), u8((1 << 4) | 2)]; // tile chunk x 1, z 2: chunks 4..7, 8..11
  for (let tile = 0; tile < 16; tile++) {
    if (tile !== 0) {
      parts.push(i32(-1));
      continue;
    }
    for (let x = 0; x < 16; x++) {
      for (let z = 0; z < 16; z++) {
        if (x === 0 && z === 0) {
          parts.push(i32(NOT_GRASS | NEW_STATE | HAS_BIOME | NEW_BIOME | (15 << 8) | heightBits(70)), stateNbt('minecraft:oak_log', { axis: 'y' }), utf('lumaevents:wyck/plains'));
        } else if (x === 0 && z === 1) {
          parts.push(i32(HAS_BIOME | heightBits(-20)), i32(0)); // grass, 20 below zero, biome from the file's palette
        } else if (x === 0 && z === 2) {
          // the oak log again by palette index, under 3 blocks of water
          parts.push(i32(NOT_GRASS | HAS_OVERLAYS | HAS_TOP | heightBits(60)), i32(0), u8(63), u8(1), i32(0));
        } else if (x === 0 && z === 3) {
          // ice (a new overlay state carrying an extra int) over grass, then water: only the first overlay is kept
          parts.push(i32(HAS_OVERLAYS | HAS_TOP | heightBits(300)), u8(301 & 255), u8(2), i32(1 | 1024 | 4), stateNbt('minecraft:ice'), i32(7), i32(0));
        } else parts.push(i32(heightBits(64)));
      }
    }
    parts.push(u8(1), i32(2147483647), u8(0));
  }
  return Buffer.concat(parts);
}

describe('Xaero region reader', () => {
  const reg = decodeRegion(syntheticRegion());
  const at = (x, z) => (8 * 16 + z) * 512 + 4 * 16 + x;

  it('places a chunk by its tile chunk and position', () => {
    expect([...reg.mapped].reduce((a, b) => a + b, 0)).toBe(1);
    expect(reg.mapped[8 * 32 + 4]).toBe(1);
    expect(reg.caveStart[8 * 32 + 4]).toBe(2147483647);
    expect(reg.state[at(15, 15)]).not.toBe(0);
    expect(reg.state[at(16, 0)]).toBe(0);
  });
  it('reads new and repeated block states, with properties', () => {
    expect(reg.states[reg.state[at(0, 0)] - 1]).toBe('minecraft:oak_log[axis=y]');
    expect(reg.state[at(0, 2)]).toBe(reg.state[at(0, 0)]);
    expect(reg.states[reg.state[at(5, 5)] - 1]).toBe('minecraft:grass_block');
  });
  it('reads 12-bit signed heights and the top height byte', () => {
    expect(reg.height[at(0, 0)]).toBe(70);
    expect(reg.height[at(0, 1)]).toBe(-20);
    expect([reg.height[at(0, 2)], reg.top[at(0, 2)]]).toEqual([60, 63]);
    expect([reg.height[at(0, 3)], reg.top[at(0, 3)]]).toEqual([300, 301]);
    expect(reg.top[at(5, 5)]).toBe(64);
    expect(reg.light[at(0, 0)]).toBe(15);
  });
  it('reads biomes by name, then by palette index', () => {
    expect(reg.biomes).toEqual(['lumaevents:wyck/plains']);
    expect(reg.biome[at(0, 0)]).toBe(1);
    expect(reg.biome[at(0, 1)]).toBe(1);
    expect(reg.biome[at(0, 2)]).toBe(0);
  });
  it('keeps the first overlay of a column', () => {
    expect(reg.states[reg.overlay[at(0, 2)] - 1]).toBe('minecraft:water');
    expect(reg.states[reg.overlay[at(0, 3)] - 1]).toBe('minecraft:ice');
    expect(reg.overlays[at(0, 3)]).toBe(2);
    expect(reg.overlay[at(0, 0)]).toBe(0);
  });
  it('reads the files the ingest tests build', () => {
    const made = decodeRegion(regionOf([{ cx: 31, cz: 0, block: 'minecraft:sand', height: -40, biome: 'a:beach', water: 5 }, { cx: 2, cz: 30, block: 'minecraft:stone', height: 200 }]));
    expect([...made.mapped].reduce((a, b) => a + b, 0)).toBe(2);
    const sand = 15 * 512 + 31 * 16 + 15;
    expect([made.states[made.state[sand] - 1], made.height[sand], made.top[sand], made.biomes[made.biome[sand] - 1]]).toEqual(['minecraft:sand', -40, -35, 'a:beach']);
    expect(made.states[made.overlay[sand] - 1]).toBe('minecraft:water');
    expect(made.height[(30 * 16 + 3) * 512 + 2 * 16 + 9]).toBe(200);
  });
  it('refuses other save versions rather than guessing', () => {
    expect(() => decodeRegion(syntheticRegion((8 << 16) | 9))).toThrow(/unsupported region save version 8\.9/);
    expect(() => decodeRegion(Buffer.from([1, 2, 3]))).toThrow();
  });
  it('sorts block state properties', () => {
    expect(stateKey({ Name: 'minecraft:oak_stairs', Properties: { half: 'top', facing: 'east' } })).toBe('minecraft:oak_stairs[facing=east,half=top]');
    expect(stateKey({ id: 'minecraft:stone' })).toBe('minecraft:stone');
  });
});

describe('zip reader', () => {
  it('reads a deflated entry and when it was written', () => {
    const entry = readZipEntry(zipOf('region.xaero', Buffer.from('pale side '.repeat(50))), 'region.xaero');
    expect(entry.data.toString()).toBe('pale side '.repeat(50));
    expect(entry.written).toBe(Date.UTC(2026, 11, 24, 19, 30, 42));
  });
  it('reads a stored entry, and says when the entry is missing', () => {
    const archive = zipOf('a.bin', Buffer.from([1, 2, 3]), [2026, 12, 24, 0, 0, 0], 0);
    expect([...readZipEntry(archive, 'a.bin').data]).toEqual([1, 2, 3]);
    expect(() => readZipEntry(archive, 'region.xaero')).toThrow(/not found/);
    expect(() => readZipEntry(Buffer.alloc(40), 'x')).toThrow(/not a zip/);
  });
});

// ---------- the published formats ----------
/** A tile with something in every plane: hills, a lake, a hole, and borders. */
function sampleTile(seed = 1) {
  const tile = blankTile();
  let s = seed;
  const rand = () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296;
  for (let z = 0; z < TILE; z++) {
    for (let x = 0; x < TILE; x++) {
      const i = z * TILE + x;
      if (x >= 100 && x < 132 && z >= 40 && z < 72) continue; // unexplored
      tile.block[i] = 1 + Math.floor(rand() * 300);
      tile.biome[i] = 1 + ((x >> 6) + (z >> 6)) % 27;
      tile.height[i] = Math.round(-60 + 160 * (0.5 + 0.5 * Math.sin(x / 37) * Math.cos(z / 29)) + rand() * 2);
      if (x > 300 && z > 300) {
        tile.overlay[i] = 7;
        tile.depth[i] = Math.min(15, 1 + ((x + z) % 20));
      }
    }
  }
  tile.height[5] = -2000;
  tile.height[6] = 2000;
  for (let k = 0; k <= TILE; k++) tile.north[k] = (k % 300) - 60;
  for (let k = 0; k < TILE; k++) tile.west[k] = k % 7 ? 80 - (k % 90) : NO_HEIGHT;
  return tile;
}
// Whole planes are compared as bytes: deep equality over 262,144 elements is far too slow on CI.
const bytes = (typed) => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
const PLANES_KEPT = ['block', 'biome', 'overlay', 'depth', 'north', 'west'];
/** The tile's heights where it is mapped (the height of an unmapped column is not kept). */
const heights = (tile) => bytes(tile.height.map((h, i) => (tile.block[i] ? h : 0)));
function expectSameTile(seen, tile) {
  for (const plane of PLANES_KEPT) expect(bytes(seen[plane]).equals(bytes(tile[plane])), plane).toBe(true);
  expect(heights(seen).equals(heights(tile)), 'height').toBe(true);
}

describe('map tiles', () => {
  const tile = sampleTile();
  const packed = encodeTile(tile);

  it('survive a round trip through the build script', () => {
    expectSameTile(decodeTile(packed), tile);
  });
  it('are read identically by the site', async () => {
    const raw = await inflate(new Uint8Array(packed));
    expect(Buffer.from(raw).equals(inflateSync(packed))).toBe(true);
    expectSameTile(decodeTileInBrowser(raw), tile);
  });
  it('are rejected by the site when they are something else', () => {
    expect(() => decodeTileInBrowser(new Uint8Array(100))).toThrow(/not a Pale Side map tile/);
    const raw = inflateSync(packed);
    raw[3] = 0x31; // "PSM1"
    expect(() => decodeTileInBrowser(raw)).toThrow();
  });
  it('encode the same bytes for the same tile', () => {
    expect(encodeTile(decodeTile(packed)).equals(packed)).toBe(true);
  });
  it('shrink into a quadrant of their parent, every second column', () => {
    const parent = blankTile();
    downsampleInto(parent, tile, 1, 0);
    const half = TILE / 2;
    expect(parent.block[0]).toBe(0);
    expect(parent.block[half]).toBe(tile.block[0]);
    expect(parent.height[10 * TILE + half + 7]).toBe(tile.height[20 * TILE + 14]);
    expect(parent.depth[200 * TILE + half + 200]).toBe(tile.depth[400 * TILE + 400]);
    expect(parent.block[half * TILE + half]).toBe(0);
  });
  it('take their borders from the neighbours to the north, west and north-west', () => {
    const north = edgesOf(sampleTile(2));
    const west = edgesOf(sampleTile(3));
    const corner = edgesOf(sampleTile(4));
    const t = blankTile();
    setBorder(t, north, west, corner);
    expect(t.north[0]).toBe(corner.south[TILE - 1]);
    expect(bytes(t.north.subarray(1)).equals(bytes(north.south))).toBe(true);
    expect(bytes(t.west).equals(bytes(west.east))).toBe(true);
    setBorder(t, undefined, west, undefined);
    expect(t.north.every((h) => h === NO_HEIGHT)).toBe(true);
  });
  it('report unexplored edge columns as having no height', () => {
    const t = blankTile();
    t.block[(TILE - 1) * TILE + 3] = 5;
    t.height[(TILE - 1) * TILE + 3] = 42;
    const edges = edgesOf(t);
    expect(edges.south[3]).toBe(42);
    expect(edges.south[4]).toBe(NO_HEIGHT);
    expect(edges.east[0]).toBe(NO_HEIGHT);
  });
});

describe('capture times', () => {
  it('survive a round trip, negative regions included', () => {
    const a = new Uint32Array(1024);
    a[0] = 1;
    a[1023] = 1798156800;
    const b = new Uint32Array(1024).fill(4294967295);
    const back = decodeStamps(encodeStamps(new Map([['-3_2', a], ['0_-1', b]])));
    expect([...back.keys()].sort()).toEqual(['-3_2', '0_-1']);
    expect(bytes(back.get('-3_2')).equals(bytes(a))).toBe(true);
    expect(bytes(back.get('0_-1')).equals(bytes(b))).toBe(true);
  });
});

describe('search index', () => {
  it('is read by the site as the build script wrote it', async () => {
    const cells = new Map([[packCell(3, -2), 40], [packCell(-200, 150), 4096], [packCell(-200, 151), 1]]);
    const packed = encodeIndex([{ kind: 0, index: 12, cells }, { kind: 1, index: 3, cells: new Map([[packCell(0, 0), 9]]) }]);
    const index = decodeIndex(await inflate(new Uint8Array(packed)));
    expect(index.cellShift).toBe(CELL_SHIFT);
    expect(index.keys.map((k) => [k.kind, k.index, k.total])).toEqual([['block', 12, 4137], ['biome', 3, 9]]);
    const pairs = [];
    for (let i = 0; i < index.keys[0].cells.length; i += 2) pairs.push([...unpackCell(index.keys[0].cells[i]), index.keys[0].cells[i + 1]]);
    expect(pairs).toEqual([[-200, 150, 4096], [-200, 151, 1], [3, -2, 40]]);
  });
});

// ---------- colours ----------
describe('colour table', () => {
  const blocks = ['', 'minecraft:stone', 'minecraft:grass_block', 'minecraft:short_grass', 'minecraft:chest', 'modded:mystery', 'minecraft:water', 'minecraft:ice'];
  const biomes = ['', 'a:plains', 'a:hollow', 'a:bog'];
  const pairKey = (block, biome) => block * 256 + biome;
  const hist = (...pairs) => new Map(pairs);
  const columns = (...keys) => new Map(keys.map((k) => [k, 100]));
  const resolve = (extra = {}) =>
    resolveColours({
      blocks,
      biomes,
      pairKey,
      waterDepths: 4,
      vanilla: { 'minecraft:chest': '805020' },
      baseSamples: new Map([
        [pairKey(1, 1), hist([0x919191, 50], [0x565656, 9])],
        [pairKey(2, 1), hist([0x7a7582, 40])],
        [pairKey(2, 2), hist([0x345e53, 40])],
        [pairKey(3, 1), hist([0x3d3a41, 10])],
      ]),
      waterSamples: new Map([[1 * 16 + 1, hist([0x524346, 30])], [1 * 16 + 3, hist([0x403a42, 20])], [2 * 16 + 1, hist([0x294346, 20])]]),
      overlaySamples: new Map([[7, hist([0xa0b4e6, 5])]]),
      pairColumns: columns(pairKey(1, 1), pairKey(1, 2), pairKey(2, 1), pairKey(2, 2), pairKey(3, 2), pairKey(4, 1), pairKey(5, 1)),
      ...extra,
    });

  it('uses the most common drawn colour, for every biome when the block is not tinted', () => {
    const { table } = resolve();
    expect(table.block[1]).toBe('919191');
    expect(table.byBiome[1]).toBeUndefined();
  });
  it('takes a colour drawn in another dimension over a plain texture, but never over a sample or for a tinted block', () => {
    const elsewhere = new Map([['minecraft:chest', hist([0x996644, 9])], ['minecraft:stone', hist([0x010203, 99])], ['minecraft:short_grass', hist([0x010203, 99])]]);
    const { table, report } = resolve({ elsewhere });
    expect(table.block[4]).toBe('996644');
    expect(report.methods['drawn in another dimension']).toBe(100);
    expect(table.block[1]).toBe('919191');
    expect(table.block[3]).toBe('3d3a41');
  });
  it('gives tinted blocks a colour per biome', () => {
    const { table } = resolve();
    const colourIn = (block, biome) => table.byBiome[block]?.[biome] ?? table.block[block];
    expect(colourIn(2, 1)).toBe('7a7582');
    expect(colourIn(2, 2)).toBe('345e53');
  });
  it('breaks a tie between two colours the same way whatever order they were counted in', () => {
    const tied = (first, second) => resolve({ baseSamples: new Map([[pairKey(1, 1), hist([first, 5], [second, 5])]]) }).table.block[1];
    expect(tied(0x919191, 0x565656)).toBe('565656');
    expect(tied(0x565656, 0x919191)).toBe('565656');
  });
  it('borrows a tint through grass for a biome a plant was never sampled in', () => {
    const { table, report } = resolve();
    // short grass in the hollow = its plains colour scaled by how grass itself changes between the two
    const scaled = [0x3d, 0x3a, 0x41].map((v, i) => Math.round((v * [0x34, 0x5e, 0x53][i]) / [0x7a, 0x75, 0x82][i]));
    expect(table.byBiome[3][2]).toBe(scaled.map((v) => v.toString(16).padStart(2, '0')).join(''));
    expect(report.methods['borrowed tint']).toBe(100);
  });
  it('falls back to the vanilla texture, then to magenta with a report', () => {
    const { table, report } = resolve();
    expect(table.block[4]).toBe('805020');
    expect(table.block[5]).toBe('ff00ff');
    expect(report.unknown).toEqual([{ id: 'modded:mystery', columns: 100 }]);
    expect(report.methods['vanilla texture']).toBe(100);
  });
  it('fills missing water depths from the nearest known one, and keeps biome differences', () => {
    const { table } = resolve();
    expect(table.water.default).toEqual(['524346', '524346', '403a42', '403a42']);
    expect(table.water.byBiome[2][0]).toBe('294346');
    expect(table.water.byBiome[1]).toBeUndefined();
    expect(table.overlay).toEqual({ 7: 'a0b4e6' });
  });
  it('copes with no samples at all', () => {
    const { table, report } = resolve({ baseSamples: new Map(), waterSamples: new Map(), overlaySamples: new Map() });
    expect(table.block[4]).toBe('805020');
    expect(table.block[1]).toBe('ff00ff');
    expect(table.water.default).toEqual([]);
    expect(report.unknown.length).toBeGreaterThan(0);
  });
});
