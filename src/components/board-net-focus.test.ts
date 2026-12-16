import { describe, expect, it } from 'vitest';
import type { Bounds2 } from '../lib/geometry';
import { boundsCorners, boundsFromPoints } from '../lib/geometry';
import type { Board, BoardCopper, BoardComponent, BoardPin, BoardSide, CopperArc, CopperLine, CopperPad, CopperPolygon } from '../lib/types';
import { netFocusBounds } from './board-net-focus';

function component(id: string, ref: string, side: BoardSide, bounds: Bounds2, extra: Partial<BoardComponent> = {}): BoardComponent {
  return {
    id, ref, value: '', package: '', side, bounds, position: { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 },
    rotation: 0, pinIds: [], outline: boundsCorners(bounds), ...extra,
  };
}

function pin(id: string, componentId: string, net: string, side: BoardSide, x: number, y: number, extra: Partial<BoardPin> = {}): BoardPin {
  return { id, componentId, number: id, name: id, net, side, x, y, radius: 0.5, shape: 'round', ...extra };
}

const emptyCopper = (over: Partial<BoardCopper> = {}): BoardCopper => ({ pads: [], lines: [], arcs: [], polygons: [], holes: [], ...over });
const copperPad = (x: number, y: number, net: string, layer: string, extra: Partial<CopperPad> = {}): CopperPad => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x, y, shape: 'round', width: 2, height: 2, rotation: 0, mirrored: false, ...extra,
});
const copperLine = (x1: number, y1: number, x2: number, y2: number, net: string, layer: string, width = 1): CopperLine => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x1, y1, x2, y2, width,
});
const copperArc = (x1: number, y1: number, x2: number, y2: number, cx: number, cy: number, net: string, layer: string, clockwise: boolean, width = 1): CopperArc => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x1, y1, x2, y2, cx, cy, width, clockwise,
});
const copperPolygon = (points: CopperPolygon['points'], net: string, layer: string): CopperPolygon => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, points,
});

function boardOf(components: BoardComponent[], pins: BoardPin[], copper?: BoardCopper): Board {
  for (const item of components) item.pinIds = pins.filter(itemPin => itemPin.componentId === item.id).map(itemPin => itemPin.id);
  const points = [...components.flatMap(item => boundsCorners(item.bounds)), ...pins];
  return {
    name: 'test', format: 'test', units: 'mm', components, pins, nets: [], outline: boundsFromPoints(points), bounds: boundsFromPoints(points), warnings: [],
    ...(copper ? { copper } : {}),
  };
}

const layers = [
  { id: 'top', name: 'Top', side: 'top' as const, order: 0 },
  { id: 'inner', name: 'Inner', side: 'inner' as const, order: 1 },
  { id: 'bottom', name: 'Bottom', side: 'bottom' as const, order: 2 },
];

