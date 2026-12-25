// The Pale Side map in 3D: every column drawn as a block-sided pillar at its real height, with WebGL 2.
// It reads the same tiles as the flat map. Nothing is meshed on the CPU: a tile is two textures (heights and the
// painted colours), and the vertex shader raises a fixed grid of cells from the height texture.
import {
  MAX_PITCH, MIN_PITCH, atHeight, basis, boxVisible, frustumPlanes, pickColumn, project, rayThrough, selectPatches, viewProjection,
  type Camera, type TileRef, type Vec3,
} from './camera3d';
import { paintTile, type Palette, type Style } from './paint';
import { unpackCell, type IndexKey } from './search';
import { NO_HEIGHT, TILE, fetchTile, type LayerMeta, type MapMeta, type Tile } from './tile';
import { MAX_SCALE, MIN_SCALE, drawPinMark, type MapLike, type Sample, type View } from './view';

/** A tile is drawn as 8 x 8 patches of 64 x 64 cells, so the parts of it out of view can be skipped. */
const PATCH = 64;
const PATCHES = TILE / PATCH;
const PATCH_SHIFT = Math.log2(PATCHES);
/** Per cell: 4 corners of the top, 2 at the foot of its north wall, 2 at the foot of its west wall. */
const VERTS = 8;
const INDICES = 18;
/** Roughly how many device pixels a cell should cover; smaller is sharper and slower. */
const DETAIL = 1.6;
/** While the view is being moved it is drawn coarser if frames take longer than this (milliseconds)... */
const SLOW_FRAME = 36;
/** ...by up to this many levels, and sharp again once it has been still for this long. */
const MAX_COARSER = 3;
const STILL_AFTER = 220;
/** How far the view reaches, in eye-to-target distances. The last part fades out. */
const REACH = 5;
const SPARE_TILES = 12;
const MAX_LOADING = 6;
const UPLOADS_PER_FRAME = 2;
const MAX_DPR = 2;
/** Search: cells holding at most this many matching columns get a marker, as they are easy to miss. */
const MARKED_UP_TO = 48;
const BEAM = 26;

const VERTEX = `#version 300 es
precision highp float;
precision highp int;
precision highp isampler2D;
// 513 x 513: texel (x + 1, z + 1) is column (x, z); row 0 and column 0 are the neighbouring tiles' edges.
uniform isampler2D uHeight;
uniform mat4 uViewProj;
uniform vec3 uOrigin;   // the tile's north-west corner at height 0, relative to the camera's target
uniform vec3 uEye;      // relative to the target
uniform float uCell;    // blocks per cell
uniform ivec2 uPatch;   // first cell of this patch
flat out ivec2 vTexel;
flat out float vLight;
out float vDistance;
const int NONE = -32768;

void main() {
  int v = gl_VertexID & 7;
  int cell = gl_VertexID >> 3;
  ivec2 c = uPatch + ivec2(cell & ${PATCH - 1}, cell / ${PATCH});
  int h = texelFetch(uHeight, c + 1, 0).r;
  ivec2 corner = ivec2(v == 1 || v == 2 || v == 5 ? 1 : 0, v == 2 || v == 3 || v == 7 ? 1 : 0);
  int y = h;
  vTexel = c;
  vLight = 1.0;
  if (v == 4 || v == 5) {
    // Foot of the wall on the north edge: the neighbour's height. The wall shows the taller column's colour.
    int n = texelFetch(uHeight, c + ivec2(1, 0), 0).r;
    y = n == NONE ? h : n;
    if (y > h) vTexel = c + ivec2(0, -1);
    vLight = 0.8;
  } else if (v >= 6) {
    int w = texelFetch(uHeight, c + ivec2(0, 1), 0).r;
    y = w == NONE ? h : w;
    if (y > h) vTexel = c + ivec2(-1, 0);
    vLight = 0.62;
  }
  if (h == NONE) {
    // Nothing here: fold the whole cell into one point so it covers no pixels.
    corner = ivec2(0);
    y = 0;
  }
  vec3 p = uOrigin + vec3(float(c.x + corner.x) * uCell, float(y), float(c.y + corner.y) * uCell);
  vDistance = distance(p, uEye);
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uColour;
uniform vec2 uFogRange;
flat in ivec2 vTexel;
flat in float vLight;
in float vDistance;
out vec4 colour;

void main() {
  vec3 rgb = texelFetch(uColour, clamp(vTexel, ivec2(0), ivec2(${TILE - 1})), 0).rgb * vLight;
  // The canvas is see-through where nothing is drawn, so far ground fades into whatever the page has behind it.
  float solid = 1.0 - smoothstep(uFogRange.x, uFogRange.y, vDistance);
  colour = vec4(rgb * solid, solid);
}`;

