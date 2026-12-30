import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { EVERY_DEPTH, firstLayer, heightStops, layerLabel, nearestStop, topLabel } from '../lib/palemap/layers';
import { DIMS, formatLink, parseLink, type Dim, type LinkState } from '../lib/palemap/link';
import { buildPalette, css, type Mode, type Style } from '../lib/palemap/paint';
import { biomeName, blockName, decodeIndex, entries, findKey, parseCoords, places, suggest, type Entry, type SearchIndex } from '../lib/palemap/search';
import { inflate, type MapMeta } from '../lib/palemap/tile';
import { MapView, fitView, type MapLike, type Sample, type View } from '../lib/palemap/view';
import { MapView3D } from '../lib/palemap/view3d';

/** Where a dimension's map is published: the overworld's at the top, the others in a folder each. */
const baseOf = (dim: Dim) => `${import.meta.env.BASE_URL}paleside/${dim === 'overworld' ? '' : `${dim}/`}`;
const MODES: { id: Mode; label: string }[] = [
  { id: 'map', label: 'Map' },
  { id: 'biome', label: 'Biomes' },
  { id: 'height', label: 'Height' },
];
const PLACES_SHOWN = 30;
const num = (n: number) => n.toLocaleString('en-US');
const rad = (degrees: number) => (degrees * Math.PI) / 180;
const deg = (radians: number) => (radians * 180) / Math.PI;

/** What a link says about the view, as the map views take it. */
function linkView(link: Partial<LinkState>): View | null {
  if (link.x === undefined || link.z === undefined || link.zoom === undefined) return null;
  return { x: link.x, z: link.z, scale: 2 ** link.zoom, ...(link.tilt ? { yaw: rad(link.tilt[0]), pitch: rad(link.tilt[1]) } : {}) };
}

const ICONS = {
  left: 'M4.5 4v4.5H9M5 8.5A6 6 0 1 1 4.2 12',
  right: 'M15.5 4v4.5H11M15 8.5A6 6 0 1 0 15.8 12',
  flatter: 'M3 15h14M5.5 11l4.5-5 4.5 5',
  steeper: 'M3 5h14M5.5 9l4.5 5 4.5-5',
};
const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

