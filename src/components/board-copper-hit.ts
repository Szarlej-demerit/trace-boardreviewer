import { expandBounds, pointInPolygon, pointToSegmentDistance } from '../lib/geometry';
import type { Bounds2, Point2 } from '../lib/geometry';
import { SpatialIndex } from '../lib/geometry';
import type { BoardCopper, CopperArc, CopperLine, CopperPad, CopperPolygon, CopperSide, ViewSide } from '../lib/types';

/** Pointer tolerance around a copper feature, in CSS pixels (thin tracks stay easy to click at any zoom). */
export const DEFAULT_COPPER_TOLERANCE_PX = 4;

export type CopperFeatureKind = 'polygon' | 'pad' | 'line' | 'arc';
export interface CopperHit {
  /** Net name of the topmost copper feature under the point; '' when that feature carries no net. */
  net: string;
  kind: CopperFeatureKind;
  layer?: string;
}

export interface CopperHitOptions {
  side: ViewSide;
  /** Hidden copper layers (layer id -> false), as the layer panel stores them. */
  layerVisibility?: Readonly<Record<string, boolean>>;
  tolerancePx?: number;
  /** A visible copper layer pinned on top in the All view. */
  topLayer?: string;
}

type Feature = CopperPad | CopperLine | CopperArc | CopperPolygon;
interface IndexedFeature {
  kind: CopperFeatureKind;
  net?: string;
  side: CopperSide;
  layer?: string;
  feature: Feature;
}

const indexCache = new WeakMap<BoardCopper, SpatialIndex<IndexedFeature>>();
const DEGREES = Math.PI / 180;

const usablePad = (pad: CopperPad): boolean => pad.shape === 'round' ? pad.width > 0 : pad.width > 0 && pad.height > 0;
const usablePolygon = (polygon: CopperPolygon): boolean => {
  if (polygon.points.length < 3) return false;
  let twice = 0;
  for (let i = 0, j = polygon.points.length - 1; i < polygon.points.length; j = i++) twice += polygon.points[j].x * polygon.points[i].y - polygon.points[i].x * polygon.points[j].y;
  return twice !== 0;
};
const circleBox = (x: number, y: number, radius: number): Bounds2 => ({ minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius });
const padBox = (pad: CopperPad): Bounds2 => {
  if (pad.shape === 'round') return circleBox(pad.x, pad.y, pad.width / 2);
  const half = Math.max(pad.width, pad.height) / 2;
  return { minX: pad.x - half, minY: pad.y - half, maxX: pad.x + half, maxY: pad.y + half };
};
const lineBox = (line: CopperLine): Bounds2 => {
  const half = line.width / 2;
  return { minX: Math.min(line.x1, line.x2) - half, minY: Math.min(line.y1, line.y2) - half, maxX: Math.max(line.x1, line.x2) + half, maxY: Math.max(line.y1, line.y2) + half };
};
const arcBox = (arc: CopperArc): Bounds2 => circleBox(arc.cx, arc.cy, Math.hypot(arc.x1 - arc.cx, arc.y1 - arc.cy) + arc.width / 2);
const polygonBox = (polygon: CopperPolygon): Bounds2 => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of [polygon.points, ...(polygon.holes ?? [])]) for (const point of ring) {
    if (point.x < minX) minX = point.x; if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y; if (point.y > maxY) maxY = point.y;
  }
  return { minX, minY, maxX, maxY };
};

function copperIndex(copper: BoardCopper): SpatialIndex<IndexedFeature> {
  let index = indexCache.get(copper);
  if (index) return index;
  index = new SpatialIndex<IndexedFeature>(8);
  const add = (entry: IndexedFeature, bounds: Bounds2): void => { index!.add(entry, bounds); };
  for (const polygon of copper.polygons ?? []) {
    if (usablePolygon(polygon)) add({ kind: 'polygon', net: polygon.net, side: polygon.side, layer: polygon.layer, feature: polygon }, polygonBox(polygon));
  }
  for (const pad of copper.pads) {
    if (usablePad(pad)) add({ kind: 'pad', net: pad.net, side: pad.side, layer: pad.layer, feature: pad }, padBox(pad));
  }
  for (const line of copper.lines) {
    if (line.width > 0) add({ kind: 'line', net: line.net, side: line.side, layer: line.layer, feature: line }, lineBox(line));
  }
  for (const arc of copper.arcs) {
    const radius = Math.hypot(arc.x1 - arc.cx, arc.y1 - arc.cy);
    if (arc.width > 0 && radius > 0) add({ kind: 'arc', net: arc.net, side: arc.side, layer: arc.layer, feature: arc }, arcBox(arc));
  }
  indexCache.set(copper, index);
  return index;
}

function padHit(pad: CopperPad, point: Point2, tolerance: number): boolean {
  if (!usablePad(pad)) return false;
  if (pad.shape === 'round') return Math.hypot(point.x - pad.x, point.y - pad.y) <= pad.width / 2 + tolerance;
  const angle = pad.rotation * DEGREES, c = Math.cos(angle), s = Math.sin(angle);
  const dx = point.x - pad.x, dy = point.y - pad.y;
  const u = dx * c + dy * s, v = -dx * s + dy * c;
  const hw = pad.width / 2, hh = pad.height / 2;
  if (pad.shape === 'rect' || pad.shape === 'square') {
    return Math.hypot(Math.max(0, Math.abs(u) - hw), Math.max(0, Math.abs(v) - hh)) <= tolerance;
  }
  if (pad.shape === 'roundrect') {
    const radius = Math.max(0, Math.min(pad.cornerRadius ?? 0, Math.min(hw, hh)));
    const qx = Math.abs(u) - (hw - radius), qy = Math.abs(v) - (hh - radius);
    const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
    const inside = Math.min(Math.max(qx, qy), 0) - radius;
    return outside + inside <= tolerance;
  }
  // Oval / stadium: the long axis is along width when width >= height, else along height.
  const major = Math.max(pad.width, pad.height), minor = Math.min(pad.width, pad.height);
  const axis = angle + (pad.width >= pad.height ? 0 : Math.PI / 2);
  const ca = Math.cos(axis), sa = Math.sin(axis);
  const along = dx * ca + dy * sa, across = -dx * sa + dy * ca;
  const half = (major - minor) / 2, radius = minor / 2;
  return Math.hypot(Math.max(0, Math.abs(along) - half), across) <= radius + tolerance;
}

