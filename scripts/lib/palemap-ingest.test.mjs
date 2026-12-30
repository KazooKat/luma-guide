// Runs scripts/build-palemap.mjs for real on small hand-made Xaero folders, into temporary folders.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeStamps, decodeTile } from './palemap-format.mjs';
import { cacheOf, regionOf, zipOf } from './palemap-fixtures.mjs';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'build-palemap.mjs');
const DAY1 = [2026, 12, 23, 14, 0, 0];
const DAY2 = [2026, 12, 24, 9, 30, 0];
const DAY3 = [2026, 12, 25, 0, 6, 0];

let root;
let out;
let state;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'palemap-test-'));
  out = join(root, 'published');
  state = join(root, 'state');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Writes a Xaero folder: { '<rx>_<rz>': [chunks, when], 'caves/4/<rx>_<rz>': [chunks, when, caveStart] }. */
function folder(name, regions) {
  const dir = join(root, name);
  for (const [path, [chunks, when, caveStart]] of Object.entries(regions)) {
    const file = join(dir, `${path}.zip`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, zipOf('region.xaero', regionOf(chunks, caveStart), when));
  }
  return dir;
}
const ingest = (...args) => execFileSync(process.execPath, [SCRIPT, '--out', out, '--state', state, ...args], { encoding: 'utf8' });
const meta = () => JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8'));
const layer = (id) => meta().layers.find((l) => l.id === id);
/** Block and biome names, surface height and depth at a column of a published level-0 tile. */
function column(layerId, rx, rz, x, z) {
  const m = meta();
  const tile = decodeTile(readFileSync(join(out, 't', layerId, '0', `${rx}_${rz}.bin`)));
  const i = z * 512 + x;
  return { block: m.blocks[tile.block[i]], biome: m.biomes[tile.biome[i]], height: tile.height[i], overlay: m.blocks[tile.overlay[i]], depth: tile.depth[i] };
}
const written = (log) => Number(/: (\d+) written/.exec(log)[1]);

// Every test here starts the script at least once, some several times: allow for a slow CI machine.
const SLOW = { timeout: 60_000 };

