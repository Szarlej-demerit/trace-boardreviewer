/*
 * Original TRACE module (MIT). Copper pads, track lines, arcs, filled polygons (pours) and drilled holes (from the drill layers and their
 * tools file) of one ODB++ step. Record grammar: the layer features files (P pads, L lines, A arcs, S surfaces with OB/OS/OC/OE contours,
 * the symbol table "$n name" and an optional UNITS directive) and the tools files (TOOLS blocks with NUM, TYPE and DRILL_SIZE). Layer and
 * step structure come from odbpp.ts; this module only interprets the two file kinds.
 *
 * Units: coordinates are in the file's units (MM or INCH) and become board millimetres, the same frame as the component records. A
 * standard symbol's size is in 1/1000 of the file's units (micrometres for MM, mils for INCH), as the symbol names say.
 * Orientation: ODB++ orientation codes 0-3 (quarter turns) and 4-7 (their mirror images) and codes 8/9 with an angle are read; other codes
 * are counted and skipped. The file turns a feature clockwise by its angle and mirrors it after the turn (codes 4-7 and 9), as it does a
 * component's rotation (odbpp.ts header). The angle is stored counter-clockwise, the pin convention (traceAngle); the shape itself is not
 * transformed. Arcs: the direction flag Y is clockwise in the file's frame, N counter-clockwise.
 * Surfaces: each S ... SE surface becomes one CopperPolygon per island (OB ... I) with its hole contours (OB ... H) as cutouts; arcs are
 * sampled like the profile. Negative (clear) surfaces are counted and skipped.
 * Drill plating: each hole's diameter (slots: their short side) selects the tools of that size; PLATED and VIA are plated, NON_PLATED is
 * not, and a size that matches tools of different types is reported as unknown.
 *
 * Checked only on counts from KiCad 9.0.9 ODB++ exports of open designs (a scratch comparison, not in the repository and not a test); no
 * vendor-written file has been read. Not read: text, barcodes, custom symbols, negative (clear) features, inner copper layers, silkscreen,
 * paste and mask. Every skipped record is counted and reported in an import note.
 */
import type { BoardCopper, BoardSilk, CopperArc, CopperLayerInfo, CopperLayerSide, CopperLine, CopperPad, CopperPolygon, CopperSide, DrillHole, Point, SilkLayerInfo } from '../types';
import { arcPoints, MM_PER_UNIT, unitsDirective, type OdbUnits } from './odbpp-records';

/** Most copper and drill records one board may hold; above it the copper data is not read at all (and the import says so). */
export const COPPER_RECORD_LIMIT = 1_000_000;

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const num = (token: string | undefined): number | null => {
  if (token === undefined || !NUMBER.test(token)) return null;
  const value = Number(token);
  return Number.isFinite(value) ? value : null;
};

export interface SurfaceContour { hole: boolean; points: Point[] }
export type FeatureRecord =
  | { kind: 'P'; index: number; x: number; y: number; sym: string; polarity: string; orient: string; angle: number | null }
  | { kind: 'L'; index: number; x1: number; y1: number; x2: number; y2: number; sym: string; polarity: string }
  | { kind: 'A'; index: number; x1: number; y1: number; x2: number; y2: number; cx: number; cy: number; sym: string; polarity: string; direction: string }
  | { kind: 'S'; index: number; polarity: string; contours: SurfaceContour[] };

export interface FeatureFile {
  units?: OdbUnits;
  /** Symbol index (as written) to standard symbol name. */
  symbols: Map<string, string>;
  records: FeatureRecord[];
  /** Records that are read by no part of this module. */
  unread: { surfaces: number; texts: number; other: number };
  /** Lines with a missing or malformed number, or an unknown polarity. */
  malformed: number;
}

const IGNORED_KEYWORDS = new Set(['F', 'ID', 'U', 'OB', 'OS', 'OC', 'OE', 'SE']);

