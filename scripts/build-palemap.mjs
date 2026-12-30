#!/usr/bin/env node
// Ingests Xaero's World Map data into the Pale Side map (public/paleside/).
//
//   npm run palemap -- [<folder>]... [--dim nether|end] [--reset] [--dry] [--out <folder>] [--state <folder>]
//
// Each <folder> is one `mw$default`-style folder copied out of
// `<instance>/xaero/world-map/Multiplayer_play.lumamc.net/lumaevents$pale_side_overworld/`: `<rx>_<rz>.zip` regions
// (or `...pale_side_nether/`, `...pale_side_end/` with --dim, each a map of its own in public/paleside/<dim>/)
// for the surface, `caves/<n>/` for cave layers, and optionally `cache_<n>/` with the textures the client drew.
//
// The map already published is the starting point: its level-0 tiles are read back, the new folders are merged in
// chunk by chunk (a chunk is replaced only by a copy from a more recently written region file; the times are kept in
// data/palemap/chunks/), and zoom levels, search indexes and colours are rebuilt. So the folders are only needed
// for the run that ingests them. With no folder the map is rebuilt from what is published; --reset starts empty.
//
// Output: t/<layer>/<level>/<x>_<z>.bin tiles (512 x 512 samples, level n = every 2^n-th block), i/<layer>.bin
// search indexes, and meta.json with the palettes, colours and tile lists. See scripts/lib/palemap-format.mjs.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeCache } from './lib/xaero-cache.mjs';
import { decodeRegion, readZipEntry } from './lib/xaero-region.mjs';
import { CELL_SHIFT, MAX_DEPTH, TILE, blankTile, decodeStamps, decodeTile, downsampleInto, edgesOf, encodeIndex, encodeStamps, encodeTile, packCell, setBorder } from './lib/palemap-format.mjs';
import { resolveColours } from './lib/palemap-colours.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'palemap');
const DIMS = ['overworld', 'nether', 'end'];
const args = process.argv.slice(2);
const sources = [];
let dim = 'overworld';
let out = null;
let state = null; // capture times and colour samples; only moved for trial runs into another --out
let dry = false;
let reset = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') out = resolve(args[++i]);
  else if (args[i] === '--state') state = resolve(args[++i]);
  else if (args[i] === '--dim') dim = args[++i];
  else if (args[i] === '--dry') dry = true;
  else if (args[i] === '--reset') reset = true;
  else if (args[i].startsWith('--')) throw new Error(`unknown option ${args[i]}`);
  else sources.push(resolve(args[i]));
}
for (const s of sources) if (!existsSync(s) || !statSync(s).isDirectory()) throw new Error(`not a folder: ${s}`);
if (!DIMS.includes(dim)) throw new Error(`unknown dimension ${dim}: use one of ${DIMS.join(', ')}`);
// The overworld was the only map at first and keeps the top folder; the others sit inside it.
const subfolder = dim === 'overworld' ? '' : dim;
out ??= join(ROOT, 'public', 'paleside', subfolder);
state ??= join(DATA, subfolder);
for (const s of sources) {
  const found = /pale_side_(overworld|nether|end)$/.exec(dirname(s))?.[1];
  if (found && found !== dim) throw new Error(`${s} holds the ${found}, not the ${dim}: pass --dim ${found}`);
}

/**
 * Relief shading, after what Xaero's World Map draws (measured from its texture cache): a column is compared with
 * its north and north-west neighbours. Brightness for: flat, lower than north, higher than north, higher than both,
 * then level with north but 1, 2, 3, 4, 5+ off north-west. The viewer applies these (src/lib/palemap/paint.ts).
 */
const SHADE = [1, 0.6, 1.05, 1.16, 0.85, 0.8, 0.75, 0.7, 0.65];
/** How many blocks of height difference count as one shading step at each zoom level. */
const shadeStep = (level) => 2 ** Math.ceil(level / 2);
/** Layers with fewer chunks than this are kept but left out of the viewer's layer list. */
const SPARSE_LAYER_CHUNKS = 64;
/** Stop adding zoom levels once a level has this few tiles (or at MAX_LEVEL). */
const TOP_LEVEL_TILES = 4;
const MAX_LEVEL = 7;
const WATER_DEPTHS = 12;
const REGION_FILE = /^(-?\d+)_(-?\d+)\.zip$/;
const FULL_CAVE = -2147483648;
/** Colour histograms keep this many distinct values per key between runs. */
const KEPT_COLOURS = 12;