const normalizeAngle = (angle: number): number => { let value = angle % (Math.PI * 2); if (value < 0) value += Math.PI * 2; return value; };

function arcHit(arc: CopperArc, point: Point2, tolerance: number): boolean {
  const radius = Math.hypot(arc.x1 - arc.cx, arc.y1 - arc.cy);
  if (!(arc.width > 0) || !(radius > 0)) return false;
  const reach = arc.width / 2 + tolerance;
  const fromCenter = Math.hypot(point.x - arc.cx, point.y - arc.cy);
  if (Math.abs(fromCenter - radius) <= reach) {
    const start = Math.atan2(arc.y1 - arc.cy, arc.x1 - arc.cx);
    const end = Math.atan2(arc.y2 - arc.cy, arc.x2 - arc.cx);
    if (Math.hypot(arc.x1 - arc.x2, arc.y1 - arc.y2) <= 1e-9) return true;
    const angle = Math.atan2(point.y - arc.cy, point.x - arc.cx);
    const angularTolerance = Math.min(Math.PI, reach / radius + 1e-6);
    const onArc = arc.clockwise
      ? normalizeAngle(start - angle) <= normalizeAngle(start - end) + angularTolerance
      : normalizeAngle(angle - start) <= normalizeAngle(end - start) + angularTolerance;
    if (onArc) return true;
  }
  return Math.hypot(point.x - arc.x1, point.y - arc.y1) <= reach || Math.hypot(point.x - arc.x2, point.y - arc.y2) <= reach;
}

function featureHit(entry: IndexedFeature, point: Point2, tolerance: number): boolean {
  if (entry.kind === 'pad') return padHit(entry.feature as CopperPad, point, tolerance);
  if (entry.kind === 'line') {
    const line = entry.feature as CopperLine;
    return line.width > 0 && pointToSegmentDistance(point, { x: line.x1, y: line.y1 }, { x: line.x2, y: line.y2 }) <= line.width / 2 + tolerance;
  }
  if (entry.kind === 'arc') return arcHit(entry.feature as CopperArc, point, tolerance);
  const polygon = entry.feature as CopperPolygon;
  if (!usablePolygon(polygon) || !pointInPolygon(point, polygon.points)) return false;
  for (const hole of polygon.holes ?? []) if (hole.length >= 3 && pointInPolygon(point, hole)) return false;
  return true;
}

const kindRank = (kind: CopperFeatureKind): number => kind === 'line' || kind === 'arc' ? 0 : kind === 'pad' ? 1 : 2;

/**
 * Copper feature under a canonical board point. The drawn stack decides the winner: only visible layers of the viewed side are
 * considered, and when several visible copper layers overlap the point, the topmost layer (smallest stack order) wins. Within one
 * layer the later-drawn geometry wins (tracks/arcs, then pads, then pours).
 */
export function hitTestCopper(copper: BoardCopper | undefined, point: Point2, scale: number, options: CopperHitOptions): CopperHit | null {
  if (!copper || !Number.isFinite(point.x + point.y)) return null;
  const layers = copper.layers?.length ? copper.layers : undefined;
  const visibility = options.layerVisibility;
  const visibleLayerIds = layers
    ? new Set(layers.filter(layer => (options.side === 'all' || layer.side === options.side) && visibility?.[layer.id] !== false).map(layer => layer.id))
    : undefined;
  if (visibleLayerIds && visibleLayerIds.size === 0) return null;
  const layerOrder = layers ? new Map(layers.map(layer => [layer.id, layer.order])) : undefined;
  const sideShown = (side: CopperSide): boolean => options.side === 'all' || side === options.side || side === 'both';
  const shown = (entry: IndexedFeature): boolean => {
    if (!sideShown(entry.side)) return false;
    if (visibleLayerIds) return entry.layer !== undefined && visibleLayerIds.has(entry.layer);
    return entry.layer === undefined || visibility?.[entry.layer] !== false;
  };
  const tolerance = (options.tolerancePx ?? DEFAULT_COPPER_TOLERANCE_PX) / Math.max(1e-6, scale);
  const candidates = copperIndex(copper).query(expandBounds({ minX: point.x, minY: point.y, maxX: point.x, maxY: point.y }, tolerance));
  let best: { entry: IndexedFeature; layer: number; kind: number } | null = null;
  for (const entry of candidates) {
    if (!shown(entry) || !featureHit(entry, point, tolerance)) continue;
    const pinned = options.topLayer !== undefined && entry.layer === options.topLayer;
    const layer = pinned ? -Infinity : layerOrder && entry.layer !== undefined ? layerOrder.get(entry.layer) ?? Infinity : (entry.side === 'bottom' ? 1 : 0);
    const kind = kindRank(entry.kind);
    if (!best || layer < best.layer || (layer === best.layer && kind < best.kind)) best = { entry, layer, kind };
  }
  if (!best) return null;
  const entry = best.entry;
  return { net: entry.net ?? '', kind: entry.kind, ...(entry.layer !== undefined ? { layer: entry.layer } : {}) };
}
