// The Pale Side map keeps its state in the address so a spot, a search or a pin can be shared:
//   #/paleside/dim=nether/@-120,340,1.5/layer=c4/view=biome/3d=45,55/find=block:minecraft:chest/pin=-100,64
// Every part is optional; no dim= means the overworld. The zoom is log2 of screen pixels per block; 3d is the compass bearing looked along
// and how far below the horizon, in degrees.
import type { Mode } from './paint';

export type Dim = 'overworld' | 'nether' | 'end';
export const DIMS: { id: Dim; label: string }[] = [
  { id: 'overworld', label: 'Overworld' },
  { id: 'nether', label: 'Nether' },
  { id: 'end', label: 'End' },
];

export interface LinkState {
  dim: Dim;
  x: number;
  z: number;
  zoom: number;
  layer: string;
  mode: Mode;
  /** "block:<id>" or "biome:<id>" */
  find: string | null;
  pin: [number, number] | null;
  /** [bearing, tilt] in degrees when the map is shown in 3D. */
  tilt: [number, number] | null;
}

const MODES: Mode[] = ['map', 'biome', 'height'];
/** The flattest the 3D view goes, in degrees below the horizon. */
export const MIN_TILT = 30;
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
    } else if (part.startsWith('dim=')) {
      const dim = DIMS.find((d) => d.id === part.slice(4));
      if (dim) out.dim = dim.id;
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
    } else if (part.startsWith('3d=')) {
      const v = ints(part.slice(3), 2);
      if (v) out.tilt = [((Math.round(v[0]) % 360) + 360) % 360, Math.max(MIN_TILT, Math.min(90, Math.round(v[1])))];
    }
  }
  return out;
}

export function formatLink(state: LinkState): string {
  const parts = [`@${Math.round(state.x)},${Math.round(state.z)},${Math.round(state.zoom * 10) / 10}`];
  if (state.dim !== 'overworld') parts.unshift(`dim=${state.dim}`);
  // The Nether opens on a cave layer (firstLayer), so there its top layer has to be named too.
  if (state.layer !== 'surface' || state.dim === 'nether') parts.push(`layer=${state.layer}`);
  if (state.mode !== 'map') parts.push(`view=${state.mode}`);
  if (state.tilt) parts.push(`3d=${((Math.round(state.tilt[0]) % 360) + 360) % 360},${Math.round(state.tilt[1])}`);
  if (state.find) parts.push(`find=${state.find}`);
  if (state.pin) parts.push(`pin=${state.pin[0]},${state.pin[1]}`);
  // Commas, colons, equals and @ are fine in a fragment; only the slash inside biome ids has to be escaped.
  return `#/paleside/${parts.map((p) => p.replace(/%/g, '%25').replace(/\//g, '%2F')).join('/')}`;
}
