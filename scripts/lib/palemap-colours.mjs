// Turns colour samples (what Xaero's World Map drew for flat columns) into the map's colour table.
// A sample set is a histogram of exact RGB values; flat columns of one block in one biome all share one colour, so
// the most common value is that colour and blended or shaded stragglers drop out.

/** Vanilla blocks whose texture is multiplied by a biome colour, and the block to borrow a missing biome from. */
const TINT_CLASS = {
  grass: ['grass_block', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'bush', 'sugar_cane', 'pink_petals', 'wildflowers', 'potted_fern'],
  foliage: ['oak_leaves', 'acacia_leaves', 'jungle_leaves', 'dark_oak_leaves', 'mangrove_leaves', 'vine'],
  dry: ['leaf_litter'],
};
const CLASS_OF = new Map(Object.entries(TINT_CLASS).flatMap(([cls, ids]) => ids.map((id) => [`minecraft:${id}`, cls])));
const MIN_SAMPLES = 3;

const mode = (hist) => {
  let best = -1;
  let n = 0;
  let total = 0;
  for (const [rgb, c] of hist) {
    total += c;
    // Ties go to the lower value, so the answer does not depend on the order the samples were read in.
    if (c > n || (c === n && rgb < best)) {
      n = c;
      best = rgb;
    }
  }
  return total >= MIN_SAMPLES ? { rgb: best, n: total } : null;
};
const merged = (hists) => {
  const all = new Map();
  for (const h of hists) for (const [rgb, c] of h) all.set(rgb, (all.get(rgb) || 0) + c);
  return all;
};
const channels = (rgb) => [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
const distance = (a, b) => Math.max(...channels(a).map((v, i) => Math.abs(v - channels(b)[i])));
/** `colour` rescaled by `to / from` per channel: the same texture under another biome's tint. */
const transfer = (colour, from, to) => {
  const c = channels(colour);
  const f = channels(from);
  const t = channels(to);
  const v = c.map((x, i) => Math.max(0, Math.min(255, Math.round(f[i] ? (x * t[i]) / f[i] : x))));
  return (v[0] << 16) | (v[1] << 8) | v[2];
};
export const hex = (rgb) => rgb.toString(16).padStart(6, '0');

/**
 * @param o.blocks / o.biomes palettes (index 0 = none)
 * @param o.baseSamples Map<pairKey(block, biome), Map<rgb, count>>
 * @param o.waterSamples Map<biome * 16 + depth, Map<rgb, count>> (depth 1..waterDepths)
 * @param o.overlaySamples Map<block, Map<rgb, count>> for non-water overlays (ice, ...)
 * @param o.pairColumns Map<pairKey(block, biome), columns in the finished map>
 * @param o.elsewhere Map<block id, Map<rgb, count>> samples from another dimension, for untinted blocks not sampled in this one
 * @param o.vanilla { id: "rrggbb" } fallback for blocks that were never sampled
 */
export function resolveColours({ blocks, biomes, baseSamples, waterSamples, overlaySamples, pairColumns, elsewhere = new Map(), vanilla = {}, waterDepths, pairKey }) {
  const report = { methods: {}, total: 0, unknown: [], guessedTinted: [] };
  const used = (method, columns) => {
    report.methods[method] = (report.methods[method] || 0) + columns;
    report.total += columns;
  };

  // direct[block] = Map<biome, { rgb, n }>, overall[block] = { rgb, n } over every biome
  const direct = blocks.map(() => new Map());
  const overall = blocks.map(() => null);
  for (let b = 1; b < blocks.length; b++) {
    const hists = [];
    for (let biome = 0; biome < biomes.length; biome++) {
      const hist = baseSamples.get(pairKey(b, biome));
      if (!hist) continue;
      hists.push(hist);
      const m = mode(hist);
      if (m) direct[b].set(biome, m);
    }
    overall[b] = hists.length ? mode(merged(hists)) : null;
  }
  const blockAt = (id) => blocks.indexOf(id);

  const tintClass = blocks.map((id, b) => {
    if (!b) return null;
    if (CLASS_OF.has(id)) return CLASS_OF.get(id);
    // Not a known tinted block, but clearly drawn differently per biome (a resource pack or a newer game version).
    const solid = [...direct[b].values()].filter((m) => m.n >= 30);
    if (solid.some((m) => solid.some((o) => distance(m.rgb, o.rgb) > 24))) {
      report.guessedTinted.push(id);
      return 'sampled';
    }
    return null;
  });

  const other = blocks.map((id, b) => (b && !tintClass[b] && !overall[b] && elsewhere.has(id) ? mode(elsewhere.get(id)) : null));

  /** The colour of a tinted block in a biome it was never sampled in, borrowed through a reference block. */
  const borrowed = (b, biome) => {
    const cls = tintClass[b];
    if (cls === 'sampled') return null;
    const refs = [...TINT_CLASS[cls], 'grass_block'].map((id) => blockAt(`minecraft:${id}`)).filter((r) => r > 0 && r !== b);
    for (const r of refs) {
      const target = direct[r].get(biome);
      if (!target) continue;
      let best = null;
      for (const [shared, mine] of direct[b]) {
        const theirs = direct[r].get(shared);
        if (theirs && (!best || Math.min(mine.n, theirs.n) > best.weight)) best = { weight: Math.min(mine.n, theirs.n), mine, theirs };
      }
      if (best) return { rgb: transfer(best.mine.rgb, best.theirs.rgb, target.rgb), method: 'borrowed tint' };
      if (!direct[b].size && tintClass[r] === cls) return { rgb: target.rgb, method: 'similar block' };
    }
    return null;
  };

  // Xaero's colours run brighter than a plain texture average; lift the fallback table by the typical ratio.
  const ratios = [];
  for (let b = 1; b < blocks.length; b++) {
    const seen = overall[b] ?? other[b];
    if (tintClass[b] || !seen || seen.n < 100 || !vanilla[blocks[b]]) continue;
    const drawn = channels(seen.rgb).reduce((a, v) => a + v, 0);
    const plain = channels(parseInt(vanilla[blocks[b]], 16)).reduce((a, v) => a + v, 0);
    if (plain > 60) ratios.push(drawn / plain);
  }
  ratios.sort((a, b) => a - b);
  const lift = ratios.length >= 5 ? Math.max(0.8, Math.min(1.4, ratios[ratios.length >> 1])) : 1;
  report.vanillaLift = lift;
  const fromVanilla = (id) => {
    const v = channels(parseInt(vanilla[id], 16)).map((x) => Math.min(255, Math.round(x * lift)));
    return (v[0] << 16) | (v[1] << 8) | v[2];
  };

  const block = [''];
  const byBiome = {};
  for (let b = 1; b < blocks.length; b++) {
    const id = blocks[b];
    const fallback = overall[b] ? { rgb: overall[b].rgb, method: 'block' } : other[b] ? { rgb: other[b].rgb, method: 'drawn in another dimension' } : vanilla[id] ? { rgb: fromVanilla(id), method: 'vanilla texture' } : null;
    let columns = 0;
    const perBiome = new Map();
    for (let biome = 0; biome < biomes.length; biome++) {
      const n = pairColumns.get(pairKey(b, biome)) || 0;
      columns += n;
      if (!tintClass[b]) continue;
      const hit = direct[b].get(biome);
      const colour = hit ? { rgb: hit.rgb, method: 'sampled' } : borrowed(b, biome) ?? fallback;
      if (colour) perBiome.set(biome, colour);
      if (n) used(colour ? colour.method : 'unknown', n);
    }
    if (!tintClass[b] && columns) used(fallback ? (fallback.method === 'block' ? 'sampled' : fallback.method) : 'unknown', columns);
    const base = fallback?.rgb ?? [...perBiome.values()][0]?.rgb ?? null;
    if (base === null) {
      if (columns) report.unknown.push({ id, columns });
      block.push('ff00ff');
      continue;
    }
    block.push(hex(base));
    const overrides = {};
    for (const [biome, colour] of perBiome) if (colour.rgb !== base) overrides[biome] = hex(colour.rgb);
    if (Object.keys(overrides).length) byBiome[b] = overrides;
  }

  // Water darkens with depth; a biome missing some depths follows the all-biome curve from its nearest known depth.
  const general = [];
  for (let d = 1; d <= waterDepths; d++) {
    const hists = [];
    for (let biome = 0; biome < biomes.length; biome++) if (waterSamples.has(biome * 16 + d)) hists.push(waterSamples.get(biome * 16 + d));
    general.push(hists.length ? mode(merged(hists)) : null);
  }
  const known = general.findIndex(Boolean);
  const water = { default: [], byBiome: {} };
  if (known >= 0) {
    for (let d = 0; d < waterDepths; d++) {
      let nearest = d;
      for (let k = 0; !general[nearest]; k++) nearest = general[d - k] ? d - k : general[d + k] ? d + k : nearest;
      water.default.push(general[nearest].rgb);
    }
    for (let biome = 1; biome < biomes.length; biome++) {
      const own = [];
      for (let d = 1; d <= waterDepths; d++) own.push(waterSamples.has(biome * 16 + d) ? mode(waterSamples.get(biome * 16 + d)) : null);
      if (!own.some(Boolean)) continue;
      const curve = own.map((m, d) => {
        if (m) return m.rgb;
        let nearest = -1;
        for (let k = 1; k < waterDepths && nearest < 0; k++) nearest = own[d - k] ? d - k : own[d + k] ? d + k : -1;
        return transfer(own[nearest].rgb, water.default[nearest], water.default[d]);
      });
      if (curve.some((rgb, d) => rgb !== water.default[d])) water.byBiome[biome] = curve.map(hex);
    }
    water.default = water.default.map(hex);
  }

  // Other see-through tops (ice, ...) are drawn as one colour each.
  const overlay = {};
  for (const [b, hist] of overlaySamples) {
    const m = mode(hist);
    if (m) overlay[b] = hex(m.rgb);
  }
  return { table: { block, byBiome, water, overlay }, report };
}