// ---------- what is already published ----------
let previous = null;
if (!reset) {
  try {
    previous = JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8'));
  } catch {
    /* first build */
  }
}
if (!previous && !sources.length) throw new Error('nothing to do: no published map to rebuild and no folder to ingest');
if (!dry && existsSync(out) && readdirSync(out).length && !existsSync(join(out, 'meta.json'))) {
  throw new Error(`${out} is not empty and is not a Pale Side map; refusing to write into it`);
}

// Palettes carry over, so palette numbers stay put and tiles of untouched regions come out byte-identical.
const blocks = previous?.blocks ?? ['']; // index 0 = unmapped
const blockIds = new Map(blocks.map((id, i) => [id, i]).slice(1));
const blockIndex = (id) => {
  if (id === 'minecraft:air' || id === 'minecraft:cave_air' || id === 'minecraft:void_air') return 0;
  let i = blockIds.get(id);
  if (i === undefined) blockIds.set(id, (i = blocks.push(id) - 1));
  return i;
};
const biomes = previous?.biomes ?? [''];
const biomeIds = new Map(biomes.map((id, i) => [id, i]).slice(1));
const biomeIndex = (id) => {
  let i = biomeIds.get(id);
  if (i === undefined) biomeIds.set(id, (i = biomes.push(id) - 1));
  if (i > 255) throw new Error('more than 255 biomes: the tile format stores biomes in one byte');
  return i;
};
const pairKey = (block, biome) => block * 256 + biome;

// ---------- layers ----------
const regionKeys = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => REGION_FILE.test(f)).map((f) => f.slice(0, -4)) : []);
const caveOf = (id) => (id === 'surface' ? null : id === 'cfull' ? FULL_CAVE : Number(id.slice(1)));
const layers = new Map();
const layerFor = (id) => {
  if (!layers.has(id)) layers.set(id, { id, cave: caveOf(id), dirs: [], stored: new Set() });
  return layers.get(id);
};
for (const old of previous?.layers ?? []) for (let k = 0; k < old.levels[0].length; k += 2) layerFor(old.id).stored.add(`${old.levels[0][k]}_${old.levels[0][k + 1]}`);
for (const src of sources) {
  if (regionKeys(src).length) layerFor('surface').dirs.push(src);
  const caves = join(src, 'caves');
  if (!existsSync(caves)) continue;
  for (const sub of readdirSync(caves)) {
    if (!/^-?\d+$/.test(sub) || !regionKeys(join(caves, sub)).length) continue;
    layerFor(Number(sub) === FULL_CAVE ? 'cfull' : `c${sub}`).dirs.push(join(caves, sub));
  }
}
const layerOrder = [...layers.values()].sort((a, b) => (a.cave === null ? -1 : b.cave === null ? 1 : b.cave - a.cave));

// ---------- reading and merging ----------
let newest = previous ? Date.parse(previous.mapped[1]) : 0;
let oldest = previous ? Date.parse(previous.mapped[0]) : Infinity;
function readParts(layer, key) {
  const parts = [];
  for (const dir of layer.dirs) {
    const file = join(dir, `${key}.zip`);
    if (!existsSync(file)) continue;
    const entry = readZipEntry(readFileSync(file), 'region.xaero');
    newest = Math.max(newest, entry.written);
    oldest = Math.min(oldest, entry.written);
    parts.push({ dir, written: Math.floor(entry.written / 1000), reg: decodeRegion(entry.data) });
  }
  return parts.sort((a, b) => a.written - b.written);
}

/**
 * One region of the map: the published tile (if any) with every newer chunk of `parts` laid over it.
 * Returns the tile, each chunk's capture time, and how many chunks were new or replaced.
 */
