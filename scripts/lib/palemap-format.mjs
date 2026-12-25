// The Pale Side map's own file formats, written by scripts/build-palemap.mjs and read by src/lib/palemap/tile.ts
// and src/lib/palemap/search.ts (a test encodes here and decodes there, so the two cannot drift apart).
import { deflateSync, inflateSync } from 'node:zlib';

export const TILE = 512;
const AREA = TILE * TILE;
/** Byte planes of a tile, in file order. */
export const PLANES = ['blockLo', 'blockHi', 'biome', 'heightLo', 'heightHi', 'overlayLo', 'overlayHi', 'depth'];
/** Height of a column nothing is known about. */
export const NO_HEIGHT = -32768;
/** Water (or ice) deeper than this is stored as this. */
export const MAX_DEPTH = 15;

/**
 * An empty tile: every column unmapped. `block` / `overlay` / `biome` are palette indices, 0 = none.
 * `height` is the Y of the surface: the top block, or the water surface when `overlay` is set, in which case the
 * block underneath (`block`) is `depth` lower. `north` / `west` are the surface heights just outside the tile, which
 * relief shading needs: north[0] is the north-west corner, north[1 + x] the column above x, west[z] the one left of z.
 */
export function blankTile() {
  return {
    block: new Uint16Array(AREA),
    biome: new Uint8Array(AREA),
    height: new Int16Array(AREA),
    overlay: new Uint16Array(AREA),
    depth: new Uint8Array(AREA),
    north: new Int16Array(TILE + 1).fill(NO_HEIGHT),
    west: new Int16Array(TILE).fill(NO_HEIGHT),
  };
}

/** Surface height of a column, NO_HEIGHT where unmapped. */
export const surfaceHeight = (tile, i) => (tile.block[i] ? tile.height[i] : NO_HEIGHT);

/**
 * zlib( "PSM2", u16 size, u8 planes, u8 0, the planes, then `north` and `west` as little-endian i16 ).
 * Heights are stored as the zigzag of the difference from the column to the west (restarting at 0 on every row);
 * unmapped columns repeat their neighbour so they cost nothing.
 */
export function encodeTile(tile) {
  const planes = 8 + PLANES.length * AREA;
  const out = Buffer.alloc(planes + (TILE + 1 + TILE) * 2);
  out.write('PSM2', 0, 'latin1');
  out.writeUInt16LE(TILE, 4);
  out.writeUInt8(PLANES.length, 6);
  const [bLo, bHi, bio, hLo, hHi, oLo, oHi, dep] = PLANES.map((_, n) => 8 + n * AREA);
  for (let z = 0; z < TILE; z++) {
    let prev = 0;
    for (let x = 0; x < TILE; x++) {
      const i = z * TILE + x;
      const block = tile.block[i];
      out[bLo + i] = block & 255;
      out[bHi + i] = block >> 8;
      out[bio + i] = tile.biome[i];
      const h = block ? tile.height[i] : prev;
      const d = h - prev;
      const zz = ((d << 1) ^ (d >> 15)) & 0xffff;
      out[hLo + i] = zz & 255;
      out[hHi + i] = zz >> 8;
      prev = h;
      out[oLo + i] = tile.overlay[i] & 255;
      out[oHi + i] = tile.overlay[i] >> 8;
      out[dep + i] = tile.depth[i];
    }
  }
  for (let k = 0; k <= TILE; k++) out.writeInt16LE(tile.north[k], planes + k * 2);
  for (let k = 0; k < TILE; k++) out.writeInt16LE(tile.west[k], planes + (TILE + 1 + k) * 2);
  return deflateSync(out, { level: 9 });
}

/** Reads a tile back (the build keeps no other copy of the merged map than the level-0 tiles it published). */
export function decodeTile(compressed) {
  const raw = inflateSync(compressed);
  if (raw.toString('latin1', 0, 4) !== 'PSM2' || raw.readUInt16LE(4) !== TILE || raw.readUInt8(6) !== PLANES.length) throw new Error('not a PSM2 tile');
  const tile = blankTile();
  const [bLo, bHi, bio, hLo, hHi, oLo, oHi, dep] = PLANES.map((_, n) => 8 + n * AREA);
  for (let z = 0; z < TILE; z++) {
    let prev = 0;
    for (let x = 0; x < TILE; x++) {
      const i = z * TILE + x;
      tile.block[i] = raw[bLo + i] | (raw[bHi + i] << 8);
      tile.biome[i] = raw[bio + i];
      const zz = raw[hLo + i] | (raw[hHi + i] << 8);
      prev += (zz >>> 1) ^ -(zz & 1);
      tile.height[i] = prev;
      tile.overlay[i] = raw[oLo + i] | (raw[oHi + i] << 8);
      tile.depth[i] = raw[dep + i];
    }
  }
  const planes = 8 + PLANES.length * AREA;
  for (let k = 0; k <= TILE; k++) tile.north[k] = raw.readInt16LE(planes + k * 2);
  for (let k = 0; k < TILE; k++) tile.west[k] = raw.readInt16LE(planes + (TILE + 1 + k) * 2);
  return tile;
}

