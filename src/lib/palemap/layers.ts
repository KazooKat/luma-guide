// The map's layers, as the height slider steps through them.
import type { Dim } from './link';
import type { LayerMeta } from './tile';

/** The layer that shows every cave depth at once: it has no height, so it is not a stop on the slider. */
export const EVERY_DEPTH = 'cfull';

/** The layer a map opens on. Seen from above the Nether is only its bedrock roof, so there it is the fullest cave layer. */
export function firstLayer(layers: LayerMeta[], dim: Dim): LayerMeta {
  const caves = dim === 'nether' ? layers.filter((l) => l.y) : [];
  return caves.length ? caves.reduce((a, b) => (b.columns > a.columns ? b : a)) : layers[0];
}

export const topLabel = (dim: Dim) => (dim === 'nether' ? 'Bedrock roof' : 'Surface');

export function layerLabel(layer: LayerMeta, dim: Dim = 'overworld'): string {
  if (layer.id === 'surface') return topLabel(dim);
  if (!layer.y) return 'Caves, every depth';
  // Xaero scans a cave layer downwards from the top of its 16-block band, so that is the highest block it can hold.
  return `Caves, Y ${layer.y[1]} and below`;
}

/**
 * The stops of the height slider, deepest first, with the surface as the last one. Cave layers with next to
 * nothing mapped are left out unless one of them is the layer being shown (a link can point at it).
 */
export function heightStops(layers: LayerMeta[], current: string): LayerMeta[] {
  const caves = layers.filter((l) => l.y && (!l.sparse || l.id === current)).sort((a, b) => a.y![1] - b.y![1]);
  const surface = layers.find((l) => l.id === 'surface');
  return surface ? [...caves, surface] : caves;
}

/** The stop nearest in height to a layer that is not on the slider (or the top stop when it has no height). */
export function nearestStop(stops: LayerMeta[], layer: LayerMeta): number {
  const at = stops.indexOf(layer);
  if (at >= 0 || !layer.y) return at >= 0 ? at : stops.length - 1;
  let best = 0;
  stops.forEach((s, i) => {
    if (s.y && Math.abs(s.y[1] - layer.y![1]) < Math.abs((stops[best].y?.[1] ?? Infinity) - layer.y![1])) best = i;
  });
  return best;
}
