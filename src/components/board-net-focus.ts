import { boardIndexOf } from '../lib/board-index';
import type { BoardIndex } from '../lib/board-index';
import { padBounds } from '../lib/geometry';
import type { Bounds2 } from '../lib/geometry';
import type { Board, BoardLayerVisibility, CopperArc, CopperLine, CopperPad, CopperPolygon, CopperSide, ViewSide } from '../lib/types';
import { componentVisible } from './board-hit-test';

/**
 * The canonical area a selected net occupies on the board as it is currently shown: its visible pads, visible copper
 * features (tracks, arcs, pads, pours) and the visible component bodies the net highlights. Hidden component layers and
 * hidden copper layers (and layers of the other view side) never widen the focus area. Returns null when nothing of the
 * net is visible.
 */

const DEGREES = Math.PI / 180;
const TAU = Math.PI * 2;

const onSide = (side: string, viewSide: ViewSide): boolean => viewSide === 'all' || side === viewSide || side === 'both';
const normalizeAngle = (angle: number): number => { let value = angle % TAU; if (value < 0) value += TAU; return value; };

const circleBox = (x: number, y: number, radius: number): Bounds2 => ({ minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius });

function copperPadBox(pad: CopperPad): Bounds2 | null {
  if (pad.shape === 'round') return pad.width > 0 ? circleBox(pad.x, pad.y, pad.width / 2) : null;
  if (!(pad.width > 0) || !(pad.height > 0)) return null;
  const angle = (pad.rotation ?? 0) * DEGREES;
  if (pad.shape === 'oval') {
    const major = Math.max(pad.width, pad.height), minor = Math.min(pad.width, pad.height);
    const axis = angle + (pad.width >= pad.height ? 0 : Math.PI / 2);
    const c = Math.abs(Math.cos(axis)), s = Math.abs(Math.sin(axis));
    const along = (major - minor) / 2, radius = minor / 2;
    const hx = along * c + radius, hy = along * s + radius;
    return { minX: pad.x - hx, minY: pad.y - hy, maxX: pad.x + hx, maxY: pad.y + hy };
  }
  const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
  const hx = (pad.width * c + pad.height * s) / 2, hy = (pad.width * s + pad.height * c) / 2;
  return { minX: pad.x - hx, minY: pad.y - hy, maxX: pad.x + hx, maxY: pad.y + hy };
}

function copperLineBox(line: CopperLine): Bounds2 | null {
  if (!(line.width > 0)) return null;
  const half = line.width / 2;
  return { minX: Math.min(line.x1, line.x2) - half, minY: Math.min(line.y1, line.y2) - half, maxX: Math.max(line.x1, line.x2) + half, maxY: Math.max(line.y1, line.y2) + half };
}

function copperArcBox(arc: CopperArc): Bounds2 | null {
  const radius = Math.hypot(arc.x1 - arc.cx, arc.y1 - arc.cy);
  if (!(arc.width > 0) || !(radius > 0)) return null;
  let minX = Math.min(arc.x1, arc.x2), maxX = Math.max(arc.x1, arc.x2);
  let minY = Math.min(arc.y1, arc.y2), maxY = Math.max(arc.y1, arc.y2);
  const start = Math.atan2(arc.y1 - arc.cy, arc.x1 - arc.cx);
  const end = Math.atan2(arc.y2 - arc.cy, arc.x2 - arc.cx);
  const full = Math.hypot(arc.x1 - arc.x2, arc.y1 - arc.y2) <= 1e-9;
  const sweep = arc.clockwise ? normalizeAngle(start - end) : normalizeAngle(end - start);
  const onArc = (angle: number): boolean => full || (arc.clockwise ? normalizeAngle(start - angle) : normalizeAngle(angle - start)) <= sweep + 1e-9;
  for (const angle of [0, Math.PI / 2, Math.PI, Math.PI * 3 / 2]) {
    if (!onArc(angle)) continue;
    const x = arc.cx + Math.cos(angle) * radius, y = arc.cy + Math.sin(angle) * radius;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const half = arc.width / 2;
  return { minX: minX - half, minY: minY - half, maxX: maxX + half, maxY: maxY + half };
}

function copperPolygonBox(polygon: CopperPolygon): Bounds2 | null {
  if (polygon.points.length < 3) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const point of polygon.points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return minX <= maxX && minY <= maxY ? { minX, minY, maxX, maxY } : null;
}

export function netFocusBounds(board: Board, netName: string | null | undefined, side: ViewSide, layerVisibility?: BoardLayerVisibility, index: BoardIndex = boardIndexOf(board)): Bounds2 | null {
  if (!netName) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (box: Bounds2 | null): void => {
    if (!box || !Number.isFinite(box.minX + box.minY + box.maxX + box.maxY)) return;
    if (box.minX < minX) minX = box.minX;
    if (box.minY < minY) minY = box.minY;
    if (box.maxX > maxX) maxX = box.maxX;
    if (box.maxY > maxY) maxY = box.maxY;
  };

  for (const pin of index.pinsOfNet(netName)) {
    if (!onSide(pin.side, side) || !componentVisible(pin.side, layerVisibility, side)) continue;
    add(padBounds(pin));
  }

  // Component bodies are highlighted by the net when one of their pads on this side belongs to it.
  const group = index.sides[side].netPins.get(netName);
  for (const componentId of group?.components ?? []) {
    const component = index.componentById.get(componentId);
    if (!component || !onSide(component.side, side) || !componentVisible(component.side, layerVisibility, side)) continue;
    add(component.bounds);
  }

  const copper = board.copper;
  if (!copper) return minX <= maxX && minY <= maxY ? { minX, minY, maxX, maxY } : null;
  const layers = copper.layers?.length ? copper.layers : undefined;
  const copperVisibility = layerVisibility?.copper;
  const visibleLayerIds = layers
    ? new Set(layers.filter(layer => (side === 'all' || layer.side === side) && copperVisibility?.[layer.id] !== false).map(layer => layer.id))
    : undefined;
  const shown = (featureSide: CopperSide, layer?: string): boolean => layers
    ? layer !== undefined && visibleLayerIds!.has(layer)
    : onSide(featureSide, side) && (layer === undefined || copperVisibility?.[layer] !== false);

  for (const pad of copper.pads) if (pad.net === netName && shown(pad.side, pad.layer)) add(copperPadBox(pad));
  for (const line of copper.lines) if (line.net === netName && shown(line.side, line.layer)) add(copperLineBox(line));
  for (const arc of copper.arcs) if (arc.net === netName && shown(arc.side, arc.layer)) add(copperArcBox(arc));
  for (const polygon of copper.polygons ?? []) if (polygon.net === netName && shown(polygon.side, polygon.layer)) add(copperPolygonBox(polygon));

  return minX <= maxX && minY <= maxY ? { minX, minY, maxX, maxY } : null;
}
