// Reader for Xaero's World Map region saves (`<rx>_<rz>.zip` holding one `region.xaero`).
// Layout follows MapSaveLoad.loadRegion / loadPixel / loadOverlay in xaeroworldmap 1.47.5 (save version 8.8):
//   0xFF, int version (major << 16 | minor)
//   repeated until EOF: byte tileChunk (x << 4 | z, each 0..7, 64 blocks wide)
//     4 x 4 tiles (a tile is one 16 x 16 Minecraft chunk), x outer, z inner:
//       int -1 for "not mapped", otherwise the first pixel's parameters, then 256 pixels (x outer, z inner),
//       then byte worldInterpretationVersion, int caveStart, byte caveDepth
// A pixel is the top block of one column: parameters int, block state (new: NBT, known: palette index; absent for
// grass), optional top height, overlays (water, glass, ...), biome (new: UTF string, known: palette index).
import { inflateRawSync } from 'node:zlib';

export const REGION_SIZE = 512;
export const GRASS = 'minecraft:grass_block';
export const WATER = 'minecraft:water';

/** Reads one entry of a zip archive from its central directory (Xaero's zips use data descriptors, so the local header has no sizes). */
export function readZipEntry(buf, wanted) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = buf.readUInt16LE(p + 10);
    const time = buf.readUInt16LE(p + 12);
    const date = buf.readUInt16LE(p + 14);
    const packed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (!wanted || name === wanted) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + packed);
      if (method !== 0 && method !== 8) throw new Error(`unsupported zip method ${method}`);
      // DOS timestamps are local time with 2-second resolution; only ever compared with each other here.
      const written = Date.UTC((date >> 9) + 1980, ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
      return { name, data: method === 8 ? inflateRawSync(raw) : raw, written };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`zip entry not found: ${wanted}`);
}

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  get atEnd() {
    return this.pos >= this.buf.length;
  }
  u8() {
    return this.buf.readUInt8(this.pos++);
  }
  i32() {
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  utf() {
    const len = this.buf.readUInt16BE(this.pos);
    const s = this.buf.toString('utf8', this.pos + 2, this.pos + 2 + len);
    this.pos += 2 + len;
    return s;
  }
  /** One NBT payload of the given tag type. Only strings and compounds are kept; the rest is skipped by size. */
  nbtPayload(type) {
    switch (type) {
      case 1: this.pos += 1; return null;
      case 2: this.pos += 2; return null;
      case 3: case 5: this.pos += 4; return null;
      case 4: case 6: this.pos += 8; return null;
      case 7: this.pos += 4 + this.buf.readInt32BE(this.pos); return null;
      case 8: return this.utf();
      case 9: {
        const inner = this.u8();
        const n = this.i32();
        const out = [];
        for (let i = 0; i < n; i++) out.push(this.nbtPayload(inner));
        return out;
      }
      case 10: {
        const out = {};
        for (let t = this.u8(); t !== 0; t = this.u8()) {
          const key = this.utf();
          out[key] = this.nbtPayload(t);
        }
        return out;
      }
      case 11: this.pos += 4 + 4 * this.buf.readInt32BE(this.pos); return null;
      case 12: this.pos += 4 + 8 * this.buf.readInt32BE(this.pos); return null;
      default: throw new Error(`unknown NBT tag ${type} at ${this.pos}`);
    }
  }
  /** NbtIo.read(DataInput): a named root tag (the name is empty). */
  nbtRoot() {
    const type = this.u8();
    if (type === 0) return {};
    this.utf();
    return this.nbtPayload(type);
  }
}

/** "minecraft:oak_log[axis=y]" from a block state compound. Property order is sorted so equal states compare equal. */
export function stateKey(nbt) {
  const name = nbt.Name ?? nbt.id ?? 'minecraft:air';
  const props = nbt.Properties ?? nbt.properties;
  if (!props || typeof props !== 'object') return name;
  const parts = Object.keys(props).sort().map((k) => `${k}=${props[k]}`);
  return parts.length ? `${name}[${parts.join(',')}]` : name;
}

