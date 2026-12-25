// The map canvas: loads tiles for what is in view, paints them, and handles panning, zooming and picking.
// Positions are in blocks (x east, z south); `scale` is CSS pixels per block.
import { paintTile, type Palette, type Style } from './paint';
import { unpackCell, type IndexKey } from './search';
import { TILE, fetchTile, type LayerMeta, type MapMeta, type Tile } from './tile';

export interface View {
  x: number;
  z: number;
  scale: number;
  /** 3D view only: compass bearing of the view and how far it points below the horizon, in radians. */
  yaw?: number;
  pitch?: number;
}

/** What the page needs from a map view, flat or 3D. */
export interface MapLike {
  readonly view: View;
  /** Size of the canvas in CSS pixels. */
  readonly size: [number, number];
  setLayer(layer: LayerMeta): void;
  setStyle(style: Style, key: string): void;
  setMarks(key: IndexKey | null): void;
  setPin(pin: [number, number] | null): void;
  setView(view: View): void;
  /** `view` moved so that what was at the centre of the canvas sits `px` CSS pixels to the right of it. */
  shifted(view: View, px: number): View;
  zoomAt(factor: number, px?: number, py?: number): void;
  sample(x: number, z: number): Sample | null;
  destroy(): void;
}

/** What is known about one column, read from whichever tile is on screen. */
export interface Sample {
  x: number;
  z: number;
  /** Surface Y (the water surface where there is water). */
  y: number;
  block: number;
  overlay: number;
  biome: number;
  depth: number;
  /** Zoomed out, the map holds every 2nd, 4th, ... column: the sample is the nearest one it has. */
  every: number;
}

export const MIN_SCALE = 1 / 64;
export const MAX_SCALE = 16;
/** Tiles kept beyond the ones on screen. A decoded, painted tile takes about 3 MB. */
const SPARE_TILES = 16;
const MAX_LOADING = 6;
const PAINTS_PER_FRAME = 2;
/** Search: a 64 x 64 cell gets a frame drawn round it when it holds at most this many matching columns. */
const FRAMED_UP_TO = 48;

/** The zoom level whose samples land closest to one per device pixel. */
export function pickLevel(pixelsPerBlock: number, levels: number): number {
  return Math.max(0, Math.min(levels - 1, Math.round(Math.log2(1 / pixelsPerBlock))));
}

/** Tile x/z ranges (inclusive) of a level covering a block rectangle. */
export function tileRange(level: number, minX: number, minZ: number, maxX: number, maxZ: number): [number, number, number, number] {
  const size = TILE << level;
  return [Math.floor(minX / size), Math.floor(minZ / size), Math.floor(maxX / size), Math.floor(maxZ / size)];
}

/** Centre and scale that show `bounds` (minX, minZ, maxX, maxZ) inside a width x height box. */
export function fitView(bounds: [number, number, number, number], width: number, height: number, maxScale = MAX_SCALE): View {
  const w = bounds[2] - bounds[0] + 1;
  const h = bounds[3] - bounds[1] + 1;
  const scale = Math.max(MIN_SCALE, Math.min(maxScale, Math.min(width / w, height / h)));
  return { x: bounds[0] + w / 2, z: bounds[1] + h / 2, scale };
}

/** The pin: a ringed crosshair at a canvas position (device pixels). */
export function drawPinMark(ctx: CanvasRenderingContext2D, x: number, y: number, dpr: number) {
  const r = 9 * dpr;
  ctx.save();
  ctx.lineWidth = 3 * dpr;
  ctx.strokeStyle = '#16121f';
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 2 * dpr;
  ctx.strokeStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.moveTo(x - r * 1.6, y);
  ctx.lineTo(x - r * 0.4, y);
  ctx.moveTo(x + r * 0.4, y);
  ctx.lineTo(x + r * 1.6, y);
  ctx.moveTo(x, y - r * 1.6);
  ctx.lineTo(x, y - r * 0.4);
  ctx.moveTo(x, y + r * 0.4);
  ctx.lineTo(x, y + r * 1.6);
  ctx.stroke();
  ctx.restore();
}

