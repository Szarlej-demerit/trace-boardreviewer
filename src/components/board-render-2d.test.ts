import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFormatters } from '../lib/i18n';
import {
  boardToScreen, boundsCenter, boundsCorners, boundsFromPoints, clamp, distance, expandBounds, orientPoint, padBounds, panBy, SpatialIndex, viewportBounds, zoomAt,
} from '../lib/geometry';
import type { Bounds2, Point2, ViewTransform } from '../lib/geometry';
import { canvasGroup, classifyComponent } from '../lib/part-kind';
import type { CanvasGroup } from '../lib/part-kind';
import { clipSegmentToBounds } from '../lib/render-geometry';
import type { Board, BoardComponent, BoardCopper, BoardPin, BoardSide, Language, ViewSide } from '../lib/types';
import { BOARD_PALETTES } from './board-palette';
import { strokeMeasurementLine } from './board-measure-line';
import { boundsCover, buildPadLayers, PAD_REGION_SLACK, PAD_VIEW_MARGIN_PX, planPadLayers, samePadPlan } from './board-pad-layers';
import type { PadLayerPlan, PadLayers } from './board-pad-layers';
import { Canvas2DBoardRenderer } from './board-render-2d';
import type { Frame2D, Layer2D } from './board-render-2d';
import { LAYER_ORDER } from './board-renderer';
import type { BoardRenderState } from './board-renderer';
import { buildBoardScene } from './board-scene';
import { fullPane } from './board-view';
import type { BoardPane } from './board-view';

/*
 * The renderer draws what the board canvas drew before the split. The canvas' drawing code of that time is kept below verbatim
 * (only its inputs are injected); both draw into recording contexts that resolve the context state, and every drawing operation
 * (with the transform, colours, alpha, line width, dash, shadow, font and clip it is drawn with) and every path must be the same.
 * Pixel captures of real boards (scripts/qa-board-render.cjs) check the same in a browser.
 */

// ---------------------------------------------------------------------------------------------
// Recording context and path
// ---------------------------------------------------------------------------------------------

class RecordingPath {
  readonly ops: string[] = [];
  moveTo(x: number, y: number) { this.ops.push(`M${x},${y}`); }
  lineTo(x: number, y: number) { this.ops.push(`L${x},${y}`); }
  arc(x: number, y: number, r: number, a: number, b: number, ccw?: boolean) { this.ops.push(`A${x},${y},${r},${a},${b}${ccw === undefined ? '' : `,${ccw}`}`); }
  rect(x: number, y: number, w: number, h: number) { this.ops.push(`R${x},${y},${w},${h}`); }
  closePath() { this.ops.push('Z'); }
  toString() { return this.ops.join(' '); }
}

interface ContextState {
  transform: number[]; fillStyle: string; strokeStyle: string; lineWidth: number; lineCap: string; globalAlpha: number; lineDash: number[]; lineDashOffset: number;
  shadowColor: string; shadowBlur: number; font: string; textAlign: string; textBaseline: string; clips: string[];
}
const initialState = (): ContextState => ({
  transform: [1, 0, 0, 1, 0, 0], fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, lineCap: 'butt', globalAlpha: 1, lineDash: [], lineDashOffset: 0,
  shadowColor: 'rgba(0, 0, 0, 0)', shadowBlur: 0, font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic', clips: [],
});
const copyState = (state: ContextState): ContextState => ({ ...state, transform: [...state.transform], lineDash: [...state.lineDash], clips: [...state.clips] });
const n = (value: number) => String(value + 0); // -0 and 0 draw the same

/** A 2D context that logs every drawing operation with the state it is drawn with; setters, save and restore only change that state. */
class RecordingContext {
  log: string[] = [];
  lost = false;
  private state = initialState();
  private stack: ContextState[] = [];
  private path: string[] = [];
  isContextLost() { return this.lost; }
  take() { const log = this.log; this.log = []; return log; }

  get fillStyle() { return this.state.fillStyle; } set fillStyle(value: string) { this.state.fillStyle = value; }
  get strokeStyle() { return this.state.strokeStyle; } set strokeStyle(value: string) { this.state.strokeStyle = value; }
  get lineWidth() { return this.state.lineWidth; } set lineWidth(value: number) { this.state.lineWidth = value; }
  get globalAlpha() { return this.state.globalAlpha; } set globalAlpha(value: number) { this.state.globalAlpha = value; }
  get lineDashOffset() { return this.state.lineDashOffset; } set lineDashOffset(value: number) { this.state.lineDashOffset = value; }
  get shadowColor() { return this.state.shadowColor; } set shadowColor(value: string) { this.state.shadowColor = value; }
  get shadowBlur() { return this.state.shadowBlur; } set shadowBlur(value: number) { this.state.shadowBlur = value; }
  get font() { return this.state.font; } set font(value: string) { this.state.font = value; }
  get textAlign() { return this.state.textAlign; } set textAlign(value: string) { this.state.textAlign = value; }
  get textBaseline() { return this.state.textBaseline; } set textBaseline(value: string) { this.state.textBaseline = value; }
  get lineCap() { return this.state.lineCap; } set lineCap(value: string) { this.state.lineCap = value; }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number) { this.state.transform = [a, b, c, d, e, f]; }
  save() { this.stack.push(copyState(this.state)); }
  restore() { const state = this.stack.pop(); if (state) this.state = state; }
  setLineDash(segments: number[]) { this.state.lineDash = [...segments]; }
  getLineDash() { return [...this.state.lineDash]; }

  private get t() { return this.state.transform.map(n).join(','); }
  beginPath() { this.path = []; }
  moveTo(x: number, y: number) { this.path.push(`M${x},${y}@${this.t}`); }
  lineTo(x: number, y: number) { this.path.push(`L${x},${y}@${this.t}`); }
  arc(x: number, y: number, r: number, a: number, b: number) { this.path.push(`A${x},${y},${r},${a},${b}@${this.t}`); }
  rect(x: number, y: number, w: number, h: number) { this.path.push(`R${x},${y},${w},${h}@${this.t}`); }
  roundRect(x: number, y: number, w: number, h: number, r: number) { this.path.push(`RR${x},${y},${w},${h},${r}@${this.t}`); }
  measureText(text: string) { return { width: text.length * Number(/(\d+)px/.exec(this.state.font)?.[1] ?? 10) * 0.6 }; }

  private common() { const s = this.state; return `T=${this.t} a=${n(s.globalAlpha)} sh=${s.shadowColor}/${n(s.shadowBlur)} clip=${s.clips.join(';')}`; }
  private fillState() { return `fs=${this.state.fillStyle} ${this.common()}`; }
  private strokeState() { const s = this.state; return `ss=${s.strokeStyle} lw=${n(s.lineWidth)} dash=${s.lineDash.map(n).join(',')}+${n(s.lineDashOffset)}${s.lineCap === 'butt' ? '' : ` lc=${s.lineCap}`} ${this.common()}`; }
  private textState() { const s = this.state; return `font=${s.font} align=${s.textAlign}/${s.textBaseline}`; }
  private shape(path?: unknown) { return path === undefined ? `[${this.path.join(' ')}]` : `{${String(path)}}`; }

  fillRect(x: number, y: number, w: number, h: number) { this.log.push(`fillRect ${x},${y},${w},${h} ${this.fillState()}`); }
  strokeRect(x: number, y: number, w: number, h: number) { this.log.push(`strokeRect ${x},${y},${w},${h} ${this.strokeState()}`); }
  clearRect(x: number, y: number, w: number, h: number) { this.log.push(`clearRect ${x},${y},${w},${h} T=${this.t} clip=${this.state.clips.join(';')}`); }
  fill(path?: unknown) { this.log.push(`fill ${this.shape(path)} ${this.fillState()}`); }
  stroke(path?: unknown) { this.log.push(`stroke ${this.shape(path)} ${this.strokeState()}`); }
  clip(path?: unknown) { this.state.clips.push(`${this.shape(path)}@${this.t}`); }
  fillText(text: string, x: number, y: number) { this.log.push(`fillText ${text} ${x},${y} ${this.textState()} ${this.fillState()}`); }
  strokeText(text: string, x: number, y: number) { this.log.push(`strokeText ${text} ${x},${y} ${this.textState()} ${this.strokeState()}`); }
}

const canvasOf = (context: RecordingContext | null) => ({ getContext: () => context }) as unknown as HTMLCanvasElement;
const asContext = (context: RecordingContext) => context as unknown as CanvasRenderingContext2D;

function expectSameLog(actual: readonly string[], expected: readonly string[], label: string) {
  const length = Math.max(actual.length, expected.length);
  for (let i = 0; i < length; i++) {
    if (actual[i] !== expected[i]) {
      expect.fail(`${label}: operation ${i} of ${expected.length} differs (renderer has ${actual.length})\n  expected ${expected[i]?.slice(0, 600)}\n  actual   ${actual[i]?.slice(0, 600)}`);
    }
  }
}

beforeAll(() => { vi.stubGlobal('Path2D', RecordingPath); });
afterAll(() => { vi.unstubAllGlobals(); });

// ---------------------------------------------------------------------------------------------
// The board canvas drawing code before the split (BoardCanvas.tsx), verbatim; refs and props are injected
// ---------------------------------------------------------------------------------------------

interface NetGroup { pins: BoardPin[]; components: Set<string> }
interface PinLayerCache {
  board: Board; side: ViewSide; scale: number; net: string | null; component: string | null; region: Bounds2; paths: PadLayers<Path2D>;
}
interface ConnectionCache {
  pins: readonly BoardPin[]; source: BoardPin; path: Path2D;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  clipped?: { bounds: ConnectionCache['bounds']; path: Path2D };
}
const emptyPins: BoardPin[] = [];
const emptyComponents = new Set<string>();
const denseNetThreshold = 192;

function buildConnections(pins: readonly BoardPin[], source: BoardPin): ConnectionCache {
  const path = new Path2D();
  const bounds = { minX: source.x, minY: source.y, maxX: source.x, maxY: source.y };
  for (const pin of pins) {
    if (pin.id === source.id) continue;
    path.moveTo(source.x, source.y); path.lineTo(pin.x, pin.y);
    bounds.minX = Math.min(bounds.minX, pin.x); bounds.maxX = Math.max(bounds.maxX, pin.x);
    bounds.minY = Math.min(bounds.minY, pin.y); bounds.maxY = Math.max(bounds.maxY, pin.y);
  }
  return { pins, source, path, bounds };
}