/** Parses one layer features file (line records; attributes after ';' are ignored). */
export function parseFeatures(text: string): FeatureFile {
  const symbols = new Map<string, string>();
  const records: FeatureRecord[] = [];
  const unread = { surfaces: 0, texts: 0, other: 0 };
  let malformed = 0, units: OdbUnits | undefined, featureIndex = 0;
  let surface: { index: number; polarity: string; contours: SurfaceContour[]; broken: boolean } | null = null;
  let contour: { hole: boolean; points: Point[]; last: Point } | null = null;
  const failSurface = () => { malformed++; if (surface) surface.broken = true; contour = null; };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const declaredUnits = unitsDirective(line);
    if (declaredUnits !== undefined) {
      if (units === undefined && declaredUnits !== 'invalid') units = declaredUnits;
      continue;
    }
    const symbol = /^\$(\d+)\s+(\S+)/.exec(line);
    if (symbol) { symbols.set(symbol[1], symbol[2]); continue; }
    if (line[0] === '@' || line[0] === '&' || line[0] === '%') continue;
    const semi = line.indexOf(';');
    const body = (semi < 0 ? line : line.slice(0, semi)).trim().split(/\s+/);
    const key = body[0].toUpperCase();
    if (key === 'P') {
      const index = featureIndex++;
      const x = num(body[1]), y = num(body[2]);
      if (x === null || y === null || body[3] === undefined || body[4] === undefined) { malformed++; continue; }
      records.push({ kind: 'P', index, x, y, sym: body[3], polarity: body[4].toUpperCase(), orient: body[6] ?? '', angle: num(body[7]) });
    } else if (key === 'L') {
      const index = featureIndex++;
      const x1 = num(body[1]), y1 = num(body[2]), x2 = num(body[3]), y2 = num(body[4]);
      if (x1 === null || y1 === null || x2 === null || y2 === null || body[5] === undefined || body[6] === undefined) { malformed++; continue; }
      records.push({ kind: 'L', index, x1, y1, x2, y2, sym: body[5], polarity: body[6].toUpperCase() });
    } else if (key === 'A') {
      const index = featureIndex++;
      const v = [1, 2, 3, 4, 5, 6].map(index => num(body[index]));
      if (v.some(value => value === null) || body[7] === undefined || body[8] === undefined) { malformed++; continue; }
      records.push({ kind: 'A', index, x1: v[0]!, y1: v[1]!, x2: v[2]!, y2: v[3]!, cx: v[4]!, cy: v[5]!, sym: body[7], polarity: body[8].toUpperCase(), direction: (body[10] ?? '').toUpperCase() });
    } else if (key === 'S') {
      if (surface) malformed++;
      const polarity = (body[1] ?? '').toUpperCase();
      if (!polarity) malformed++;
      surface = { index: featureIndex++, polarity, contours: [], broken: !polarity };
      contour = null;
    } else if (key === 'SE') {
      if (!surface) { malformed++; continue; }
      if (contour) { malformed++; surface.broken = true; contour = null; }
      if (!surface.broken && surface.contours.length) records.push({ kind: 'S', index: surface.index, polarity: surface.polarity, contours: surface.contours });
      surface = null; contour = null;
    } else if (key === 'OB') {
      if (!surface) { malformed++; continue; }
      if (surface.broken) continue;
      if (contour) { failSurface(); continue; }
      const x = num(body[1]), y = num(body[2]), type = (body[3] ?? 'I').toUpperCase();
      if (x === null || y === null || (type !== 'I' && type !== 'H')) { failSurface(); continue; }
      const start = { x, y };
      contour = { hole: type === 'H', points: [start], last: start };
    } else if (key === 'OS') {
      if (!surface) { malformed++; continue; }
      if (surface.broken) continue;
      const current = contour;
      if (!current) { failSurface(); continue; }
      const x = num(body[1]), y = num(body[2]);
      if (x === null || y === null) { failSurface(); continue; }
      if (x !== current.last.x || y !== current.last.y) current.points.push({ x, y });
      current.last = { x, y };
    } else if (key === 'OC') {
      if (!surface) { malformed++; continue; }
      if (surface.broken) continue;
      const current = contour;
      if (!current) { failSurface(); continue; }
      const endX = num(body[1]), endY = num(body[2]), cx = num(body[3]), cy = num(body[4]);
      const direction = (body[5] ?? '').toUpperCase();
      if (endX === null || endY === null || cx === null || cy === null || (direction !== 'Y' && direction !== 'N')) { failSurface(); continue; }
      const end = { x: endX, y: endY };
      arcPoints(current.last, end, { x: cx, y: cy }, direction === 'Y', current.points);
      current.last = end;
    } else if (key === 'OE') {
      if (!surface) { malformed++; continue; }
      if (surface.broken) { contour = null; continue; }
      const current = contour;
      if (!current) { failSurface(); continue; }
      const points = current.points, first = points[0], last = points[points.length - 1];
      if (points.length > 1 && Math.abs(first.x - last.x) < 1e-12 && Math.abs(first.y - last.y) < 1e-12) points.pop();
      if (points.length >= 3) surface.contours.push({ hole: current.hole, points });
      else malformed++;
      contour = null;
    } else if (key === 'T') { unread.texts++; featureIndex++; } // a text is a feature record too, so later FID numbers still line up
    else if (key === 'B') unread.other++;
    else if (!IGNORED_KEYWORDS.has(key)) unread.other++;
  }
  if (surface) { if (!surface.broken || contour) malformed++; }
  return { units, symbols, records, unread, malformed };
}