interface Entry {
  level: number;
  x: number;
  z: number;
  /** 'waiting' until a download slot is free. */
  state: 'waiting' | 'loading' | 'ready' | 'failed';
  tile?: Tile;
  canvas?: HTMLCanvasElement;
  /** Style the canvas was painted with. */
  painted?: string;
  /** Frame it was last drawn in. */
  used: number;
}

export interface MapViewOptions {
  canvas: HTMLCanvasElement;
  meta: MapMeta;
  palette: Palette;
  /** URL of the map folder, with trailing slash. */
  base: string;
  onView(view: View): void;
  /** The column under the pointer (`sample` is null where nothing is mapped), or null once the pointer has left. */
  onHover(at: { sample: Sample | null; x: number; z: number } | null): void;
  onPick(x: number, z: number): void;
  /** Called when tiles arrive, so anything read from them (the pin's details) can be refreshed. */
  onData(): void;
}

export class MapView implements MapLike {
  view: View = { x: 0, z: 0, scale: 1 };
  private ctx: CanvasRenderingContext2D;
  private layer: LayerMeta;
  private have: Set<string>[] = [];
  private tiles = new Map<string, Entry>();
  private loading = 0;
  private style: Style;
  private styleKey = '';
  private marks: IndexKey | null = null;
  private pin: [number, number] | null = null;
  private frame = 0;
  private raf = 0;
  private pixels = new Uint8ClampedArray(TILE * TILE * 4);
  private pointers = new Map<number, { x: number; y: number }>();
  private dragged = false;
  private pinch = 0;
  private dead = false;
  private observer: ResizeObserver;
  private width = 1;
  private height = 1;
  private dpr = 1;

  constructor(private o: MapViewOptions) {
    this.ctx = o.canvas.getContext('2d')!;
    this.layer = o.meta.layers[0];
    this.style = { mode: 'map', matchBlock: null, matchBiome: 0, heights: this.layer.heights };
    this.setLayer(this.layer);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(o.canvas);
    this.resize();
    const c = o.canvas;
    c.addEventListener('pointerdown', this.down);
    c.addEventListener('pointermove', this.move);
    c.addEventListener('pointerup', this.up);
    c.addEventListener('pointercancel', this.up);
    c.addEventListener('pointerleave', this.leave);
    c.addEventListener('wheel', this.wheel, { passive: false });
    c.addEventListener('dblclick', this.dblclick);
    c.addEventListener('keydown', this.onKey);
  }

  destroy() {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    const c = this.o.canvas;
    c.removeEventListener('pointerdown', this.down);
    c.removeEventListener('pointermove', this.move);
    c.removeEventListener('pointerup', this.up);
    c.removeEventListener('pointercancel', this.up);
    c.removeEventListener('pointerleave', this.leave);
    c.removeEventListener('wheel', this.wheel);
    c.removeEventListener('dblclick', this.dblclick);
    c.removeEventListener('keydown', this.onKey);
    this.tiles.clear();
  }

  /** Size of the canvas in CSS pixels. */
  get size(): [number, number] {
    return [this.width, this.height];
  }

  setLayer(layer: LayerMeta) {
    this.layer = layer;
    this.have = layer.levels.map((list) => {
      const set = new Set<string>();
      for (let i = 0; i < list.length; i += 2) set.add(`${list[i]}_${list[i + 1]}`);
      return set;
    });
    this.invalidate();
  }

  /** `key` names the style: tiles are repainted only when it changes. */
  setStyle(style: Style, key: string) {
    this.style = style;
    this.styleKey = key;
    this.invalidate();
  }

  /** Cells to mark for the current search (they show matches the zoomed-out tiles skip over). */
  setMarks(key: IndexKey | null) {
    this.marks = key;
    this.invalidate();
  }