interface Entry extends TileRef {
  /** 'waiting' until a download slot is free. */
  state: 'waiting' | 'loading' | 'ready' | 'failed';
  tile?: Tile;
  heights?: WebGLTexture;
  colours?: WebGLTexture;
  /** Style the colour texture was painted with. */
  painted?: string;
  /** Lowest and highest surface in each patch (its neighbours' edges included); low > high for an empty patch. */
  low?: Int16Array;
  high?: Int16Array;
  used: number;
}

export interface MapView3DOptions {
  /** An empty, positioned element: the view fills it with its canvases. */
  host: HTMLElement;
  meta: MapMeta;
  palette: Palette;
  /** URL of the map folder, with trailing slash. */
  base: string;
  onView(view: View): void;
  onHover(at: { sample: Sample | null; x: number; z: number } | null): void;
  onPick(x: number, z: number): void;
  onData(): void;
}

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));

export class MapView3D implements MapLike {
  private x = 0;
  private z = 0;
  private scale = 1;
  private yaw = 0;
  private pitch = (55 * Math.PI) / 180;
  /** Height of the ground at the target; eases towards the terrain as the target moves over it. */
  private y = 64;
  private settled = false;

  private canvas: HTMLCanvasElement;
  private overlay: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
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
  private heightData = new Int16Array((TILE + 1) * (TILE + 1));
  private pointers = new Map<number, { x: number; y: number }>();
  private dragged = false;
  private turning = false;
  private pinch = { spread: 0, angle: 0 };
  private dead = false;
  private lost = false;
  /** When the view last moved, and how many levels coarser it is drawn while moving (see SLOW_FRAME). */
  private lastMove = 0;
  private coarser = 0;
  private lastDraw = 0;
  private wasMoving = false;
  private pace = 16;
  private sharpen = 0;
  private observer: ResizeObserver;
  private width = 1;
  private height = 1;
  private dpr = 1;