function visibleConnections(cache: ConnectionCache, bounds: ConnectionCache['bounds']): Path2D {
  const all = cache.bounds;
  if (bounds.minX <= all.minX && bounds.maxX >= all.maxX && bounds.minY <= all.minY && bounds.maxY >= all.maxY) return cache.path;
  const previous = cache.clipped;
  if (previous && previous.bounds.minX === bounds.minX && previous.bounds.maxX === bounds.maxX
    && previous.bounds.minY === bounds.minY && previous.bounds.maxY === bounds.maxY) return previous.path;
  const path = new Path2D();
  for (const pin of cache.pins) {
    if (pin.id === cache.source.id) continue;
    const segment = clipSegmentToBounds(cache.source, pin, bounds);
    if (segment) { path.moveTo(segment.from.x, segment.from.y); path.lineTo(segment.to.x, segment.to.y); }
  }
  cache.clipped = { bounds, path };
  return path;
}

const palettes = {
  dark: {
    background: '#0d131b', grid: '#263644', board: '#142a28', boardLine: '#659487',
    body: '#475b56', bodyLine: '#a2b5a6', chip: '#354b5d', chipLine: '#96b3c7',
    connector: '#5e5a49', connectorLine: '#bcb69a', chipInset: '#6e8799',
    pad: '#d6ddc8', label: '#e4eadf', labelBacking: '#0e191ed9', labelHalo: '#0e191e',
    hoverLine: '#e4ead7', hoverGlow: '#dde7cb4d', amberGlow: '#efb75170', netFill: '#285157',
    amber: '#efb751', amberFill: '#66502e', cyan: '#56d4cf', text: '#e8eff5', card: '#141d28', muted: '#8fa3b3',
  },
  light: {
    background: '#edf1ed', grid: '#cad4cc', board: '#e0e9df', boardLine: '#6d8879',
    body: '#a8b9ac', bodyLine: '#536f60', chip: '#a5b7c2', chipLine: '#4d6a80',
    connector: '#c8bda0', connectorLine: '#837653', chipInset: '#70899b',
    pad: '#365b4a', label: '#263f39', labelBacking: '#f6f9f0ed', labelHalo: '#f6f9f0',
    hoverLine: '#304f47', hoverGlow: '#365b4a45', amberGlow: '#a9752460', netFill: '#badfd9',
    amber: '#9b650d', amberFill: '#f3d79a', cyan: '#008a89', text: '#1b2b32', card: '#fcfcf8', muted: '#586b73',
  },
};

const componentKind = (component: BoardComponent): CanvasGroup => canvasGroup(classifyComponent(component).kind);

function componentPath(component: BoardComponent): Path2D {
  const path = new Path2D();
  if (component.outline.length >= 3) {
    path.moveTo(component.outline[0].x, component.outline[0].y);
    for (let i = 1; i < component.outline.length; i++) path.lineTo(component.outline[i].x, component.outline[i].y);
    path.closePath();
  } else {
    const b = component.bounds;
    path.rect(b.minX, b.minY, Math.max(0.08, b.maxX - b.minX), Math.max(0.08, b.maxY - b.minY));
  }
  return path;
}

const onSide = (item: { side: string }, side: ViewSide) => item.side === side || item.side === 'both';

interface LegacyProps {
  board: Board; side: ViewSide; selectedComponentId: string | null; selectedPinId: string | null; selectedNet: string | null;
  showLabels: boolean; showConnections: boolean; measureMode: boolean; theme: 'dark' | 'light'; motion: boolean; language: Language;
}
interface LegacyFrame {
  props: LegacyProps; dimensions: { width: number; height: number; dpr: number }; view: ViewTransform;
  hover: { component: BoardComponent } | null; dragging: boolean; measurement: Point2[]; cursor: Point2 | null; animationProgress: number; base: boolean;
}

/** The canvas' memoized `data` and `selection`, its caches and its draw function. */
class LegacyCanvas {
  baseDirty = true;
  pinLayers: PinLayerCache | null = null;
  padPlan: PadLayerPlan | null = null;
  connections: ConnectionCache | null = null;
  readonly data;
  constructor(board: Board) {
    const props = { board };
    this.data = (() => {
      const components = new Map(props.board.components.map(component => [component.id, component]));
      const pins = new Map(props.board.pins.map(pin => [pin.id, pin]));
      const paths = new Map(props.board.components.map(component => [component.id, componentPath(component)]));
      const kinds = new Map(props.board.components.map(component => [component.id, componentKind(component)]));
      const componentIndices = { top: new SpatialIndex<BoardComponent>(8), bottom: new SpatialIndex<BoardComponent>(8) };
      const pinIndices = { top: new SpatialIndex<BoardPin>(8), bottom: new SpatialIndex<BoardPin>(8) };
      const netPins = { top: new Map<string, NetGroup>(), bottom: new Map<string, NetGroup>() };
      const sidePins: Record<ViewSide, BoardPin[]> = { top: [], bottom: [] };
      for (const component of props.board.components) {
        if (onSide(component, 'top')) componentIndices.top.add(component, component.bounds);
        if (onSide(component, 'bottom')) componentIndices.bottom.add(component, component.bounds);
      }
      for (const pin of props.board.pins) {
        const bounds = padBounds(pin, 0.06);
        for (const side of ['top', 'bottom'] as const) {
          if (!onSide(pin, side)) continue;
          pinIndices[side].add(pin, bounds);
          sidePins[side].push(pin);
          let group = netPins[side].get(pin.net);
          if (!group) { group = { pins: [], components: new Set() }; netPins[side].set(pin.net, group); }
          group.pins.push(pin); group.components.add(pin.componentId);
        }
      }
      const boardPath = new Path2D();
      const outline = props.board.outline.length >= 3 ? props.board.outline : boundsCorners(props.board.bounds);
      boardPath.moveTo(outline[0].x, outline[0].y);
      for (let i = 1; i < outline.length; i++) boardPath.lineTo(outline[i].x, outline[i].y);
      boardPath.closePath();
      return { components, pins, paths, kinds, componentIndices, pinIndices, netPins, sidePins, boardPath };
    })();
  }

  selection(props: LegacyProps) {
    const data = this.data;
    const group = props.selectedNet ? data.netPins[props.side].get(props.selectedNet) : undefined;
    const pins = group?.pins ?? emptyPins;
    const selectedPin = props.selectedPinId ? data.pins.get(props.selectedPinId) : undefined;
    const source = (selectedPin && selectedPin.net === props.selectedNet && onSide(selectedPin, props.side) ? selectedPin : undefined)
      ?? pins.find(pin => pin.componentId === props.selectedComponentId) ?? pins[0];
    return { pins, components: group?.components ?? emptyComponents, source };
  }

