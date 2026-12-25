// Turns a decoded tile into pixels: block colour (tinted by biome), water by depth, relief shading, and the
// highlight used by search.
import { NO_HEIGHT, TILE, type MapMeta, type Tile } from './tile';

export type Mode = 'map' | 'biome' | 'height';

export interface Palette {
  biomes: number;
  /** block * biomes + biome -> 0xRRGGBB */
  base: Uint32Array;
  /** biome * depths + (depth - 1) -> 0xRRGGBB */
  water: Uint32Array;
  depths: number;
  waterBlock: number;
  /** block -> 0xRRGGBB when it lies over another block (ice, ...) */
  overlay: Uint32Array;
  /** biome -> a distinct colour for the biome view and legends */
  biome: Uint32Array;
  /** shade code * 256 + channel value -> shaded channel value */
  shade: Uint8Array;
}

export interface Style {
  mode: Mode;
  /** Per block index, 1 where the block is being searched for. */
  matchBlock: Uint8Array | null;
  /** Biome index being searched for, 0 for none. */
  matchBiome: number;
  /** Y range the height view spreads its colours over. */
  heights: [number, number];
}

const HIGHLIGHT = 0xffdd33;
const parse = (hex: string) => parseInt(hex, 16);

// Saturation and lightness tiers for biome colours: light, dark and vivid.
const TIERS = [[0.62, 0.64], [0.5, 0.4], [0.9, 0.5]];

/**
 * A distinct colour for biome `index` of `count` (1-based): hues are spread evenly round the wheel, and neighbours on
 * the wheel take turns between three tiers, so two biomes are never close in both hue and lightness.
 */
export function biomeColour(index: number, count: number): number {
  const h = (((index - 1) * 360) / Math.max(1, count) % 360) / 60;
  // The last hue sits next to the first: when both would land in the first tier, move the last one.
  const [s, l] = TIERS[index === count && count % 3 === 1 ? 1 : (index - 1) % 3];
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return (Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255);
}

export function buildPalette(meta: MapMeta): Palette {
  const biomes = meta.biomes.length;
  const blocks = meta.blocks.length;
  const { colours } = meta;
  const base = new Uint32Array(blocks * biomes);
  for (let b = 1; b < blocks; b++) {
    const plain = parse(colours.block[b]);
    const tints = colours.byBiome[b];
    for (let biome = 0; biome < biomes; biome++) base[b * biomes + biome] = tints?.[biome] ? parse(tints[biome]) : plain;
  }
  const depths = Math.max(1, colours.water.default.length);
  const water = new Uint32Array(biomes * depths);
  for (let biome = 0; biome < biomes; biome++) {
    const curve = colours.water.byBiome[biome] ?? colours.water.default;
    // No water sample at all: fall back to the water block's own colour.
    for (let d = 0; d < depths; d++) water[biome * depths + d] = curve.length ? parse(curve[d]) : base[meta.water * biomes + biome];
  }
  const overlay = new Uint32Array(blocks);
  for (let b = 1; b < blocks; b++) overlay[b] = colours.overlay[b] ? parse(colours.overlay[b]) : parse(colours.block[b]);
  const biome = new Uint32Array(biomes);
  for (let i = 1; i < biomes; i++) biome[i] = biomeColour(i, biomes - 1);
  biome[0] = 0x777777;
  const shade = new Uint8Array(meta.shade.length * 256);
  meta.shade.forEach((factor, code) => {
    for (let v = 0; v < 256; v++) shade[code * 256 + v] = Math.min(255, Math.round(v * factor));
  });
  return { biomes, base, water, depths, waterBlock: meta.water, overlay, biome, shade };
}

/**
 * Relief shading code for a surface `h` given its north and north-west neighbours (NO_HEIGHT = unknown):
 * 0 flat, 1 lower than north, 2 higher than north, 3 higher than both, 4..8 level with north but 1..5+ steps off
 * north-west. `step` is how many blocks count as one step. Matches what Xaero's World Map draws at step 1.
 */
