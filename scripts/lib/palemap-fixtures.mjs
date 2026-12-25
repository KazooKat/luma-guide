// Test helpers: write Xaero's World Map files by hand (see xaero-region.mjs for the layout).
import { deflateRawSync } from 'node:zlib';

export const u8 = (v) => Buffer.from([v & 255]);
export const i32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(v | 0);
  return b;
};
export const utf = (s) => {
  const text = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(text.length);
  return Buffer.concat([len, text]);
};
/** A block state as NbtIo writes it: a root compound with an empty name. */
export const stateNbt = (name, props) => {
  const parts = [u8(10), utf(''), u8(8), utf('Name'), utf(name)];
  if (props) {
    parts.push(u8(10), utf('Properties'));
    for (const [k, v] of Object.entries(props)) parts.push(u8(8), utf(k), utf(v));
    parts.push(u8(0));
  }
  parts.push(u8(0));
  return Buffer.concat(parts);
};
export const heightBits = (h) => ((h & 255) << 12) | (((h >> 8) & 15) << 25);
export const NOT_GRASS = 1, HAS_OVERLAYS = 2, HAS_BIOME = 0x100000, NEW_STATE = 0x200000, NEW_BIOME = 0x400000, HAS_TOP = 0x1000000;
export const SAVE_VERSION = (8 << 16) | 8;

/**
 * A region.xaero made of whole chunks of one block each.
 * `chunks`: [{ cx, cz (0..31), block, height, biome?, water? (blocks of water on top) }]
 */
export function regionOf(chunks, caveStart = 2147483647) {
  const parts = [u8(0xff), i32(SAVE_VERSION)];
  const states = [];
  const biomes = [];
  const groups = new Map();
  for (const c of chunks) {
    const k = ((c.cx >> 2) << 4) | (c.cz >> 2);
    if (!groups.has(k)) groups.set(k, new Map());
    groups.get(k).set(`${c.cx & 3}_${c.cz & 3}`, c);
  }
  for (const [coords, tiles] of groups) {
    parts.push(u8(coords));
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const c = tiles.get(`${i}_${j}`);
        if (!c) {
          parts.push(i32(-1));
          continue;
        }
        for (let p = 0; p < 256; p++) {
          let params = NOT_GRASS | heightBits(c.height);
          const tail = [];
          const known = states.indexOf(c.block);
          if (known < 0) {
            params |= NEW_STATE;
            tail.push(stateNbt(c.block));
            states.push(c.block);
          } else tail.push(i32(known));
          if (c.water) {
            params |= HAS_OVERLAYS | HAS_TOP;
            tail.push(u8((c.height + c.water) & 255), u8(1), i32(0));
          }
          if (c.biome) {
            params |= HAS_BIOME;
            const at = biomes.indexOf(c.biome);
            if (at < 0) {
              params |= NEW_BIOME;
              tail.push(utf(c.biome));
              biomes.push(c.biome);
            } else tail.push(i32(at));
          }
          parts.push(i32(params), ...tail);
        }
        parts.push(u8(1), i32(caveStart), u8(0));
      }
    }
  }
  return Buffer.concat(parts);
}

/** A one-entry zip the way Java writes it: sizes in a data descriptor, not in the local header. `when` = [y, m, d, h, min, s]. */
export function zipOf(name, data, when = [2026, 12, 24, 19, 30, 42], method = 8) {
  const date = ((when[0] - 1980) << 9) | (when[1] << 5) | when[2];
  const time = (when[3] << 11) | (when[4] << 5) | (when[5] >> 1);
  const body = method === 8 ? deflateRawSync(data) : data;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6); // flag: data descriptor follows
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const head = Buffer.concat([local, Buffer.from(name), body, Buffer.alloc(16)]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(head.length, 16);
  return Buffer.concat([head, central, Buffer.from(name), end]);
}

/** A cache.xaero (see xaero-cache.mjs) with one flat colour per 64-block cell: [{ cx, cz (0..7), rgb }]. */
export function cacheOf(cells) {
  const parts = [i32(0x30019), Buffer.alloc(20)];
  for (const c of cells) parts.push(u8((c.cx << 4) | c.cz), i32(1));
  parts.push(u8(0xff), i32(0));
  for (const c of cells) {
    const texture = Buffer.alloc(16384);
    for (let p = 0; p < 16384; p += 4) texture.writeUInt32BE(((c.rgb << 8) | 0xff) >>> 0, p);
    parts.push(u8((c.cx << 4) | c.cz), texture, u8(0), Buffer.alloc(16384), i32(0));
  }
  parts.push(u8(0xff));
  return Buffer.concat(parts);
}