  setPin(pin: [number, number] | null) {
    this.pin = pin;
    this.invalidate();
  }

  setView(view: View) {
    this.view = { x: view.x, z: view.z, scale: Math.max(MIN_SCALE, Math.min(MAX_SCALE, view.scale)) };
    this.invalidate();
    this.o.onView(this.view);
  }

  shifted(view: View, px: number): View {
    return { ...view, x: view.x - px / view.scale };
  }

  /** Zooms by `factor`, keeping the block under the CSS-pixel point (px, py) where it is. */
  zoomAt(factor: number, px = this.width / 2, py = this.height / 2) {
    const before = this.toBlock(px, py);
    const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, this.view.scale * factor));
    this.setView({ x: before[0] - (px - this.width / 2) / scale, z: before[1] - (py - this.height / 2) / scale, scale });
  }

  toBlock(px: number, py: number): [number, number] {
    return [this.view.x + (px - this.width / 2) / this.view.scale, this.view.z + (py - this.height / 2) / this.view.scale];
  }

  /** Reads a column from the most detailed tile that is loaded. */
  sample(bx: number, bz: number): Sample | null {
    const x = Math.floor(bx);
    const z = Math.floor(bz);
    const first = pickLevel(this.view.scale * this.dpr, this.layer.levels.length);
    for (const level of [...Array(this.layer.levels.length).keys()].sort((a, b) => Math.abs(a - first) - Math.abs(b - first))) {
      const size = TILE << level;
      const entry = this.tiles.get(this.tileKey(level, Math.floor(x / size), Math.floor(z / size)));
      if (!entry?.tile) continue;
      const sx = (x - entry.x * size) >> level;
      const sz = (z - entry.z * size) >> level;
      const i = sz * TILE + sx;
      const t = entry.tile;
      if (!t.block[i]) return null;
      return { x: entry.x * size + (sx << level), z: entry.z * size + (sz << level), y: t.height[i], block: t.block[i], overlay: t.overlay[i], biome: t.biome[i], depth: t.depth[i], every: 1 << level };
    }
    return null;
  }

  private tileKey(level: number, x: number, z: number) {
    return `${this.layer.id}/${level}/${x}_${z}`;
  }

  private resize() {
    const rect = this.o.canvas.getBoundingClientRect();
    this.dpr = Math.min(3, window.devicePixelRatio || 1);
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.o.canvas.width = Math.round(this.width * this.dpr);
    this.o.canvas.height = Math.round(this.height * this.dpr);
    this.invalidate();
  }

  invalidate() {
    if (this.raf || this.dead) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private load(entry: Entry, key: string) {
    entry.state = 'loading';
    this.loading++;
    fetchTile(`${this.o.base}t/${key}.bin`)
      .then((tile) => {
        entry.tile = tile;
        entry.state = 'ready';
      })
      .catch(() => {
        entry.state = 'failed';
      })
      .finally(() => {
        this.loading--;
        if (this.dead) return;
        this.invalidate();
        this.o.onData();
      });
  }

  private paint(entry: Entry) {
    const canvas = entry.canvas ?? (entry.canvas = Object.assign(document.createElement('canvas'), { width: TILE, height: TILE }));
    paintTile(entry.tile!, this.o.palette, this.style, this.o.meta.shadeSteps[entry.level] ?? 1, this.pixels);
    canvas.getContext('2d')!.putImageData(new ImageData(this.pixels, TILE, TILE), 0, 0);
    entry.painted = this.styleKey;
  }

  private draw() {
    const { ctx } = this;
    const W = this.o.canvas.width;
    const H = this.o.canvas.height;
    const scale = this.view.scale * this.dpr; // device pixels per block
    const frame = ++this.frame;
    ctx.clearRect(0, 0, W, H);
    const left = this.view.x - W / 2 / scale;
    const top = this.view.z - H / 2 / scale;
    const sx = (bx: number) => Math.round((bx - left) * scale);
    const sy = (bz: number) => Math.round((bz - top) * scale);

    const levels = this.layer.levels.length;
    const level = pickLevel(scale, levels);
    const size = TILE << level;
    const [x0, z0, x1, z1] = tileRange(level, left, top, left + W / scale, top + H / scale);
    const waiting: [string, Entry][] = [];
    let paints = 0;
    let unfinished = false;
    for (let tz = z0; tz <= z1; tz++) {
      for (let tx = x0; tx <= x1; tx++) {
        if (!this.have[level].has(`${tx}_${tz}`)) continue;
        const key = this.tileKey(level, tx, tz);
        let entry = this.tiles.get(key);
        if (!entry) this.tiles.set(key, (entry = { level, x: tx, z: tz, state: 'waiting', used: frame }));
        entry.used = frame;
        if (entry.state === 'waiting') waiting.push([key, entry]);
        const dx = sx(tx * size);
        const dy = sy(tz * size);
        const dw = sx((tx + 1) * size) - dx;
        const dh = sy((tz + 1) * size) - dy;
        if (entry.state === 'ready' && entry.painted !== this.styleKey) {
          if (paints < PAINTS_PER_FRAME || !entry.canvas) {
            this.paint(entry);
            paints++;
          } else unfinished = true; // show the old paint this frame, repaint on the next
        }
        ctx.imageSmoothingEnabled = dw < TILE;
        if (entry.canvas) ctx.drawImage(entry.canvas, dx, dy, dw, dh);
        else this.drawStandIn(level, tx, tz, dx, dy, dw, dh, frame);
      }
    }
    // Only a few downloads at a time, nearest the centre first; the rest are picked up on later frames.
    const far = (e: Entry) => Math.hypot((e.x + 0.5) * size - this.view.x, (e.z + 0.5) * size - this.view.z);
    waiting.sort((a, b) => far(a[1]) - far(b[1]));
    for (const [key, entry] of waiting) {
      if (this.loading >= MAX_LOADING) break;
      this.load(entry, key);
    }

    this.drawMarks(left, top, scale, W, H);
    if (this.pin) drawPinMark(ctx, sx(this.pin[0] + 0.5), sy(this.pin[1] + 0.5), this.dpr);
    this.evict(frame, (x1 - x0 + 1) * (z1 - z0 + 1));
    if (unfinished) this.invalidate();
  }

  /** Until a tile arrives, show the part of a coarser loaded tile that covers it. */
  private drawStandIn(level: number, tx: number, tz: number, dx: number, dy: number, dw: number, dh: number, frame: number) {
    for (let up = 1; level + up < this.layer.levels.length; up++) {
      const entry = this.tiles.get(this.tileKey(level + up, tx >> up, tz >> up));
      if (!entry?.canvas) continue;
      entry.used = frame;
      const part = TILE >> up;
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(entry.canvas, (tx - ((tx >> up) << up)) * part, (tz - ((tz >> up) << up)) * part, part, part, dx, dy, dw, dh);
      return;
    }
  }

  private drawMarks(left: number, top: number, scale: number, W: number, H: number) {
    if (!this.marks) return;
    const { ctx } = this;
    const cell = 1 << this.o.meta.cellShift;
    const px = cell * scale;
    const cells = this.marks.cells;
    ctx.save();
    if (px >= 40 * this.dpr) {
      // Close up the matching columns are highlighted themselves; frame the cells where they are few enough to miss.
      ctx.strokeStyle = 'rgba(255, 221, 51, 0.55)';
      ctx.lineWidth = this.dpr;
      for (let i = 0; i < cells.length; i += 2) {
        if (cells[i + 1] > FRAMED_UP_TO) continue;
        const [cx, cz] = unpackCell(cells[i]);
        const x = (cx * cell - left) * scale;
        const y = (cz * cell - top) * scale;
        if (x > W || y > H || x + px < 0 || y + px < 0) continue;
        ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(px), Math.round(px));
      }
    } else {
      const dot = Math.max(3 * this.dpr, px);
      for (let i = 0; i < cells.length; i += 2) {
        const [cx, cz] = unpackCell(cells[i]);
        const x = (cx * cell - left) * scale + (px - dot) / 2;
        const y = (cz * cell - top) * scale + (px - dot) / 2;
        if (x > W || y > H || x + dot < 0 || y + dot < 0) continue;
        ctx.fillStyle = `rgba(255, 221, 51, ${Math.min(0.9, 0.35 + Math.log2(1 + cells[i + 1]) / 14)})`;
        ctx.fillRect(Math.round(x), Math.round(y), Math.ceil(dot), Math.ceil(dot));
      }
    }
    ctx.restore();
  }

  /** Drops the tiles that have gone longest without being drawn. */
  private evict(frame: number, onScreen: number) {
    const keep = onScreen + SPARE_TILES;
    if (this.tiles.size <= keep) return;
    const idle = [...this.tiles.entries()].filter(([, e]) => e.used !== frame && e.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (const [key] of idle.slice(0, this.tiles.size - keep)) this.tiles.delete(key);
  }

  // ---------- input ----------
  private at(e: MouseEvent): [number, number] {
    const rect = this.o.canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  private down = (e: PointerEvent) => {
    this.o.canvas.setPointerCapture(e.pointerId);
    const [x, y] = this.at(e);
    this.pointers.set(e.pointerId, { x, y });
    if (this.pointers.size === 1) this.dragged = false;
    else {
      this.dragged = true;
      this.pinch = this.spread();
    }
  };

  private spread() {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  private move = (e: PointerEvent) => {
    const [x, y] = this.at(e);
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      const [bx, bz] = this.toBlock(x, y);
      this.o.onHover({ sample: this.sample(bx, bz), x: Math.floor(bx), z: Math.floor(bz) });
      return;
    }
    const dx = x - p.x;
    const dy = y - p.y;
    if (this.pointers.size === 1) {
      if (!this.dragged && Math.hypot(dx, dy) < 4) return;
      this.dragged = true;
      p.x = x;
      p.y = y;
      this.setView({ ...this.view, x: this.view.x - dx / this.view.scale, z: this.view.z - dy / this.view.scale });
    } else if (this.pointers.size === 2) {
      p.x = x;
      p.y = y;
      const [a, b] = [...this.pointers.values()];
      const spread = this.spread();
      // Half the movement of one finger is the movement of the midpoint.
      this.view = { ...this.view, x: this.view.x - dx / 2 / this.view.scale, z: this.view.z - dy / 2 / this.view.scale };
      if (this.pinch > 0) this.zoomAt(spread / this.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
      this.pinch = spread;
    }
  };

  private up = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (p && !this.dragged && e.type === 'pointerup') {
      const [bx, bz] = this.toBlock(p.x, p.y);
      this.o.onPick(Math.floor(bx), Math.floor(bz));
    }
  };

  private leave = () => {
    if (!this.pointers.size) this.o.onHover(null);
  };

  private wheel = (e: WheelEvent) => {
    e.preventDefault();
    const [x, y] = this.at(e);
    const delta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
    this.zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0018)), x, y);
  };

  private dblclick = (e: MouseEvent) => {
    const [x, y] = this.at(e);
    this.zoomAt(2, x, y);
  };

  private onKey = (e: KeyboardEvent) => {
    const step = 80 / this.view.scale;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[e.key]) this.setView({ ...this.view, x: this.view.x + moves[e.key][0], z: this.view.z + moves[e.key][1] });
    else if (e.key === '+' || e.key === '=') this.zoomAt(1.5);
    else if (e.key === '-' || e.key === '_') this.zoomAt(1 / 1.5);
    else return;
    e.preventDefault();
  };
}