describe('ingesting Xaero folders', SLOW, () => {
  it('builds a map from one folder', () => {
    const a = folder('a', {
      '0_0': [[{ cx: 0, cz: 0, block: 'minecraft:stone', height: 70, biome: 'lumaevents:wyck/plains' }, { cx: 1, cz: 0, block: 'minecraft:sand', height: 60, biome: 'lumaevents:wyck/plains', water: 4 }], DAY1],
      '-1_0': [[{ cx: 31, cz: 0, block: 'minecraft:dirt', height: 80 }], DAY1],
      'caves/4/0_0': [[{ cx: 0, cz: 0, block: 'minecraft:deepslate', height: 40 }], DAY1, 70],
    });
    const log = ingest(a);
    expect(log).toMatch(/surface: 3 chunks \(3 new, 0 replaced/);
    const surface = layer('surface');
    expect([surface.chunks, surface.columns, surface.bounds, surface.heights]).toEqual([3, 768, [-16, 0, 31, 15], [60, 80]]);
    expect(surface.levels[0]).toEqual([-1, 0, 0, 0]);
    expect(column('surface', 0, 0, 5, 5)).toEqual({ block: 'minecraft:stone', biome: 'lumaevents:wyck/plains', height: 70, overlay: '', depth: 0 });
    // water: the surface is the water's, the block is the bed 4 below
    expect(column('surface', 0, 0, 20, 5)).toEqual({ block: 'minecraft:sand', biome: 'lumaevents:wyck/plains', height: 64, overlay: 'minecraft:water', depth: 4 });
    expect(column('surface', 0, 0, 40, 5).block).toBe('');
    expect(column('surface', -1, 0, 500, 3).block).toBe('minecraft:dirt');
    expect(layer('c4').y).toEqual([64, 79]);
    expect(column('c4', 0, 0, 0, 0).block).toBe('minecraft:deepslate');
    expect(meta().mapped).toEqual(['2026-12-23', '2026-12-23']);
  });

  it('passes the height of the region next door to the tile that needs it for shading', () => {
    const tile = decodeTile(readFileSync(join(out, 't', 'surface', '0', '0_0.bin')));
    expect([...tile.west.subarray(0, 17)]).toEqual([...Array(16).fill(80), -32768]);
  });

  it('changes nothing when the same folder is ingested again, or when nothing is', () => {
    expect(written(ingest(join(root, 'a')))).toBe(0);
    expect(written(ingest())).toBe(0);
  });

  it('adds new chunks and lets a newer capture replace an older one, but not the other way round', () => {
    const newer = folder('b', {
      '0_0': [[{ cx: 0, cz: 0, block: 'minecraft:snow', height: 71, biome: 'lumaevents:wyck/plains' }, { cx: 5, cz: 5, block: 'minecraft:gravel', height: 66 }], DAY2],
    });
    expect(ingest(newer)).toMatch(/surface: 4 chunks \(1 new, 1 replaced/);
    expect(column('surface', 0, 0, 5, 5)).toMatchObject({ block: 'minecraft:snow', height: 71 });
    expect(column('surface', 0, 0, 20, 5).block).toBe('minecraft:sand'); // not in the newer file: kept
    expect(column('surface', 0, 0, 85, 85).block).toBe('minecraft:gravel');
    expect(meta().mapped).toEqual(['2026-12-23', '2026-12-24']);

    // the first folder again: its copy of chunk 0,0 is older than what is published now
    expect(ingest(join(root, 'a'))).toMatch(/surface: 4 chunks \(0 new, 0 replaced/);
    expect(column('surface', 0, 0, 5, 5).block).toBe('minecraft:snow');
  });

  it('keeps block and biome numbers stable, so untouched tiles are not rewritten', () => {
    const before = readFileSync(join(out, 't', 'surface', '0', '-1_0.bin'));
    const blocks = meta().blocks;
    ingest(folder('c', { '3_3': [[{ cx: 0, cz: 0, block: 'minecraft:andesite', height: 64 }], DAY2] }));
    expect(meta().blocks.slice(0, blocks.length)).toEqual(blocks);
    expect(readFileSync(join(out, 't', 'surface', '0', '-1_0.bin')).equals(before)).toBe(true);
    expect(layer('surface').levels[0]).toEqual([-1, 0, 0, 0, 3, 3]);
  });

  it('remembers when chunks of nothing but air were captured, though they have no tile', () => {
    ingest(folder('d', { '9_9': [[{ cx: 2, cz: 2, block: 'minecraft:air', height: 0 }], DAY2] }));
    expect(existsSync(join(out, 't', 'surface', '0', '9_9.bin'))).toBe(false);
    const chunks = layer('surface').chunks;
    ingest(folder('e', { '-5_-5': [[{ cx: 0, cz: 0, block: 'minecraft:stone', height: 64 }], DAY2] }));
    expect(layer('surface').chunks).toBe(chunks + 1);
    expect(decodeStamps(readFileSync(join(state, 'chunks', 'surface.bin'))).get('9_9')[2 * 32 + 2]).toBeGreaterThan(0);
    // and an older capture of that chunk does not bring a block back
    ingest(folder('f', { '9_9': [[{ cx: 2, cz: 2, block: 'minecraft:stone', height: 64 }], DAY1] }));
    expect(existsSync(join(out, 't', 'surface', '0', '9_9.bin'))).toBe(false);
  });

  it('gives the same map whichever order folders arrive in', () => {
    const one = join(root, 'order1');
    const two = join(root, 'order2');
    const run = (dir, ...args) => execFileSync(process.execPath, [SCRIPT, '--out', join(dir, 'out'), '--state', join(dir, 'state'), ...args], { encoding: 'utf8' });
    const folders = ['a', 'b', 'c', 'd', 'f'].map((name) => join(root, name));
    for (const f of folders) run(one, f);
    run(two, ...[...folders].reverse());
    const read = (dir) => JSON.parse(readFileSync(join(dir, 'out', 'meta.json'), 'utf8'));
    const [m1, m2] = [read(one), read(two)];
    expect(m1.layers.map((l) => [l.id, l.chunks, l.columns, l.bounds])).toEqual(m2.layers.map((l) => [l.id, l.chunks, l.columns, l.bounds]));
    for (let k = 0; k < m1.layers[0].levels[0].length; k += 2) {
      const name = `${m1.layers[0].levels[0][k]}_${m1.layers[0].levels[0][k + 1]}.bin`;
      const t1 = decodeTile(readFileSync(join(one, 'out', 't', 'surface', '0', name)));
      const t2 = decodeTile(readFileSync(join(two, 'out', 't', 'surface', '0', name)));
      // The two maps number their blocks in the order they met them, so compare names (as a loop: these are big).
      let different = 0;
      for (let i = 0; i < t1.block.length; i++) if (m1.blocks[t1.block[i]] !== m2.blocks[t2.block[i]] || (t1.block[i] && t1.height[i] !== t2.height[i])) different++;
      expect(different, name).toBe(0);
    }
  });

  it('reports without writing on a dry run, and starts over on a reset', () => {
    const before = readFileSync(join(out, 'meta.json'), 'utf8');
    const g = folder('g', { '0_0': [[{ cx: 9, cz: 9, block: 'minecraft:clay', height: 50 }], DAY3] });
    expect(ingest(g, '--dry')).toMatch(/would leave/);
    expect(readFileSync(join(out, 'meta.json'), 'utf8')).toBe(before);
    ingest(g, '--reset');
    expect([layer('surface').chunks, meta().layers.length]).toEqual([1, 1]);
    expect(existsSync(join(out, 't', 'surface', '0', '-1_0.bin'))).toBe(false);
    expect(existsSync(join(out, 't', 'c4'))).toBe(false);
  });

  it('refuses a save version it does not know, and an output folder that is not a map', () => {
    const bad = join(root, 'bad');
    mkdirSync(bad, { recursive: true });
    const bytes = regionOf([{ cx: 0, cz: 0, block: 'minecraft:stone', height: 64 }]);
    bytes.writeInt32BE((8 << 16) | 9, 1);
    writeFileSync(join(bad, '0_0.zip'), zipOf('region.xaero', bytes, DAY3));
    expect(() => execFileSync(process.execPath, [SCRIPT, '--out', out, '--state', state, bad], { encoding: 'utf8', stdio: 'pipe' })).toThrow(/unsupported region save version 8\.9/);
    const other = join(root, 'not-a-map');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'notes.txt'), 'keep me');
    expect(() => execFileSync(process.execPath, [SCRIPT, '--out', other, '--state', state, join(root, 'g')], { encoding: 'utf8', stdio: 'pipe' })).toThrow();
    expect(readFileSync(join(other, 'notes.txt'), 'utf8')).toBe('keep me');
  });
});

describe('the other dimensions', SLOW, () => {
  it('refuses a folder that belongs to another dimension than the one being built', () => {
    const nether = folder(join('lumaevents$pale_side_nether', 'mw$default'), { '0_0': [[{ cx: 0, cz: 0, block: 'minecraft:netherrack', height: 40 }], DAY1] });
    const run = (...args) => execFileSync(process.execPath, [SCRIPT, '--out', join(root, 'dim-out'), '--state', join(root, 'dim-state'), nether, ...args], { encoding: 'utf8', stdio: 'pipe' });
    expect(() => run()).toThrow(/holds the nether, not the overworld/);
    expect(existsSync(join(root, 'dim-out'))).toBe(false);
    expect(() => run('--dim', 'aether')).toThrow(/unknown dimension/);
    expect(run('--dim', 'nether')).toMatch(/surface: 1 chunks/);
  });
});

describe('colours from the game\'s own textures', SLOW, () => {
  const run = (...args) => execFileSync(process.execPath, [SCRIPT, '--out', join(root, 'tex-out'), '--state', join(root, 'tex-state'), ...args], { encoding: 'utf8' });
  const table = () => JSON.parse(readFileSync(join(root, 'tex-out', 'meta.json'), 'utf8'));
  const tallies = () => JSON.parse(readFileSync(join(root, 'tex-state', 'colour-samples.json'), 'utf8'));
  const colourOf = (id) => {
    const m = table();
    return m.colours.block[m.blocks.indexOf(id)];
  };
  let dir;

  it('takes a block\'s colour from flat columns of a folder\'s texture cache', () => {
    dir = folder('tex', {
      '0_0': [[{ cx: 0, cz: 0, block: 'minecraft:stone', height: 70, biome: 'a:plains' }, { cx: 20, cz: 20, block: 'minecraft:obsidian', height: 70, biome: 'a:plains' }], DAY1],
    });
    mkdirSync(join(dir, 'cache_1'), { recursive: true });
    writeFileSync(join(dir, 'cache_1', '0_0.xwmc'), zipOf('cache.xaero', cacheOf([{ cx: 0, cz: 0, rgb: 0x0a141e }]), DAY1));
    expect(run(dir)).toMatch(/colours: 196 new texture samples/); // the chunk's 14 x 14 inner columns
    expect(colourOf('minecraft:stone')).toBe('0a141e');
    // obsidian lies outside the cached cell: no sample, so the vanilla texture average stands in
    expect(colourOf('minecraft:obsidian')).toMatch(/^[0-9a-f]{6}$/);
    expect(colourOf('minecraft:obsidian')).not.toBe('ff00ff');
    expect(tallies().base).toEqual([['minecraft:stone', 'a:plains', [[0x0a141e, 196]]]]);
  });

  it('does not count a texture again when its folder is ingested again', () => {
    const log = run(dir);
    expect(log).toMatch(/colours: 0 new texture samples/);
    expect(written(log)).toBe(0);
    expect(tallies().base[0][2]).toEqual([[0x0a141e, 196]]);
  });

  it('keeps the colours when the map is rebuilt without the folder', () => {
    expect(written(run())).toBe(0);
    expect(colourOf('minecraft:stone')).toBe('0a141e');
  });

  it('counts a newer texture of the same region', () => {
    writeFileSync(join(dir, 'cache_1', '0_0.xwmc'), zipOf('cache.xaero', cacheOf([{ cx: 0, cz: 0, rgb: 0x0a141e }]), DAY2));
    expect(run(dir)).toMatch(/colours: 196 new texture samples/);
    expect(tallies().base[0][2]).toEqual([[0x0a141e, 392]]);
  });
});
