import { describe, expect, it } from 'vitest';
import { hitTestCopper } from './board-copper-hit';
import type { BoardCopper, CopperArc, CopperLine, CopperPad, CopperPolygon } from '../lib/types';

const pad = (x: number, y: number, net: string, layer: string, extra: Partial<CopperPad> = {}): CopperPad => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x, y, shape: 'round', width: 2, height: 2, rotation: 0, mirrored: false, ...extra,
});
const line = (x1: number, y1: number, x2: number, y2: number, net: string, layer: string, width = 0.2): CopperLine => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x1, y1, x2, y2, width,
});
const polygon = (points: CopperPolygon['points'], net: string, layer: string, holes?: CopperPolygon['holes']): CopperPolygon => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, points, ...(holes ? { holes } : {}),
});
const arc = (x1: number, y1: number, x2: number, y2: number, cx: number, cy: number, net: string, layer: string, clockwise: boolean, width = 0.2): CopperArc => ({
  side: layer === 'top' ? 'top' : layer === 'bottom' ? 'bottom' : 'both', layer, net, x1, y1, x2, y2, cx, cy, width, clockwise,
});
const board = (over: Partial<BoardCopper>): BoardCopper => ({ pads: [], lines: [], arcs: [], polygons: [], holes: [], ...over });
const square = (half: number) => [{ x: -half, y: -half }, { x: half, y: -half }, { x: half, y: half }, { x: -half, y: half }];

describe('copper net hit testing', () => {
  const layers = [
    { id: 'signal_2', name: 'Bottom', side: 'bottom' as const, order: 2 },
    { id: 'signal_1', name: 'Top', side: 'top' as const, order: 0 },
    { id: 'inner_1', name: 'Inner', side: 'inner' as const, order: 1 },
  ];
  const stacked = board({
    layers,
    polygons: [polygon(square(5), 'TOP', 'signal_1'), polygon(square(5), 'INNER', 'inner_1'), polygon(square(5), 'BOTTOM', 'signal_2')],
  });

  it('selects the net of the topmost visible copper layer when layers overlap', () => {
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'all' })).toMatchObject({ net: 'TOP', layer: 'signal_1' });
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'all', layerVisibility: { signal_1: false } })).toMatchObject({ net: 'INNER', layer: 'inner_1' });
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'all', layerVisibility: { signal_1: false, inner_1: false } })).toMatchObject({ net: 'BOTTOM', layer: 'signal_2' });
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'all', topLayer: 'signal_2' })).toMatchObject({ net: 'BOTTOM', layer: 'signal_2' });
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'top' })).toMatchObject({ net: 'TOP' });
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'top', layerVisibility: { signal_1: false } })).toBeNull();
    expect(hitTestCopper(stacked, { x: 0, y: 0 }, 10, { side: 'bottom' })).toMatchObject({ net: 'BOTTOM' });
  });

  it('within one layer prefers tracks and pads over the pour underneath them', () => {
    const copper = board({
      layers,
      polygons: [polygon(square(5), 'POUR', 'signal_1')],
      pads: [pad(0, 0, 'PAD', 'signal_1')],
      lines: [line(-5, 0, 5, 0, 'TRACK', 'signal_1')],
    });
    expect(hitTestCopper(copper, { x: 0, y: 0 }, 10, { side: 'all' })).toMatchObject({ net: 'TRACK', kind: 'line' });
    const withPadOnly = board({ layers, polygons: [polygon(square(5), 'POUR', 'signal_1')], pads: [pad(0, 0, 'PAD', 'signal_1')] });
    expect(hitTestCopper(withPadOnly, { x: 0, y: 0 }, 10, { side: 'all' })).toMatchObject({ net: 'PAD', kind: 'pad' });
  });

  it('hits pads of every shape, tracks, arcs and polygons with cutouts', () => {
    const copper = board({
      layers,
      pads: [
        pad(0, 0, 'ROUND', 'signal_1', { shape: 'round', width: 2, height: 2 }),
        pad(10, 0, 'RECT', 'signal_1', { shape: 'rect', width: 4, height: 2, rotation: 90 }),
        pad(20, 0, 'OVAL', 'signal_1', { shape: 'oval', width: 2, height: 6 }),
        pad(30, 0, 'ROUNDRECT', 'signal_1', { shape: 'roundrect', width: 4, height: 4, cornerRadius: 1 }),
      ],
      lines: [line(40, -5, 40, 5, 'TRACK', 'signal_1', 0.4)],
      arcs: [
        arc(50, 0, 40, 0, 45, 0, 'ARC_CCW', 'signal_1', false, 0.2),
        arc(60, 0, 70, 0, 65, 0, 'ARC_CW', 'signal_1', true, 0.2),
      ],
      polygons: [polygon(square(10).map(point => ({ x: point.x + 100, y: point.y })), 'POUR', 'signal_1', [square(2).map(point => ({ x: point.x + 100, y: point.y }))])],
    });
    const hit = (x: number, y: number) => hitTestCopper(copper, { x, y }, 100, { side: 'all' });
    expect(hit(0.9, 0)?.net).toBe('ROUND');
    expect(hit(1.2, 0)).toBeNull();
    expect(hit(10, 1.8)?.net).toBe('RECT');
    expect(hit(10, 2.2)).toBeNull();
    expect(hit(20, 2.8)?.net).toBe('OVAL');
    expect(hit(20, 3.1)).toBeNull();
    expect(hit(30, 1.9)?.net).toBe('ROUNDRECT');
    expect(hit(30, 2.1)).toBeNull();
    expect(hit(40, 1.2)?.net).toBe('TRACK');
    expect(hit(40.5, 1.4)).toBeNull();
    expect(hit(45, 5)?.net).toBe('ARC_CCW');
    expect(hit(45, -5)).toBeNull();
    expect(hit(65, 5)?.net).toBe('ARC_CW');
    expect(hit(65, -5)).toBeNull();
    expect(hit(105, 5)?.net).toBe('POUR');
    expect(hit(100, 0)).toBeNull();
  });
});


