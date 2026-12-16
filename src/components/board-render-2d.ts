import { distance, expandBounds, orientPoint } from '../lib/geometry';
import type { Bounds2, Point2, ViewTransform } from '../lib/geometry';
import { createFormatters } from '../lib/i18n';
import { clipSegmentToBounds } from '../lib/render-geometry';
import type { BoardCopper, BoardLayerVisibility, BoardPin, BoardSide, CopperLayerInfo, SilkLayerInfo, ViewSide } from '../lib/types';
import { anyContextLost } from './board-canvas-recovery';
import { buildCopperLayers, copperIsEmpty } from './board-copper';
import type { CopperLayers } from './board-copper';
import { strokeMeasurementLine } from './board-measure-line';
import { boundsCover, PAD_REGION_SLACK, PAD_VIEW_MARGIN_PX, PadBatchCache, planPadLayers, samePadPlan } from './board-pad-layers';
import type { PadLayers } from './board-pad-layers';
import { BOARD_PALETTES, copperLayerColor } from './board-palette';
import { componentVisible } from './board-hit-test';
import type { BoardPalette } from './board-palette';
import { LAYER_ORDER } from './board-renderer';
import type { BoardLayer, BoardRenderer, BoardRenderState, CanvasSize, RenderStats, RenderSurface, RendererStatus } from './board-renderer';
import { onSide, sideSelection } from './board-scene';
import type { BoardScene, ScenePart, SceneSide, SelectionInput, SideSelection } from './board-scene';
import { boardMatrix, coversCanvas, paneToScreen, paneViewport, screenMatrix } from './board-view';
import type { BoardPane } from './board-view';

/**
 * Canvas2D backend of the board renderer. Each surface is a stack of layers drawn per pane; the built-in layers below draw exactly
 * what the single draw function of the board canvas drew (same calls in the same order), feature layers plug in between them.
 * The one addition: a board with copper (Board.copper, from ODB++) gets its copper drawn in the outline layer; without copper nothing changes.
 */

/** What a layer of the Canvas2D backend draws with: one pane of one surface in one frame. */
export interface Frame2D {
  readonly ctx: CanvasRenderingContext2D;
  readonly surface: RenderSurface;
  readonly pane: BoardPane;
  readonly view: ViewTransform;
  /** Pane size in CSS pixels. */
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly scene: BoardScene;
  /** The scene side the pane shows. */
  readonly side: SceneSide;
  readonly state: BoardRenderState;
  readonly palette: BoardPalette;
  /** The selected net on this side (pads, parts, source pad of the connection lines). */
  readonly selection: SideSelection;
  /** Parts of the pane's side within its viewport plus 30 px, in the scene's query order (computed on first use). */
  readonly visibleParts: readonly ScenePart[];
  /** Sets the context transform to board millimetres of this pane. */
  toBoardSpace(): void;
  /** Sets the context transform to CSS pixels of this pane (origin at its top left corner). */
  toScreenSpace(): void;
  /** A canonical point in pane CSS pixels. */
  boardToScreen(point: Point2): Point2;
  /** The canonical bounds the pane shows, grown by `marginPx` screen pixels. */
  viewport(marginPx?: number): Bounds2;
  /** The outline path of a part in board space (built on first use, kept with the scene). */
  partPath(part: ScenePart): Path2D;
  /** The board outline path in board space. */
  outlinePath(): Path2D;
}
export type Layer2D = BoardLayer<Frame2D>;

/** Nets with more connection lines than this get thin solid lines: thousands of dashes cost much more to rasterize. */
export const DENSE_NET_THRESHOLD = 192;
/** Label limit per frame, the pixel size from which a part gets its label, and the label occupancy cell (CSS px). */
export const LABEL_LIMIT = 650;
export const LABEL_MIN_PX = 23;
const LABEL_CELL_WIDTH = 44, LABEL_CELL_HEIGHT = 17;
/** Parts that project smaller than this (CSS px) are drawn as a fixed-size marker instead of their outline. */
export const TINY_PART_PX = 3;
/** Fill opacity of component bodies on a board with copper: the copper underneath stays visible through the part. */
export const COPPER_PART_FILL_ALPHA = 0.38;

// ---------------------------------------------------------------------------------------------
// Renderer caches (per scene; pads per pane, plans and connection paths per side)
// ---------------------------------------------------------------------------------------------

interface ConnectionCache {
  pins: readonly BoardPin[]; source: BoardPin; path: Path2D;
  bounds: Bounds2;
  clipped?: { bounds: Bounds2; path: Path2D };
}
/** The pad paths of one pane for one zoom, selection and region (rebuilt when any of them or the region changes). */
interface PadPathCache {
  side: ViewSide; scale: number; net: string | null; component: string | null; components: BoardLayerVisibility['components'] | undefined; region: Bounds2; paths: PadLayers<Path2D>;
}
/** Copper paths of one pane: the side and the board copper they were built from, and the region they cover (rebuilt when the view leaves it). */
interface CopperPathCache {
  side: ViewSide; copper: BoardCopper; visibility: Readonly<Record<string, boolean>> | undefined; layer: string | undefined; net: string | undefined; region: Bounds2; layers: CopperLayers<Path2D>;
}
interface SilkPathCache {
  side: ViewSide; silk: NonNullable<BoardScene['board']['silk']>; visibility: Readonly<Record<string, boolean>> | undefined; region: Bounds2; layers: CopperLayers<Path2D>;
}
interface SceneCaches {
  readonly scene: BoardScene;
  readonly partPaths: Array<Path2D | undefined>;
  outline: Path2D | null;
  readonly pads: Map<string, PadPathCache>;
  readonly copper: Map<string, CopperPathCache>;
  readonly silkscreen: Map<string, SilkPathCache>;
  /** The batched pads of each side for the current selection; replaced when the selection changes. */
  readonly padBatches: Map<string, PadBatchCache<Path2D>>;
  readonly padLists: Map<string, readonly BoardPin[]>;
  readonly connections: Partial<Record<ViewSide, ConnectionCache>>;
  readonly selections: Partial<Record<ViewSide, { input: SelectionInput; value: SideSelection }>>;
  readonly labelWidths: Map<string, number>;
}
const newCaches = (scene: BoardScene): SceneCaches => ({ scene, partPaths: [], outline: null, pads: new Map(), copper: new Map(), silkscreen: new Map(), padBatches: new Map(), padLists: new Map(), connections: {}, selections: {}, labelWidths: new Map() });

