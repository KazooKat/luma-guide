// Finding things on the Pale Side map: the per-layer index (how many columns of each block and biome fall in each
// 64 x 64 cell), grouping matching cells into places, and matching what someone types to blocks and biomes.
import type { MapMeta } from './tile';

export type Kind = 'block' | 'biome';

export interface IndexKey {
  kind: Kind;
  /** Palette index of the block or biome. */
  index: number;
  /** Columns in the whole layer. */
  total: number;
  /** Pairs of (packed cell, columns), sorted by cell. */
  cells: Uint32Array;
}

export interface SearchIndex {
  cellShift: number;
  keys: IndexKey[];
}

export const unpackCell = (packed: number): [number, number] => [(packed >>> 16) - 0x8000, (packed & 0xffff) - 0x8000];

/** `raw` is the inflated index file: little-endian u32s (see encodeIndex in scripts/lib/palemap-format.mjs). */
export function decodeIndex(raw: Uint8Array): SearchIndex {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.byteLength < 12 || view.getUint32(0, true) !== 0x31495350) throw new Error('not a Pale Side search index');
  const keys: IndexKey[] = [];
  let p = 12;
  for (let k = view.getUint32(8, true); k > 0; k--) {
    const count = view.getUint32(p + 12, true);
    const cells = new Uint32Array(count * 2);
    for (let i = 0; i < count * 2; i++) cells[i] = view.getUint32(p + 16 + i * 4, true);
    keys.push({ kind: view.getUint32(p, true) ? 'biome' : 'block', index: view.getUint32(p + 4, true), total: view.getUint32(p + 8, true), cells });
    p += 16 + count * 8;
  }
  return { cellShift: view.getUint32(4, true), keys };
}

export interface Place {
  /** Matching columns in this group of cells. */
  count: number;
  /** Where most of them are, in blocks. */
  x: number;
  z: number;
  /** Extent in blocks: minX, minZ, maxX, maxZ. */
  bounds: [number, number, number, number];
}

/** Groups touching cells (corners count) into places, biggest first. */
export function places(key: IndexKey, cellShift: number): Place[] {
  const size = 1 << cellShift;
  const counts = new Map<number, number>();
  for (let i = 0; i < key.cells.length; i += 2) counts.set(key.cells[i], key.cells[i + 1]);
  const pack = (cx: number, cz: number) => (((cx + 0x8000) << 16) | (cz + 0x8000)) >>> 0;
  const out: Place[] = [];
  for (const [start, startCount] of [...counts]) {
    if (!counts.delete(start)) continue; // already swallowed by an earlier place
    const cells = [start];
    const sizes = [startCount];
    let count = 0;
    let sumX = 0;
    let sumZ = 0;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    while (cells.length) {
      const [cx, cz] = unpackCell(cells.pop()!);
      const here = sizes.pop()!;
      count += here;
      sumX += (cx + 0.5) * here;
      sumZ += (cz + 0.5) * here;
      minX = Math.min(minX, cx);
      maxX = Math.max(maxX, cx);
      minZ = Math.min(minZ, cz);
      maxZ = Math.max(maxZ, cz);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const next = pack(cx + dx, cz + dz);
          const c = counts.get(next);
          if (c === undefined) continue;
          counts.delete(next);
          cells.push(next);
          sizes.push(c);
        }
      }
    }
    out.push({
      count,
      x: Math.floor((sumX / count) * size),
      z: Math.floor((sumZ / count) * size),
      bounds: [minX * size, minZ * size, (maxX + 1) * size - 1, (maxZ + 1) * size - 1],
    });
  }
  return out.sort((a, b) => b.count - a.count || a.z - b.z || a.x - b.x);
}

const title = (words: string) => words.replace(/_/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
/** "minecraft:oak_leaves" -> "Oak Leaves". */
export const blockName = (id: string) => title(id.slice(id.indexOf(':') + 1));
/** "lumaevents:wyck/crystal_cave" -> "Crystal Cave"; other namespaces keep their folders: "Winter Beach". */
export const biomeName = (id: string) => title(id.slice(id.indexOf(':') + 1).replace(/^wyck\//, '').replace(/\//g, ' '));

export interface Entry {
  kind: Kind;
  index: number;
  id: string;
  name: string;
  total: number;
  key: IndexKey;
}

/** Everything the layer's index can find, most common first. */
export function entries(meta: MapMeta, index: SearchIndex): Entry[] {
  return index.keys
    .map((key) => {
      const id = (key.kind === 'biome' ? meta.biomes : meta.blocks)[key.index] ?? '';
      return { kind: key.kind, index: key.index, id, name: key.kind === 'biome' ? biomeName(id) : blockName(id), total: key.total, key };
    })
    .filter((e) => e.id)
    .sort((a, b) => b.total - a.total);
}

const norm = (s: string) => s.toLowerCase().replace(/[_:/]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Entries matching what was typed: names starting with it first, then words starting with it, then anywhere. */
export function suggest(all: Entry[], query: string, limit = 12): Entry[] {
  const q = norm(query);
  if (!q) return [];
  const ranked: [number, Entry][] = [];
  for (const e of all) {
    const name = norm(e.name);
    const rank = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(` ${q}`) ? 2 : name.includes(q) || norm(e.id).includes(q) ? 3 : -1;
    if (rank >= 0) ranked.push([rank, e]);
  }
  return ranked.sort((a, b) => a[0] - b[0] || b[1].total - a[1].total).slice(0, limit).map((r) => r[1]);
}

/** "120 -340", "120, 64, -340" (x y z), "x: 120 z: -340" -> block coordinates, or null when it is not a position. */
export function parseCoords(text: string): { x: number; z: number } | null {
  const cleaned = text.trim().replace(/[xyz]\s*[:=]?\s*(?=-?\d)/gi, ' ');
  if (!/^[-\d\s,.;/]+$/.test(cleaned)) return null;
  const nums = cleaned.split(/[\s,;/]+/).filter(Boolean).map(Number);
  if (nums.some((n) => !Number.isFinite(n)) || (nums.length !== 2 && nums.length !== 3)) return null;
  const x = Math.round(nums[0]);
  const z = Math.round(nums[nums.length - 1]);
  if (Math.abs(x) > 3e7 || Math.abs(z) > 3e7) return null;
  return { x, z };
}

/** "find" value used in links and state: "block:minecraft:chest" / "biome:lumaevents:wyck/bog". */
export const findKey = (e: Pick<Entry, 'kind' | 'id'>) => `${e.kind}:${e.id}`;
