// Types and decoders for the Pale Side map data in public/paleside/ (written by scripts/build-palemap.mjs; the
// formats are described in scripts/lib/palemap-format.mjs).

export const TILE = 512;
const AREA = TILE * TILE;
const PLANES = 8;
/** Height of a column nothing is known about. */
export const NO_HEIGHT = -32768;

export interface LayerMeta {
  /** "surface", "c<n>" for the cave layer starting at Y n * 16, or "cfull". */
  id: string;
  y: [number, number] | null;
  sparse?: boolean;
  columns: number;
  chunks: number;
  /** minX, minZ, maxX, maxZ in blocks */
  bounds: [number, number, number, number];
  heights: [number, number];
  /** Per zoom level, the tiles that exist as a flat list of x, z pairs. */
  levels: number[][];
}

export interface ColourTable {
  /** "rrggbb" per block index. */
  block: string[];
  /** Block index -> biome index -> "rrggbb", where a biome tints the block. */
  byBiome: Record<string, Record<string, string>>;
  /** Water by depth (1 block deep first), for every biome and for the biomes that differ. */
  water: { default: string[]; byBiome: Record<string, string[]> };
  /** Other see-through tops (ice, ...) by block index. */
  overlay: Record<string, string>;
}

export interface MapMeta {
  format: number;
  mapped: [string, string];
  tile: number;
  cellShift: number;
  maxDepth: number;
  shade: number[];
  shadeSteps: number[];
  /** Palettes; index 0 is "nothing". */
  blocks: string[];
  biomes: string[];
  water: number;
  colours: ColourTable;
  layers: LayerMeta[];
}

/**
 * 512 x 512 columns, row by row from the north-west. `height` is the Y of the surface: the top block, or the water
 * surface when `overlay` is set, in which case `block` lies `depth` lower (capped at the map's maxDepth).
 * `north[0]` is the surface height diagonally outside the north-west corner, `north[1 + x]` the one above column x,
 * `west[z]` the one left of row z.
 */
export interface Tile {
  block: Uint16Array;
  biome: Uint8Array;
  height: Int16Array;
  overlay: Uint16Array;
  depth: Uint8Array;
  north: Int16Array;
  west: Int16Array;
}

/** Undoes the zlib wrapper every map file has. */
export async function inflate(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Downloads and decodes one map tile. */
export async function fetchTile(url: string): Promise<Tile> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return decodeTile(await inflate(await response.arrayBuffer()));
}

export function decodeTile(raw: Uint8Array): Tile {
  if (raw.length !== 8 + PLANES * AREA + (TILE * 2 + 1) * 2 || String.fromCharCode(raw[0], raw[1], raw[2], raw[3]) !== 'PSM2' || raw[6] !== PLANES) {
    throw new Error('not a Pale Side map tile');
  }
  const tile: Tile = {
    block: new Uint16Array(AREA),
    biome: raw.slice(8 + 2 * AREA, 8 + 3 * AREA),
    height: new Int16Array(AREA),
    overlay: new Uint16Array(AREA),
    depth: raw.slice(8 + 7 * AREA, 8 + 8 * AREA),
    north: new Int16Array(TILE + 1),
    west: new Int16Array(TILE),
  };
  const bLo = 8;
  const bHi = 8 + AREA;
  const hLo = 8 + 3 * AREA;
  const hHi = 8 + 4 * AREA;
  const oLo = 8 + 5 * AREA;
  const oHi = 8 + 6 * AREA;
  for (let z = 0; z < TILE; z++) {
    let prev = 0; // heights are zigzag differences from the column to the west, restarting on every row
    for (let x = 0; x < TILE; x++) {
      const i = z * TILE + x;
      tile.block[i] = raw[bLo + i] | (raw[bHi + i] << 8);
      const zz = raw[hLo + i] | (raw[hHi + i] << 8);
      prev += (zz >>> 1) ^ -(zz & 1);
      tile.height[i] = prev;
      tile.overlay[i] = raw[oLo + i] | (raw[oHi + i] << 8);
    }
  }
  const view = new DataView(raw.buffer, raw.byteOffset + 8 + PLANES * AREA);
  for (let k = 0; k <= TILE; k++) tile.north[k] = view.getInt16(k * 2, true);
  for (let k = 0; k < TILE; k++) tile.west[k] = view.getInt16((TILE + 1 + k) * 2, true);
  return tile;
}