export interface ToolRecord { type: string; size: number | null }
export interface ToolFile { units?: OdbUnits; tools: ToolRecord[] }

/** Parses a drill tools file: "TOOLS { NUM= TYPE= DRILL_SIZE= }" blocks and the UNITS directive. */
export function parseTools(text: string): ToolFile {
  const tools: ToolRecord[] = [];
  let units: OdbUnits | undefined, current: { type: string; size: number | null } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    if (/^TOOLS\s*\{$/i.test(line)) { current = { type: '', size: null }; continue; }
    if (line === '}') { if (current) tools.push({ type: current.type.toUpperCase(), size: current.size }); current = null; continue; }
    if (!current) {
      const declaredUnits = unitsDirective(line);
      if (units === undefined && (declaredUnits === 'MM' || declaredUnits === 'INCH')) units = declaredUnits;
      continue;
    }
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim().toUpperCase(), value = line.slice(equals + 1).trim();
    if (key === 'TYPE') current.type = value;
    else if (key === 'DRILL_SIZE') current.size = num(value);
  }
  return { units, tools };
}

interface StandardSymbol { shape: 'round' | 'square' | 'rect' | 'oval' | 'roundrect'; a: number; b: number; r?: number }
/** Standard symbol by name: r<d>, s<side>, rect<w>x<h>, rect<w>x<h>xr<r> and oval<w>x<h> (sizes in 1/1000 of the file's units). */
export function standardSymbol(name: string | undefined): StandardSymbol | null {
  if (!name) return null;
  let match = /^r(\d+(?:\.\d+)?)$/.exec(name);
  if (match) return { shape: 'round', a: Number(match[1]), b: Number(match[1]) };
  match = /^s(\d+(?:\.\d+)?)$/.exec(name);
  if (match) return { shape: 'square', a: Number(match[1]), b: Number(match[1]) };
  match = /^rect(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)xr(\d+(?:\.\d+)?)$/.exec(name);
  if (match) return { shape: 'roundrect', a: Number(match[1]), b: Number(match[2]), r: Number(match[3]) };
  match = /^(rect|oval)(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(name);
  if (match) return { shape: match[1] === 'rect' ? 'rect' : 'oval', a: Number(match[2]), b: Number(match[3]) };
  return null;
}

/** Legacy orientation codes 0-3 (and 4-7 mirrored) turn a feature clockwise by code % 4 quarter turns. */
const DISCRETE_ANGLE = [0, 90, 180, 270] as const;

/**
 * A feature's angle in TRACE's convention: counter-clockwise degrees in [0, 360). ODB++ turns a feature clockwise by its angle and then
 * mirrors it in X when orientation code 9 is set (the rule odbpp.ts states for component rotation: clockwise, mirror after the turn). The
 * symbols read here are symmetric about their centre and both axes, so a clockwise turn by θ followed by the mirror has the same outline
 * as a counter-clockwise turn by +θ: a mirrored feature keeps the file's angle, an unmirrored one takes its negative. Right angles give the
 * same outline either way; other angles do not (odbpp-copper.test.ts pins both).
 */
export function traceAngle(angle: number, mirrored: boolean): number {
  const value = (((mirrored ? angle : -angle) % 360) + 360) % 360;
  return value === 0 ? 0 : value;
}

/** Plating of a hole from the tool types of its diameter: PLATED or VIA are plated, NON_PLATED not; any disagreement is unknown. */
export function platingOf(types: ReadonlySet<string>): DrillHole['plating'] {
  if (types.size === 0) return 'unknown';
  if (types.size === 1) {
    const [only] = types;
    return only === 'PLATED' ? 'plated' : only === 'NON_PLATED' ? 'non-plated' : only === 'VIA' ? 'via' : 'unknown';
  }
  return [...types].every(type => type === 'PLATED' || type === 'VIA') ? 'plated' : 'unknown';
}

/** One copper layer of the step: name, stack side and order (0 = top). */
export interface CopperLayerPlan { name: string; side: CopperLayerSide; order: number }
/** One silkscreen layer of the step: name, side and order. */
export interface SilkLayerPlan { name: string; side: 'top' | 'bottom'; order: number }
/** What the caller knows about the step's copper, silkscreen and drill layers. */
export interface CopperPlan {
  /** All copper layers in stack order. Older callers may omit this and set only top/bottom. */
  layers?: CopperLayerPlan[];
  top?: string; bottom?: string; drills: string[]; innerLayers: number;
  silks?: SilkLayerPlan[];
  /** Copper layer name -> feature index -> net name (from the eda/data FID records). */
  featureNets?: ReadonlyMap<string, ReadonlyMap<number, string>>;
}
/** Reads a layer file of the step as text (with its path for notes); undefined when the layer has no such file. */
export interface CopperLayerIO {
  read(layer: string, kind: 'features' | 'tools'): { file: string; text: string } | undefined;
  /** Units a file declares, else the product model's fallback (the caller records the fallback). */
  units(file: string, declared: OdbUnits | undefined): OdbUnits;
}
export interface CopperResult { copper?: BoardCopper; silk?: BoardSilk; notes: string[] }

const ringArea = (points: Point[]): number => {
  let twice = 0;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) twice += points[previous].x * points[index].y - points[index].x * points[previous].y;
  return twice / 2;
};
const containsPoint = (point: Point, ring: Point[]): boolean => {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const a = ring[index], b = ring[previous];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};
/** Turns the contours of one surface into filled polygons: each island gets the holes that lie inside it. */
function surfacePolygons(contours: SurfaceContour[], side: CopperSide, scale: number, layer?: string, net?: string): CopperPolygon[] {
  const scaled = (points: Point[]): Point[] => points.map(point => ({ x: point.x * scale, y: point.y * scale }));
  const islands: CopperPolygon[] = [];
  for (const contour of contours) {
    if (contour.hole || contour.points.length < 3) continue;
    const points = scaled(contour.points);
    if (ringArea(points) === 0) continue;
    islands.push({ side, ...(layer ? { layer } : {}), ...(net ? { net } : {}), points, holes: [] });
  }
  if (!islands.length) return [];
  for (const contour of contours) {
    if (!contour.hole || contour.points.length < 3) continue;
    const hole = scaled(contour.points);
    if (ringArea(hole) === 0) continue;
    if (islands.length === 1) { islands[0].holes!.push(hole); continue; }
    let target = islands[islands.length - 1], best = Infinity;
    for (const island of islands) {
      if (!containsPoint(hole[0], island.points)) continue;
      const area = Math.abs(ringArea(island.points));
      if (area < best) { best = area; target = island; }
    }
    target.holes!.push(hole);
  }
  return islands;
}

