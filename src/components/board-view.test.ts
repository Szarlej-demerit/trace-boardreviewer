import { describe, expect, it } from 'vitest';
import { boardToScreen, orientPoint, screenToBoard, viewportBounds } from '../lib/geometry';
import type { Point2, ViewTransform } from '../lib/geometry';
import { applyMatrix, bitmapSize, boardMatrix, boardToCanvas, canvasToBoard, coversCanvas, focusView, fullPane, MAIN_PANE, paneAt, paneToScreen, paneViewport, rasterPlacement, screenMatrix } from './board-view';
import type { BoardPane } from './board-view';

const views: ViewTransform[] = [];
for (const rotation of [0, 90, 180, 270]) for (const mirrored of [false, true]) for (const scale of [0.37, 4.2, 61]) {
  views.push({ center: { x: 31.25 - rotation / 10, y: -12.5 + scale }, scale, rotation, mirrored });
}
const points: Point2[] = [{ x: 0, y: 0 }, { x: 31.25, y: -12.5 }, { x: -140.3, y: 88.1 }, { x: 1e4, y: -3e3 }];
const close = (a: Point2, b: Point2, tolerance = 1e-9) => {
  expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(tolerance * Math.max(1, Math.abs(b.x)));
  expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(tolerance * Math.max(1, Math.abs(b.y)));
};

describe('board view: the transforms of a pane', () => {
  it('sets exactly the board transform the canvas set before panes existed (single pane, any view, any device scale)', () => {
    for (const view of views) for (const dpr of [1, 1.25, 2, 2.5]) {
      const width = 1440, height = 960;
      // The canvas' own transform before the split, verbatim.
      const basisX = orientPoint({ x: 1, y: 0 }, view.rotation, view.mirrored);
      const basisY = orientPoint({ x: 0, y: 1 }, view.rotation, view.mirrored);
      const screenOrigin = boardToScreen({ x: 0, y: 0 }, view, width, height);
      const legacy = [
        basisX.x * view.scale * dpr, basisX.y * view.scale * dpr,
        basisY.x * view.scale * dpr, basisY.y * view.scale * dpr,
        screenOrigin.x * dpr, screenOrigin.y * dpr,
      ];
      const pane = fullPane(view, view.mirrored ? 'bottom' : 'top', width, height);
      expect([...boardMatrix(pane, dpr)].map(value => value + 0)).toEqual(legacy.map(value => value + 0));
      expect(screenMatrix(pane, dpr)).toEqual([dpr, 0, 0, dpr, 0, 0]);
    }
  });

  it('maps a board point to the same canvas pixel through the matrix and through the point conversion, in a pane anywhere on the canvas', () => {
    for (const view of views) {
      const pane: BoardPane = { id: 'second', rect: { x: 700, y: 40, width: 640, height: 480 }, view, side: view.mirrored ? 'bottom' : 'top' };
      for (const point of points) {
        const canvas = boardToCanvas(pane, point);
        const screen = paneToScreen(pane, point);
        close(canvas, { x: screen.x + 700, y: screen.y + 40 });
        close(applyMatrix(boardMatrix(pane, 1), point), canvas);
        const device = applyMatrix(boardMatrix(pane, 2), point);
        close(device, { x: canvas.x * 2, y: canvas.y * 2 });
        close(canvasToBoard(pane, canvas), point, 1e-7);
        close(applyMatrix(screenMatrix(pane, 2), screen), device);
      }
    }
  });

  it('converts like the plain view functions when the pane covers the canvas', () => {
    for (const view of views) {
      const pane = fullPane(view, 'top', 800, 600);
      expect(pane.id).toBe(MAIN_PANE);
      for (const point of points) {
        expect(paneToScreen(pane, point)).toEqual(boardToScreen(point, view, 800, 600));
        const screen = { x: 123.5, y: 456.25 };
        expect(canvasToBoard(pane, screen)).toEqual(screenToBoard(screen, view, 800, 600));
      }
      expect(paneViewport(pane, 30)).toEqual(viewportBounds(view, 800, 600, 30));
      expect(paneViewport(pane)).toEqual(viewportBounds(view, 800, 600, 0));
    }
  });
});

describe('board view: cached raster placement', () => {
  it('maps every board point of the old cached raster to its current device pixel through pan and zoom', () => {
    const width = 1440, height = 960;
    for (const rotation of [0, 90, 180, 270]) for (const mirrored of [false, true]) {
      const from: ViewTransform = { center: { x: 10, y: -5 }, scale: 4, rotation, mirrored };
      for (const to of [
        { ...from, center: { x: 25, y: 12 } },
        { ...from, scale: 7.5, center: { x: -30, y: 40 } },
        { ...from, scale: 1.25, center: from.center },
      ] as ViewTransform[]) {
        for (const dpr of [1, 2.5]) {
          const placement = rasterPlacement(from, to, width, height, dpr)!;
          expect(placement).not.toBeNull();
          for (const point of points) {
            const oldScreen = boardToScreen(point, from, width, height);
            const newScreen = boardToScreen(point, to, width, height);
            close({ x: placement.scale * oldScreen.x * dpr + placement.offsetX, y: placement.scale * oldScreen.y * dpr + placement.offsetY }, { x: newScreen.x * dpr, y: newScreen.y * dpr }, 1e-9);
          }
        }
      }
      const overview = rasterPlacement(from, { ...from, scale: 9, center: { x: 40, y: 25 } }, width, height, 2, 0.5)!;
      for (const point of points) {
        const oldScreen = boardToScreen(point, from, width, height);
        const newScreen = boardToScreen(point, { ...from, scale: 9, center: { x: 40, y: 25 } }, width, height);
        close({ x: overview.scale * oldScreen.x * 0.5 + overview.offsetX, y: overview.scale * oldScreen.y * 0.5 + overview.offsetY }, { x: newScreen.x * 2, y: newScreen.y * 2 }, 1e-9);
      }
      expect(rasterPlacement(from, { ...from, rotation: (rotation + 90) % 360 }, width, height, 1)).toBeNull();
      expect(rasterPlacement(from, { ...from, mirrored: !mirrored }, width, height, 1)).toBeNull();
    }
  });
});