  draw(base: CanvasRenderingContext2D, overlay: CanvasRenderingContext2D, frame: LegacyFrame) {
    const data = this.data;
    const selection = this.selection(frame.props);
    const hover = frame.hover;
    const dragRef = { current: frame.dragging ? {} : null };
    const cursorRef = { current: frame.cursor };
    const measurementRef = { current: frame.measurement };
    this.baseDirty = frame.base;
    // ---- verbatim from here (refs renamed: baseDirtyRef -> this.baseDirty, pinLayersRef -> this.pinLayers, padPlanRef -> this.padPlan, connectionsRef -> this.connections)
    let ctx = base;
    const { width, height, dpr } = frame.dimensions;
    const view = frame.view;
    const current = frame.props;
    const palette = palettes[current.theme];
    const screenPoint = (point: Point2) => boardToScreen(point, view, width, height);
    const netPins = selection.pins;
    const netComponents = selection.components;
    const animationProgress = frame.animationProgress;
    const basisX = orientPoint({ x: 1, y: 0 }, view.rotation, view.mirrored);
    const basisY = orientPoint({ x: 0, y: 1 }, view.rotation, view.mirrored);
    const screenOrigin = screenPoint({ x: 0, y: 0 });
    const boardTransform = () => ctx.setTransform(
      basisX.x * view.scale * dpr, basisX.y * view.scale * dpr,
      basisY.x * view.scale * dpr, basisY.y * view.scale * dpr,
      screenOrigin.x * dpr, screenOrigin.y * dpr,
    );

    if (this.baseDirty) {
      this.baseDirty = false;
      const components = data.componentIndices[current.side].query(viewportBounds(view, width, height, 30));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = palette.background;
      ctx.fillRect(0, 0, width, height);
      const gridUnit = Math.pow(10, Math.floor(Math.log10(28 / view.scale)));
      let spacing = gridUnit * view.scale;
      if (spacing < 14) spacing *= 5;
      const origin = screenPoint({ x: 0, y: 0 });
      const startX = ((origin.x % spacing) + spacing) % spacing;
      const startY = ((origin.y % spacing) + spacing) % spacing;
      ctx.fillStyle = palette.grid;
      for (let x = startX; x < width; x += spacing) for (let y = startY; y < height; y += spacing) {
        ctx.fillRect(x, y, 1.2, 1.2);
      }

      boardTransform();
      ctx.fillStyle = palette.board;
      ctx.strokeStyle = palette.boardLine;
      ctx.lineWidth = 1.2 / view.scale;
      ctx.fill(data.boardPath);
      ctx.stroke(data.boardPath);

      if (current.showConnections && netPins.length > 1 && selection.source) {
        let cache = this.connections;
        if (!cache || cache.pins !== netPins || cache.source !== selection.source) {
          cache = buildConnections(netPins, selection.source);
          this.connections = cache;
        }
        const dense = netPins.length - 1 > denseNetThreshold;
        ctx.strokeStyle = palette.cyan;
        ctx.globalAlpha = dense ? 0.13 : 0.22;
        ctx.lineWidth = (dense ? 0.65 : 0.9) / view.scale;
        ctx.setLineDash(dense ? [] : [4 / view.scale, 5 / view.scale]);
        ctx.stroke(visibleConnections(cache, viewportBounds(view, width, height, 1)));
        ctx.globalAlpha = 1;
        ctx.setLineDash([]);
      }

      for (const component of components) {
        const selected = component.id === current.selectedComponentId;
        const linked = netComponents.has(component.id);
        const b = component.bounds;
        const projectedWidth = (b.maxX - b.minX) * view.scale;
        const projectedHeight = (b.maxY - b.minY) * view.scale;
        const projectedSize = Math.max(projectedWidth, projectedHeight);
        const outline = data.paths.get(component.id)!;
        const kind = data.kinds.get(component.id);
        const fill = kind === 'chip' ? palette.chip : kind === 'connector' ? palette.connector : palette.body;
        const line = kind === 'chip' ? palette.chipLine : kind === 'connector' ? palette.connectorLine : palette.bodyLine;
        ctx.globalAlpha = current.selectedNet && !linked && !selected ? 0.48 : 1;
        ctx.fillStyle = selected ? palette.amberFill : linked ? palette.netFill : fill;
        ctx.strokeStyle = selected ? palette.amber : linked ? palette.cyan : line;
        ctx.lineWidth = (selected ? 2 : linked ? 1.4 : 0.95) / view.scale;
        if (projectedSize < 3) {
          const center = boundsCenter(b);
          const markerWidth = Math.max(b.maxX - b.minX, 2.6 / view.scale);
          const markerHeight = Math.max(b.maxY - b.minY, 2.6 / view.scale);
          ctx.fillRect(center.x - markerWidth / 2, center.y - markerHeight / 2, markerWidth, markerHeight);
        } else {
          ctx.fill(outline);
          ctx.stroke(outline);
        }
        if (selected) {
          ctx.save();
          ctx.shadowColor = palette.amberGlow;
          ctx.shadowBlur = 14 * dpr;
          ctx.stroke(outline);
          ctx.restore();
        }
        if (kind === 'chip' && Math.min(projectedWidth, projectedHeight) > 24) {
          const inset = Math.max(2.5 / view.scale, Math.min(b.maxX - b.minX, b.maxY - b.minY) * 0.13);
          ctx.save(); ctx.clip(outline);
          ctx.strokeStyle = selected ? palette.amber : linked ? palette.cyan : palette.chipInset;
          ctx.lineWidth = 0.7 / view.scale;
          ctx.strokeRect(b.minX + inset, b.minY + inset, b.maxX - b.minX - inset * 2, b.maxY - b.minY - inset * 2);
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;

      let pinCache = this.pinLayers;
      const sidePins = data.sidePins[current.side];
      const needed = viewportBounds(view, width, height, PAD_VIEW_MARGIN_PX);
      if (!pinCache || pinCache.board !== current.board || pinCache.side !== current.side || pinCache.scale !== view.scale
        || pinCache.net !== current.selectedNet || pinCache.component !== current.selectedComponentId || !boundsCover(pinCache.region, needed)) {
        let plan = this.padPlan;
        if (!samePadPlan(plan, sidePins, current.selectedNet, current.selectedComponentId)) {
          plan = planPadLayers(sidePins, current.selectedNet, current.selectedComponentId);
          this.padPlan = plan;
        }
        const region = viewportBounds(view, width, height, PAD_VIEW_MARGIN_PX + Math.max(width, height) * PAD_REGION_SLACK);
        pinCache = {
          board: current.board, side: current.side, scale: view.scale, net: current.selectedNet, component: current.selectedComponentId, region,
          paths: buildPadLayers(plan, region, view.scale, () => new Path2D()),
        };
        this.pinLayers = pinCache;
      }
      ctx.globalAlpha = current.selectedNet ? 0.44 : 1;
      ctx.fillStyle = palette.pad;
      for (const path of pinCache.paths.ordinary) ctx.fill(path);
      ctx.globalAlpha = 1;
      ctx.fillStyle = palette.amber;
      for (const path of pinCache.paths.selectedComponent) ctx.fill(path);
      ctx.fillStyle = palette.cyan;
      for (const path of pinCache.paths.net) ctx.fill(path);
      ctx.globalAlpha = 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (current.showLabels || current.selectedComponentId) {
        const occupied = new Set<string>();
        const sorted = [...components].sort((a, b) => (a.id === current.selectedComponentId ? -1 : b.id === current.selectedComponentId ? 1 : 0));
        let drawn = 0;
        for (const component of sorted) {
          const selected = component.id === current.selectedComponentId;
          if (!selected && (!current.showLabels || drawn >= 650)) continue;
          const b = component.bounds;
          const projectedSize = Math.max(b.maxX - b.minX, b.maxY - b.minY) * view.scale;
          if (!selected && projectedSize < 23) continue;
          const screen = screenPoint(boundsCenter(b));
          if (screen.x < -50 || screen.x > width + 50 || screen.y < -20 || screen.y > height + 20) continue;
          const cellKey = `${Math.floor(screen.x / 44)}:${Math.floor(screen.y / 17)}`;
          if (!selected && occupied.has(cellKey)) continue;
          occupied.add(cellKey);
          ctx.font = `600 ${selected ? 13 : 11}px 'IBM Plex Mono', Consolas, monospace`;
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.globalAlpha = current.selectedNet && !netComponents.has(component.id) && !selected ? 0.62 : 1;
          const labelWidth = ctx.measureText(component.ref).width;
          ctx.fillStyle = palette.labelBacking;
          ctx.beginPath(); ctx.roundRect(screen.x - labelWidth / 2 - 4, screen.y - (selected ? 10 : 8), labelWidth + 8, selected ? 20 : 16, 3); ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = palette.labelHalo; ctx.strokeText(component.ref, screen.x, screen.y);
          ctx.fillStyle = selected ? palette.amber : palette.label; ctx.fillText(component.ref, screen.x, screen.y);
          drawn++;
        }
      }
      ctx.globalAlpha = 1;
    }

    ctx = overlay;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    boardTransform();
    if (hover && onSide(hover.component, current.side) && !current.measureMode && !dragRef.current && hover.component.id !== current.selectedComponentId) {
      ctx.strokeStyle = netComponents.has(hover.component.id) ? palette.cyan : palette.hoverLine;
      ctx.lineWidth = 1.4 / view.scale;
      ctx.save(); ctx.shadowColor = palette.hoverGlow; ctx.shadowBlur = 9 * dpr;
      ctx.stroke(data.paths.get(hover.component.id)!); ctx.restore();
    }
    const selectedComponent = current.selectedComponentId ? data.components.get(current.selectedComponentId) : undefined;
    if (selectedComponent && onSide(selectedComponent, current.side)) {
      const marker = expandBounds(selectedComponent.bounds, (4 + (1 - animationProgress) * 5) / view.scale);
      ctx.strokeStyle = palette.amber; ctx.lineWidth = 2 / view.scale;
      ctx.globalAlpha = 0.7 * animationProgress;
      ctx.setLineDash([4 / view.scale, 4 / view.scale]);
      ctx.strokeRect(marker.minX, marker.minY, marker.maxX - marker.minX, marker.maxY - marker.minY);
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    const selectedPin = current.selectedPinId ? data.pins.get(current.selectedPinId) : undefined;
    if (selectedPin && onSide(selectedPin, current.side)) {
      const linked = !!current.selectedNet && selectedPin.net === current.selectedNet;
      const markerPixels = linked ? 2.2 : selectedPin.componentId === current.selectedComponentId ? 1.8 : 1;
      const radius = Math.max(selectedPin.radius, markerPixels / view.scale);
      ctx.beginPath(); ctx.arc(selectedPin.x, selectedPin.y, radius + 3.3 / view.scale, 0, Math.PI * 2);
      ctx.lineWidth = 1.6 / view.scale; ctx.strokeStyle = palette.cyan; ctx.stroke();
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const measured = measurementRef.current;
    if (measured.length) {
      const a = screenPoint(measured[0]);
      const b = measured[1] ? screenPoint(measured[1]) : cursorRef.current && current.measureMode ? screenPoint(cursorRef.current) : a;
      ctx.strokeStyle = palette.amber; ctx.fillStyle = palette.amber;
      ctx.lineWidth = 1.5;
      strokeMeasurementLine(ctx, a, b, width, height);
      for (const point of measured.length === 2 ? [a, b] : [a]) {
        ctx.beginPath(); ctx.arc(point.x, point.y, 4, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(point.x, point.y, 8, 0, Math.PI * 2); ctx.stroke();
      }
      const endpoint = measured[1] ?? cursorRef.current;
      if (endpoint) {
        const text = `${createFormatters(current.language).mm(distance(measured[0], endpoint))} mm`;
        const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 17 };
        ctx.font = "500 12px 'IBM Plex Mono', Consolas, monospace";
        const textWidth = ctx.measureText(text).width;
        ctx.fillStyle = palette.card; ctx.strokeStyle = palette.amber; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect(middle.x - textWidth / 2 - 9, middle.y - 12, textWidth + 18, 24, 6); ctx.fill(); ctx.stroke();
        ctx.fillStyle = palette.text; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, middle.x, middle.y);
      }
    }

    const compass = { x: width - 43, y: height - 44 };
    const axisX = orientPoint({ x: 1, y: 0 }, view.rotation, view.mirrored);
    const axisY = orientPoint({ x: 0, y: 1 }, view.rotation, view.mirrored);
    ctx.globalAlpha = 0.85;
    for (const [axis, color, text] of [[axisX, palette.amber, 'X'], [axisY, palette.cyan, 'Y']] as const) {
      ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.moveTo(compass.x, compass.y);
      ctx.lineTo(compass.x + axis.x * 20, compass.y + axis.y * 20); ctx.stroke();
      ctx.fillStyle = color; ctx.font = '10px Consolas, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, compass.x + axis.x * 29, compass.y + axis.y * 29);
    }
    ctx.globalAlpha = 1;
  }
}

// ---------------------------------------------------------------------------------------------
// A board with every case the draw code distinguishes
// ---------------------------------------------------------------------------------------------

function mulberry32(seed: number) {
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

/**
 * Chips (polygon outlines, large enough for the inset), connectors, passives down to tiny markers, parts without a usable outline,
 * parts and pads on both sides, round/rect/square/zero-size pads, a ground net dense enough for solid lines and a small dashed net.
 */
function testBoard(seed = 5): Board {
  const random = mulberry32(seed);
  const components: BoardComponent[] = [];
  const pins: BoardPin[] = [];
  const addPart = (ref: string, side: BoardSide, x: number, y: number, w: number, h: number, padCount: number, outline: 'polygon' | 'none' | 'octagon' = 'polygon') => {
    const id = `c${components.length}`;
    const bounds = { minX: x, minY: y, maxX: x + w, maxY: y + h };
    const corners = outline === 'none' ? [] : outline === 'octagon'
      ? [{ x: x + w * 0.3, y }, { x: x + w * 0.7, y }, { x: x + w, y: y + h * 0.3 }, { x: x + w, y: y + h * 0.7 }, { x: x + w * 0.7, y: y + h }, { x: x + w * 0.3, y: y + h }, { x, y: y + h * 0.7 }, { x, y: y + h * 0.3 }]
      : boundsCorners(bounds);
    const pinIds: string[] = [];
    for (let k = 0; k < padCount; k++) {
      const pinId = `${id}p${k}`;
      const kind = Math.floor(random() * 4);
      const net = random() < 0.6 ? 'GND' : random() < 0.08 ? 'SIG1' : random() < 0.1 ? '' : `N${Math.floor(random() * 40)}`;
      const at = { x: x + random() * w, y: y + random() * h };
      const shape = kind === 0 ? { radius: 0, shape: 'round' as const } : kind === 1 ? { radius: 0.1 + random() * 0.3, shape: 'round' as const }
        : kind === 2 ? { radius: 0.3, shape: 'rect' as const, width: 0.2 + random() * 1.5, height: 0.2 + random(), rotation: [0, 90, 45][Math.floor(random() * 3)] }
          : { radius: 0.25, shape: 'square' as const, width: 0.5, rotation: random() * 360 };
      const padSide: BoardSide = side === 'both' || random() < 0.03 ? 'both' : side;
      pins.push({ id: pinId, componentId: id, number: String(k + 1), name: String(k + 1), net, side: padSide, ...at, ...shape });
      pinIds.push(pinId);
    }
    components.push({ id, ref, value: random() < 0.5 ? '10k' : '', package: '', side, bounds, position: boundsCenter(bounds), rotation: 0, pinIds, outline: corners });
  };
  for (let i = 0; i < 6; i++) addPart(`U${i + 1}`, i % 3 === 2 ? 'bottom' : 'top', 10 + i * 22, 10 + (i % 2) * 30, 12 + i, 10 + (i % 3) * 2, 80, i === 3 ? 'octagon' : 'polygon');
  for (let i = 0; i < 4; i++) addPart(`J${i + 1}`, i === 3 ? 'both' : 'top', 5 + i * 35, 70, 18, 5, 12);
  for (let i = 0; i < 70; i++) {
    const tiny = i % 5 === 0;
    addPart(`${['R', 'C', 'L', 'FB'][i % 4]}${i + 1}`, i % 4 === 3 ? 'bottom' : 'top', 2 + random() * 150, 2 + random() * 85, tiny ? 0.3 : 0.6 + random() * 2, tiny ? 0.15 : 0.3 + random(), 2, i % 9 === 0 ? 'none' : 'polygon');
  }
  addPart('TP1', 'top', 120, 50, 0.8, 0.8, 1);
  addPart('MH1', 'both', 150, 80, 3, 3, 0, 'none');
  const outline = [{ x: 0, y: 0 }, { x: 160, y: 0 }, { x: 160, y: 95 }, { x: 80, y: 100 }, { x: 0, y: 95 }];
  const bounds = boundsFromPoints([...outline, ...components.flatMap(component => boundsCorners(component.bounds))]);
  return { name: 'render-test', format: 'test', units: 'mm', components, pins, nets: [], outline, bounds, warnings: [] };
}

// ---------------------------------------------------------------------------------------------
// Scenarios: a sequence of frames per scenario, drawn by both and compared operation by operation
// ---------------------------------------------------------------------------------------------

interface Step {
  /** View change from the previous frame (the first frame starts at the scenario's view). */
  move?: { pan?: Point2; zoom?: number };
  base?: boolean;
  hover?: string | null; dragging?: boolean; measurement?: Point2[]; cursor?: Point2 | null; pulse?: number;
  props?: Partial<LegacyProps>;
}
interface Scenario { name: string; props: Partial<LegacyProps>; view: { scale: number; rotation: number; center?: Point2 }; dpr: number; steps: Step[] }

const board = testBoard();
const WIDTH = 1000, HEIGHT = 700;
const gndPins = board.pins.filter(pin => pin.net === 'GND' && onSide(pin, 'top'));
const sigPins = board.pins.filter(pin => pin.net === 'SIG1' && onSide(pin, 'top'));
const chip = board.components.find(component => component.ref === 'U2')!;
const bottomChip = board.components.find(component => component.ref === 'U3')!;
const passive = board.components.find(component => component.ref === 'R5')!;
const pan: Step[] = [{ move: { pan: { x: 37, y: -23 } } }, { move: { pan: { x: 640, y: 410 } } }, { move: { zoom: 1.35 } }, { move: { pan: { x: -11, y: 5 } }, base: false, hover: passive.id }];

const scenarios: Scenario[] = [
  { name: 'dark, labels and lines, nothing selected', props: {}, view: { scale: 7, rotation: 0 }, dpr: 1, steps: pan },
  { name: 'light, bottom side mirrored, rotated 90, no labels', props: { theme: 'light', side: 'bottom', showLabels: false }, view: { scale: 3, rotation: 90 }, dpr: 2, steps: pan },
  { name: 'tiny markers at a small zoom', props: {}, view: { scale: 1.1, rotation: 0 }, dpr: 1, steps: pan },
  { name: 'selected chip at a deep zoom, rotated 180, selection pulse running', props: { selectedComponentId: chip.id, motion: true }, view: { scale: 40, rotation: 180, center: boundsCenter(chip.bounds) }, dpr: 2,
    steps: [{ pulse: 0.3 }, { pulse: 0.7, base: false }, { pulse: 1, move: { zoom: 1.35 } }, { move: { pan: { x: 300, y: 0 } } }] },
  { name: 'pad, its net (dashed lines) and its part selected, rotated 270', props: { selectedComponentId: sigPins[1].componentId, selectedPinId: sigPins[1].id, selectedNet: 'SIG1' }, view: { scale: 9, rotation: 270 }, dpr: 1.25, steps: pan },
  { name: 'dense ground net (solid lines) from a pad of another part', props: { selectedComponentId: chip.id, selectedPinId: gndPins[3].id, selectedNet: 'GND' }, view: { scale: 4, rotation: 0 }, dpr: 2, steps: pan },
  { name: 'net only, light, no connection lines', props: { theme: 'light', selectedNet: 'GND', showConnections: false }, view: { scale: 12, rotation: 90 }, dpr: 1, steps: pan },
  { name: 'net only with lines clipped to a zoomed view', props: { selectedNet: 'SIG1' }, view: { scale: 30, rotation: 0 }, dpr: 1, steps: pan },
  { name: 'selected part on the other side, selected pad on the other side', props: { selectedComponentId: bottomChip.id, selectedPinId: bottomChip.pinIds[0], selectedNet: null }, view: { scale: 8, rotation: 0 }, dpr: 1, steps: pan },
  { name: 'selected bottom chip seen from the bottom, net selected', props: { side: 'bottom', selectedComponentId: bottomChip.id, selectedPinId: bottomChip.pinIds[2], selectedNet: board.pins.find(pin => pin.id === bottomChip.pinIds[2])!.net }, view: { scale: 14, rotation: 270 }, dpr: 2, steps: pan },
  { name: 'hover: plain, on a linked part, on the selected part, while dragging', props: { selectedNet: 'GND', selectedComponentId: passive.id }, view: { scale: 10, rotation: 0 }, dpr: 1,
    steps: [{ hover: chip.id }, { hover: chip.id, base: false, props: { selectedNet: null } }, { hover: passive.id, base: false }, { hover: chip.id, dragging: true, move: { pan: { x: 20, y: 0 } } }] },
  { name: 'measurement: first point and cursor, German number format', props: { measureMode: true, language: 'de' }, view: { scale: 10, rotation: 90 }, dpr: 2,
    steps: [{ measurement: [{ x: 20, y: 20 }], cursor: { x: 45.25, y: 31.5 } }, { measurement: [{ x: 20, y: 20 }], cursor: { x: 60, y: 10 }, base: false, hover: chip.id }, { measurement: [{ x: 20, y: 20 }], cursor: null, base: false }] },
  { name: 'measurement: two points, one far outside the view, after leaving measure mode', props: {}, view: { scale: 60, rotation: 0 }, dpr: 1,
    steps: [{ measurement: [{ x: 20, y: 20 }, { x: 140, y: 90 }], cursor: { x: 1, y: 1 } }, { measurement: [{ x: 20, y: 20 }, { x: 21, y: 21 }], base: false, props: { measureMode: true, language: 'hu' } }] },
];

function frameState(props: LegacyProps, step: Step, hover: string | null): BoardRenderState {
  return {
    theme: props.theme, selectedComponentId: props.selectedComponentId, selectedPinId: props.selectedPinId, selectedNet: props.selectedNet,
    showLabels: props.showLabels, showConnections: props.showConnections, measureMode: props.measureMode, language: props.language,
    hoverComponentId: hover, dragging: !!step.dragging, measurement: step.measurement ?? [], cursor: step.cursor ?? null, selectionPulse: step.pulse ?? 1,
  };
}

describe('Canvas2D board renderer draws exactly what the board canvas drew before the split', () => {
  for (const scenario of scenarios) {
    it(scenario.name, () => {
      const legacy = new LegacyCanvas(board);
      const scene = buildBoardScene(board);
      const contexts = { legacyBase: new RecordingContext(), legacyOverlay: new RecordingContext(), base: new RecordingContext(), overlay: new RecordingContext() };
      const renderer = new Canvas2DBoardRenderer(canvasOf(contexts.base), canvasOf(contexts.overlay));
      let props: LegacyProps = {
        board, side: 'top', selectedComponentId: null, selectedPinId: null, selectedNet: null, showLabels: true, showConnections: true, measureMode: false,
        theme: 'dark', motion: false, language: 'en', ...scenario.props,
      };
      const dimensions = { width: WIDTH, height: HEIGHT, dpr: scenario.dpr };
      let view: ViewTransform = { center: scenario.view.center ?? boundsCenter(board.bounds), scale: scenario.view.scale, rotation: scenario.view.rotation, mirrored: props.side === 'bottom' };
      for (const [index, step] of [{}, ...scenario.steps].entries()) {
        if (step.props) props = { ...props, ...step.props };
        if (step.move?.pan) view = panBy(view, step.move.pan);
        if (step.move?.zoom) view = zoomAt(view, { x: WIDTH * 0.4, y: HEIGHT * 0.6 }, view.scale * step.move.zoom, WIDTH, HEIGHT);
        const hover = step.hover ?? null;
        const base = step.base ?? true;
        const hoverComponent = hover ? board.components.find(component => component.id === hover)! : null;
        legacy.draw(asContext(contexts.legacyBase), asContext(contexts.legacyOverlay), {
          props, dimensions, view, hover: hoverComponent && { component: hoverComponent }, dragging: !!step.dragging,
          measurement: step.measurement ?? [], cursor: step.cursor ?? null, animationProgress: props.motion ? clamp(step.pulse ?? 1, 0, 1) : 1, base,
        });
        renderer.setScene(scene); renderer.setSize(dimensions); renderer.setLayers([]);
        const panes = [fullPane(view, props.side, WIDTH, HEIGHT)];
        const state = frameState(props, step, hover);
        if (base) expect(renderer.render('base', panes, state)).not.toBeNull();
        expect(renderer.render('overlay', panes, state)).not.toBeNull();
        const expectedBase = contexts.legacyBase.take();
        expect(expectedBase.length > 0).toBe(base);
        expectSameLog(contexts.base.take(), expectedBase, `frame ${index} base`);
        expectSameLog(contexts.overlay.take(), contexts.legacyOverlay.take(), `frame ${index} overlay`);
      }
    });
  }

  it('covers every case of the draw code in these scenarios (markers, outlines, insets, glow, both line styles, labels, measurement)', () => {
    const seen = new Set<string>();
    for (const scenario of scenarios) {
      const legacy = new LegacyCanvas(board);
      const base = new RecordingContext(), overlay = new RecordingContext();
      const props: LegacyProps = { board, side: 'top', selectedComponentId: null, selectedPinId: null, selectedNet: null, showLabels: true, showConnections: true, measureMode: false, theme: 'dark', motion: false, language: 'en', ...scenario.props };
      const view = { center: scenario.view.center ?? boundsCenter(board.bounds), scale: scenario.view.scale, rotation: scenario.view.rotation, mirrored: props.side === 'bottom' };
      const step = scenario.steps.find(item => item.measurement) ?? scenario.steps[0];
      legacy.draw(asContext(base), asContext(overlay), {
        props, dimensions: { width: WIDTH, height: HEIGHT, dpr: 1 }, view, hover: null, dragging: false, measurement: step.measurement ?? [], cursor: step.cursor ?? null, animationProgress: 1, base: true,
      });
      for (const line of [...base.take(), ...overlay.take()]) {
        if (line.startsWith('fillRect') && !line.includes(',1.2,1.2 ') && !line.includes(`${WIDTH},${HEIGHT}`)) seen.add('marker');
        if (line.startsWith('strokeRect') && line.includes('clip={')) seen.add('inset');
        if (line.startsWith('stroke {') && line.includes('sh=#efb75170')) seen.add('glow');
        if (line.startsWith('stroke {') && /dash=[\d.e-]+,/.test(line)) seen.add('dashed lines');
        if (line.startsWith('stroke {') && line.includes('ss=#56d4cf') && line.includes('a=0.13')) seen.add('solid lines');
        if (line.startsWith('fillText') && !/fillText [XY] /.test(line)) seen.add('label');
        if (line.includes('fillText') && line.includes(' mm ')) seen.add('measurement');
      }
    }
    expect([...seen].sort()).toEqual(['dashed lines', 'glow', 'inset', 'label', 'marker', 'measurement', 'solid lines']);
  });
});

// ---------------------------------------------------------------------------------------------
// Feature layers and panes
// ---------------------------------------------------------------------------------------------

describe('Canvas2D board renderer: feature layers and panes', () => {
  const scene = buildBoardScene(board);
  const view: ViewTransform = { center: boundsCenter(board.bounds), scale: 7, rotation: 0, mirrored: false };
  const state: BoardRenderState = {
    theme: 'dark', selectedComponentId: null, selectedPinId: null, selectedNet: 'GND', showLabels: true, showConnections: true, measureMode: false, language: 'en',
    hoverComponentId: null, dragging: false, measurement: [], cursor: null, selectionPulse: 1,
  };
  const setup = (layers: Layer2D[] = []) => {
    const base = new RecordingContext(), overlay = new RecordingContext();
    const renderer = new Canvas2DBoardRenderer(canvasOf(base), canvasOf(overlay));
    renderer.setScene(scene); renderer.setSize({ width: WIDTH, height: HEIGHT, dpr: 1 }); renderer.setLayers(layers);
    return { base, overlay, renderer };
  };
  const main = () => [fullPane(view, 'top', WIDTH, HEIGHT)];

  it('stacks the built-in layers in their order and puts a feature layer where its order says', () => {
    const fan: Layer2D = { id: 'fan', surface: 'base', order: LAYER_ORDER.bodies + 50, draw: () => {} };
    const marker: Layer2D = { id: 'marker', surface: 'overlay', order: LAYER_ORDER.compass + 1, draw: () => {} };
    const { renderer } = setup([marker, fan]);
    expect(renderer.layerIds('base')).toEqual(['background', 'outline', 'connections', 'bodies', 'fan', 'pads', 'labels']);
    expect(renderer.layerIds('overlay')).toEqual(['hover', 'selection', 'measurement', 'compass', 'marker']);
    renderer.setLayers([]);
    expect(renderer.layerIds('base')).toEqual(['background', 'outline', 'connections', 'bodies', 'pads', 'labels']);
  });

  it('draws a feature layer between the built-in ones, once per pane, with the frame of that pane, in its own context state', () => {
    const frames: Frame2D[] = [];
    const fan: Layer2D = {
      id: 'fan', surface: 'base', order: LAYER_ORDER.bodies + 50,
      draw: frame => {
        frames.push(frame);
        frame.toBoardSpace();
        frame.ctx.beginPath(); frame.ctx.rect(0, 0, 10, 10); frame.ctx.clip(); // must not leak into the pads
        frame.ctx.globalAlpha = 0.25; frame.ctx.fillStyle = '#ff00ff';
        frame.ctx.fillRect(1, 2, 3, 4);
      },
    };
    const plain = setup();
    plain.renderer.render('base', main(), state);
    const withFan = setup([fan]);
    const stats = withFan.renderer.render('base', main(), state);
    const expected = plain.base.take(), actual = withFan.base.take();
    const at = actual.findIndex(line => line.startsWith('fillRect 1,2,3,4 fs=#ff00ff'));
    expect(at).toBeGreaterThan(0);
    expect(actual.filter((_, index) => index !== at)).toEqual(expected); // everything else is drawn as without the layer
    expect(actual[at + 1]).toMatch(/^fill \{.*fs=#d6ddc8 .*clip= *$/); // the first pad batch: pad colour and no clip
    expect(frames).toHaveLength(1);
    expect(frames[0].pane.id).toBe('main');
    expect(frames[0].surface).toBe('base');
    expect(frames[0].selection.pins.length).toBe(gndPins.length);
    expect(frames[0].visibleParts.length).toBe(stats!.parts);
    expect(frames[0].partPath(scene.parts[0])).toBe(frames[0].partPath(scene.parts[0]));
  });

  it('keeps drawing the other layers when a feature layer throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken: Layer2D = { id: 'broken', surface: 'overlay', order: LAYER_ORDER.hover + 1, draw: frame => { frame.ctx.fillStyle = '#123456'; throw new Error('layer failed'); } };
    const plain = setup();
    plain.renderer.render('overlay', main(), state);
    const withBroken = setup([broken]);
    withBroken.renderer.render('overlay', main(), state);
    expect(withBroken.overlay.take()).toEqual(plain.overlay.take());
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('draws each pane clipped to its rectangle with its own view and side; the overlay is cleared once', () => {
    const top: BoardPane = { id: 'top', rect: { x: 0, y: 0, width: WIDTH / 2, height: HEIGHT }, view, side: 'top' };
    const bottom: BoardPane = { id: 'bottom', rect: { x: WIDTH / 2, y: 0, width: WIDTH / 2, height: HEIGHT }, view: { ...view, mirrored: true }, side: 'bottom' };
    const { base, overlay, renderer } = setup();
    const stats = renderer.render('base', [top, bottom], state)!;
    expect(stats.panes).toBe(2);
    const log = base.take();
    const backgrounds = log.filter(line => line.startsWith(`fillRect 0,0,${WIDTH / 2},${HEIGHT} fs=#0d131b`));
    expect(backgrounds).toHaveLength(2);
    expect(backgrounds[0]).toContain(`R0,0,${WIDTH / 2},${HEIGHT}@1,0,0,1,0,0`);
    expect(backgrounds[1]).toContain(`T=1,0,0,1,${WIDTH / 2},0`);
    expect(backgrounds[1]).toContain(`R${WIDTH / 2},0,${WIDTH / 2},${HEIGHT}@1,0,0,1,0,0`);
    for (const line of log) expect(line).toMatch(/clip=\[R/); // nothing is drawn outside a pane
    renderer.render('overlay', [top, bottom], state);
    expect(overlay.take().filter(line => line.startsWith('clearRect'))).toEqual([`clearRect 0,0,${WIDTH},${HEIGHT} T=1,0,0,1,0,0 clip=`]);
  });

  it('reports the time of every layer it drew', () => {
    const fan: Layer2D = { id: 'fan', surface: 'base', order: LAYER_ORDER.pads + 1, draw: () => {} };
    const { renderer } = setup([fan]);
    const base = renderer.render('base', main(), state)!;
    expect(Object.keys(base.layers)).toEqual(['background', 'outline', 'connections', 'bodies', 'pads', 'fan', 'labels']);
    for (const ms of Object.values(base.layers)) expect(ms).toBeGreaterThanOrEqual(0);
    expect(base).toMatchObject({ backend: 'canvas2d', surface: 'base', panes: 1 });
    expect(base.labels).toBeGreaterThan(0);
    const overlay = renderer.render('overlay', main(), state)!;
    expect(Object.keys(overlay.layers)).toEqual(['hover', 'selection', 'measurement', 'compass']);
    expect(overlay).toMatchObject({ surface: 'overlay', parts: 0, labels: 0 });
  });

  it('leaves out the layers a pane hides (an overview without labels and compass)', () => {
    const fit: ViewTransform = { ...view, scale: 1.2 };
    const overview: BoardPane = { id: 'overview', rect: { x: WIDTH - 220, y: HEIGHT - 150, width: 200, height: 130 }, view: fit, side: 'top', hiddenLayers: new Set(['labels', 'compass']) };
    const { base, overlay, renderer } = setup();
    renderer.render('base', [...main(), overview], { ...state, showLabels: true });
    renderer.render('overlay', [...main(), overview], state);
    const inOverview = (line: string) => line.includes(`R${WIDTH - 220},${HEIGHT - 150},200,130@`);
    const baseLog = base.take(), overlayLog = overlay.take();
    expect(baseLog.some(line => inOverview(line) && line.startsWith('fill {'))).toBe(true); // pads and parts are drawn
    expect(baseLog.some(line => inOverview(line) && line.startsWith('fillText'))).toBe(false);
    expect(baseLog.some(line => !inOverview(line) && line.startsWith('fillText'))).toBe(true);
    expect(overlayLog.filter(line => line.startsWith('fillText X'))).toHaveLength(1); // the main pane's compass only
  });

  it('reports a lost context and draws nothing without one', () => {
    const { base, renderer } = setup();
    expect(renderer.status()).toBe('ready');
    base.lost = true;
    expect(renderer.status()).toBe('lost');
    const none = new Canvas2DBoardRenderer(canvasOf(null), canvasOf(new RecordingContext()));
    expect(none.status()).toBe('unavailable');
    expect(none.render('base', main(), state)).toBeNull();
    const sceneless = new Canvas2DBoardRenderer(canvasOf(new RecordingContext()), canvasOf(new RecordingContext()));
    expect(sceneless.render('base', main(), state)).toBeNull();
  });

  it('reuses the pad paths while a pan stays inside the built region and rebuilds them after invalidate()', () => {
    const { renderer } = setup();
    const plain = { ...state, selectedNet: null };
    let created = 0;
    class CountingPath extends RecordingPath { constructor() { super(); created++; } }
    vi.stubGlobal('Path2D', CountingPath);
    try {
      renderer.render('base', main(), plain);
      const first = created;
      expect(first).toBeGreaterThan(0);
      renderer.render('base', [fullPane(panBy(view, { x: 30, y: 10 }), 'top', WIDTH, HEIGHT)], plain);
      expect(created).toBe(first); // the same pad batches and part outlines: nothing new
      renderer.invalidate();
      renderer.render('base', main(), plain);
      expect(created).toBe(first * 2);
    } finally { vi.stubGlobal('Path2D', RecordingPath); }
  });
});

// ---------------------------------------------------------------------------------------------
// Copper of the board (Board.copper): drawn by the outline layer, culled and batched like the pads
// ---------------------------------------------------------------------------------------------

describe('Canvas2D board renderer: copper of the board', () => {
  const palette = BOARD_PALETTES.dark;
  const plain = testBoard();
  // Pads, tracks, an arc and holes on both sides near the board, and a few records far outside it (outside the view, so not drawn).
  const copper: BoardCopper = {
    pads: [
      { side: 'top', x: 20, y: 30, shape: 'round', width: 0.6, height: 0.6, rotation: 0, mirrored: false },
      { side: 'top', x: 40, y: 30, shape: 'rect', width: 1.2, height: 0.6, rotation: 90, mirrored: false },
      { side: 'bottom', x: 25, y: 60, shape: 'oval', width: 1, height: 2, rotation: 45, mirrored: false },
      { side: 'top', x: 500, y: 500, shape: 'square', width: 0.5, height: 0.5, rotation: 0, mirrored: false },
    ],
    lines: [
      { side: 'top', x1: 10, y1: 10, x2: 60, y2: 10, width: 0.25 },
      { side: 'bottom', x1: 10, y1: 15, x2: 60, y2: 15, width: 0.25 },
      { side: 'top', x1: 300, y1: 300, x2: 310, y2: 300, width: 0.25 },
    ],
    arcs: [{ side: 'top', x1: 60, y1: 10, x2: 65, y2: 15, cx: 60, cy: 15, width: 0.25, clockwise: true }],
    polygons: [
      { side: 'top', points: [{ x: 10, y: 40 }, { x: 20, y: 40 }, { x: 20, y: 50 }, { x: 10, y: 50 }], holes: [[{ x: 13, y: 43 }, { x: 17, y: 43 }, { x: 17, y: 47 }, { x: 13, y: 47 }]] },
      { side: 'bottom', points: [{ x: 10, y: 55 }, { x: 20, y: 55 }, { x: 20, y: 65 }, { x: 10, y: 65 }] },
    ],
    holes: [
      { x: 20, y: 30, shape: 'round', width: 0.9, height: 0.9, rotation: 0, plating: 'plated' },
      { x: 90, y: 40, shape: 'oval', width: 1, height: 2, rotation: 0, plating: 'non-plated' },
      { x: 400, y: 400, shape: 'round', width: 0.3, height: 0.3, rotation: 0, plating: 'unknown' },
    ],
  };
  const withCopper: Board = { ...plain, copper };
  const view: ViewTransform = { center: boundsCenter(plain.bounds), scale: 7, rotation: 0, mirrored: false };
  const state: BoardRenderState = {
    theme: 'dark', selectedComponentId: null, selectedPinId: null, selectedNet: null, showLabels: true, showConnections: true, measureMode: false, language: 'en',
    hoverComponentId: null, dragging: false, measurement: [], cursor: null, selectionPulse: 1,
  };
  const logOf = (board: Board, side: ViewSide = 'top', selectedNet: string | null = null, layerVisibility?: BoardRenderState['layerVisibility'], interacting?: boolean, highlightedLayer?: BoardRenderState['highlightedLayer']): string[] => {
    const base = new RecordingContext(), overlay = new RecordingContext();
    const renderer = new Canvas2DBoardRenderer(canvasOf(base), canvasOf(overlay));
    renderer.setScene(buildBoardScene(board)); renderer.setSize({ width: WIDTH, height: HEIGHT, dpr: 1 }); renderer.setLayers([]);
    renderer.render('base', [fullPane(view, side, WIDTH, HEIGHT)], { ...state, selectedNet, ...(layerVisibility ? { layerVisibility } : {}), ...(interacting !== undefined ? { interacting } : {}), ...(highlightedLayer !== undefined ? { highlightedLayer } : {}) });
    return base.take();
  };
  const isCopper = (line: string, colour: string) => line.includes(`fs=${colour} `) || line.includes(`ss=${colour} `);

  it('draws no copper for a board without copper, and the same operations for an empty copper record', () => {
    const absent = logOf(plain);
    expect(absent.some(line => isCopper(line, palette.copperTop) || isCopper(line, palette.copperBottom))).toBe(false);
    expect(logOf({ ...plain, copper: undefined })).toEqual(absent);
    expect(logOf({ ...plain, copper: { pads: [], lines: [], arcs: [], polygons: [], holes: [] } })).toEqual(absent);
  });

  it('draws the copper between the board fill and the parts, with the holes over the copper', () => {
    const log = logOf(withCopper);
    const fill = log.findIndex(line => line.startsWith('fill ') && line.includes(`fs=${palette.board} `));
    const copperAt = log.findIndex(line => isCopper(line, palette.copperTop));
    const hole = log.findIndex((line, index) => index > copperAt && line.startsWith('fill ') && line.includes(`fs=${palette.background} `));
    const part = log.findIndex(line => line.startsWith('fill ') && [palette.body, palette.chip, palette.connector].some(colour => line.includes(`fs=${colour} `)));
    expect([fill, copperAt, hole, part].every(index => index >= 0)).toBe(true);
    expect(fill).toBeLessThan(copperAt);
    expect(copperAt).toBeLessThan(hole);
    expect(hole).toBeLessThan(part);
  });

  it('paints the All view in physical stack order: bottom components, bottom silkscreen, copper, top silkscreen, top components', () => {
    const bottomBounds = { minX: 10, minY: 10, maxX: 20, maxY: 20 };
    const topBounds = { minX: 35, minY: 35, maxX: 45, maxY: 45 };
    const orderBoard: Board = {
      name: 'order', format: 'test', units: 'mm', nets: [], warnings: [],
      outline: [{ x: 0, y: 0 }, { x: 60, y: 0 }, { x: 60, y: 60 }, { x: 0, y: 60 }],
      bounds: { minX: 0, minY: 0, maxX: 60, maxY: 60 },
      components: [
        { id: 'cb', ref: 'BB', value: '', package: '', side: 'bottom', bounds: bottomBounds, position: { x: 15, y: 15 }, rotation: 0, pinIds: ['pb'], outline: boundsCorners(bottomBounds) },
        { id: 'ct', ref: 'TT', value: '', package: '', side: 'top', bounds: topBounds, position: { x: 40, y: 40 }, rotation: 0, pinIds: ['pt'], outline: boundsCorners(topBounds) },
      ],
      pins: [
        { id: 'pb', componentId: 'cb', number: '1', name: '1', net: 'N', side: 'bottom', x: 15, y: 15, radius: 1, shape: 'round' },
        { id: 'pt', componentId: 'ct', number: '1', name: '1', net: 'N', side: 'top', x: 40, y: 40, radius: 1, shape: 'round' },
      ],
      copper: {
        layers: [{ id: 'top', name: 'Top', side: 'top', order: 0 }, { id: 'bottom', name: 'Bottom', side: 'bottom', order: 1 }],
        pads: [], arcs: [], polygons: [], holes: [],
        lines: [
          { side: 'bottom', layer: 'bottom', x1: 15, y1: 10, x2: 15, y2: 11, width: 0.2 },
          { side: 'top', layer: 'top', x1: 40, y1: 36, x2: 40, y2: 37, width: 0.2 },
        ],
      },
      silk: {
        layers: [{ id: 'sst', name: 'sst', side: 'top', order: 0 }, { id: 'ssb', name: 'ssb', side: 'bottom', order: 1 }],
        lines: [
          { side: 'bottom', layer: 'ssb', x1: 12, y1: 12, x2: 12, y2: 13, width: 0.2 },
          { side: 'top', layer: 'sst', x1: 38, y1: 38, x2: 38, y2: 39, width: 0.2 },
        ],
        arcs: [], polygons: [],
      },
    };
    const log = logOf(orderBoard, 'all');
    const indexOf = (predicate: (line: string) => boolean, label: string): number => {
      const index = log.findIndex(predicate);
      expect(index, label).toBeGreaterThanOrEqual(0);
      return index;
    };
    const bottomBody = indexOf(line => line.startsWith('fill {') && line.includes('M10,10 L20,10') && line.includes(`fs=${palette.body} `), 'bottom body');
    const topBody = indexOf(line => line.startsWith('fill {') && line.includes('M35,35 L45,35') && line.includes(`fs=${palette.body} `), 'top body');
    const padFills = log.map((line, index) => line.startsWith('fill ') && line.includes(`fs=${palette.pad} `) ? index : -1).filter(index => index >= 0);
    expect(padFills).toHaveLength(2);
    const bottomSilk = indexOf(line => line.startsWith('stroke {') && line.includes('M12,12 L12,13') && line.includes(`ss=${palette.silkBottom} `), 'bottom silk');
    const topSilk = indexOf(line => line.startsWith('stroke {') && line.includes('M38,38 L38,39') && line.includes(`ss=${palette.silkTop} `), 'top silk');
    const copperBottom = indexOf(line => line.startsWith('stroke {') && line.includes('M15,10 L15,11') && line.includes(`ss=${palette.copperBottom} `), 'bottom copper');
    const copperTop = indexOf(line => line.startsWith('stroke {') && line.includes('M40,36 L40,37') && line.includes(`ss=${palette.copperTop} `), 'top copper');
    expect(bottomBody).toBeLessThan(padFills[0]!);
    expect(padFills[0]!).toBeLessThan(bottomSilk);
    expect(bottomSilk).toBeLessThan(copperBottom);
    expect(copperBottom).toBeLessThan(copperTop);
    expect(copperTop).toBeLessThan(topSilk);
    expect(topSilk).toBeLessThan(topBody);
    expect(topBody).toBeLessThan(padFills[1]!);
  });

  it('draws the copper of the viewed side only, and the holes on both sides', () => {
    const top = logOf(withCopper, 'top'), bottom = logOf(withCopper, 'bottom');
    expect(top.some(line => isCopper(line, palette.copperTop))).toBe(true);
    expect(top.some(line => isCopper(line, palette.copperBottom))).toBe(false);
    expect(bottom.some(line => isCopper(line, palette.copperBottom))).toBe(true);
    expect(bottom.some(line => isCopper(line, palette.copperTop))).toBe(false);
    for (const log of [top, bottom]) expect(log.some(line => line.startsWith('fill ') && line.includes(`fs=${palette.background} `))).toBe(true);
  });

  it('draws only the copper the view touches: no far record reaches the drawing operations', () => {
    const log = logOf(withCopper);
    const copperOps = log.filter(line => isCopper(line, palette.copperTop) || (line.startsWith('fill ') && line.includes(`fs=${palette.background} `)));
    const points = copperOps.flatMap(line => {
      const shape = /^(?:fill|stroke) \{([^}]*)\}/.exec(line)?.[1] ?? '';
      return shape.split(' ').map(op => /^[MLA]([-\d.e]+),([-\d.e]+)/.exec(op)).filter((match): match is RegExpExecArray => match !== null).map(match => [Number(match[1]), Number(match[2])]);
    });
    expect(points.some(([x, y]) => Math.abs(x - 20) < 1 && Math.abs(y - 30) < 1)).toBe(true);
    expect(points.every(([x, y]) => Math.abs(x) < 200 && Math.abs(y) < 200)).toBe(true);
  });

  it('fills copper polygons in the copper colour, with their holes cut out by winding', () => {
    const log = logOf(withCopper);
    const fills = log.filter(line => line.startsWith('fill ') && isCopper(line, palette.copperTop));
    expect(fills.some(line => line.includes('M10,40 L20,40 L20,50 L10,50 Z M13,47 L17,47 L17,43 L13,43 Z'))).toBe(true);
  });

  it('draws silkscreen and honours copper, silkscreen and component visibility toggles', () => {
    const silk = {
      lines: [{ side: 'top' as const, layer: 'sst', x1: 10, y1: 10, x2: 30, y2: 10, width: 0.2 }],
      arcs: [], polygons: [],
      layers: [{ id: 'sst', name: 'sst', side: 'top' as const, order: 0 }],
    };
    const layered: Board = {
      ...plain,
      copper: {
        ...copper,
        lines: copper.lines.map((line, index) => ({ ...line, layer: index === 0 ? 'signal_1' : line.side === 'bottom' ? 'signal_2' : 'signal_1' })),
        arcs: copper.arcs.map(arc => ({ ...arc, layer: 'signal_1' })),
      },
      silk,
    };
    const silkLog = logOf(layered);
    expect(silkLog.some(line => line.startsWith('stroke {') && line.includes(`ss=${palette.silkTop} `))).toBe(true);
    const noSilk = logOf(layered, 'top', null, { components: { top: true, bottom: true }, copper: {}, silkscreen: { sst: false } });
    expect(noSilk.some(line => line.startsWith('stroke {') && line.includes(`ss=${palette.silkTop} `))).toBe(false);
    const noCopper = logOf(layered, 'top', null, { components: { top: true, bottom: true }, copper: { signal_1: false }, silkscreen: {} });
    const copperStrokes = (log: string[]) => log.filter(line => line.startsWith('stroke ') && isCopper(line, palette.copperTop) && !line.includes(`ss=${palette.silkTop} `));
    expect(copperStrokes(noCopper)).toHaveLength(0);
    const noComponents = logOf(layered, 'top', null, { components: { top: false, bottom: false }, copper: {}, silkscreen: {} });
    expect(noComponents.some(line => line.startsWith('fill {') && line.includes(`fs=${palette.body} `))).toBe(false);
    expect(noComponents.some(line => line.startsWith('fill ') && line.includes(`fs=${palette.pad} `))).toBe(false);
    // Silkscreen remains visible when components are switched off.
    expect(noComponents.some(line => line.startsWith('stroke {') && line.includes(`ss=${palette.silkTop} `))).toBe(true);
  });

  it('draws the layer highlighted in the LAYERS panel on top of the other layers in All view only', () => {
    const layered: Board = {
      ...plain,
      copper: {
        pads: [], holes: [], arcs: [], polygons: [],
        layers: [
          { id: 'signal_1', name: 'signal_1', side: 'top', order: 0 },
          { id: 'gnd2', name: 'gnd2', side: 'inner', order: 1 },
          { id: 'signal_2', name: 'signal_2', side: 'bottom', order: 2 },
        ],
        lines: [
          { side: 'top', layer: 'signal_1', x1: 10, y1: 10, x2: 11, y2: 10, width: 0.2 },
          { side: 'both', layer: 'gnd2', x1: 12, y1: 10, x2: 13, y2: 10, width: 0.2 },
          { side: 'bottom', layer: 'signal_2', x1: 14, y1: 10, x2: 15, y2: 10, width: 0.2 },
        ],
      },
      silk: {
        lines: [
          { side: 'top', layer: 'sst', x1: 10, y1: 12, x2: 11, y2: 12, width: 0.2 },
          { side: 'bottom', layer: 'ssb', x1: 10, y1: 14, x2: 11, y2: 14, width: 0.2 },
        ],
        arcs: [], polygons: [],
        layers: [
          { id: 'sst', name: 'sst', side: 'top', order: 0 },
          { id: 'ssb', name: 'ssb', side: 'bottom', order: 1 },
        ],
      },
    };
    const indexOfPath = (log: string[], path: string): number => log.findIndex(line => line.startsWith('stroke ') && line.includes(path));
    const findLast = (log: string[], path: string): number => { let found = -1; log.forEach((line, index) => { if (line.includes(path)) found = index; }); return found; };
    const normal = logOf(layered, 'all');
    expect(indexOfPath(normal, 'M14,10 L15,10')).toBeLessThan(indexOfPath(normal, 'M10,10 L11,10'));
    const highlighted = logOf(layered, 'all', null, undefined, undefined, { kind: 'copper', id: 'signal_2' });
    expect(indexOfPath(highlighted, 'M14,10 L15,10')).toBeGreaterThan(indexOfPath(highlighted, 'M10,10 L11,10'));
    expect(indexOfPath(highlighted, 'M14,10 L15,10')).toBeGreaterThan(indexOfPath(highlighted, 'M12,10 L13,10'));
    // A highlighted silkscreen layer is repainted after the other silkscreen layers and the parts.
    const top = logOf(layered, 'all', null, undefined, undefined, { kind: 'silkscreen', id: 'sst' });
    const bottomSilk = logOf(layered, 'all', null, undefined, undefined, { kind: 'silkscreen', id: 'ssb' });
    expect(findLast(top, 'M10,12 L11,12')).toBeGreaterThan(findLast(top, 'M10,14 L11,14'));
    expect(findLast(bottomSilk, 'M10,14 L11,14')).toBeGreaterThan(findLast(bottomSilk, 'M10,12 L11,12'));
    // Top/Bottom view ignores the highlight (only the viewed side is drawn there anyway).
    const onlyTop = logOf(layered, 'top', null, undefined, undefined, { kind: 'copper', id: 'signal_2' });
    expect(onlyTop.some(line => line.includes('M14,10 L15,10'))).toBe(false);
  });

  it('shows only the outer copper, silkscreen and components of the side in Top/Bottom, and all of them in All', () => {
    const layered: Board = {
      ...plain,
      copper: {
        pads: [], holes: [], arcs: [], polygons: [],
        layers: [
          { id: 'signal_1', name: 'signal_1', side: 'top', order: 0 },
          { id: 'gnd2', name: 'gnd2', side: 'inner', order: 1 },
          { id: 'signal_2', name: 'signal_2', side: 'bottom', order: 2 },
        ],
        lines: [
          { side: 'top', layer: 'signal_1', x1: 10, y1: 10, x2: 11, y2: 10, width: 0.2 },
          { side: 'both', layer: 'gnd2', x1: 12, y1: 10, x2: 13, y2: 10, width: 0.2 },
          { side: 'bottom', layer: 'signal_2', x1: 14, y1: 10, x2: 15, y2: 10, width: 0.2 },
        ],
      },
      silk: {
        lines: [
          { side: 'top', layer: 'sst', x1: 10, y1: 12, x2: 11, y2: 12, width: 0.2 },
          { side: 'bottom', layer: 'ssb', x1: 10, y1: 14, x2: 11, y2: 14, width: 0.2 },
        ],
        arcs: [], polygons: [],
        layers: [
          { id: 'sst', name: 'sst', side: 'top', order: 0 },
          { id: 'ssb', name: 'ssb', side: 'bottom', order: 1 },
        ],
      },
    };
    const top = logOf(layered, 'top').join('\n');
    expect(top).toContain('M10,10 L11,10');
    expect(top).not.toContain('M12,10 L13,10');
    expect(top).not.toContain('M14,10 L15,10');
    expect(top).toContain(`ss=${palette.copperTop} `);
    expect(top).not.toContain(`ss=${palette.copperBottom} `);
    expect(top).not.toContain(`ss=${palette.copperInner1} `);
    expect(top).toContain(`ss=${palette.silkTop} `);
    expect(top).not.toContain(`ss=${palette.silkBottom} `);
    expect(top).toContain('fillText U2 ');
    expect(top).not.toContain('fillText U3 ');

    const bottom = logOf(layered, 'bottom').join('\n');
    expect(bottom).not.toContain('M10,10 L11,10');
    expect(bottom).not.toContain('M12,10 L13,10');
    expect(bottom).toContain('M14,10 L15,10');
    expect(bottom).toContain(`ss=${palette.copperBottom} `);
    expect(bottom).not.toContain(`ss=${palette.copperTop} `);
    expect(bottom).not.toContain(`ss=${palette.copperInner1} `);
    expect(bottom).toContain(`ss=${palette.silkBottom} `);
    expect(bottom).not.toContain(`ss=${palette.silkTop} `);
    expect(bottom).not.toContain('fillText U2 ');
    expect(bottom).toContain('fillText U3 ');

    const all = logOf(layered, 'all').join('\n');
    expect(all).toContain('M10,10 L11,10');
    expect(all).toContain('M12,10 L13,10');
    expect(all).toContain('M14,10 L15,10');
    // Every copper layer has its own colour, and layers are painted bottom to top so upper layers cover lower ones.
    const allLines = all.split('\n');
    const strokeAt = (colour: string) => allLines.findIndex(line => line.startsWith('stroke {') && line.includes(`ss=${colour} `));
    const bottomAt = strokeAt(palette.copperBottom), innerAt = strokeAt(palette.copperInner1), topAt = strokeAt(palette.copperTop);
    expect(bottomAt).toBeGreaterThanOrEqual(0);
    expect(innerAt).toBeGreaterThan(bottomAt);
    expect(topAt).toBeGreaterThan(innerAt);
    expect(all).toContain(`ss=${palette.silkTop} `);
    expect(all).toContain(`ss=${palette.silkBottom} `);
    expect(all).toContain('fillText U2 ');
    expect(all).toContain('fillText U3 ');

    // Components (Top) and (Bottom) hide their own side in All view.
    const noTopParts = logOf(layered, 'all', null, { components: { top: false, bottom: true }, copper: {}, silkscreen: {} }).join('\n');
    expect(noTopParts).not.toContain('fillText U2 ');
    expect(noTopParts).toContain('fillText U3 ');
  });

  it('skips labels during a pan or zoom gesture on a large board, and keeps them on a small board', () => {
    const extra = Array.from({ length: 2500 }, (_, index) => ({
      id: `extra-${index}`, componentId: plain.components[0].id, number: String(index), name: String(index), net: '', side: 'top' as const,
      x: 20 + (index % 50) * 0.01, y: 20, radius: 0.1, shape: 'round' as const,
    }));
    const large: Board = { ...plain, pins: [...plain.pins, ...extra] };
    const movingLarge = logOf(large, 'top', null, undefined, true).join('\n');
    expect(movingLarge).not.toContain('fillText U2 ');
    const settledLarge = logOf(large, 'top', null, undefined, false).join('\n');
    expect(settledLarge).toContain('fillText U2 ');
    expect(logOf(plain, 'top', null, undefined, true).join('\n')).toContain('fillText U2 ');
  });

  it('draws component body fills translucent on a board with copper so the copper shows through, keeping outlines opaque', () => {
    const log = logOf(withCopper);
    const bodyFill = log.find(line => line.startsWith('fill {') && line.includes(`fs=${palette.body} `));
    expect(bodyFill).toBeDefined();
    expect(bodyFill).toContain(' a=0.38 ');
    const bodyStroke = log.find(line => line.startsWith('stroke {') && line.includes(`ss=${palette.bodyLine} `));
    expect(bodyStroke).toBeDefined();
    expect(bodyStroke).toContain(' a=1 ');
    // The same board without copper keeps opaque parts exactly as before.
    const absent = logOf(plain);
    const opaque = absent.find(line => line.startsWith('fill {') && line.includes(`fs=${palette.body} `));
    expect(opaque).toContain(' a=1 ');
  });

  it('strokes tracks and arcs round-ended in the copper colour at their file width, and draws a clockwise arc with the anticlockwise flag', () => {
    const strokes = logOf(withCopper).filter(line => line.startsWith('stroke ') && isCopper(line, palette.copperTop));
    expect(strokes.length).toBeGreaterThan(0);
    expect(strokes.every(line => line.includes(' lc=round '))).toBe(true);
    expect(strokes.some(line => line.includes(' lw=0.25 '))).toBe(true);
    // The arc runs from (60, 10) to (65, 15) around (60, 15): clockwise from the bottom to the right, so the flag is set.
    expect(strokes.some(line => line.includes(`A60,15,5,${String(Math.atan2(-5, 0))},${String(Math.atan2(0, 5))},true`))).toBe(true);
  });

  it('dims the copper while a net is selected, like the pads', () => {
    const copperOps = logOf(withCopper, 'top', 'GND').filter(line => isCopper(line, palette.copperTop));
    expect(copperOps.length).toBeGreaterThan(0);
    expect(copperOps.every(line => line.includes(' a=0.44 '))).toBe(true);
  });

  it('highlights the selected net’s tracks, arcs, pads and pours over the dimmed copper', () => {
    const netCopper: BoardCopper = {
      ...copper,
      pads: copper.pads.map((pad, index) => index === 0 ? { ...pad, net: 'GND' } : pad),
      lines: [
        { ...copper.lines[0], net: 'GND' },
        { ...copper.lines[1], net: 'VCC' },
        { ...copper.lines[2], net: 'GND' },
        { side: 'top', x1: 12, y1: 30, x2: 22, y2: 30, width: 0.25, net: 'VCC' },
      ],
      arcs: [{ ...copper.arcs[0], net: 'GND' }],
      polygons: copper.polygons.map((polygon, index) => index === 0 ? { ...polygon, net: 'GND' } : { ...polygon, net: 'VCC' }),
    };
    const log = logOf({ ...plain, copper: netCopper }, 'top', 'GND');
    const dimmed = log.filter(line => isCopper(line, palette.copperTop));
    expect(dimmed.length).toBeGreaterThan(0);
    expect(dimmed.every(line => line.includes(' a=0.44 '))).toBe(true);
    expect(dimmed.some(line => line.startsWith('stroke ') && line.includes('M12,30 L22,30'))).toBe(true);
    const cyanLines = log.filter(line => isCopper(line, palette.cyan));
    const highlighted = cyanLines.filter(line => ['M10,10 L60,10', 'A60,15,5', 'A20,30,0.3', 'M10,40 L20,40'].some(part => line.includes(part)));
    expect(highlighted).toHaveLength(3); // one batched track+arc stroke, the net pad and the net pour
    expect(highlighted.every(line => line.includes(' a=1 '))).toBe(true);
    expect(highlighted.some(line => line.startsWith('stroke ') && line.includes('M10,10 L60,10') && line.includes('A60,15,5'))).toBe(true);
    expect(highlighted.some(line => line.startsWith('fill ') && line.includes('A20,30,0.3'))).toBe(true);
    expect(highlighted.some(line => line.startsWith('fill ') && line.includes('M10,40 L20,40'))).toBe(true);
    const joined = cyanLines.join('\n');
    expect(joined).not.toContain('M12,30 L22,30'); // another net's top track
    expect(joined).not.toContain('M300,300 L310,300'); // a far GND track outside the view is not drawn at all
    expect(log.findIndex(line => isCopper(line, palette.copperTop))).toBeLessThan(log.findIndex(line => isCopper(line, palette.cyan)));
  });

  it('adds no layer: the layer list of a board with copper is the one of a board without', () => {
    const renderer = new Canvas2DBoardRenderer(canvasOf(new RecordingContext()), canvasOf(new RecordingContext()));
    renderer.setScene(buildBoardScene(withCopper)); renderer.setSize({ width: WIDTH, height: HEIGHT, dpr: 1 }); renderer.setLayers([]);
    expect(renderer.layerIds('base')).toEqual(['background', 'outline', 'connections', 'bodies', 'pads', 'labels']);
  });

  it('keeps the copper paths while a pan stays inside the built region, and rebuilds them after invalidate()', () => {
    const renderer = new Canvas2DBoardRenderer(canvasOf(new RecordingContext()), canvasOf(new RecordingContext()));
    renderer.setScene(buildBoardScene(withCopper)); renderer.setSize({ width: WIDTH, height: HEIGHT, dpr: 1 }); renderer.setLayers([]);
    let created = 0;
    class CountingPath extends RecordingPath { constructor() { super(); created++; } }
    vi.stubGlobal('Path2D', CountingPath);
    try {
      renderer.render('base', [fullPane(view, 'top', WIDTH, HEIGHT)], state);
      const first = created;
      renderer.render('base', [fullPane(panBy(view, { x: 30, y: 10 }), 'top', WIDTH, HEIGHT)], state);
      expect(created).toBe(first);
      renderer.invalidate();
      renderer.render('base', [fullPane(view, 'top', WIDTH, HEIGHT)], state);
      expect(created).toBe(first * 2);
    } finally { vi.stubGlobal('Path2D', RecordingPath); }
  });
});