/** Reads the copper pads, lines, arcs, polygons, all copper layers, silkscreen and drill holes of one step. */
export function readCopper(plan: CopperPlan, io: CopperLayerIO): CopperResult {
  const notes: string[] = [];
  const copper: BoardCopper = { pads: [], lines: [], arcs: [], polygons: [], holes: [] };
  const silk: BoardSilk = { lines: [], arcs: [], polygons: [] };
  const skipped = { symbol: 0, orient: 0, negative: 0, malformed: 0, noPlating: 0, surfaces: 0, texts: 0, other: 0 };
  const layerPlans: CopperLayerPlan[] = plan.layers ?? [
    ...(plan.top ? [{ name: plan.top, side: 'top' as const, order: 0 }] : []),
    ...(plan.bottom && plan.bottom !== plan.top ? [{ name: plan.bottom, side: 'bottom' as const, order: 1 }] : []),
  ];
  const layerInfos: CopperLayerInfo[] = layerPlans.map(layer => ({ id: layer.name, name: layer.name, side: layer.side, order: layer.order }));
  if (layerInfos.length) copper.layers = layerInfos;
  const missing: string[] = [];
  for (const layerPlan of layerPlans) {
    const side: CopperSide = layerPlan.side === 'inner' ? 'both' : layerPlan.side;
    const read = io.read(layerPlan.name, 'features');
    if (!read) { if (layerPlan.side !== 'inner') missing.push(layerPlan.name); continue; }
    const file = parseFeatures(read.text);
    const scale = MM_PER_UNIT[io.units(read.file, file.units)];
    const nets = plan.featureNets?.get(layerPlan.name);
    skipped.malformed += file.malformed;
    skipped.surfaces += file.unread.surfaces; skipped.texts += file.unread.texts; skipped.other += file.unread.other;
    for (const record of file.records) {
      if (record.polarity === 'N') { skipped.negative++; continue; }
      if (record.polarity !== 'P') { skipped.malformed++; continue; }
      const net = nets?.get(record.index);
      if (record.kind === 'S') {
        const polygons = surfacePolygons(record.contours, side, scale, layerPlan.name, net);
        if (!polygons.length) skipped.malformed++;
        else copper.polygons.push(...polygons);
        continue;
      }
      const symbol = standardSymbol(file.symbols.get(record.sym));
      if (record.kind === 'P') {
        if (!symbol) { skipped.symbol++; continue; }
        let rotation: number, mirrored: boolean;
        if (record.orient === '8' || record.orient === '9') {
          if (record.angle === null) { skipped.malformed++; continue; }
          mirrored = record.orient === '9';
          rotation = traceAngle(record.angle, mirrored);
        } else if (/^[0-7]$/.test(record.orient)) {
          const code = Number(record.orient);
          mirrored = code >= 4;
          rotation = traceAngle(DISCRETE_ANGLE[code % 4], mirrored);
        } else { skipped.orient++; continue; }
        const pad: CopperPad = { side, layer: layerPlan.name, ...(net ? { net } : {}), x: record.x * scale, y: record.y * scale, shape: symbol.shape, width: symbol.a * scale / 1000, height: symbol.b * scale / 1000, rotation, mirrored };
        if (symbol.shape === 'roundrect') pad.cornerRadius = (symbol.r ?? 0) * scale / 1000;
        copper.pads.push(pad);
      } else if (record.kind === 'L') {
        if (!symbol || symbol.shape !== 'round') { skipped.symbol++; continue; }
        const line: CopperLine = { side, layer: layerPlan.name, ...(net ? { net } : {}), x1: record.x1 * scale, y1: record.y1 * scale, x2: record.x2 * scale, y2: record.y2 * scale, width: symbol.a * scale / 1000 };
        copper.lines.push(line);
      } else {
        if (!symbol || symbol.shape !== 'round') { skipped.symbol++; continue; }
        if (record.direction !== 'Y' && record.direction !== 'N') { skipped.malformed++; continue; }
        const arc: CopperArc = { side, layer: layerPlan.name, ...(net ? { net } : {}), x1: record.x1 * scale, y1: record.y1 * scale, x2: record.x2 * scale, y2: record.y2 * scale, cx: record.cx * scale, cy: record.cy * scale, width: symbol.a * scale / 1000, clockwise: record.direction === 'Y' };
        copper.arcs.push(arc);
      }
    }
  }
  const silks = plan.silks ?? [];
  const silkInfos: SilkLayerInfo[] = silks.map(layer => ({ id: layer.name, name: layer.name, side: layer.side, order: layer.order }));
  if (silkInfos.length) silk.layers = silkInfos;
  for (const silkPlan of silks) {
    const read = io.read(silkPlan.name, 'features');
    if (!read) continue;
    const file = parseFeatures(read.text);
    const scale = MM_PER_UNIT[io.units(read.file, file.units)];
    skipped.malformed += file.malformed;
    skipped.surfaces += file.unread.surfaces; skipped.texts += file.unread.texts; skipped.other += file.unread.other;
    for (const record of file.records) {
      if (record.polarity === 'N') { skipped.negative++; continue; }
      if (record.polarity !== 'P') { skipped.malformed++; continue; }
      if (record.kind === 'S') {
        const polygons = surfacePolygons(record.contours, silkPlan.side, scale, silkPlan.name);
        if (!polygons.length) skipped.malformed++;
        else silk.polygons.push(...polygons);
        continue;
      }
      if (record.kind === 'P') continue;
      const symbol = standardSymbol(file.symbols.get(record.sym));
      if (!symbol || symbol.shape !== 'round') { skipped.symbol++; continue; }
      if (record.kind === 'L') {
        silk.lines.push({ side: silkPlan.side, layer: silkPlan.name, x1: record.x1 * scale, y1: record.y1 * scale, x2: record.x2 * scale, y2: record.y2 * scale, width: symbol.a * scale / 1000 });
      } else {
        if (record.direction !== 'Y' && record.direction !== 'N') { skipped.malformed++; continue; }
        silk.arcs.push({ side: silkPlan.side, layer: silkPlan.name, x1: record.x1 * scale, y1: record.y1 * scale, x2: record.x2 * scale, y2: record.y2 * scale, cx: record.cx * scale, cy: record.cy * scale, width: symbol.a * scale / 1000, clockwise: record.direction === 'Y' });
      }
    }
  }
  for (const layer of plan.drills) {
    const read = io.read(layer, 'features');
    if (!read) { missing.push(layer); continue; }
    const file = parseFeatures(read.text);
    const scale = MM_PER_UNIT[io.units(read.file, file.units)];
    skipped.malformed += file.malformed;
    skipped.surfaces += file.unread.surfaces; skipped.texts += file.unread.texts; skipped.other += file.unread.other;
    const toolsRead = io.read(layer, 'tools');
    const tools = toolsRead ? parseTools(toolsRead.text) : null;
    const toolScale = tools ? MM_PER_UNIT[io.units(toolsRead!.file, tools.units)] / 1000 : 0;
    for (const record of file.records) {
      if (record.kind !== 'P') { skipped.other++; continue; }
      if (record.polarity !== 'P') { skipped.negative++; continue; }
      const symbol = standardSymbol(file.symbols.get(record.sym));
      if (!symbol || (symbol.shape !== 'round' && symbol.shape !== 'oval')) { skipped.symbol++; continue; }
      const orientOk = record.orient === '8' || record.orient === '9';
      if (symbol.shape === 'oval' && !orientOk) { skipped.orient++; continue; }
      if (orientOk && record.angle === null) { skipped.malformed++; continue; }
      const width = symbol.a * scale / 1000, height = symbol.b * scale / 1000;
      // Plating: the tools whose diameter (slots: their short side) equals the hole's.
      const target = symbol.shape === 'round' ? width : Math.min(width, height);
      const types = new Set<string>();
      // Legacy inch tool files round the mils to a few decimals, so the millimetre diameter can differ from the pad symbol by a fraction of a micrometre.
      if (tools) for (const tool of tools.tools) if (tool.size !== null && Math.abs(tool.size * toolScale - target) < 1e-4) types.add(tool.type);
      const plating = platingOf(types);
      if (plating === 'unknown') skipped.noPlating++;
      const hole: DrillHole = { x: record.x * scale, y: record.y * scale, shape: symbol.shape, width, height, rotation: orientOk ? traceAngle(record.angle ?? 0, record.orient === '9') : 0, plating };
      copper.holes.push(hole);
    }
  }
  const silkTotal = silk.lines.length + silk.arcs.length + silk.polygons.length;
  const total = copper.pads.length + copper.lines.length + copper.arcs.length + copper.polygons.length + copper.holes.length + silkTotal;
  if (total > COPPER_RECORD_LIMIT) {
    notes.push(`Copper and drill records exceed ${COPPER_RECORD_LIMIT}; no copper was read.`);
    return { notes };
  }
  const copperTotal = total - silkTotal;
  // Notes below describe copper that is read; a step without copper records returns no copper (and no notes at all).
  if (copperTotal === 0) return silkTotal > 0 ? { silk, notes } : { notes };
  if (layerInfos.length === 1 || (plan.top && !plan.bottom && layerInfos.length <= 1)) notes.push('The board has one copper layer; it is read as the top side.');
  notes.push(`Copper read from the copper and drill layers: ${copper.pads.length} pad(s), ${copper.lines.length} line(s), ${copper.arcs.length} arc(s), ${copper.polygons.length} polygon(s) and ${copper.holes.length} drilled hole(s). They are kept in the board data and drawn in the board view.`);
  if (silkTotal > 0) notes.push(`Silkscreen read from ${silkInfos.length} silkscreen layer(s): ${silk.lines.length} line(s), ${silk.arcs.length} arc(s) and ${silk.polygons.length} polygon(s). It is drawn in the board view.`);
  if (missing.length) notes.push(`No features file for ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', …' : ''}: the records of those layers are not read.`);
  const parts: string[] = [];
  if (skipped.symbol) parts.push(`${skipped.symbol} with an unsupported symbol`);
  if (skipped.orient) parts.push(`${skipped.orient} with an unsupported orientation code`);
  if (skipped.negative) parts.push(`${skipped.negative} negative (clear) feature(s)`);
  if (skipped.malformed) parts.push(`${skipped.malformed} malformed record(s)`);
  if (parts.length) notes.push(`Copper features not read: ${parts.join(', ')}.`);
  const unread: string[] = [];
  if (skipped.surfaces) unread.push(`${skipped.surfaces} surface (pour) record(s)`);
  if (skipped.texts) unread.push(`${skipped.texts} text record(s)`);
  if (skipped.other) unread.push(`${skipped.other} other record(s)`);
  if (unread.length) notes.push(`Not read: ${unread.join(', ')} in the copper and drill layers.`);
  if (skipped.noPlating) notes.push(`${skipped.noPlating} drill hole(s) have no clear plating: their diameter matches tools of different types, or no tool.`);
  return { copper, ...(silkTotal > 0 ? { silk } : {}), notes };
}