/** "23 to 25 Dec 2026" from two ISO dates. */
function dateRange([from, to]: [string, string]): string {
  const fmt = (iso: string, opts: Intl.DateTimeFormatOptions) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });
  if (from === to) return fmt(to, { day: 'numeric', month: 'short', year: 'numeric' });
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  return `${fmt(from, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' })} to ${fmt(to, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/** What a column is, in words: "Grass Block", or "Water over Sand, 7 deep". */
function describe(meta: MapMeta, s: Sample): string {
  const block = blockName(meta.blocks[s.block]);
  if (!s.overlay) return block;
  const depth = s.depth >= meta.maxDepth ? `${meta.maxDepth}+ deep` : `${s.depth} deep`;
  return `${blockName(meta.blocks[s.overlay])} over ${block}, ${depth}`;
}

/** Each dimension is a map of its own, so switching starts the page afresh (hence the key). */
export function PaleSideTab({ route }: { route: string[] }) {
  const dim = parseLink(route).dim ?? 'overworld';
  return <DimensionMap key={dim} dim={dim} route={route} />;
}

function DimensionMap({ dim, route }: { dim: Dim; route: string[] }) {
  const BASE = baseOf(dim);
  const initial = useRef(parseLink(route)).current;
  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [failed, setFailed] = useState(false);
  const [layerId, setLayerId] = useState<string | null>(initial.layer ?? null);
  const [mode, setMode] = useState<Mode>(initial.mode ?? 'map');
  const [find, setFind] = useState<string | null>(initial.find ?? null);
  const [pin, setPin] = useState<[number, number] | null>(initial.pin ?? null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState<SearchIndex | null>(null);
  const [hover, setHover] = useState<{ sample: Sample | null; x: number; z: number } | null>(null);
  const [dataTick, setDataTick] = useState(0);
  const [copied, setCopied] = useState('');
  const [three, setThree] = useState(!!initial.tilt);
  /** Set when the browser turned out to have no WebGL 2, which the 3D view is drawn with. */
  const [noGl, setNoGl] = useState(false);

  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const needle = useRef<SVGSVGElement>(null);
  /** Where the map is looking, kept so the flat and 3D views can hand over to each other. */
  const lastView = useRef<View | null>(linkView(initial));
  /** The slider's layer while every cave depth is shown at once. */
  const lastStop = useRef('surface');
  const panel = useRef<HTMLElement>(null);
  const scaleBar = useRef<HTMLDivElement>(null);
  const map = useRef<MapLike | null>(null);
  const indexes = useRef(new Map<string, Promise<SearchIndex>>());
  const lastLink = useRef('');
  const layer = useMemo(() => meta?.layers.find((l) => l.id === layerId) ?? (meta && firstLayer(meta.layers, dim)), [meta, layerId]);
  const state = useRef({ dim, layer: '', mode, find, pin, three });
  state.current = { dim, layer: layer?.id ?? 'surface', mode, find, pin, three };
  const palette = useMemo(() => (meta ? buildPalette(meta) : null), [meta]);

  useEffect(() => {
    fetch(`${BASE}meta.json`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(setMeta)
      .catch(() => setFailed(true));
  }, []);

  // The map fills the window below the site's top bar, however tall that is (it wraps on phones).
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = document.querySelector('.topbar');
    if (!bar || !root.current) return;
    const fit = () => root.current?.style.setProperty('--pm-top', `${bar.getBoundingClientRect().height}px`);
    const watch = new ResizeObserver(fit);
    watch.observe(bar);
    fit();
    return () => watch.disconnect();
  }, [meta]);

  // The address follows the view (replaceState: panning must not fill the back button's history).
  const writeLink = useCallback(() => {
    const v = map.current?.view;
    if (!v) return;
    const { three: tilted, ...rest } = state.current;
    const tilt: [number, number] | null = tilted && v.yaw !== undefined && v.pitch !== undefined ? [deg(v.yaw), deg(v.pitch)] : null;
    const link = formatLink({ ...rest, x: v.x, z: v.z, zoom: Math.log2(v.scale), tilt });
    if (link === lastLink.current) return;
    lastLink.current = link;
    history.replaceState(null, '', link);
  }, []);

  /** How much of the stage the side panel covers on the left (0 when it sits above the map on small screens). */
  const inset = () => {
    const p = panel.current;
    const s = stage.current;
    if (!p || !s || getComputedStyle(p).position !== 'absolute') return 0;
    return p.getBoundingClientRect().right - s.getBoundingClientRect().left;
  };
  /** Shows a block rectangle in the part of the map the panel leaves free. */
  const show = useCallback((bounds: [number, number, number, number], maxScale: number) => {
    const m = map.current;
    if (!m) return;
    const [w, h] = m.size;
    const left = inset();
    const v = fitView(bounds, Math.max(120, w - left - 48), Math.max(120, h - 48), maxScale);
    m.setView(m.shifted(v, left / 2));
  }, []);

  useEffect(() => {
    if (!meta || !palette) return;
    let timer = 0;
    const options = {
      meta,
      palette,
      base: BASE,
      onView(v: View) {
        clearTimeout(timer);
        timer = window.setTimeout(writeLink, 250);
        // The flat view has no bearing or tilt to report, so the last ones are kept for the next time 3D is on.
        lastView.current = { ...lastView.current, ...v };
        if (needle.current) needle.current.style.transform = `rotate(${-deg(v.yaw ?? 0)}deg)`;
        const bar = scaleBar.current;
        if (bar) {
          // The longest round number of blocks (1, 2 or 5 times a power of ten) that fits in 140 px.
          const most = 140 / v.scale;
          const ten = 10 ** Math.floor(Math.log10(most));
          const blocks = Math.max(1, ten * (most >= ten * 5 ? 5 : most >= ten * 2 ? 2 : 1));
          bar.style.width = `${blocks * v.scale}px`;
          (bar.firstElementChild as HTMLElement).textContent = `${num(blocks)} ${blocks === 1 ? 'block' : 'blocks'}`;
        }
      },
      onHover: setHover,
      onPick: (x: number, z: number) => setPin([x, z]),
      onData: () => setDataTick((t) => t + 1),
    };
    let view: MapLike;
    if (three) {
      if (!host.current) return;
      try {
        view = new MapView3D({ ...options, host: host.current });
      } catch {
        host.current.replaceChildren();
        setNoGl(true);
        setThree(false);
        return;
      }
    } else {
      if (!canvas.current) return;
      view = new MapView({ ...options, canvas: canvas.current });
    }
    map.current = view;
    const start = meta.layers.find((l) => l.id === state.current.layer) ?? meta.layers[0];
    view.setLayer(start);
    if (lastView.current) view.setView(lastView.current);
    else {
      // A link can give a bearing and tilt without a place, as switching dimensions in 3D does.
      if (initial.tilt) view.setView({ ...view.view, yaw: rad(initial.tilt[0]), pitch: rad(initial.tilt[1]) });
      show(start.bounds, 1);
    }
    setHover(null);
    return () => {
      clearTimeout(timer);
      view.destroy();
      map.current = null;
    };
  }, [meta, palette, three]);

  // A link opened while the map is already showing (pasted into the address bar, or the back button).
  useEffect(() => {
    if (!map.current || location.hash === lastLink.current) return;
    const link = parseLink(route);
    setLayerId(link.layer ?? null);
    setMode(link.mode ?? 'map');
    setFind(link.find ?? null);
    setPin(link.pin ?? null);
    setThree(!!link.tilt && !noGl);
    const v = linkView(link);
    if (!v) return;
    map.current.setView(v);
    lastView.current = { ...lastView.current, ...v };
  }, [route.join('/')]);

  useEffect(() => {
    if (!meta || !layer) return;
    map.current?.setLayer(layer);
    setIndex(null);
    let current = true;
    let loading = indexes.current.get(layer.id);
    if (!loading) {
      loading = fetch(`${BASE}i/${layer.id}.bin`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then(inflate)
        .then(decodeIndex);
      indexes.current.set(layer.id, loading);
    }
    loading.then((i) => current && setIndex(i)).catch(() => indexes.current.delete(layer.id));
    return () => {
      current = false;
    };
  }, [meta, layer]);

  const all = useMemo(() => (meta && index ? entries(meta, index) : []), [meta, index]);
  const found = useMemo(() => (find ? all.find((e) => findKey(e) === find) ?? null : null), [all, find]);
  const spots = useMemo(() => (found && index ? places(found.key, index.cellShift) : []), [found, index]);

  useEffect(() => {
    const m = map.current;
    if (!m || !meta || !layer) return;
    const style: Style = { mode, matchBlock: null, matchBiome: 0, heights: layer.heights };
    if (find) {
      const id = find.slice(find.indexOf(':') + 1);
      if (find.startsWith('biome:')) style.matchBiome = Math.max(0, meta.biomes.indexOf(id));
      else {
        style.matchBlock = new Uint8Array(meta.blocks.length);
        const at = meta.blocks.indexOf(id);
        if (at > 0) style.matchBlock[at] = 1;
      }
    }
    m.setStyle(style, `${layer.id}|${mode}|${find ?? ''}`);
    m.setMarks(found?.key ?? null);
    m.setPin(pin);
    writeLink();
  }, [meta, layer, mode, find, found, pin, three]);

  const pinned = useMemo(() => (pin && map.current ? map.current.sample(pin[0], pin[1]) : null), [pin, dataTick, layer, three]);
  const typed = useMemo(() => parseCoords(query), [query]);
  const matches = useMemo(() => suggest(all, query), [all, query]);
  const biomeList = useMemo(() => all.filter((e) => e.kind === 'biome'), [all]);

  const choose = (e: Entry) => {
    setFind(findKey(e));
    setQuery('');
  };
  const goTo = (x: number, z: number) => {
    setPin([x, z]);
    setQuery('');
    const m = map.current;
    if (!m) return;
    const scale = Math.max(m.view.scale, 2);
    m.setView(m.shifted({ ...m.view, x: x + 0.5, z: z + 0.5, scale }, inset() / 2));
  };
  /** Turns the 3D view by `yaw` degrees and tilts it by `pitch`. */
  const turn = (yaw: number, pitch: number) => {
    const m = map.current;
    if (m) m.setView({ ...m.view, yaw: (m.view.yaw ?? 0) + rad(yaw), pitch: (m.view.pitch ?? 0) + rad(pitch) });
  };
  /** Opens another dimension, keeping the colouring and 3D; places, pins and layers mean nothing there. */
  const openDim = (to: Dim) => {
    const v = map.current?.view;
    const parts = [
      ...(to === 'overworld' ? [] : [`dim=${to}`]),
      ...(mode === 'map' ? [] : [`view=${mode}`]),
      ...(three && v?.yaw !== undefined && v.pitch !== undefined ? [`3d=${Math.round(deg(v.yaw))},${Math.round(deg(v.pitch))}`] : []),
    ];
    location.hash = `#/${['paleside', ...parts].join('/')}`;
  };
  const copy = (what: string, text: string) => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(what);
        setTimeout(() => setCopied(''), 1600);
      },
      () => setCopied(''),
    );
  };

  if (failed) return <section class="card"><p>The map didn't load. Check your connection and reload the page.</p></section>;
  if (!meta || !layer || !palette) return <p class="note" aria-live="polite">Loading the map…</p>;

  const every = meta.layers.find((l) => l.id === EVERY_DEPTH);
  if (layer !== every) lastStop.current = layer.id;
  const stopLayer = meta.layers.find((l) => l.id === lastStop.current) ?? meta.layers[0];
  const stops = heightStops(meta.layers, stopLayer.id);
  const stopAt = nearestStop(stops, stopLayer);
  return (
    <div class="pm" ref={root}>
      <div class="pm-stage" ref={stage}>
        {/* Keys, so that switching views never hands one of these elements to another: the views leave their own marks on them. */}
        {three ? (
          <div key="gl" class="pm-gl" ref={host} />
        ) : (
          <canvas key="flat" ref={canvas} tabIndex={0} aria-label="Map of the Pale Side. Drag to move, scroll to zoom, arrow keys and plus or minus also work." />
        )}
        <div key="zoom" class="pm-zoom">
          <button
            type="button"
            class="wide"
            aria-pressed={three}
            disabled={noGl}
            title={noGl ? "This browser can't draw the 3D view (it needs WebGL 2)" : three ? 'Back to the flat map' : 'See the map in 3D'}
            onClick={() => setThree(!three)}
          >
            3D
          </button>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => map.current?.zoomAt(2)}>+</button>
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => map.current?.zoomAt(0.5)}>−</button>
          <button type="button" class="wide" onClick={() => show(layer.bounds, 1)}>Whole map</button>
        </div>
        {three && (
          <div key="turn" class="pm-turn" role="group" aria-label="Turn and tilt">
            <button type="button" aria-label="Turn left" title="Turn left (Q)" onClick={() => turn(-15, 0)}><Icon d={ICONS.left} /></button>
            <button type="button" aria-label="Face north" title="Face north" onClick={() => map.current?.setView({ ...map.current.view, yaw: 0 })}>
              <svg ref={needle} viewBox="0 0 20 20" width="22" height="22" aria-hidden="true">
                <path d="M10 1.5l4 8.5H6z" fill="#e5484d" />
                <path d="M10 18.5L6 10h8z" fill="currentColor" opacity="0.4" />
              </svg>
            </button>
            <button type="button" aria-label="Turn right" title="Turn right (E)" onClick={() => turn(15, 0)}><Icon d={ICONS.right} /></button>
            <button type="button" aria-label="Tilt towards the horizon" title="Tilt towards the horizon (Page Up)" onClick={() => turn(0, -10)}><Icon d={ICONS.flatter} /></button>
            <button type="button" aria-label="Tilt towards straight down" title="Tilt towards straight down (Page Down)" onClick={() => turn(0, 10)}><Icon d={ICONS.steeper} /></button>
          </div>
        )}
        {noGl && <p key="note" class="pm-note" role="status">The 3D view needs WebGL 2, which this browser isn't offering.</p>}
        <div key="scale" class="pm-scale" ref={scaleBar} aria-hidden="true"><span /></div>
        <div key="readout" class="pm-readout mono" aria-live="off">
          {hover?.sample ? (
            <>
              <b>X {hover.sample.x}</b> <b>Z {hover.sample.z}</b> <b>Y {hover.sample.y}</b>
              <span>{describe(meta, hover.sample)}</span>
              {hover.sample.biome > 0 && <span>{biomeName(meta.biomes[hover.sample.biome])}</span>}
            </>
          ) : hover ? (
            <>
              <b>X {hover.x}</b> <b>Z {hover.z}</b> <span>not explored</span>
            </>
          ) : three ? (
            <>
              <span class="pm-wide">Drag to move, right-drag or two fingers to turn, click to drop a pin.</span>
              <span class="pm-narrow">Drag to move, twist to turn, tap to pin.</span>
            </>
          ) : (
            <span>Click or tap the map to drop a pin.</span>
          )}
        </div>
      </div>

      <aside class="pm-panel" ref={panel} aria-label="Map tools">
        <header>
          <h1>The Pale Side</h1>
          <div class="chips" role="group" aria-label="Dimension">
            {DIMS.map((d) => (
              <button key={d.id} type="button" class="chip" aria-pressed={d.id === dim} onClick={() => d.id !== dim && openDim(d.id)}>{d.label}</button>
            ))}
          </div>
          <p class="small muted">
            {num(layer.chunks)} chunks explored, mapped {dateRange(meta.mapped)}.
          </p>
        </header>

        <div class="pm-search">
          <input
            class="search"
            type="search"
            placeholder="Find a block, a biome, or type X Z"
            aria-label="Find a block, a biome, or coordinates"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
              if (e.key !== 'Enter') return;
              if (typed) goTo(typed.x, typed.z);
              else if (matches[0]) choose(matches[0]);
            }}
          />
          {query.trim() !== '' && (
            <ul class="pm-list" aria-label="Matches">
              {typed && (
                <li>
                  <button type="button" onClick={() => goTo(typed.x, typed.z)}>
                    <span>Go to X {typed.x}, Z {typed.z}</span>
                  </button>
                </li>
              )}
              {matches.map((e) => (
                <li key={findKey(e)}>
                  <button type="button" onClick={() => choose(e)}>
                    <span>
                      {e.name} <small>{e.kind}</small>
                    </span>
                    <small class="mono">{num(e.total)}</small>
                  </button>
                </li>
              ))}
              {!typed && !matches.length && <li class="pm-empty">{index ? 'Nothing on this layer matches. Try another layer.' : 'Loading the search list…'}</li>}
            </ul>
          )}
        </div>

        {find && (
          <section class="pm-found" aria-live="polite">
            <div class="pm-found-head">
              <span class="swatch" />
              <b>{find.startsWith('biome:') ? biomeName(find.slice(6)) : blockName(find.slice(6))}</b>
              <button type="button" class="link-btn" onClick={() => setFind(null)}>Clear</button>
            </div>
            {found ? (
              <>
                <p class="small muted">
                  {num(found.total)} blocks in {num(spots.length)} {spots.length === 1 ? 'place' : 'places'}, shown in yellow.
                </p>
                <ul class="pm-list">
                  {spots.slice(0, PLACES_SHOWN).map((p) => (
                    <li key={`${p.x},${p.z}`}>
                      <button type="button" onClick={() => show([p.bounds[0] - 24, p.bounds[1] - 24, p.bounds[2] + 24, p.bounds[3] + 24], 4)}>
                        <span class="mono">X {p.x}, Z {p.z}</span>
                        <small class="mono">{num(p.count)}</small>
                      </button>
                    </li>
                  ))}
                </ul>
                {spots.length > PLACES_SHOWN && <p class="small muted">And {num(spots.length - PLACES_SHOWN)} smaller places.</p>}
              </>
            ) : (
              <p class="small muted">{index ? `None on this layer (${layerLabel(layer, dim)}).` : 'Loading the search list…'}</p>
            )}
          </section>
        )}

        {pin && (
          <section class="pm-pin">
            <div class="pm-found-head">
              <b class="mono">
                X {pin[0]}, Z {pin[1]}
                {pinned ? `, Y ${pinned.y}` : ''}
              </b>
              <button type="button" class="link-btn" onClick={() => setPin(null)}>Remove pin</button>
            </div>
            {pinned ? (
              <p class="small">
                {describe(meta, pinned)}
                {pinned.biome > 0 && ` in ${biomeName(meta.biomes[pinned.biome])}`}
                {pinned.every > 1 && <span class="muted"> (zoom in for the exact block)</span>}
              </p>
            ) : (
              <p class="small muted">Not explored on this layer, or still loading.</p>
            )}
            <div class="chips">
              <button type="button" class="chip" onClick={() => copy('coords', pinned ? `${pin[0]} ${pinned.y} ${pin[1]}` : `${pin[0]} ${pin[1]}`)}>
                {copied === 'coords' ? 'Copied' : 'Copy coordinates'}
              </button>
              {pinned && (
                <button type="button" class="chip" onClick={() => setFind(`block:${meta.blocks[pinned.overlay || pinned.block]}`)}>
                  Find more {blockName(meta.blocks[pinned.overlay || pinned.block])}
                </button>
              )}
            </div>
          </section>
        )}

        <div class="pm-controls">
          <div class="field pm-height">
            <div class="pm-height-head">
              <label for="pm-height">Height</label>
              <output for="pm-height">{layerLabel(layer, dim)}</output>
            </div>
            <input
              id="pm-height"
              type="range"
              min={0}
              max={stops.length - 1}
              step={1}
              list="pm-height-stops"
              value={stopAt}
              aria-valuetext={layerLabel(stops[stopAt], dim)}
              onInput={(e) => setLayerId(stops[Number((e.target as HTMLInputElement).value)].id)}
            />
            <datalist id="pm-height-stops">
              {stops.map((l, i) => (
                <option key={l.id} value={i} />
              ))}
            </datalist>
            <div class="pm-height-ends" aria-hidden="true">
              <span>{stops[0].y ? `Y ${stops[0].y[1]}` : ''}</span>
              <span>{topLabel(dim)}</span>
            </div>
            {every && (
              <button type="button" class="chip" aria-pressed={layer === every} onClick={() => setLayerId(layer === every ? stopLayer.id : every.id)}>
                Every cave depth at once
              </button>
            )}
          </div>
          <div class="field" role="group" aria-label="View">
            View
            <div class="chips">
              {MODES.map((m) => (
                <button key={m.id} type="button" class="chip" aria-pressed={mode === m.id} onClick={() => setMode(m.id)}>{m.label}</button>
              ))}
            </div>
          </div>
        </div>

        <details class="pm-biomes" open={mode === 'biome'}>
          <summary>Biomes on this layer{biomeList.length ? ` (${biomeList.length})` : ''}</summary>
          <ul class="pm-list">
            {biomeList.map((e) => (
              <li key={e.id}>
                <button type="button" aria-pressed={find === findKey(e)} onClick={() => setFind(find === findKey(e) ? null : findKey(e))}>
                  <span>
                    <i class="swatch" style={{ background: css(palette.biome[e.index]) }} /> {e.name}
                  </span>
                  <small class="mono">{((100 * e.total) / layer.columns).toFixed(1)}%</small>
                </button>
              </li>
            ))}
          </ul>
        </details>

        <footer class="small muted">
          <button type="button" class="link-btn" onClick={() => { writeLink(); copy('link', location.href); }}>
            {copied === 'link' ? 'Link copied' : 'Copy a link to this view'}
          </button>
          <p>Made from players' Xaero's World Map data, so it only shows where someone has been. Fan-made, not affiliated with LumaMC.</p>
        </footer>
      </aside>
    </div>
  );
}