export function buildConnections(pins: readonly BoardPin[], source: BoardPin): ConnectionCache {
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

function visibleConnections(cache: ConnectionCache, bounds: Bounds2): Path2D {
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

function polygonPath(points: readonly Point2[]): Path2D {
  const path = new Path2D();
  path.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
  path.closePath();
  return path;
}

/** The drawn outline of a part: its polygon, or its bounds (at least 0.08 mm per side) when it has fewer than three points. */
function partOutlinePath(part: ScenePart): Path2D {
  const outline = part.component.outline;
  if (outline.length >= 3) return polygonPath(outline);
  const path = new Path2D();
  const b = part.component.bounds;
  path.rect(b.minX, b.minY, Math.max(0.08, b.maxX - b.minX), Math.max(0.08, b.maxY - b.minY));
  return path;
}

// ---------------------------------------------------------------------------------------------
// Built-in layers: base surface
// ---------------------------------------------------------------------------------------------

function drawBackground(f: Frame2D): void {
  const { ctx, view, width, height, palette } = f;
  f.toScreenSpace();
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);
  // The grid follows the board during panning; spacing changes by powers of ten.
  const gridUnit = Math.pow(10, Math.floor(Math.log10(28 / view.scale)));
  let spacing = gridUnit * view.scale;
  if (spacing < 14) spacing *= 5;
  const origin = f.boardToScreen({ x: 0, y: 0 });
  const startX = ((origin.x % spacing) + spacing) % spacing;
  const startY = ((origin.y % spacing) + spacing) % spacing;
  ctx.fillStyle = palette.grid;
  if (f.scene.board.pins.length > 2000) {
    // A large board redraws every frame while panning: build the dot grid as one path and fill it in one call.
    ctx.beginPath();
    for (let x = startX; x < width; x += spacing) for (let y = startY; y < height; y += spacing) ctx.rect(x, y, 1.2, 1.2);
    ctx.fill();
    return;
  }
  for (let x = startX; x < width; x += spacing) for (let y = startY; y < height; y += spacing) {
    ctx.fillRect(x, y, 1.2, 1.2);
  }
}

/** Large boards keep a wider cached region around the view, so zooming and panning rebuild fewer paths. */
const regionSlack = (f: Frame2D): number => f.scene.board.pins.length > 5000 ? 0.6 : PAD_REGION_SLACK;

function drawOutline(f: Frame2D): void {
  const { ctx, view, palette } = f;
  f.toBoardSpace();
  ctx.fillStyle = palette.board;
  ctx.strokeStyle = palette.boardLine;
  ctx.lineWidth = 1.2 / view.scale;
  const path = f.outlinePath();
  ctx.fill(path);
  ctx.stroke(path);
}

/** Top/Bottom views show only that side's silkscreen; All shows every enabled silkscreen layer. */
function effectiveSilkVisibility(layers: readonly { id: string; side: 'top' | 'bottom' }[] | undefined, side: ViewSide, user: Readonly<Record<string, boolean>> | undefined): Readonly<Record<string, boolean>> | undefined {
  if (!layers?.length) return user;
  if (side === 'all') return user;
  const map: Record<string, boolean> = {};
  for (const layer of layers) map[layer.id] = layer.side === side && user?.[layer.id] !== false;
  return map;
}

/**
 * The copper of the viewed side (polygons, pads, tracks and arcs) and the drilled holes of the board, on both sides. Each copper layer
 * has its own colour. It is drawn in the outline layer, after the board fill and before the connection lines and the parts: the parts
 * cover the copper as they cover the board, and the holes show the board colour through. A board without copper draws nothing here and
 * leaves the context alone, so its view is unchanged.
 */
function drawCopperLayer(f: Frame2D, caches: SceneCaches, layer: CopperLayerInfo, colour: string, onlyNet?: string): void {
  const { ctx, view, state, pane, width, height } = f;
  const copper = f.scene.board.copper!;
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
  const visibility = state.layerVisibility?.copper;
  const key = `${pane.id}:${layer.id}${onlyNet === undefined ? '' : `:net:${onlyNet}`}`;
  let cache = caches.copper.get(key);
  if (!cache || cache.side !== pane.side || cache.copper !== copper || cache.visibility !== visibility || cache.layer !== layer.id || cache.net !== onlyNet || !boundsCover(cache.region, needed)) {
    cache = { side: pane.side, copper, visibility, layer: layer.id, net: onlyNet, region, layers: buildCopperLayers(copper, pane.side, region, () => new Path2D(), visibility, layer.id, onlyNet) };
    caches.copper.set(key, cache);
  }
  ctx.fillStyle = colour;
  for (const path of cache.layers.polygons) ctx.fill(path);
  for (const path of cache.layers.pads) ctx.fill(path);
  ctx.strokeStyle = colour;
  for (const stroke of cache.layers.strokes) {
    ctx.lineWidth = Math.max(stroke.width, (onlyNet === undefined ? 1 : 1.3) / view.scale);
    ctx.stroke(stroke.path);
  }
}

function drawHoles(f: Frame2D, caches: SceneCaches): void {
  const copper = f.scene.board.copper;
  if (!copper) return;
  const { ctx, view, palette, pane, width, height } = f;
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
  let holeCache = caches.copper.get(`${pane.id}:holes`);
  if (!holeCache || holeCache.side !== pane.side || holeCache.copper !== copper || !boundsCover(holeCache.region, needed)) {
    const holesOnly = { pads: [], lines: [], arcs: [], polygons: [], holes: copper.holes };
    holeCache = { side: pane.side, copper, visibility: undefined, layer: '__holes__', net: undefined, region, layers: buildCopperLayers(holesOnly, pane.side, region, () => new Path2D()) };
    caches.copper.set(`${pane.id}:holes`, holeCache);
  }
  ctx.save();
  f.toBoardSpace();
  ctx.globalAlpha = 1;
  ctx.fillStyle = palette.background;
  for (const path of holeCache.layers.holes) ctx.fill(path);
  ctx.restore();
}

function drawCopper(f: Frame2D, caches: SceneCaches): void {
  const copper = f.scene.board.copper;
  if (!copper || copperIsEmpty(copper)) return;
  const { ctx, view, state, palette, pane, width, height } = f;
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
  const visibility = state.layerVisibility?.copper;
  for (const key of caches.copper.keys()) {
    const tagged = key.indexOf(':net:');
    if (tagged >= 0 && key.slice(tagged + 5) !== state.selectedNet) caches.copper.delete(key);
  }
  const layers = copper.layers;
  const highlightedCopper = pane.side === 'all' && state.highlightedLayer?.kind === 'copper' ? state.highlightedLayer.id : undefined;
  const visible = layers?.length
    ? layers.filter(layer => (pane.side === 'all' || layer.side === pane.side) && visibility?.[layer.id] !== false).sort((a, b) => b.order - a.order)
    : [];
  const pinned = highlightedCopper !== undefined && visible.some(layer => layer.id === highlightedCopper) ? highlightedCopper : undefined;
  ctx.save();
  f.toBoardSpace();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = state.selectedNet ? 0.44 : 1;
  if (layers?.length) {
    for (const layer of visible) if (layer.id !== pinned) drawCopperLayer(f, caches, layer, copperLayerColor(state.theme, layer, layers));
  } else {
    const drawFallback = (colour: string, onlyNet?: string): void => {
      const key = `${pane.id}:copper${onlyNet === undefined ? '' : `:net:${onlyNet}`}`;
      let cache = caches.copper.get(key);
      if (!cache || cache.side !== pane.side || cache.copper !== copper || cache.visibility !== visibility || cache.layer !== undefined || cache.net !== onlyNet || !boundsCover(cache.region, needed)) {
        cache = { side: pane.side, copper, visibility, layer: undefined, net: onlyNet, region, layers: buildCopperLayers(copper, pane.side, region, () => new Path2D(), visibility, undefined, onlyNet) };
        caches.copper.set(key, cache);
      }
      ctx.fillStyle = colour;
      for (const path of cache.layers.polygons) ctx.fill(path);
      for (const path of cache.layers.pads) ctx.fill(path);
      ctx.strokeStyle = colour;
      for (const stroke of cache.layers.strokes) {
        ctx.lineWidth = Math.max(stroke.width, (onlyNet === undefined ? 1 : 1.3) / view.scale);
        ctx.stroke(stroke.path);
      }
    };
    drawFallback(pane.side === 'bottom' ? palette.copperBottom : palette.copperTop);
    if (state.selectedNet) {
      ctx.globalAlpha = 1;
      drawFallback(palette.cyan, state.selectedNet);
    }
  }
  if (state.selectedNet && layers?.length) {
    ctx.globalAlpha = 1;
    for (const layer of visible) if (layer.id !== pinned) drawCopperLayer(f, caches, layer, palette.cyan, state.selectedNet);
  }
  ctx.restore();
  drawHoles(f, caches);
}

/** Silkscreen of one physical side: strokes and filled shapes in the side's silk colour. */
function drawSilkSide(f: Frame2D, caches: SceneCaches, renderSide: 'top' | 'bottom'): void {
  const silk = f.scene.board.silk;
  if (!silk || (silk.lines.length === 0 && silk.arcs.length === 0 && silk.polygons.length === 0)) return;
  const { ctx, view, state, palette, pane, width, height } = f;
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  const visibility = state.layerVisibility?.silkscreen;
  const cacheKey = `${pane.id}:${renderSide}`;
  let cache = caches.silkscreen.get(cacheKey);
  if (!cache || cache.side !== renderSide || cache.silk !== silk || cache.visibility !== visibility || !boundsCover(cache.region, needed)) {
    const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
    const copper = { pads: [], lines: silk.lines, arcs: silk.arcs, polygons: silk.polygons, holes: [] };
    const effective = effectiveSilkVisibility(silk.layers, renderSide, visibility);
    cache = { side: renderSide, silk, visibility, region, layers: buildCopperLayers(copper, renderSide, region, () => new Path2D(), effective) };
    caches.silkscreen.set(cacheKey, cache);
  }
  ctx.save();
  f.toBoardSpace();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const colour = renderSide === 'bottom' ? palette.silkBottom : palette.silkTop;
  ctx.fillStyle = colour;
  ctx.strokeStyle = colour;
  for (const path of cache.layers.polygons) ctx.fill(path);
  for (const stroke of cache.layers.strokes) {
    ctx.lineWidth = Math.max(stroke.width, 0.7 / view.scale);
    ctx.stroke(stroke.path);
  }
  ctx.restore();
}

/** Silkscreen of the viewed side (Top/Bottom views; All view draws its two sides around the copper stack). */
function drawSilk(f: Frame2D, caches: SceneCaches): void {
  if (f.pane.side === 'all') {
    drawSilkSide(f, caches, 'bottom');
    drawSilkSide(f, caches, 'top');
  } else drawSilkSide(f, caches, f.pane.side);
}

/** Every straight link is an exact logical relation, never a copper trace. Dense nets use thin solid lines. */
function drawConnections(f: Frame2D, caches: SceneCaches): void {
  const { ctx, view, state, palette, selection } = f;
  const netPins = selection.pins;
  if (!state.showConnections || netPins.length <= 1 || !selection.source) return;
  f.toBoardSpace();
  let cache = caches.connections[f.pane.side];
  if (!cache || cache.pins !== netPins || cache.source !== selection.source) {
    cache = buildConnections(netPins, selection.source);
    caches.connections[f.pane.side] = cache;
  }
  const dense = netPins.length - 1 > DENSE_NET_THRESHOLD;
  ctx.strokeStyle = palette.cyan;
  ctx.globalAlpha = dense ? 0.13 : 0.22;
  ctx.lineWidth = (dense ? 0.65 : 0.9) / view.scale;
  ctx.setLineDash(dense ? [] : [4 / view.scale, 5 / view.scale]);
  ctx.stroke(visibleConnections(cache, f.viewport(1)));
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

function onLayerSide(side: string, target: 'top' | 'bottom'): boolean {
  return side === target || side === 'both';
}

/** In All view, the component layer named in the LAYERS panel is drawn after the other component side. */
function highlightedComponentSide(f: Frame2D): 'top' | 'bottom' | null {
  const { state, pane } = f;
  if (pane.side !== 'all' || state.highlightedLayer?.kind !== 'components') return null;
  const side = state.highlightedLayer.id;
  if (side !== 'top' && side !== 'bottom') return null;
  return componentVisible(side, state.layerVisibility, pane.side) ? side : null;
}

function drawBodyParts(f: Frame2D, parts: readonly ScenePart[]): void {
  const { ctx, view, state, palette, dpr } = f;
  const netComponents = f.selection.components;
  const copper = f.scene.board.copper;
  const seeCopper = !!copper && !copperIsEmpty(copper);
  f.toBoardSpace();
  // The values the context holds now: a style setter is skipped when it would set the same value (most parts share a style with the one before).
  let alphaSet = NaN, fillSet = '', strokeSet = '', widthSet = NaN;
  for (const part of parts) {
    const component = part.component;
    if (!componentVisible(component.side, state.layerVisibility, f.pane.side)) continue;
    const selected = component.id === state.selectedComponentId;
    const linked = netComponents.has(component.id);
    const b = component.bounds;
    const projectedWidth = part.width * view.scale;
    const projectedHeight = part.height * view.scale;
    const projectedSize = Math.max(projectedWidth, projectedHeight);
    const kind = part.group;
    const fill = kind === 'chip' ? palette.chip : kind === 'connector' ? palette.connector : palette.body;
    const line = kind === 'chip' ? palette.chipLine : kind === 'connector' ? palette.connectorLine : palette.bodyLine;
    const alpha = state.selectedNet && !linked && !selected ? 0.48 : 1;
    const fillAlpha = seeCopper ? alpha * COPPER_PART_FILL_ALPHA : alpha;
    if (alpha !== alphaSet) ctx.globalAlpha = alphaSet = alpha;
    const fillStyle = selected ? palette.amberFill : linked ? palette.netFill : fill;
    if (fillStyle !== fillSet) ctx.fillStyle = fillSet = fillStyle;
    const strokeStyle = selected ? palette.amber : linked ? palette.cyan : line;
    if (strokeStyle !== strokeSet) ctx.strokeStyle = strokeSet = strokeStyle;
    const lineWidth = (selected ? 2 : linked ? 1.4 : 0.95) / view.scale;
    if (lineWidth !== widthSet) ctx.lineWidth = widthSet = lineWidth;
    if (projectedSize < TINY_PART_PX) {
      // Display-only footprint markers keep tiny parts visible without changing geometry.
      const center = part.center;
      const markerWidth = Math.max(part.width, 2.6 / view.scale);
      const markerHeight = Math.max(part.height, 2.6 / view.scale);
      if (fillAlpha !== alphaSet) ctx.globalAlpha = alphaSet = fillAlpha;
      ctx.fillRect(center.x - markerWidth / 2, center.y - markerHeight / 2, markerWidth, markerHeight);
    } else {
      const outline = f.partPath(part);
      if (fillAlpha !== alphaSet) ctx.globalAlpha = alphaSet = fillAlpha;
      ctx.fill(outline);
      if (alpha !== alphaSet) ctx.globalAlpha = alphaSet = alpha;
      ctx.stroke(outline);
    }
    if (selected) {
      ctx.save();
      ctx.shadowColor = palette.amberGlow;
      ctx.shadowBlur = 14 * dpr;
      ctx.stroke(f.partPath(part));
      ctx.restore();
    }
    // A quiet inset gives larger IC bodies depth; these are styling details, not pins.
    if (kind === 'chip' && Math.min(projectedWidth, projectedHeight) > 24) {
      const inset = Math.max(2.5 / view.scale, Math.min(part.width, part.height) * 0.13);
      ctx.save(); ctx.clip(f.partPath(part));
      ctx.strokeStyle = selected ? palette.amber : linked ? palette.cyan : palette.chipInset;
      ctx.lineWidth = 0.7 / view.scale;
      ctx.strokeRect(b.minX + inset, b.minY + inset, part.width - inset * 2, part.height - inset * 2);
      ctx.restore();
    }
  }
  ctx.globalAlpha = 1;
}

function componentParts(f: Frame2D, group?: 'bottom' | 'top'): readonly ScenePart[] {
  const sideOrder = (side: string): number => side === 'bottom' ? 0 : side === 'top' ? 2 : 1;
  let parts: readonly ScenePart[] = f.visibleParts;
  if (f.pane.side === 'all') {
    const selected = group === 'bottom'
      ? f.visibleParts.filter(part => part.component.side === 'bottom')
      : group === 'top'
        ? f.visibleParts.filter(part => part.component.side !== 'bottom')
        : f.visibleParts;
    parts = [...selected].sort((a, b) => sideOrder(a.component.side) - sideOrder(b.component.side));
  }
  const highlighted = highlightedComponentSide(f);
  return highlighted ? parts.filter(part => !onLayerSide(part.component.side, highlighted)) : parts;
}

function drawBodies(f: Frame2D): void {
  drawBodyParts(f, componentParts(f));
}

function drawBodiesSide(f: Frame2D, group: 'bottom' | 'top'): void {
  drawBodyParts(f, componentParts(f, group));
}

function drawPadsFor(f: Frame2D, caches: SceneCaches, pins: readonly BoardPin[], cacheKey: string, batchKey: string): void {
  const { ctx, view, state, palette, pane, width, height } = f;
  f.toBoardSpace();
  const components = state.layerVisibility?.components;
  let pinCache = caches.pads.get(cacheKey);
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  if (!pinCache || pinCache.side !== pane.side || pinCache.scale !== view.scale || pinCache.components !== components
    || pinCache.net !== state.selectedNet || pinCache.component !== state.selectedComponentId || !boundsCover(pinCache.region, needed)) {
    let batches = caches.padBatches.get(batchKey);
    if (!batches || !samePadPlan(batches.plan, pins, state.selectedNet, state.selectedComponentId)) {
      batches = new PadBatchCache(planPadLayers(pins, state.selectedNet, state.selectedComponentId), () => new Path2D());
      caches.padBatches.set(batchKey, batches);
    }
    const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
    pinCache = {
      side: pane.side, scale: view.scale, net: state.selectedNet, component: state.selectedComponentId, components, region,
      paths: batches.build(region, view.scale),
    };
    caches.pads.set(cacheKey, pinCache);
  }
  ctx.globalAlpha = state.selectedNet ? 0.44 : 1;
  ctx.fillStyle = palette.pad;
  for (const path of pinCache.paths.ordinary) ctx.fill(path);
  ctx.globalAlpha = 1;
  ctx.fillStyle = palette.amber;
  for (const path of pinCache.paths.selectedComponent) ctx.fill(path);
  ctx.fillStyle = palette.cyan;
  for (const path of pinCache.paths.net) ctx.fill(path);
  ctx.globalAlpha = 1;
}

/**
 * Each pad keeps its physical shape plus the same screen-size fallback marker. Cached batches replace thousands of fill calls during
 * panning; only the pads of the viewport (plus a pan margin) get display paths (P04), and the layer/batch assignment is per selection
 * and zoom-independent. The batch cache (board-pad-layers.ts) builds the same paths as before and keeps the whole-batch paths it can.
 */
function drawPadsSide(f: Frame2D, caches: SceneCaches, group?: 'bottom' | 'top'): void {
  const { state, pane } = f;
  const components = state.layerVisibility?.components;
  const highlighted = highlightedComponentSide(f);
  const batchKey = `${pane.side}:${group ?? 'all'}:${components?.top ?? true}:${components?.bottom ?? true}:${highlighted ?? ''}`;
  let sidePins = caches.padLists.get(batchKey);
  if (!sidePins) {
    const filtered = f.side.pinList.filter(pin => {
      if (!componentVisible(pin.side, state.layerVisibility, pane.side)) return false;
      if (pane.side === 'all' && group) {
        if (group === 'bottom' ? pin.side !== 'bottom' : pin.side === 'bottom') return false;
      }
      if (!highlighted) return true;
      const side = caches.scene.componentsById.get(pin.componentId)?.side ?? pin.side;
      return !onLayerSide(side, highlighted);
    });
    const sideOrder = (side: string): number => side === 'bottom' ? 0 : side === 'top' ? 2 : 1;
    sidePins = pane.side === 'all' ? [...filtered].sort((a, b) => sideOrder(a.side) - sideOrder(b.side)) : filtered;
    caches.padLists.set(batchKey, sidePins);
  }
  drawPadsFor(f, caches, sidePins, group ? `${pane.id}:${group}` : pane.id, batchKey);
}

function drawPads(f: Frame2D, caches: SceneCaches): void {
  drawPadsSide(f, caches);
}

function drawPadsHighlighted(f: Frame2D, caches: SceneCaches, side: 'top' | 'bottom'): void {
  const { pane, state } = f;
  const components = state.layerVisibility?.components;
  const batchKey = `${pane.side}:highlight:${side}:${components?.top ?? true}:${components?.bottom ?? true}`;
  let pins = caches.padLists.get(batchKey);
  if (!pins) {
    pins = f.side.pinList.filter(pin => {
      if (!componentVisible(pin.side, state.layerVisibility, pane.side)) return false;
      return onLayerSide(caches.scene.componentsById.get(pin.componentId)?.side ?? pin.side, side);
    });
    caches.padLists.set(batchKey, pins);
  }
  drawPadsFor(f, caches, pins, `${pane.id}:highlight:${side}`, batchKey);
}

function drawSilkHighlighted(f: Frame2D, caches: SceneCaches, layer: SilkLayerInfo): void {
  const silk = f.scene.board.silk;
  if (!silk) return;
  const { ctx, state, palette, pane, width, height } = f;
  const visibility = state.layerVisibility?.silkscreen;
  if (visibility?.[layer.id] === false) return;
  const needed = f.viewport(PAD_VIEW_MARGIN_PX);
  const cacheKey = `${pane.id}:silk-top:${layer.id}`;
  let cache = caches.silkscreen.get(cacheKey);
  if (!cache || cache.side !== layer.side || cache.silk !== silk || cache.visibility !== visibility || !boundsCover(cache.region, needed)) {
    const region = f.viewport(PAD_VIEW_MARGIN_PX + Math.max(width, height) * regionSlack(f));
    const copper = { pads: [], lines: silk.lines, arcs: silk.arcs, polygons: silk.polygons, holes: [] };
    cache = { side: layer.side, silk, visibility, region, layers: buildCopperLayers(copper, layer.side, region, () => new Path2D(), visibility, layer.id) };
    caches.silkscreen.set(cacheKey, cache);
  }
  ctx.save();
  f.toBoardSpace();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const colour = layer.side === 'bottom' ? palette.silkBottom : palette.silkTop;
  ctx.fillStyle = colour;
  ctx.strokeStyle = colour;
  for (const path of cache.layers.polygons) ctx.fill(path);
  for (const stroke of cache.layers.strokes) {
    ctx.lineWidth = Math.max(stroke.width, 0.7 / f.view.scale);
    ctx.stroke(stroke.path);
  }
  ctx.restore();
}

/** Draws the layer highlighted in the LAYERS panel on top of the other board layers in the All view. */
function drawHighlightedLayer(f: Frame2D, caches: SceneCaches): void {
  const { state, pane, palette, ctx } = f;
  const highlighted = state.highlightedLayer;
  if (pane.side !== 'all' || !highlighted) return;
  if (highlighted.kind === 'copper') {
    const copper = f.scene.board.copper;
    const layers = copper?.layers;
    if (!copper || !layers?.length || copperIsEmpty(copper)) return;
    const layer = layers.find(item => item.id === highlighted.id);
    if (!layer || state.layerVisibility?.copper?.[layer.id] === false) return;
    ctx.save();
    f.toBoardSpace();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = state.selectedNet ? 0.44 : 1;
    drawCopperLayer(f, caches, layer, copperLayerColor(state.theme, layer, layers));
    if (state.selectedNet) {
      ctx.globalAlpha = 1;
      drawCopperLayer(f, caches, layer, palette.cyan, state.selectedNet);
    }
    ctx.restore();
    drawHoles(f, caches);
    return;
  }
  if (highlighted.kind === 'silkscreen') {
    const layer = f.scene.board.silk?.layers?.find(item => item.id === highlighted.id);
    if (layer) drawSilkHighlighted(f, caches, layer);
    return;
  }
  if (highlighted.kind === 'components') {
    const side = highlighted.id;
    if (side !== 'top' && side !== 'bottom') return;
    if (!componentVisible(side, state.layerVisibility, pane.side)) return;
    const parts = f.visibleParts.filter(part => onLayerSide(part.component.side, side) && componentVisible(part.component.side, state.layerVisibility, pane.side));
    if (parts.length) drawBodyParts(f, parts);
    drawPadsHighlighted(f, caches, side);
  }
}

/** Part references in screen space, upright at any rotation. The selected part's label comes first and is always drawn. */
function drawLabels(f: Frame2D, caches: SceneCaches, stats: { labels: number }): void {
  const { ctx, view, state, palette, width, height } = f;
  if (!state.showLabels && !state.selectedComponentId) return;
  // On a large board text is the slowest layer during a pan or zoom gesture: draw it again once the view settles.
  if ((state.interacting || state.dragging) && f.scene.board.pins.length > 2000) return;
  f.toScreenSpace();
  const netComponents = f.selection.components;
  const occupied = new Set<string>();
  let drawn = 0;
  const visit = (part: ScenePart) => {
    const component = part.component;
    if (!componentVisible(component.side, state.layerVisibility, f.pane.side)) return;
    const selected = component.id === state.selectedComponentId;
    if (!selected && (!state.showLabels || drawn >= LABEL_LIMIT)) return;
    const projectedSize = part.extent * view.scale;
    if (!selected && projectedSize < LABEL_MIN_PX) return;
    const screen = f.boardToScreen(part.center);
    if (screen.x < -50 || screen.x > width + 50 || screen.y < -20 || screen.y > height + 20) return;
    const cellKey = `${Math.floor(screen.x / LABEL_CELL_WIDTH)}:${Math.floor(screen.y / LABEL_CELL_HEIGHT)}`;
    if (!selected && occupied.has(cellKey)) return;
    occupied.add(cellKey);
    ctx.font = `600 ${selected ? 13 : 11}px 'IBM Plex Mono', Consolas, monospace`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.globalAlpha = state.selectedNet && !netComponents.has(component.id) && !selected ? 0.62 : 1;
    const widthKey = `${selected ? 13 : 11}:${component.ref}`;
    let labelWidth = caches.labelWidths.get(widthKey);
    if (labelWidth === undefined) { labelWidth = ctx.measureText(component.ref).width; caches.labelWidths.set(widthKey, labelWidth); }
    ctx.fillStyle = palette.labelBacking;
    ctx.beginPath(); ctx.roundRect(screen.x - labelWidth / 2 - 4, screen.y - (selected ? 10 : 8), labelWidth + 8, selected ? 20 : 16, 3); ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = palette.labelHalo; ctx.strokeText(component.ref, screen.x, screen.y);
    ctx.fillStyle = selected ? palette.amber : palette.label; ctx.fillText(component.ref, screen.x, screen.y);
    drawn++;
  };
  const parts = f.visibleParts;
  const selectedId = state.selectedComponentId;
  // The selected part first (it may take a cell another label wants), then every other part in query order.
  if (selectedId) for (const part of parts) if (part.component.id === selectedId) visit(part);
  for (const part of parts) {
    if (part.component.id === selectedId) continue;
    if (drawn >= LABEL_LIMIT) break;
    visit(part);
  }
  ctx.globalAlpha = 1;
  stats.labels += drawn;
}

// ---------------------------------------------------------------------------------------------
// Built-in layers: overlay surface (hover, the selection markers and the measurement never repaint the board)
// ---------------------------------------------------------------------------------------------

function drawHover(f: Frame2D): void {
  const { ctx, view, state, palette, scene, dpr } = f;
  f.toBoardSpace();
  const part = state.hoverComponentId ? scene.partsById.get(state.hoverComponentId) : undefined;
  if (!part || !onSide(part.component, f.pane.side) || !componentVisible(part.component.side, state.layerVisibility, f.pane.side) || state.measureMode || state.dragging || part.component.id === state.selectedComponentId) return;
  ctx.strokeStyle = f.selection.components.has(part.component.id) ? palette.cyan : palette.hoverLine;
  ctx.lineWidth = 1.4 / view.scale;
  ctx.save(); ctx.shadowColor = palette.hoverGlow; ctx.shadowBlur = 9 * dpr;
  ctx.stroke(f.partPath(part)); ctx.restore();
}

function drawSelectionMarkers(f: Frame2D): void {
  const { ctx, view, state, palette, scene } = f;
  f.toBoardSpace();
  const side = f.pane.side;
  const selectedComponent = state.selectedComponentId ? scene.componentsById.get(state.selectedComponentId) : undefined;
  if (selectedComponent && onSide(selectedComponent, side) && componentVisible(selectedComponent.side, state.layerVisibility, side)) {
    const progress = state.selectionPulse;
    const marker = expandBounds(selectedComponent.bounds, (4 + (1 - progress) * 5) / view.scale);
    ctx.strokeStyle = palette.amber; ctx.lineWidth = 2 / view.scale;
    ctx.globalAlpha = 0.7 * progress;
    ctx.setLineDash([4 / view.scale, 4 / view.scale]);
    ctx.strokeRect(marker.minX, marker.minY, marker.maxX - marker.minX, marker.maxY - marker.minY);
    ctx.setLineDash([]); ctx.globalAlpha = 1;
  }
  const selectedPin = state.selectedPinId ? scene.pinsById.get(state.selectedPinId) : undefined;
  if (selectedPin && onSide(selectedPin, side) && componentVisible(selectedPin.side, state.layerVisibility, side)) {
    const linked = !!state.selectedNet && selectedPin.net === state.selectedNet;
    const markerPixels = linked ? 2.2 : selectedPin.componentId === state.selectedComponentId ? 1.8 : 1;
    const radius = Math.max(selectedPin.radius, markerPixels / view.scale);
    ctx.beginPath(); ctx.arc(selectedPin.x, selectedPin.y, radius + 3.3 / view.scale, 0, Math.PI * 2);
    ctx.lineWidth = 1.6 / view.scale; ctx.strokeStyle = palette.cyan; ctx.stroke();
  }
}

function drawMeasurement(f: Frame2D): void {
  const { ctx, state, palette, width, height } = f;
  f.toScreenSpace();
  const measured = state.measurement;
  if (!measured.length) return;
  const a = f.boardToScreen(measured[0]);
  const b = measured[1] ? f.boardToScreen(measured[1]) : state.cursor && state.measureMode ? f.boardToScreen(state.cursor) : a;
  ctx.strokeStyle = palette.amber; ctx.fillStyle = palette.amber;
  ctx.lineWidth = 1.5;
  // P03: only the visible part of the dashed line is rasterized (a measurement at high zoom has endpoints far offscreen); dash phase is kept.
  strokeMeasurementLine(ctx, a, b, width, height);
  for (const point of measured.length === 2 ? [a, b] : [a]) {
    ctx.beginPath(); ctx.arc(point.x, point.y, 4, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(point.x, point.y, 8, 0, Math.PI * 2); ctx.stroke();
  }
  const endpoint = measured[1] ?? state.cursor;
  if (endpoint) {
    // The number follows the UI language; the unit stays "mm" in every language.
    const text = `${createFormatters(state.language).mm(distance(measured[0], endpoint))} mm`;
    const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 17 };
    ctx.font = "500 12px 'IBM Plex Mono', Consolas, monospace";
    const textWidth = ctx.measureText(text).width;
    ctx.fillStyle = palette.card; ctx.strokeStyle = palette.amber; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.roundRect(middle.x - textWidth / 2 - 9, middle.y - 12, textWidth + 18, 24, 6); ctx.fill(); ctx.stroke();
    ctx.fillStyle = palette.text; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, middle.x, middle.y);
  }
}

/** Compact orientation compass; stays readable even when the board is mirrored. */
function drawCompass(f: Frame2D): void {
  const { ctx, view, palette, width, height } = f;
  f.toScreenSpace();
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

// ---------------------------------------------------------------------------------------------
// The renderer
// ---------------------------------------------------------------------------------------------

interface StackEntry { layer: Layer2D; builtIn: boolean }

export class Canvas2DBoardRenderer implements BoardRenderer<Frame2D> {
  readonly backend = 'canvas2d' as const;
  private caches: SceneCaches | null = null;
  private size: CanvasSize = { width: 1, height: 1, dpr: 1 };
  private features: readonly Layer2D[] = [];
  private stacks: Record<RenderSurface, StackEntry[]> = { base: [], overlay: [] };
  private readonly builtIns: readonly Layer2D[];
  private readonly frameStats = { labels: 0 };

  constructor(private readonly baseCanvas: HTMLCanvasElement, private readonly overlayCanvas: HTMLCanvasElement) {
    const caches = () => this.caches!;
    const stats = this.frameStats;
    this.builtIns = [
      { id: 'background', surface: 'base', order: LAYER_ORDER.background, draw: drawBackground },
      // The outline layer also draws the board's copper, silkscreen and - in All view - the bottom components, in physical stack order.
      { id: 'outline', surface: 'base', order: LAYER_ORDER.outline, draw: f => {
        drawOutline(f);
        if (f.pane.side === 'all') {
          // Bottom to top: bottom components, bottom silkscreen, copper stack, top silkscreen (top components follow in bodies/pads).
          drawBodiesSide(f, 'bottom');
          drawPadsSide(f, caches(), 'bottom');
          drawSilkSide(f, caches(), 'bottom');
          drawCopper(f, caches());
          drawSilkSide(f, caches(), 'top');
        } else {
          drawCopper(f, caches());
          drawSilk(f, caches());
        }
      } },
      { id: 'connections', surface: 'base', order: LAYER_ORDER.connections, draw: f => drawConnections(f, caches()) },
      { id: 'bodies', surface: 'base', order: LAYER_ORDER.bodies, draw: f => (f.pane.side === 'all' ? drawBodiesSide(f, 'top') : drawBodies(f)) },
      { id: 'pads', surface: 'base', order: LAYER_ORDER.pads, draw: f => (f.pane.side === 'all' ? drawPadsSide(f, caches(), 'top') : drawPads(f, caches())) },
      { id: 'labels', surface: 'base', order: LAYER_ORDER.labels, draw: f => { drawHighlightedLayer(f, caches()); drawLabels(f, caches(), stats); } },
      { id: 'hover', surface: 'overlay', order: LAYER_ORDER.hover, draw: drawHover },
      { id: 'selection', surface: 'overlay', order: LAYER_ORDER.selection, draw: drawSelectionMarkers },
      { id: 'measurement', surface: 'overlay', order: LAYER_ORDER.measurement, draw: drawMeasurement },
      { id: 'compass', surface: 'overlay', order: LAYER_ORDER.compass, draw: drawCompass },
    ];
    this.restack();
  }

  setScene(scene: BoardScene): void {
    if (this.caches?.scene !== scene) this.caches = newCaches(scene);
  }

  setSize(size: CanvasSize): void { this.size = size; }

  setLayers(layers: readonly Layer2D[]): void {
    if (layers === this.features) return;
    this.features = layers;
    this.restack();
  }

  /** The layer ids of a surface in draw order (built-in and feature layers). */
  layerIds(surface: RenderSurface): string[] { return this.stacks[surface].map(entry => entry.layer.id); }

  private restack(): void {
    for (const surface of ['base', 'overlay'] as const) {
      const entries: StackEntry[] = [
        ...this.builtIns.filter(layer => layer.surface === surface).map(layer => ({ layer, builtIn: true })),
        ...this.features.filter(layer => layer.surface === surface).map(layer => ({ layer, builtIn: false })),
      ];
      // Stable: a feature layer with the order of a built-in one draws after it.
      this.stacks[surface] = entries.sort((a, b) => a.layer.order - b.layer.order);
    }
  }

  private context(surface: RenderSurface): CanvasRenderingContext2D | null {
    return surface === 'base' ? this.baseCanvas.getContext('2d', { alpha: false }) : this.overlayCanvas.getContext('2d');
  }

  status(): RendererStatus {
    const base = this.context('base'), overlay = this.context('overlay');
    if (!base || !overlay) return 'unavailable';
    return anyContextLost([base, overlay]) ? 'lost' : 'ready';
  }

  invalidate(): void {
    if (this.caches) this.caches = newCaches(this.caches.scene);
  }

  dispose(): void {
    this.caches = null;
    this.features = [];
    this.restack();
  }

  private selectionFor(side: ViewSide, state: BoardRenderState): SideSelection {
    const caches = this.caches!;
    const previous = caches.selections[side];
    if (previous && previous.input.componentId === state.selectedComponentId && previous.input.pinId === state.selectedPinId && previous.input.net === state.selectedNet) return previous.value;
    const input = { componentId: state.selectedComponentId, pinId: state.selectedPinId, net: state.selectedNet };
    const value = sideSelection(caches.scene, side, input);
    caches.selections[side] = { input, value };
    return value;
  }

  private frame(ctx: CanvasRenderingContext2D, surface: RenderSurface, pane: BoardPane, state: BoardRenderState): Frame2D {
    const caches = this.caches!;
    const { dpr } = this.size;
    const scene = caches.scene;
    const side = scene.sides[pane.side];
    let visible: ScenePart[] | null = null;
    let board: readonly number[] | null = null;
    const screen = screenMatrix(pane, dpr);
    return {
      ctx, surface, pane, view: pane.view, width: pane.rect.width, height: pane.rect.height, dpr, scene, side, state,
      palette: BOARD_PALETTES[state.theme],
      selection: this.selectionFor(pane.side, state),
      get visibleParts() { return (visible ??= side.parts.query(paneViewport(pane, 30))); },
      toBoardSpace() { const m = (board ??= boardMatrix(pane, dpr)); ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]); },
      toScreenSpace() { ctx.setTransform(screen[0], screen[1], screen[2], screen[3], screen[4], screen[5]); },
      boardToScreen: point => paneToScreen(pane, point),
      viewport: (marginPx = 0) => paneViewport(pane, marginPx),
      partPath: part => (caches.partPaths[part.index] ??= partOutlinePath(part)),
      outlinePath: () => (caches.outline ??= polygonPath(scene.outline)),
    };
  }

  render(surface: RenderSurface, panes: readonly BoardPane[], state: BoardRenderState): RenderStats | null {
    const ctx = this.context(surface);
    if (!ctx || !this.caches) return null;
    const start = performance.now();
    const { width, height, dpr } = this.size;
    this.frameStats.labels = 0;
    let parts = 0;
    const layers: Record<string, number> = {};
    if (surface === 'overlay') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
    }
    for (const pane of panes) {
      const frame = this.frame(ctx, surface, pane, state);
      const clip = !coversCanvas(pane, width, height);
      if (clip) {
        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.beginPath(); ctx.rect(pane.rect.x, pane.rect.y, pane.rect.width, pane.rect.height); ctx.clip();
      }
      for (const { layer, builtIn } of this.stacks[surface]) {
        if (pane.hiddenLayers?.has(layer.id)) continue;
        const layerStart = performance.now();
        if (builtIn) layer.draw(frame);
        else {
          ctx.save();
          try { layer.draw(frame); } catch (error) { console.error(`Board layer "${layer.id}" failed`, error); } finally { ctx.restore(); }
        }
        layers[layer.id] = (layers[layer.id] ?? 0) + performance.now() - layerStart;
      }
      if (clip) ctx.restore();
      if (surface === 'base') parts += frame.visibleParts.length;
    }
    return { backend: this.backend, surface, ms: performance.now() - start, layers, panes: panes.length, parts, labels: this.frameStats.labels };
  }
}