export function shadeCode(h: number, north: number, northWest: number, step: number): number {
  const dN = north === NO_HEIGHT ? 0 : Math.trunc((h - north) / step);
  const dNW = northWest === NO_HEIGHT ? 0 : Math.trunc((h - northWest) / step);
  if (dN < 0) return 1;
  if (dN > 0) return dNW > 0 ? 3 : 2;
  return dNW === 0 ? 0 : 3 + Math.min(5, Math.abs(dNW));
}

// Height view: deep blue-green lowlands through sand to pale peaks.
const RAMP = [0x1c2b4a, 0x2f6f6a, 0x6da35a, 0xd9c36a, 0xb07a4a, 0xf4f1ea];
function ramp(t: number): number {
  const p = Math.max(0, Math.min(1, t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(p));
  const f = p - i;
  const a = RAMP[i];
  const b = RAMP[i + 1];
  const mix = (shift: number) => Math.round(((a >> shift) & 255) * (1 - f) + ((b >> shift) & 255) * f);
  return (mix(16) << 16) | (mix(8) << 8) | mix(0);
}

/** Fills `out` (512 x 512 RGBA) from `tile`. Unmapped columns stay fully transparent. */
export function paintTile(tile: Tile, palette: Palette, style: Style, step: number, out: Uint8ClampedArray): void {
  const { block, biome, height, overlay, depth, north, west } = tile;
  const { biomes, base, water, depths, waterBlock, shade } = palette;
  const searching = style.matchBlock !== null || style.matchBiome !== 0;
  const [lowY, highY] = style.heights;
  const span = Math.max(1, highY - lowY);
  const heightColour = style.mode === 'height' ? Uint32Array.from({ length: 256 }, (_, i) => ramp(i / 255)) : null;
  for (let z = 0; z < TILE; z++) {
    for (let x = 0; x < TILE; x++) {
      const i = z * TILE + x;
      const o = i * 4;
      const b = block[i];
      if (!b) {
        out[o + 3] = 0;
        continue;
      }
      const bi = biome[i];
      const over = overlay[i];
      const h = height[i];
      const n = z ? (block[i - TILE] ? height[i - TILE] : NO_HEIGHT) : north[1 + x];
      const nw = z && x ? (block[i - TILE - 1] ? height[i - TILE - 1] : NO_HEIGHT) : z ? west[z - 1] : north[x];
      let code = shadeCode(h, n, nw, step) * 256;

      let rgb: number;
      if (style.mode === 'biome') {
        rgb = palette.biome[bi];
        if (over === waterBlock) rgb = ((rgb >> 1) & 0x7f7f7f) + 0x101828;
      } else if (heightColour) {
        rgb = over === waterBlock ? 0x24456e : heightColour[Math.max(0, Math.min(255, Math.round(((h - lowY) / span) * 255)))];
      } else if (!over) {
        rgb = base[b * biomes + bi];
      } else if (over === waterBlock) {
        rgb = water[bi * depths + Math.max(0, Math.min(depths, depth[i]) - 1)];
      } else {
        rgb = palette.overlay[over];
      }
      let r = rgb >> 16;
      let g = (rgb >> 8) & 255;
      let bl = rgb & 255;

      if (searching) {
        const hit = style.matchBiome ? bi === style.matchBiome : style.matchBlock![b] === 1 || (over !== 0 && style.matchBlock![over] === 1);
        if (hit) {
          r = HIGHLIGHT >> 16;
          g = (HIGHLIGHT >> 8) & 255;
          bl = HIGHLIGHT & 255;
          if (code > 256 * 3) code = 4 * 256; // keep the relief readable without darkening the highlight much
        } else {
          // Everything else falls back: darker and greyer.
          const grey = (r * 3 + g * 6 + bl) / 10;
          r = (r * 0.5 + grey * 0.5) * 0.38;
          g = (g * 0.5 + grey * 0.5) * 0.38;
          bl = (bl * 0.5 + grey * 0.5) * 0.38;
        }
      }
      out[o] = shade[code + (r | 0)];
      out[o + 1] = shade[code + (g | 0)];
      out[o + 2] = shade[code + (bl | 0)];
      out[o + 3] = 255;
    }
  }
}

/** CSS colour for a palette entry (legend swatches). */
export const css = (rgb: number) => `#${rgb.toString(16).padStart(6, '0')}`;