/**
 * Decodes one region.xaero. Columns are indexed z * 512 + x within the region.
 * `state` / `overlay` / `biome` hold palette index + 1 (0 = nothing); `mapped` marks 16 x 16 chunks (cz * 32 + cx).
 */
export function decodeRegion(bytes) {
  const r = new Reader(bytes);
  const N = REGION_SIZE;
  const out = {
    major: 0,
    minor: 0,
    states: [],
    biomes: [],
    state: new Uint16Array(N * N),
    biome: new Uint16Array(N * N),
    height: new Int16Array(N * N),
    top: new Int16Array(N * N),
    overlay: new Uint16Array(N * N),
    overlays: new Uint8Array(N * N),
    light: new Uint8Array(N * N),
    mapped: new Uint8Array(32 * 32),
    caveStart: new Int32Array(32 * 32),
  };
  const palette = new Map();
  const stateIndex = (key) => {
    let i = palette.get(key);
    if (i === undefined) {
      i = out.states.length;
      out.states.push(key);
      palette.set(key, i);
    }
    return i + 1;
  };
  // The file's own palettes: entries are appended in the order new states / biomes are first written.
  const fileStates = [];
  const fileBiomes = [];

  let first = r.u8();
  if (first !== 0xff) throw new Error('region save older than the versioned format');
  const version = r.i32();
  out.minor = version & 0xffff;
  out.major = (version >>> 16) & 0xffff;
  if (out.major !== 8 || out.minor !== 8) throw new Error(`unsupported region save version ${out.major}.${out.minor}`);

  const readState = (isNew) => {
    if (isNew) {
      const idx = stateIndex(stateKey(r.nbtRoot()));
      fileStates.push(idx);
      return idx;
    }
    const idx = fileStates[r.i32()];
    if (idx === undefined) throw new Error(`state palette index out of range at ${r.pos}`);
    return idx;
  };

  while (!r.atEnd) {
    const coords = r.u8();
    const tcx = coords >> 4;
    const tcz = coords & 15;
    if (tcx > 7 || tcz > 7) throw new Error(`bad tile chunk ${coords} at ${r.pos}`);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        let params = r.i32();
        if (params === -1) continue;
        const cx = tcx * 4 + i;
        const cz = tcz * 4 + j;
        for (let x = 0; x < 16; x++) {
          for (let z = 0; z < 16; z++) {
            if (x || z) params = r.i32();
            const at = (cz * 16 + z) * N + cx * 16 + x;
            out.state[at] = params & 1 ? readState((params & 0x200000) !== 0) : stateIndex(GRASS);
            let h;
            if (params & 64) h = r.u8();
            else h = ((((params >> 12) & 255) | (((params >> 25) & 15) << 8)) << 20) >> 20;
            out.height[at] = h;
            // The top height is saved as its low byte only; it is never below the block and within 255 of it.
            out.top[at] = params & 0x1000000 ? h + ((r.u8() - h) & 255) : h;
            out.light[at] = (params >> 8) & 15;
            if (params & 2) {
              const n = r.u8();
              out.overlays[at] = n;
              for (let k = 0; k < n; k++) {
                const op = r.i32();
                const idx = op & 1 ? readState((op & 1024) !== 0) : stateIndex(WATER);
                if (op & 4) r.i32();
                if (k === 0) out.overlay[at] = idx;
              }
            }
            if (params & 0x100000) {
              let b;
              if (params & 0x400000) {
                if (params & 0x800000) throw new Error('numeric biome ids (pre-1.18 saves) are not supported');
                const name = r.utf();
                b = out.biomes.indexOf(name);
                if (b < 0) b = out.biomes.push(name) - 1;
                fileBiomes.push(b);
              } else {
                b = fileBiomes[r.i32()];
                if (b === undefined) throw new Error(`biome palette index out of range at ${r.pos}`);
              }
              out.biome[at] = b + 1;
            }
          }
        }
        r.u8(); // worldInterpretationVersion
        out.caveStart[cz * 32 + cx] = r.i32();
        r.u8(); // caveDepth
        out.mapped[cz * 32 + cx] = 1;
      }
    }
  }
  return out;
}