  /** Throws when the browser has no WebGL 2. */
  constructor(private o: MapView3DOptions) {
    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('aria-label', 'The Pale Side in 3D. Drag to move, drag with the right button or with Shift held to turn and tilt, scroll to zoom. Arrow keys, Q and E, and Page Up and Down also work.');
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'pm-over';
    const gl = this.canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (!gl) throw new Error('WebGL 2 is not available');
    this.gl = gl;
    o.host.append(this.canvas, this.overlay);
    this.layer = o.meta.layers[0];
    this.style = { mode: 'map', matchBlock: null, matchBiome: 0, heights: this.layer.heights };
    this.setUp();
    this.setLayer(this.layer);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.canvas);
    this.resize();
    const c = this.canvas;
    c.addEventListener('pointerdown', this.down);
    c.addEventListener('pointermove', this.move);
    c.addEventListener('pointerup', this.up);
    c.addEventListener('pointercancel', this.up);
    c.addEventListener('pointerleave', this.leave);
    c.addEventListener('wheel', this.wheel, { passive: false });
    c.addEventListener('dblclick', this.dblclick);
    c.addEventListener('keydown', this.onKey);
    c.addEventListener('contextmenu', this.noMenu);
    c.addEventListener('webglcontextlost', this.contextLost);
    c.addEventListener('webglcontextrestored', this.contextRestored);
  }

  destroy() {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.sharpen);
    this.observer.disconnect();
    for (const entry of this.tiles.values()) this.release(entry);
    this.tiles.clear();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.canvas.remove();
    this.overlay.remove();
  }

  get view(): View {
    return { x: this.x, z: this.z, scale: this.scale, yaw: this.yaw, pitch: this.pitch };
  }

  get size(): [number, number] {
    return [this.width, this.height];
  }

  setLayer(layer: LayerMeta) {
    if (layer !== this.layer) this.settled = false;
    this.layer = layer;
    this.have = layer.levels.map((list) => {
      const set = new Set<string>();
      for (let i = 0; i < list.length; i += 2) set.add(`${list[i]}_${list[i + 1]}`);
      return set;
    });
    if (!this.settled) this.y = (layer.heights[0] + layer.heights[1]) / 2;
    this.invalidate();
  }

  setStyle(style: Style, key: string) {
    this.style = style;
    this.styleKey = key;
    this.invalidate();
  }

  setMarks(key: IndexKey | null) {
    this.marks = key;
    this.invalidate();
  }

  setPin(pin: [number, number] | null) {
    this.pin = pin;
    this.invalidate();
  }

  setView(view: View) {
    this.x = view.x;
    this.z = view.z;
    this.scale = clamp(view.scale, MIN_SCALE, MAX_SCALE);
    if (view.yaw !== undefined) this.yaw = ((view.yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    if (view.pitch !== undefined) this.pitch = clamp(view.pitch, MIN_PITCH, MAX_PITCH);
    this.lastMove = performance.now();
    this.invalidate();
    this.o.onView(this.view);
  }

  shifted(view: View, px: number): View {
    const yaw = view.yaw ?? this.yaw;
    return { ...view, x: view.x - (Math.cos(yaw) * px) / view.scale, z: view.z - (Math.sin(yaw) * px) / view.scale };
  }

  /** Turns the view by `yaw` and tilts it by `pitch` (radians). */
  turn(yaw: number, pitch: number) {
    this.setView({ ...this.view, yaw: this.yaw + yaw, pitch: this.pitch + pitch });
  }

  /** Zooms by `factor`, keeping the ground under the CSS-pixel point (px, py) where it is. */
  zoomAt(factor: number, px = this.width / 2, py = this.height / 2) {
    const scale = clamp(this.scale * factor, MIN_SCALE, MAX_SCALE);
    const ray = rayThrough(this.camera(), px, py);
    const under = atHeight(ray.origin, ray.dir, this.y);
    const by = scale / this.scale;
    if (!under || Math.hypot(under[0] - this.x, under[2] - this.z) > basis(this.camera()).distance * REACH) this.setView({ ...this.view, scale });
    else this.setView({ ...this.view, x: under[0] + (this.x - under[0]) / by, z: under[2] + (this.z - under[2]) / by, scale });
  }

  /** Reads a column from the most detailed tile that is loaded. */
  sample(bx: number, bz: number): Sample | null {
    const x = Math.floor(bx);
    const z = Math.floor(bz);
    for (let level = 0; level < this.have.length; level++) {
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

  private heightAt = (x: number, z: number): number | null => this.sample(x, z)?.y ?? null;

  private camera(): Camera {
    return { x: this.x, y: this.y, z: this.z, scale: this.scale, yaw: this.yaw, pitch: this.pitch, width: this.width, height: this.height };
  }

  /** The column under a canvas point, or where the ray meets the level of the target if it hits no terrain. */
  private under(px: number, py: number): { x: number; z: number; hit: boolean } | null {
    const cam = this.camera();
    const ray = rayThrough(cam, px, py);
    const reach = basis(cam).distance * REACH;
    const step = Math.max(0.5, reach / 6000);
    const hit = pickColumn(ray.origin, ray.dir, this.heightAt, step, reach, this.layer.heights[1] + 1);
    if (hit) return { x: hit.x, z: hit.z, hit: true };
    const flat = atHeight(ray.origin, ray.dir, this.y);
    return flat ? { x: Math.floor(flat[0]), z: Math.floor(flat[2]), hit: false } : null;
  }

  private tileKey(level: number, x: number, z: number) {
    return `${this.layer.id}/${level}/${x}_${z}`;
  }

  // ---------- WebGL ----------
  private setUp() {
    const { gl } = this;
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`3D map shader: ${gl.getShaderInfoLog(shader)}`);
      return shader;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`3D map shader: ${gl.getProgramInfoLog(program)}`);
    this.program = program;
    for (const name of ['uHeight', 'uColour', 'uViewProj', 'uOrigin', 'uEye', 'uCell', 'uPatch', 'uFogRange']) this.uniforms[name] = gl.getUniformLocation(program, name);

    // One patch's triangles, shared by every patch of every tile: the vertex shader works out the rest.
    const indices = new Uint16Array(PATCH * PATCH * INDICES);
    for (let cell = 0; cell < PATCH * PATCH; cell++) {
      const b = cell * VERTS;
      // The last corner of each triangle decides its colour and light: a top corner for the top, a foot for a wall.
      indices.set([b, b + 3, b + 2, b, b + 2, b + 1, b, b + 1, b + 5, b, b + 5, b + 4, b, b + 6, b + 7, b + 3, b, b + 7], cell * INDICES);
    }
    gl.bindVertexArray(gl.createVertexArray());
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.useProgram(program);
    gl.uniform1i(this.uniforms.uHeight, 0);
    gl.uniform1i(this.uniforms.uColour, 1);
    gl.enable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  private contextLost = (e: Event) => {
    e.preventDefault();
    this.lost = true;
  };

  private contextRestored = () => {
    this.lost = false;
    for (const entry of this.tiles.values()) entry.heights = entry.colours = entry.painted = undefined;
    this.setUp();
    this.invalidate();
  };

  private release(entry: Entry) {
    if (entry.heights) this.gl.deleteTexture(entry.heights);
    if (entry.colours) this.gl.deleteTexture(entry.colours);
    entry.heights = entry.colours = entry.painted = undefined;
  }

  private texture(): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /** Sends a tile's heights to the GPU, with a border of its neighbours' edges, and notes each patch's range. */
  private uploadHeights(entry: Entry) {
    const { gl } = this;
    const tile = entry.tile!;
    const side = TILE + 1;
    const data = this.heightData;
    data.set(tile.north, 0);
    for (let z = 0; z < TILE; z++) {
      const row = (z + 1) * side;
      data[row] = tile.west[z];
      for (let x = 0; x < TILE; x++) data[row + 1 + x] = tile.block[z * TILE + x] ? tile.height[z * TILE + x] : NO_HEIGHT;
    }
    entry.low = new Int16Array(PATCHES * PATCHES);
    entry.high = new Int16Array(PATCHES * PATCHES);
    for (let pz = 0; pz < PATCHES; pz++) {
      for (let px = 0; px < PATCHES; px++) {
        let low = 32767;
        let high = -32768;
        let any = false;
        for (let z = pz * PATCH; z <= (pz + 1) * PATCH; z++) {
          for (let x = px * PATCH; x <= (px + 1) * PATCH; x++) {
            const h = data[z * side + x];
            if (h === NO_HEIGHT) continue;
            if (x > px * PATCH && z > pz * PATCH) any = true; // a column of the patch itself, not of its border
            if (h < low) low = h;
            if (h > high) high = h;
          }
        }
        entry.low[pz * PATCHES + px] = any ? low : 1;
        entry.high[pz * PATCHES + px] = any ? high : 0;
      }
    }
    entry.heights = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16I, side, side, 0, gl.RED_INTEGER, gl.SHORT, data);
  }

  private uploadColours(entry: Entry) {
    const { gl } = this;
    paintTile(entry.tile!, this.o.palette, this.style, this.o.meta.shadeSteps[entry.level] ?? 1, this.pixels);
    if (!entry.colours) entry.colours = this.texture();
    else gl.bindTexture(gl.TEXTURE_2D, entry.colours);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TILE, TILE, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(this.pixels.buffer));
    entry.painted = this.styleKey;
  }

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    for (const canvas of [this.canvas, this.overlay]) {
      canvas.width = Math.round(this.width * this.dpr);
      canvas.height = Math.round(this.height * this.dpr);
    }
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

  private entry(ref: TileRef, frame: number): Entry {
    const key = this.tileKey(ref.level, ref.x, ref.z);
    let entry = this.tiles.get(key);
    if (!entry) this.tiles.set(key, (entry = { ...ref, state: 'waiting', used: frame }));
    entry.used = frame;
    return entry;
  }

  /**
   * Notes how long a frame drawn while moving took, and draws the next ones a level coarser if that is too long.
   * The drawing itself happens on the graphics card after draw() returns, so the time taken is read off the wait
   * for the browser's next frame, which it holds back while the card is still busy.
   */
  private time(started: number) {
    requestAnimationFrame((now) => {
      if (this.dead) return;
      this.pace = this.pace * 0.7 + (now - started) * 0.3;
      if (this.pace <= SLOW_FRAME || this.coarser >= MAX_COARSER) return;
      this.coarser++;
      this.pace = 16;
    });
  }

  private draw() {
    if (this.lost) return;
    const { gl, uniforms } = this;
    const frame = ++this.frame;
    const top = this.have.length - 1;
    const now = performance.now();
    const moving = now - this.lastMove < STILL_AFTER;
    if (moving && !this.wasMoving) {
      // A new movement: have another go at one level finer, in case what was slow has passed.
      if (now - this.lastDraw > 1000) this.coarser = Math.max(0, this.coarser - 1);
      this.pace = 16;
    }
    this.wasMoving = moving;
    this.lastDraw = now;
    const coarser = moving ? this.coarser : 0;
    clearTimeout(this.sharpen);
    if (coarser) this.sharpen = window.setTimeout(() => this.invalidate(), STILL_AFTER);

    // Keep the target on the ground: snap to it once, then ease, so crossing a cliff does not jolt the view.
    const ground = this.heightAt(this.x, this.z);
    if (ground !== null) {
      if (!this.settled) this.y = ground;
      else if (Math.abs(ground - this.y) > 0.25) {
        this.y += (ground - this.y) * 0.18;
        this.invalidate();
      }
      this.settled = true;
    }

    const cam = this.camera();
    const { eye, distance } = basis(cam);
    const [lowest, highest] = this.layer.heights;
    const reach = distance * REACH;
    const far = reach + (highest - lowest) + 64;
    const m = viewProjection(cam, Math.max(0.25, distance * 0.02), far);
    const planes = frustumPlanes(m);

    let uploads = 0;
    let unfinished = false;
    const waiting = new Set<Entry>();
    /** True once the tile can be drawn (with stale colours if this frame's budget for repainting is spent). */
    const ready = (level: number, x: number, z: number): boolean => {
      const entry = this.entry({ level, x, z }, frame);
      if (entry.state === 'waiting') waiting.add(entry);
      if (entry.state !== 'ready') return false;
      if (!entry.heights) {
        if (uploads >= UPLOADS_PER_FRAME) return (unfinished = true), false;
        this.uploadHeights(entry);
        this.uploadColours(entry);
        uploads++;
      } else if (entry.painted !== this.styleKey) {
        if (uploads < UPLOADS_PER_FRAME) {
          this.uploadColours(entry);
          uploads++;
        } else unfinished = true;
      }
      return true;
    };
    /** The tile a patch is part of (drawable, or the patch would not have been reached), and which of its patches it is. */
    const within = (level: number, x: number, z: number): [Entry, number] => [
      this.tiles.get(this.tileKey(level, x >> PATCH_SHIFT, z >> PATCH_SHIFT))!,
      (z & (PATCHES - 1)) * PATCHES + (x & (PATCHES - 1)),
    ];

    // Device pixels per block at the target, so a cell of the level drawn there covers about `detail` of them:
    // never less than one CSS pixel, which is as sharp as the flat map is.
    const perBlock = this.scale * this.dpr;
    const detail = Math.max(DETAIL, this.dpr);
    const patches = selectPatches({
      have: this.have,
      per: PATCHES,
      cells: PATCH,
      eye,
      ground: [lowest, highest],
      levelAt: (d) => clamp(Math.round(Math.log2(((detail / perBlock) * Math.max(d, distance * 0.25)) / distance)) + coarser, 0, top),
      visible: (level, x, z) => {
        const size = PATCH << level;
        const dx = Math.max(x * size - eye[0], 0, eye[0] - (x + 1) * size);
        const dz = Math.max(z * size - eye[2], 0, eye[2] - (z + 1) * size);
        if (Math.hypot(dx, dz) > reach) return false;
        // An empty patch can still have something in it at a finer level, so it is only left out when drawing.
        const [entry, i] = within(level, x, z);
        const empty = entry.low![i] > entry.high![i];
        const low = empty ? lowest : entry.low![i];
        const high = empty ? highest : entry.high![i];
        return boxVisible(planes, [x * size - cam.x, low - cam.y, z * size - cam.z], [(x + 1) * size - cam.x, high - cam.y, (z + 1) * size - cam.z]);
      },
      ready,
    });
    // Nearest first, so that what is hidden behind it is not coloured in for nothing.
    const order = patches.map((p) => {
      const size = PATCH << p.level;
      return { ...p, away: Math.hypot((p.x + 0.5) * size - eye[0], (p.z + 0.5) * size - eye[2]) };
    });
    order.sort((a, b) => a.away - b.away);

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(uniforms.uViewProj, false, m);
    gl.uniform3f(uniforms.uEye, eye[0] - cam.x, eye[1] - cam.y, eye[2] - cam.z);
    gl.uniform2f(uniforms.uFogRange, reach * 0.6, reach);
    let bound: Entry | null = null;
    for (const p of order) {
      const [entry, i] = within(p.level, p.x, p.z);
      if (entry.low![i] > entry.high![i]) continue;
      if (entry !== bound) {
        const cell = 1 << entry.level;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, entry.heights!);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, entry.colours!);
        gl.uniform3f(uniforms.uOrigin, entry.x * TILE * cell - cam.x, -cam.y, entry.z * TILE * cell - cam.z);
        gl.uniform1f(uniforms.uCell, cell);
        bound = entry;
      }
      gl.uniform2i(uniforms.uPatch, (p.x & (PATCHES - 1)) * PATCH, (p.z & (PATCHES - 1)) * PATCH);
      gl.drawElements(gl.TRIANGLES, PATCH * PATCH * INDICES, gl.UNSIGNED_SHORT, 0);
    }

    // Coarse tiles first (they stand in for the rest), then the nearest.
    const away = (e: Entry) => Math.hypot((e.x + 0.5) * (TILE << e.level) - this.x, (e.z + 0.5) * (TILE << e.level) - this.z);
    for (const entry of [...waiting].sort((a, b) => b.level - a.level || away(a) - away(b))) {
      if (this.loading >= MAX_LOADING) break;
      this.load(entry, this.tileKey(entry.level, entry.x, entry.z));
    }

    this.drawOverlay(cam, m);
    this.evict(frame);
    // Frames that also had tiles to send to the card say nothing about how long drawing takes.
    if (moving && !uploads) this.time(now);
    if (unfinished) this.invalidate();
  }

  /** The pin and the search markers, drawn flat over the scene at the spots they stand on. */
  private drawOverlay(cam: Camera, m: Float32Array) {
    const ctx = this.overlay.getContext('2d')!;
    const { dpr } = this;
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    const reach = basis(cam).distance * REACH;
    if (this.marks) {
      const size = 1 << this.o.meta.cellShift;
      const cells = this.marks.cells;
      ctx.strokeStyle = 'rgba(255, 221, 51, 0.9)';
      ctx.fillStyle = '#ffdd33';
      ctx.lineWidth = 2 * dpr;
      for (let i = 0; i < cells.length; i += 2) {
        if (cells[i + 1] > MARKED_UP_TO) continue;
        const [cx, cz] = unpackCell(cells[i]);
        const x = (cx + 0.5) * size;
        const z = (cz + 0.5) * size;
        if (Math.hypot(x - cam.x, z - cam.z) > reach) continue;
        const at = project(cam, m, x, this.heightAt(x, z) ?? cam.y, z);
        if (!at) continue;
        const sx = at[0] * dpr;
        const sy = at[1] * dpr;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx, sy - BEAM * dpr);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy - BEAM * dpr, 4 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (this.pin) {
      const at = project(cam, m, this.pin[0] + 0.5, this.heightAt(this.pin[0], this.pin[1]) ?? cam.y, this.pin[1] + 0.5);
      if (at) drawPinMark(ctx, at[0] * dpr, at[1] * dpr, dpr);
    }
  }

  /** Drops the tiles that have gone longest without being used, beyond a few spare ones. */
  private evict(frame: number) {
    const idle = [...this.tiles.entries()].filter(([, e]) => e.used !== frame && e.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (const [key, entry] of idle.slice(0, Math.max(0, idle.length - SPARE_TILES))) {
      this.release(entry);
      this.tiles.delete(key);
    }
  }

  // ---------- input ----------
  private at(e: MouseEvent): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  /** Moves the target so the ground follows a drag of (dx, dy) CSS pixels. */
  private pan(dx: number, dy: number) {
    const { right, forward } = basis(this.camera());
    // The ground is seen at a slant, so a pixel up the screen is further along it than a pixel across.
    const along = dy / this.scale / Math.sin(this.pitch);
    const across = dx / this.scale;
    this.setView({ ...this.view, x: this.x - right[0] * across + forward[0] * along, z: this.z - right[2] * across + forward[2] * along });
  }

  private down = (e: PointerEvent) => {
    this.canvas.setPointerCapture(e.pointerId);
    const [x, y] = this.at(e);
    this.pointers.set(e.pointerId, { x, y });
    if (this.pointers.size === 1) {
      this.dragged = false;
      this.turning = e.button === 2 || e.shiftKey || e.ctrlKey;
    } else {
      this.dragged = true;
      this.pinch = this.fingers();
    }
  };

  private fingers() {
    const [a, b] = [...this.pointers.values()];
    return { spread: Math.hypot(a.x - b.x, a.y - b.y), angle: Math.atan2(b.y - a.y, b.x - a.x) };
  }

  private move = (e: PointerEvent) => {
    const [x, y] = this.at(e);
    const p = this.pointers.get(e.pointerId);
    if (!p) {
      const under = this.under(x, y);
      this.o.onHover(under ? { sample: under.hit ? this.sample(under.x, under.z) : null, x: under.x, z: under.z } : null);
      return;
    }
    const dx = x - p.x;
    const dy = y - p.y;
    if (this.pointers.size === 1) {
      if (!this.dragged && Math.hypot(dx, dy) < 4) return;
      this.dragged = true;
      p.x = x;
      p.y = y;
      if (this.turning) this.turn(dx * 0.006, dy * 0.006);
      else this.pan(dx, dy);
    } else if (this.pointers.size === 2) {
      p.x = x;
      p.y = y;
      const [a, b] = [...this.pointers.values()];
      const now = this.fingers();
      // Half the movement of one finger is the movement of the midpoint.
      this.pan(dx / 2, dy / 2);
      let twist = now.angle - this.pinch.angle;
      if (twist > Math.PI) twist -= Math.PI * 2;
      if (twist < -Math.PI) twist += Math.PI * 2;
      this.yaw -= twist; // the ground turns with the fingers
      if (this.pinch.spread > 0) this.zoomAt(now.spread / this.pinch.spread, (a.x + b.x) / 2, (a.y + b.y) / 2);
      this.pinch = now;
    }
  };

  private up = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (p && !this.dragged && e.type === 'pointerup' && e.button === 0) {
      const under = this.under(p.x, p.y);
      if (under) this.o.onPick(under.x, under.z);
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

  private noMenu = (e: Event) => e.preventDefault();

  private onKey = (e: KeyboardEvent) => {
    const step = 80;
    const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (moves[key]) this.pan(moves[key][0], moves[key][1]);
    else if (key === '+' || key === '=') this.zoomAt(1.5);
    else if (key === '-' || key === '_') this.zoomAt(1 / 1.5);
    else if (key === 'q') this.turn(-Math.PI / 12, 0);
    else if (key === 'e') this.turn(Math.PI / 12, 0);
    else if (key === 'PageUp') this.turn(0, -Math.PI / 18);
    else if (key === 'PageDown') this.turn(0, Math.PI / 18);
    else return;
    e.preventDefault();
  };
}