describe('board view: focusing a selection', () => {
  const view: ViewTransform = { center: { x: 0, y: 0 }, scale: 2, rotation: 90, mirrored: true };
  const bounds = { minX: 10, minY: 20, maxX: 14, maxY: 22 };

  it('centers on the selection bounds and zooms in with the same fit formula as before', () => {
    const next = focusView(view, bounds, 1000, 800);
    expect(next.center).toEqual({ x: 12, y: 21 });
    expect(next.rotation).toBe(view.rotation);
    expect(next.mirrored).toBe(view.mirrored);
    expect(next.scale).toBeCloseTo(Math.min(1000 * 0.42 / (4 + 4), 800 * 0.42 / (2 + 4)), 9);
    expect(next.scale).toBeGreaterThan(view.scale);
  });

  it('keeps the current zoom when already closer and caps the target zoom', () => {
    expect(focusView({ ...view, scale: 55 }, bounds, 1000, 800).scale).toBe(55);
    expect(focusView(view, bounds, 100000, 100000).scale).toBe(60);
  });

  it('fits the whole net when zoomed out is allowed, even from a closer view', () => {
    const target = Math.min(1000 * 0.42 / (4 + 4), 800 * 0.42 / (2 + 4));
    expect(focusView({ ...view, scale: 80 }, bounds, 1000, 800, true).scale).toBeCloseTo(target, 9);
    expect(focusView({ ...view, scale: 10 }, bounds, 1000, 800, true).scale).toBeCloseTo(target, 9);
    expect(focusView({ ...view, scale: 80 }, bounds, 1000, 800, true).scale).toBeLessThan(80);
    expect(focusView(view, bounds, 100000, 100000, true).scale).toBe(60);
    expect(focusView({ ...view, scale: 5 }, { minX: 0, minY: 0, maxX: 1e9, maxY: 1e9 }, 1000, 800, true).scale).toBe(0.1);
  });
});

describe('board view: pane layout', () => {
  const view: ViewTransform = { center: { x: 0, y: 0 }, scale: 1, rotation: 0, mirrored: false };
  const left: BoardPane = { id: 'top', rect: { x: 0, y: 0, width: 400, height: 300 }, view, side: 'top' };
  const right: BoardPane = { id: 'bottom', rect: { x: 400, y: 0, width: 400, height: 300 }, view: { ...view, mirrored: true }, side: 'bottom' };
  const overview: BoardPane = { id: 'overview', rect: { x: 300, y: 200, width: 160, height: 100 }, view, side: 'top' };

  it('finds the pane under a canvas point, the last one where panes overlap (it is drawn on top)', () => {
    const panes = [left, right, overview];
    expect(paneAt(panes, { x: 10, y: 10 })?.id).toBe('top');
    expect(paneAt(panes, { x: 399.99, y: 10 })?.id).toBe('top');
    expect(paneAt(panes, { x: 400, y: 10 })?.id).toBe('bottom');
    expect(paneAt(panes, { x: 350, y: 250 })?.id).toBe('overview');
    expect(paneAt(panes, { x: 450, y: 250 })?.id).toBe('overview');
    expect(paneAt(panes, { x: 800, y: 10 })).toBeUndefined();
    expect(paneAt(panes, { x: -1, y: 10 })).toBeUndefined();
    expect(paneAt([], { x: 1, y: 1 })).toBeUndefined();
  });

  it('knows when a pane covers the whole canvas (nothing to clip)', () => {
    expect(coversCanvas(fullPane(view, 'top', 800, 300), 800, 300)).toBe(true);
    expect(coversCanvas(left, 800, 300)).toBe(false);
    expect(coversCanvas(right, 800, 300)).toBe(false);
  });
});

describe('bitmapSize: the board bitmap never has a device row or column that the background does not cover', () => {
  it('rounds down, so a fractional pane is covered whole (U-29: the last row was blended on every redraw)', () => {
    expect(bitmapSize(901.6, 792.6, 1.25)).toEqual({ width: 1127, height: 990 });
  });

  it('stays within the device area the background fills for every size and density', () => {
    for (const [width, height, dpr] of [[901.6, 792.6, 1.25], [100.5, 33.3, 1.5], [640, 480, 1], [1280.4, 720.9, 2], [777.7, 555.5, 2.5]]) {
      const size = bitmapSize(width, height, dpr);
      expect(size.width).toBeLessThanOrEqual(width * dpr);
      expect(size.height).toBeLessThanOrEqual(height * dpr);
      expect(size.width).toBeGreaterThanOrEqual(1);
      expect(size.height).toBeGreaterThanOrEqual(1);
    }
  });
});