function merge(layer, key, parts, oldStamps) {
  const stored = layer.stored.has(key);
  const tile = stored ? decodeTile(readFileSync(join(out, 't', layer.id, '0', `${key}.bin`))) : blankTile();
  const stamps = new Uint32Array(1024);
  if (oldStamps) stamps.set(oldStamps);
  else if (stored) {
    // Published without a time record: treat what is there as older than anything ingested now.
    for (let c = 0; c < 1024; c++) {
      const x0 = (c & 31) * 16;
      const z0 = (c >> 5) * 16;
      for (let k = 0; k < 256 && !stamps[c]; k++) if (tile.block[(z0 + (k >> 4)) * TILE + x0 + (k & 15)]) stamps[c] = 1;
    }
  }
  let added = 0;
  let replaced = 0;
  for (const { reg, written } of parts) {
    const blockOf = reg.states.map((s) => blockIndex(s.split('[')[0]));
    const biomeOf = reg.biomes.map(biomeIndex);
    for (let c = 0; c < 1024; c++) {
      if (!reg.mapped[c] || written <= stamps[c]) continue;
      if (stamps[c]) replaced++;
      else added++;
      stamps[c] = written;
      const x0 = (c & 31) * 16;
      const z0 = (c >> 5) * 16;
      for (let z = z0; z < z0 + 16; z++) {
        for (let x = x0; x < x0 + 16; x++) {
          const i = z * TILE + x;
          const block = blockOf[reg.state[i] - 1];
          const over = block && reg.overlay[i] ? blockOf[reg.overlay[i] - 1] : 0;
          const depth = over ? Math.max(0, reg.top[i] - reg.height[i]) : 0;
          tile.block[i] = block;
          tile.biome[i] = block && reg.biome[i] ? biomeOf[reg.biome[i] - 1] : 0;
          tile.height[i] = reg.height[i] + depth;
          tile.overlay[i] = over;
          tile.depth[i] = Math.min(MAX_DEPTH, depth);
        }
      }
    }
  }
  return { tile, stamps, added, replaced };
}

// ---------- colour sampling (surface only: cave textures are darkened by depth) ----------
// Histograms of the exact colours Xaero drew, kept between runs under names so they survive palette changes.
const baseSamples = new Map(); // pairKey(block, biome) -> Map<rgb, count>
const waterSamples = new Map(); // biome * 16 + depth -> Map<rgb, count>
const overlaySamples = new Map(); // block -> Map<rgb, count>
// Texture files already counted ("<region>@<seconds written>@<bytes>"), so ingesting a folder again adds nothing.
const sampledCaches = new Set();
const samplesFile = join(state, 'colour-samples.json');
if (!reset && existsSync(samplesFile)) {
  const kept = JSON.parse(readFileSync(samplesFile, 'utf8'));
  for (const id of kept.caches ?? []) sampledCaches.add(id);
  for (const [block, biome, hist] of kept.base) baseSamples.set(pairKey(blockIndex(block), biome ? biomeIndex(biome) : 0), new Map(hist));
  for (const [biome, depth, hist] of kept.water) waterSamples.set((biome ? biomeIndex(biome) : 0) * 16 + depth, new Map(hist));
  for (const [block, hist] of kept.overlay) overlaySamples.set(blockIndex(block), new Map(hist));
}
const bump = (map, key, rgb) => {
  let hist = map.get(key);
  if (!hist) map.set(key, (hist = new Map()));
  if (hist.size < 4096 || hist.has(rgb)) hist.set(rgb, (hist.get(rgb) || 0) + 1);
};
let sampled = 0;
function sample(reg, cache) {
  const blockOf = reg.states.map((s) => blockIndex(s.split('[')[0]));
  const biomeOf = reg.biomes.map(biomeIndex);
  const water = blockIndex('minecraft:water');
  const top = (i) => (reg.overlay[i] ? reg.top[i] : reg.height[i]);
  for (let z = 1; z < TILE - 1; z++) {
    for (let x = 1; x < TILE - 1; x++) {
      const i = z * TILE + x;
      if (!reg.state[i] || !cache.have[(z >> 6) * 8 + (x >> 6)]) continue;
      // Xaero shades by the north and north-west neighbours only, so a column level with both shows its plain colour.
      const n = i - TILE;
      const nw = n - 1;
      if (!reg.state[n] || !reg.state[nw]) continue;
      const h = top(i);
      if (top(n) !== h || top(nw) !== h) continue;
      const over = reg.overlay[i];
      if (!reg.overlay[n] !== !over || !reg.overlay[nw] !== !over) continue;
      // Biome colours are blended near borders; only sample where the 3 x 3 neighbourhood is one biome.
      const b = reg.biome[i];
      if (reg.biome[n] !== b || reg.biome[nw] !== b || reg.biome[n + 1] !== b || reg.biome[i - 1] !== b || reg.biome[i + 1] !== b || reg.biome[i + TILE - 1] !== b || reg.biome[i + TILE] !== b || reg.biome[i + TILE + 1] !== b) continue;
      const rgb = (cache.rgba[i * 4] << 16) | (cache.rgba[i * 4 + 1] << 8) | cache.rgba[i * 4 + 2];
      if (!rgb) continue;
      const block = blockOf[reg.state[i] - 1];
      if (!block) continue;
      const biome = b ? biomeOf[b - 1] : 0;
      sampled++;
      if (!over) bump(baseSamples, pairKey(block, biome), rgb);
      else if (blockOf[over - 1] === water) bump(waterSamples, biome * 16 + Math.max(1, Math.min(WATER_DEPTHS, reg.top[i] - reg.height[i])), rgb);
      else bump(overlaySamples, blockOf[over - 1], rgb);
    }
  }
}
function sampleCaches(key, parts) {
  for (const part of parts) {
    for (const sub of readdirSync(part.dir).filter((d) => /^cache_\d+$/.test(d))) {
      const file = join(part.dir, sub, `${key}.xwmc`);
      if (!existsSync(file)) continue;
      try {
        const bytes = readFileSync(file);
        const entry = readZipEntry(bytes);
        const id = `${key}@${Math.floor(entry.written / 1000)}@${bytes.length}`;
        if (sampledCaches.has(id)) continue;
        sample(part.reg, decodeCache(entry.data));
        sampledCaches.add(id);
      } catch (e) {
        console.warn(`  skipped cache ${sub}/${key}.xwmc: ${e.message}`);
      }
    }
  }
}