/** Copies every second column of `child` into the quadrant (qx, qz) of its parent tile. */
export function downsampleInto(parent, child, qx, qz) {
  const half = TILE / 2;
  for (let z = 0; z < half; z++) {
    for (let x = 0; x < half; x++) {
      const s = z * 2 * TILE + x * 2;
      const d = (qz * half + z) * TILE + qx * half + x;
      parent.block[d] = child.block[s];
      parent.biome[d] = child.biome[s];
      parent.height[d] = child.height[s];
      parent.overlay[d] = child.overlay[s];
      parent.depth[d] = child.depth[s];
    }
  }
}

/** Fills a tile's `north` / `west` from its neighbours' edges: south rows and east columns of surface heights. */
export function setBorder(tile, north, west, corner) {
  tile.north[0] = corner ? corner.south[TILE - 1] : NO_HEIGHT;
  for (let k = 0; k < TILE; k++) {
    tile.north[1 + k] = north ? north.south[k] : NO_HEIGHT;
    tile.west[k] = west ? west.east[k] : NO_HEIGHT;
  }
}

/** A tile's south row and east column of surface heights, for its neighbours' borders. */
export function edgesOf(tile) {
  const south = new Int16Array(TILE);
  const east = new Int16Array(TILE);
  for (let k = 0; k < TILE; k++) {
    south[k] = surfaceHeight(tile, (TILE - 1) * TILE + k);
    east[k] = surfaceHeight(tile, k * TILE + TILE - 1);
  }
  return { south, east };
}

export const CELL_SHIFT = 6; // search cells are 64 x 64 blocks
/** Packs a cell coordinate pair (each -32768..32767) into one u32. */
export const packCell = (cx, cz) => (((cx + 0x8000) << 16) | (cz + 0x8000)) >>> 0;

/**
 * zlib of little-endian u32s: "PSI1", cell shift, key count, then per key: kind (0 block, 1 biome), palette index,
 * total columns, cell count, and (packed cell, count) pairs sorted by cell.
 * `keys` is an array of { kind, index, cells: Map<packedCell, count> }.
 */
export function encodeIndex(keys) {
  let words = 3;
  for (const k of keys) words += 4 + k.cells.size * 2;
  const bytes = Buffer.alloc(words * 4);
  let p = 0;
  const put = (v) => {
    bytes.writeUInt32LE(v, p);
    p += 4;
  };
  put(0x31495350); // "PSI1"
  put(CELL_SHIFT);
  put(keys.length);
  for (const k of keys) {
    const cells = [...k.cells].sort((a, b) => a[0] - b[0]);
    put(k.kind);
    put(k.index);
    put(cells.reduce((sum, c) => sum + c[1], 0));
    put(cells.length);
    for (const [cell, count] of cells) {
      put(cell);
      put(count);
    }
  }
  return deflateSync(bytes, { level: 9 });
}

/**
 * When each 16 x 16 chunk of each region was last captured (seconds, 0 = never), so a later ingest can tell whether
 * its copy of a chunk is newer. zlib of little-endian: u32 region count, then per region i32 rx, i32 rz, 1024 x u32.
 * `stamps` is a Map<"rx_rz", Uint32Array(1024)>.
 */
export function encodeStamps(stamps) {
  const keys = [...stamps.keys()].map((k) => k.split('_').map(Number)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const bytes = Buffer.alloc(4 + keys.length * (8 + 4096));
  bytes.writeUInt32LE(keys.length, 0);
  let p = 4;
  for (const [rx, rz] of keys) {
    bytes.writeInt32LE(rx, p);
    bytes.writeInt32LE(rz, p + 4);
    const s = stamps.get(`${rx}_${rz}`);
    for (let c = 0; c < 1024; c++) bytes.writeUInt32LE(s[c], p + 8 + c * 4);
    p += 8 + 4096;
  }
  return deflateSync(bytes, { level: 9 });
}

export function decodeStamps(compressed) {
  const bytes = inflateSync(compressed);
  const stamps = new Map();
  const n = bytes.readUInt32LE(0);
  for (let r = 0, p = 4; r < n; r++, p += 8 + 4096) {
    const s = new Uint32Array(1024);
    for (let c = 0; c < 1024; c++) s[c] = bytes.readUInt32LE(p + 8 + c * 4);
    stamps.set(`${bytes.readInt32LE(p)}_${bytes.readInt32LE(p + 4)}`, s);
  }
  return stamps;
}
