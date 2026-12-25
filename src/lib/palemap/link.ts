// The Pale Side map keeps its state in the address so a spot, a search or a pin can be shared:
//   #/paleside/@-120,340,1.5/layer=c4/view=biome/find=block:minecraft:chest/pin=-100,64
// Every part is optional. The zoom is log2 of screen pixels per block.
import type { Mode } from './paint';

export interface LinkState {
  x: number;
  z: number;
  zoom: number;
  layer: string;
  mode: Mode;
  /** "block:<id>" or "biome:<id>" */
  find: string | null;
  pin: [number, number] | null;
}

const MODES: Mode[] = ['map', 'biome', 'height'];
const ints = (text: string, n: number) => {
  const parts = text.split(',').map(Number);
  return parts.length === n && parts.every(Number.isFinite) ? parts : null;
};

/** `parts` are the decoded route segments after "paleside". Unknown or broken segments are ignored. */
export function parseLink(parts: string[]): Partial<LinkState> {
  const out: Partial<LinkState> = {};
  for (const part of parts) {
    if (part.startsWith('@')) {
      const v = ints(part.slice(1), 3);
      if (v) Object.assign(out, { x: v[0], z: v[1], zoom: Math.max(-8, Math.min(5, v[2])) });
    } else if (part.startsWith('layer=')) out.layer = part.slice(6);
    else if (part.startsWith('view=')) {
      const mode = part.slice(5) as Mode;
      if (MODES.includes(mode)) out.mode = mode;
    } else if (part.startsWith('find=')) {
      const find = part.slice(5);
      if (/^(block|biome):.+/.test(find)) out.find = find;
    } else if (part.startsWith('pin=')) {
      const v = ints(part.slice(4), 2);
      if (v) out.pin = [Math.round(v[0]), Math.round(v[1])];
    }
  }
  return out;
}

export function formatLink(state: LinkState): string {
  const parts = [`@${Math.round(state.x)},${Math.round(state.z)},${Math.round(state.zoom * 10) / 10}`];
  if (state.layer !== 'surface') parts.push(`layer=${state.layer}`);
  if (state.mode !== 'map') parts.push(`view=${state.mode}`);
  if (state.find) parts.push(`find=${state.find}`);
  if (state.pin) parts.push(`pin=${state.pin[0]},${state.pin[1]}`);
  // Commas, colons, equals and @ are fine in a fragment; only the slash inside biome ids has to be escaped.
  return `#/paleside/${parts.map((p) => p.replace(/%/g, '%25').replace(/\//g, '%2F')).join('/')}`;
}