// ---------- output ----------
if (!dry && reset) {
  rmSync(join(out, 't'), { recursive: true, force: true });
  rmSync(join(out, 'i'), { recursive: true, force: true });
  rmSync(join(state, 'chunks'), { recursive: true, force: true });
}
let mapBytes = 0;
let filesChanged = 0;
const written = new Set();
function write(file, data) {
  written.add(file);
  if (!relative(out, file).startsWith('..')) mapBytes += data.length;
  if (existsSync(file) && readFileSync(file).equals(data)) return;
  filesChanged++;
  if (dry) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

const pairColumns = new Map(); // pairKey(block, biome) -> columns in the finished map, all layers
const count = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);
const layerMeta = [];
const t0 = Date.now();

for (const layer of layerOrder) {
  const stampsFile = join(state, 'chunks', `${layer.id}.bin`);
  const oldStamps = !reset && existsSync(stampsFile) ? decodeStamps(readFileSync(stampsFile)) : new Map();
  // A region that is nothing but air has capture times but no published tile: it still has to be carried forward.
  const keys = [...new Set([...layer.stored, ...oldStamps.keys(), ...layer.dirs.flatMap(regionKeys)])].map((k) => k.split('_').map(Number)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const newStamps = new Map();
  let chunks = 0;
  let added = 0;
  let replaced = 0;

  // Pass 1: the surface heights along every region's south and east edge (the next region's shading needs them),
  // and colour samples wherever an ingested folder kept its texture cache.
  const edges = new Map();
  for (const [rx, rz] of keys) {
    const key = `${rx}_${rz}`;
    const parts = readParts(layer, key);
    if (layer.cave === null) sampleCaches(key, parts);
    const merged = merge(layer, key, parts, oldStamps.get(key));
    edges.set(key, edgesOf(merged.tile));
    newStamps.set(key, merged.stamps);
    added += merged.added;
    replaced += merged.replaced;
    for (let c = 0; c < 1024; c++) if (merged.stamps[c]) chunks++;
  }

  // Pass 2: encode level 0, count what is where, and start level 1.
  const index = new Map(); // kind * 65536 + palette index -> Map<packed cell, count>
  const indexAdd = (key, cell, n) => {
    let cells = index.get(key);
    if (!cells) index.set(key, (cells = new Map()));
    cells.set(cell, (cells.get(cell) || 0) + n);
  };
  const levels = [[]];
  const pending = [];
  let parents = new Map();
  let columns = 0;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
  const tally = new Uint32Array(65536);
  const parentOf = (map, x, z) => {
    const key = `${x >> 1}_${z >> 1}`;
    if (!map.has(key)) map.set(key, { x: x >> 1, z: z >> 1, tile: blankTile() });
    return map.get(key).tile;
  };
  for (const [rx, rz] of keys) {
    const key = `${rx}_${rz}`;
    const { tile } = merge(layer, key, readParts(layer, key), oldStamps.get(key));
    setBorder(tile, edges.get(`${rx}_${rz - 1}`), edges.get(`${rx - 1}_${rz}`), edges.get(`${rx - 1}_${rz - 1}`));
    let any = false;
    const cellSize = 1 << CELL_SHIFT;
    for (let cz = 0; cz < TILE; cz += cellSize) {
      for (let cx = 0; cx < TILE; cx += cellSize) {
        const touched = [];
        const add = (k) => {
          if (!tally[k]++) touched.push(k);
        };
        for (let z = cz; z < cz + cellSize; z++) {
          for (let x = cx; x < cx + cellSize; x++) {
            const i = z * TILE + x;
            const block = tile.block[i];
            if (!block) continue;
            columns++;
            add(block);
            if (tile.overlay[i]) add(tile.overlay[i]);
            if (tile.biome[i]) add(32768 + tile.biome[i]);
            count(pairColumns, pairKey(block, tile.biome[i]));
            const h = tile.height[i];
            if (h - tile.depth[i] < minY) minY = h - tile.depth[i];
            if (h > maxY) maxY = h;
            const bx = rx * TILE + x;
            const bz = rz * TILE + z;
            if (bx < minX) minX = bx;
            if (bx > maxX) maxX = bx;
            if (bz < minZ) minZ = bz;
            if (bz > maxZ) maxZ = bz;
          }
        }
        if (!touched.length) continue;
        any = true;
        const cell = packCell((rx * TILE + cx) >> CELL_SHIFT, (rz * TILE + cz) >> CELL_SHIFT);
        for (const k of touched) {
          indexAdd(k >= 32768 ? 65536 + k - 32768 : k, cell, tally[k]);
          tally[k] = 0;
        }
      }
    }
    if (!any) continue;
    // Held back until the layer has been read completely, so a failed run leaves tiles and capture times in step.
    pending.push([join(out, 't', layer.id, '0', `${key}.bin`), encodeTile(tile)]);
    levels[0].push(rx, rz);
    downsampleInto(parentOf(parents, rx, rz), tile, rx & 1, rz & 1);
  }
  if (!columns) {
    console.log(`${layer.id}: ${chunks} chunks of nothing but air, left out`);
    continue;
  }
  for (const [file, data] of pending) write(file, data);
  write(stampsFile, encodeStamps(newStamps));
  if (levels[0].length / 2 <= TOP_LEVEL_TILES) parents.clear();

  // Higher levels: a whole level fits in memory, so each tile reads its neighbours' edges directly.
  for (let level = 1; parents.size; level++) {
    const current = parents;
    parents = new Map();
    levels.push([]);
    const levelEdges = new Map([...current].map(([key, { tile }]) => [key, edgesOf(tile)]));
    for (const { x, z, tile } of [...current.values()].sort((a, b) => a.z - b.z || a.x - b.x)) {
      setBorder(tile, levelEdges.get(`${x}_${z - 1}`), levelEdges.get(`${x - 1}_${z}`), levelEdges.get(`${x - 1}_${z - 1}`));
      write(join(out, 't', layer.id, String(level), `${x}_${z}.bin`), encodeTile(tile));
      levels[level].push(x, z);
      // Tiles either side of the origin never share a parent, so "one tile left" is not a usable stopping rule.
      if (current.size > TOP_LEVEL_TILES && level < MAX_LEVEL) downsampleInto(parentOf(parents, x, z), tile, x & 1, z & 1);
    }
  }

  const keysOut = [...index].map(([k, cells]) => ({ kind: k >> 16, index: k & 65535, cells })).sort((a, b) => a.kind - b.kind || a.index - b.index);
  write(join(out, 'i', `${layer.id}.bin`), encodeIndex(keysOut));
  const y = layer.cave === null || layer.cave === FULL_CAVE ? null : [layer.cave * 16, layer.cave * 16 + 15];
  layerMeta.push({ id: layer.id, y, sparse: chunks < SPARSE_LAYER_CHUNKS || undefined, columns, chunks, bounds: [minX, minZ, maxX, maxZ], heights: [minY, maxY], levels });
  console.log(`${layer.id}: ${chunks} chunks (${added} new, ${replaced} replaced by a newer capture), ${columns} columns, ${levels.map((l) => l.length / 2).join('+')} tiles, Y ${minY}..${maxY}`);
}

// ---------- colours ----------
let vanilla = {};
const vanillaFile = join(DATA, 'vanilla-colours.json');
if (existsSync(vanillaFile)) vanilla = JSON.parse(readFileSync(vanillaFile, 'utf8'));
// Cave textures cannot be sampled (see above) and the Nether is all cave, so blocks this dimension has no sample of
// take the colour the game drew them in in the overworld.
const elsewhere = new Map();
const overworldSamples = join(DATA, 'colour-samples.json');
if (dim !== 'overworld' && existsSync(overworldSamples)) {
  for (const [block, , hist] of JSON.parse(readFileSync(overworldSamples, 'utf8')).base) {
    if (!elsewhere.has(block)) elsewhere.set(block, new Map());
    const all = elsewhere.get(block);
    for (const [rgb, n] of hist) all.set(rgb, (all.get(rgb) || 0) + n);
  }
}
// Only the most common colours of each tally are kept between runs. Trim before resolving, so the colours come from
// exactly what is saved and a later rebuild from the saved tallies gives the same table.
const keep = (hist) => [...hist].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, KEPT_COLOURS);
for (const tallies of [baseSamples, waterSamples, overlaySamples]) for (const [k, hist] of tallies) tallies.set(k, new Map(keep(hist)));
const colours = resolveColours({ blocks, biomes, baseSamples, waterSamples, overlaySamples, pairColumns, elsewhere, vanilla, waterDepths: WATER_DEPTHS, pairKey });
const share = Object.entries(colours.report.methods).map(([k, v]) => `${k} ${((100 * v) / colours.report.total).toFixed(2)}%`);
console.log(`colours: ${sampled} new texture samples; columns coloured by ${share.join(', ')}`);
if (colours.report.unknown.length) console.log(`  no colour source for: ${colours.report.unknown.map((u) => `${u.id} (${u.columns})`).join(', ')}`);
if (colours.report.guessedTinted.length) console.log(`  treated as biome-tinted from the samples: ${colours.report.guessedTinted.join(', ')}`);