describe('net focus bounds: only the visible part of the selected net', () => {
  it('combines visible pads, copper features and linked component bodies of the viewed side', () => {
    const top = component('c1', 'U1', 'top', { minX: 0, minY: 0, maxX: 10, maxY: 10 });
    const bottom = component('c2', 'U2', 'bottom', { minX: 20, minY: 20, maxX: 30, maxY: 30 });
    const pins = [pin('p1', 'c1', 'N', 'top', 1, 1), pin('p2', 'c2', 'N', 'bottom', 21, 21)];
    const copper = emptyCopper({
      layers,
      lines: [
        copperLine(-5, 5, 5, 5, 'N', 'top', 1),
        copperLine(30, 30, 40, 40, 'N', 'bottom', 1),
        copperLine(60, 60, 70, 60, 'OTHER', 'top', 1),
      ],
      polygons: [copperPolygon([{ x: 8, y: 12 }, { x: 10, y: 12 }, { x: 10, y: 14 }, { x: 8, y: 14 }], 'N', 'top')],
    });
    const board = boardOf([top, bottom], pins, copper);
    expect(netFocusBounds(board, 'N', 'top')).toEqual({ minX: -5.5, minY: 0, maxX: 10, maxY: 14 });
    expect(netFocusBounds(board, 'N', 'bottom')).toEqual({ minX: 20, minY: 20, maxX: 40.5, maxY: 40.5 });
    expect(netFocusBounds(board, 'N', 'all')).toEqual({ minX: -5.5, minY: 0, maxX: 40.5, maxY: 40.5 });
  });

  it('leaves hidden component layers out while keeping visible copper', () => {
    const top = component('c1', 'U1', 'top', { minX: 0, minY: 0, maxX: 10, maxY: 10 });
    const bottom = component('c2', 'U2', 'bottom', { minX: 20, minY: 20, maxX: 30, maxY: 30 });
    const pins = [pin('p1', 'c1', 'N', 'top', 1, 1), pin('p2', 'c2', 'N', 'bottom', 21, 21)];
    const copper = emptyCopper({ layers, lines: [copperLine(-5, 5, 5, 5, 'N', 'top', 1), copperLine(30, 30, 40, 40, 'N', 'bottom', 1)] });
    const board = boardOf([top, bottom], pins, copper);
    const visibility = { components: { top: false, bottom: true }, copper: {}, silkscreen: {} };
    expect(netFocusBounds(board, 'N', 'all', visibility)).toEqual({ minX: -5.5, minY: 4.5, maxX: 40.5, maxY: 40.5 });
    expect(netFocusBounds(board, 'N', 'top', visibility)).toEqual({ minX: -5.5, minY: 4.5, maxX: 5.5, maxY: 5.5 });
    expect(netFocusBounds(board, 'N', 'top', { ...visibility, copper: { top: false } })).toBeNull();
    const onlyPads = boardOf([top, bottom], pins);
    expect(netFocusBounds(onlyPads, 'N', 'top', { components: { top: false, bottom: true }, copper: {}, silkscreen: {} })).toBeNull();
  });

  it('excludes hidden copper layers and the other side from the focus area', () => {
    const copper = emptyCopper({
      layers,
      lines: [
        copperLine(-100, 0, -90, 0, 'N', 'top', 2),
        copperLine(50, 50, 60, 50, 'N', 'inner', 2),
        copperLine(10, 0, 20, 0, 'N', 'bottom', 2),
      ],
    });
    const board = boardOf([], [], copper);
    expect(netFocusBounds(board, 'N', 'all')).toEqual({ minX: -101, minY: -1, maxX: 61, maxY: 51 });
    expect(netFocusBounds(board, 'N', 'all', { components: { top: true, bottom: true }, copper: { top: false }, silkscreen: {} })).toEqual({ minX: 9, minY: -1, maxX: 61, maxY: 51 });
    expect(netFocusBounds(board, 'N', 'all', { components: { top: true, bottom: true }, copper: { top: false, inner: false }, silkscreen: {} })).toEqual({ minX: 9, minY: -1, maxX: 21, maxY: 1 });
    expect(netFocusBounds(board, 'N', 'top')).toEqual({ minX: -101, minY: -1, maxX: -89, maxY: 1 });
    expect(netFocusBounds(board, 'N', 'top', { components: { top: true, bottom: true }, copper: { top: false }, silkscreen: {} })).toBeNull();
    expect(netFocusBounds(board, 'N', 'bottom')).toEqual({ minX: 9, minY: -1, maxX: 21, maxY: 1 });
  });

  it('bounds copper arcs tightly and handles pads, pours and boards without layer metadata', () => {
    const copper = emptyCopper({
      arcs: [
        copperArc(5, 0, -5, 0, 0, 0, 'N', 'top', false, 1),
        copperArc(5, 0, -5, 0, 0, 0, 'LOWER', 'top', true, 1),
      ],
      pads: [copperPad(20, 20, 'N', 'top', { shape: 'oval', width: 6, height: 2, rotation: 90 })],
      polygons: [copperPolygon([{ x: -20, y: -20 }, { x: -18, y: -20 }, { x: -18, y: -18 }, { x: -20, y: -18 }], 'N', 'bottom')],
    });
    const board = boardOf([], [], copper);
    expect(netFocusBounds(board, 'N', 'top')).toEqual({ minX: -5.5, minY: -0.5, maxX: 21, maxY: 23 });
    expect(netFocusBounds(board, 'LOWER', 'top')).toMatchObject({ minX: -5.5, minY: -5.5, maxX: 5.5 });
    expect(netFocusBounds(board, 'LOWER', 'top')!.maxY).toBeCloseTo(0.5, 12);
    expect(netFocusBounds(board, 'N', 'top', { components: { top: true, bottom: true }, copper: { top: false }, silkscreen: {} })).toBeNull();
    expect(netFocusBounds(board, 'N', 'bottom')).toEqual({ minX: -20, minY: -20, maxX: -18, maxY: -18 });
    expect(netFocusBounds(board, 'N', 'all')).toEqual({ minX: -20, minY: -20, maxX: 21, maxY: 23 });
  });

  it('returns null for an unknown or hidden net', () => {
    const board = boardOf([component('c1', 'U1', 'top', { minX: 0, minY: 0, maxX: 10, maxY: 10 })], [pin('p1', 'c1', 'N', 'top', 1, 1)]);
    expect(netFocusBounds(board, 'MISSING', 'top')).toBeNull();
    expect(netFocusBounds(board, null, 'top')).toBeNull();
    expect(netFocusBounds(board, 'N', 'bottom')).toBeNull();
  });
});
