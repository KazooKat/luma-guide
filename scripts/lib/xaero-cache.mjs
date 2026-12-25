// Reader for Xaero's World Map texture caches (`cache_<n>/<rx>_<rz>.xwmc`, a zip of one `cache.xaero`): the colours
// the client actually drew, 64 x 64 RGBA per 64-block cell. Layout follows LeveledRegion.saveCacheTextures and
// RegionTexture.writeCacheMapData in xaeroworldmap 1.47.5 (cache version 3.25):
//   int version, 5 ints of region meta (hash, reload version, highlights hash, cave start, cave depth),
//   (byte cell, int texture version)* 0xFF, int biome count, (byte 0 + UTF name | byte 0xFF)*,
//   then per cell: byte (x << 4 | z), 16384 colour bytes, boolean light, 1024 longs of heights, 1024 longs of top
//   heights, biome storage (int palette size, entries, flag, optional 1024 longs), closed by 0xFF.
export const CACHE_VERSION = 0x30019;

/** Returns the region's 512 x 512 RGBA image and which 64-block cells (z * 8 + x) it has a texture for. */
export function decodeCache(buf) {
  let p = 0;
  const version = buf.readInt32BE(p);
  if (version !== CACHE_VERSION) throw new Error(`unsupported cache version 0x${version.toString(16)}`);
  p += 24;
  while (buf.readUInt8(p++) !== 0xff) p += 4;
  const biomes = buf.readInt32BE(p);
  p += 4;
  for (let i = 0; i < biomes; i++) if (buf.readUInt8(p++) !== 0xff) p += 2 + buf.readUInt16BE(p);

  const rgba = new Uint8Array(512 * 512 * 4);
  const have = new Uint8Array(64);
  for (;;) {
    const cell = buf.readUInt8(p++);
    if (cell === 0xff) break;
    const cx = cell >> 4;
    const cz = cell & 15;
    if (cx > 7 || cz > 7) throw new Error(`bad cache cell ${cell}`);
    for (let row = 0; row < 64; row++) rgba.set(buf.subarray(p + row * 256, p + row * 256 + 256), ((cz * 64 + row) * 512 + cx * 64) * 4);
    p += 16384 + 1 + 8192 + 8192;
    const palette = buf.readInt32BE(p);
    p += 4;
    if (palette > 0) {
      for (let i = 0; i < palette; i++) {
        const entry = buf.readInt32BE(p);
        p += entry === -1 ? 4 : 6;
      }
      if (buf.readUInt8(p++)) p += 8192;
    }
    have[cz * 8 + cx] = 1;
  }
  if (p !== buf.length) throw new Error('cache file has trailing data');
  return { rgba, have };
}