const keptSamples = {
  caches: [...sampledCaches].sort(),
  base: [...baseSamples].sort((a, b) => a[0] - b[0]).map(([k, hist]) => [blocks[k >> 8], biomes[k & 255], [...hist]]),
  water: [...waterSamples].sort((a, b) => a[0] - b[0]).map(([k, hist]) => [biomes[k >> 4], k & 15, [...hist]]),
  overlay: [...overlaySamples].sort((a, b) => a[0] - b[0]).map(([k, hist]) => [blocks[k], [...hist]]),
};
write(samplesFile, Buffer.from(JSON.stringify(keptSamples) + '\n'));

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const meta = {
  format: 2,
  mapped: [day(oldest), day(newest)],
  tile: TILE,
  cellShift: CELL_SHIFT,
  maxDepth: MAX_DEPTH,
  shade: SHADE,
  shadeSteps: Array.from({ length: MAX_LEVEL + 1 }, (_, level) => shadeStep(level)),
  blocks,
  biomes,
  water: blockIds.get('minecraft:water') ?? 0,
  colours: colours.table,
  layers: layerMeta,
};
write(join(out, 'meta.json'), Buffer.from(JSON.stringify(meta)));

// Anything under t/ or i/ that this run did not produce is left over from an older layout.
let stale = 0;
const sweep = (dir) => {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sweep(path);
    else if (!written.has(path)) {
      stale++;
      if (!dry) rmSync(path);
    }
  }
};
sweep(join(out, 't'));
sweep(join(out, 'i'));

const total = [...written].filter((f) => !relative(out, f).startsWith('..')).length;
console.log(`${dry ? 'would leave' : 'map is now'} ${total} files, ${(mapBytes / 1048576).toFixed(1)} MB in ${relative(ROOT, out) || out}: ${filesChanged} written, ${stale} stale removed, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
