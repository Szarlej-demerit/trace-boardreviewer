/*
 * Original TRACE adapter, MIT. Format reference: EDIF 2.0.0 (Electronic Design Interchange Format), schematic view with
 * instances, library cells/views, ports, figures and nets. EDIF coordinates are Y-up and scaled by the library's
 * DISTANCE numberDefinition; the model is millimetres, Y down. Connectivity is declared by the file's nets/joined
 * port references, never guessed from crossing wires. Library pin numbers and references come from the file's
 * back-annotation (viewMap) when it carries one (Xpedition/PADS writes the current board annotation there).
 */
import { boundText } from '../bounded-text';
import { sourceBaseName } from '../formats/source-name';
import {
  SCHEMATIC_LIMITS, SchematicError,
  type SchBounds, type SchDeclaredNet, type SchDiagnostic, type SchField, type SchGraphic, type SchLabel, type SchPin, type SchPinType, type SchProperty,
  type SchPoint, type SchJunction, type Schematic, type SchematicErrorCode, type SchematicParser, type SchSheetDef, type SchSheetInstance, type SchSymbol, type SchWire,
} from './model';
import { isAtom, isList, readSexpr } from './sexpr';
import type { SexprList, SexprNode } from './sexpr';

const FORMAT = 'edif' as const;
const MAX_DIAGNOSTICS = 2000;
const LINE_WIDTH_MM = 0.2;
const DEFAULT_TEXT_HEIGHT_EDIF = 350000; // 3.5 mm in the 10 nm EDIF distance unit
const fail = (message: string, code: SchematicErrorCode = 'INVALID_FORMAT') => new SchematicError(message, code, FORMAT);
const fold = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const snap = (value: number) => Math.round(value * 1e6) / 1e6 + 0;

class Diags {
  readonly items: SchDiagnostic[] = [];
  private dropped = 0;
  add(severity: SchDiagnostic['severity'], code: string, message: string, extra: Partial<SchDiagnostic> = {}): void {
    if (this.items.length >= MAX_DIAGNOSTICS) { this.dropped++; return; }
    this.items.push({ severity, code, message: boundText(message), ...extra });
  }
  finish(): SchDiagnostic[] {
    if (this.dropped) this.items.push({ severity: 'info', code: 'DIAGNOSTICS_TRUNCATED', message: `${this.dropped} further diagnostics were omitted.` });
    return this.items;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// S-expression accessors (EDIF keywords are matched case-insensitively)
// ---------------------------------------------------------------------------------------------------------------

const tag = (node: SexprNode | undefined): string | undefined => {
  if (!node || !isList(node)) return undefined;
  const first = node.items[0];
  return first && isAtom(first) ? first.value.toLowerCase() : undefined;
};
const kids = (node: SexprNode | undefined, name: string): SexprList[] => {
  if (!node || !isList(node)) return [];
  const out: SexprList[] = [];
  for (const item of node.items) if (isList(item) && tag(item) === name) out.push(item);
  return out;
};
const kid = (node: SexprNode | undefined, name: string): SexprList | undefined => kids(node, name)[0];
const atoms = (node: SexprNode | undefined): string[] => node && isAtom(node) ? [node.value] : [];

/** Names a name/rename node carries: [internal, display] where both exist. */
function namesOf(node: SexprNode | undefined): string[] {
  if (!node) return [];
  if (isAtom(node)) return [node.value];
  const head = tag(node);
  if (head === 'rename') return node.items.slice(1).flatMap(namesOf);
  if (head === 'name' || head === 'stringdisplay') return namesOf(node.items[1]);
  if (head === 'cellref' || head === 'libraryref' || head === 'viewref' || head === 'instanceref' || head === 'portref') return namesOf(node.items[1]);
  return [];
}
const identifierOf = (node: SexprNode | undefined): string => namesOf(node)[0] ?? '';
const displayOf = (node: SexprNode | undefined): string => { const names = namesOf(node); return names[names.length - 1] ?? ''; };

/** Text carried by a string / stringDisplay / name / rename / designator node. */
function textOf(node: SexprNode | undefined): string {
  if (!node) return '';
  if (isAtom(node)) return node.value;
  const head = tag(node);
  if (head === 'string' || head === 'stringdisplay' || head === 'name' || head === 'designator') {
    const target = node.items[1];
    if (target !== undefined) return textOf(target);
    return '';
  }
  if (head === 'rename') {
    for (let i = node.items.length - 1; i >= 1; i--) { const text = textOf(node.items[i]); if (text) return text; }
    return '';
  }
  if (head === 'property') return textOf(kid(node, 'string'));
  return node.items[1] !== undefined ? textOf(node.items[1]) : '';
}

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function numeric(text: string | undefined): number | null {
  if (text === undefined || !NUMBER.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}
function edifNumber(node: SexprNode | undefined): number | null {
  if (!node) return null;
  if (isAtom(node)) return numeric(node.value);
  if (tag(node) === 'e') {
    const mantissa = edifNumber(node.items[1]), exponent = edifNumber(node.items[2]);
    return mantissa !== null && exponent !== null ? mantissa * 10 ** exponent : null;
  }
  return null;
}

interface RawPoint { x: number; y: number }
function pointOf(node: SexprNode | undefined): RawPoint | null {
  if (!node || !isList(node) || tag(node) !== 'pt') return null;
  const x = edifNumber(node.items[1]), y = edifNumber(node.items[2]);
  return x === null || y === null ? null : { x, y };
}
function pointList(node: SexprNode | undefined): RawPoint[] {
  const list = kid(node, 'pointlist');
  if (!list) return [];
  return kids(list, 'pt').map(pointOf).filter((p): p is RawPoint => p !== null);
}

// ---------------------------------------------------------------------------------------------------------------
// Display nodes: EDIF text placement and visibility
// ---------------------------------------------------------------------------------------------------------------

type TextAnchor = 'start' | 'middle' | 'end';
type TextVertical = 'lower' | 'center' | 'upper';
interface TextDisplay {
  origin: RawPoint;
  visible: boolean;
  anchor: TextAnchor;
  vertical: TextVertical;
  angle: number;
  sizeRaw: number;
  group: string;
}
interface FigureGroupDefaults { textHeight?: number }
type FigureGroups = ReadonlyMap<string, FigureGroupDefaults>;

function boolOf(node: SexprNode | undefined): boolean | null {
  if (!node) return null;
  if (isAtom(node)) {
    const value = node.value.toLowerCase();
    return value === 'true' ? true : value === 'false' ? false : null;
  }
  if (isList(node)) for (const item of node.items) { const found = boolOf(item); if (found !== null) return found; }
  return null;
}

/** First display node below `node` (a stringDisplay, name, designator or property wraps its display). */
function findDisplay(node: SexprNode | undefined): SexprList | undefined {
  if (!node || !isList(node)) return undefined;
  for (const item of node.items) {
    if (!isList(item)) continue;
    if (tag(item) === 'display') return item;
    const nested = findDisplay(item);
    if (nested) return nested;
  }
  return undefined;
}

function parseDisplay(node: SexprList | undefined, groups: FigureGroups): TextDisplay | undefined {
  if (!node) return undefined;
  const override = kid(node, 'figuregroupoverride');
  const group = (override ? textOf(override.items[1]) : '').trim().toUpperCase() || 'ATTRIBUTE';
  const overrideHeight = edifNumber(kid(override, 'textheight')?.items[1]);
  const sizeRaw = overrideHeight ?? groups.get(group)?.textHeight ?? DEFAULT_TEXT_HEIGHT_EDIF;
  const visible = boolOf(kid(override, 'visible')) ?? boolOf(kid(node, 'visible')) ?? true;
  const justify = textOf(kid(node, 'justify')).trim().toUpperCase();
  const anchor: TextAnchor = justify.endsWith('LEFT') ? 'start' : justify.endsWith('RIGHT') ? 'end' : 'middle';
  const vertical: TextVertical = justify.startsWith('LOWER') ? 'lower' : justify.startsWith('UPPER') ? 'upper' : 'center';
  const orientation = (identifierOf(kid(node, 'orientation')?.items[1]) || 'R0').toUpperCase();
  const angle = orientation === 'R90' ? 90 : orientation === 'R180' ? 180 : orientation === 'R270' ? 270 : 0;
  const origin = pointOf(kid(kid(node, 'origin'), 'pt'));
  if (!origin) return undefined;
  return { origin, visible, anchor, vertical, angle, sizeRaw, group };
}

function readFigureGroups(libraryNode: SexprList): FigureGroups {
  const groups = new Map<string, FigureGroupDefaults>();
  const technology = kid(libraryNode, 'technology');
  for (const group of kids(technology, 'figuregroup')) {
    const name = (textOf(group.items[1]) || displayOf(group.items[1])).trim().toUpperCase();
    if (!name) continue;
    const textHeight = edifNumber(kid(group, 'textheight')?.items[1]);
    groups.set(name, textHeight === null ? {} : { textHeight });
  }
  return groups;
}

interface PropertyValue { keys: string[]; label: string; value: string; display?: TextDisplay }
function parseProperty(node: SexprList, groups?: FigureGroups): PropertyValue | null {
  const name = node.items[1];
  if (!name) return null;
  const keys = [...new Set([...namesOf(name).map(fold), ...atoms(name).map(fold)])].filter(Boolean);
  const label = displayOf(name) || identifierOf(name);
  const stringNode = kid(node, 'string');
  const value = textOf(stringNode);
  const displayNode = stringNode ? findDisplay(stringNode) : undefined;
  const display = displayNode && groups ? parseDisplay(displayNode, groups) : undefined;
  return { keys, label, value, ...(display ? { display } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms and numbers
// ---------------------------------------------------------------------------------------------------------------

interface Matrix { a: number; b: number; c: number; d: number }
const MATRIX: Readonly<Record<string, Matrix>> = Object.freeze({
  R0: { a: 1, b: 0, c: 0, d: 1 },
  R90: { a: 0, b: -1, c: 1, d: 0 },
  R180: { a: -1, b: 0, c: 0, d: -1 },
  R270: { a: 0, b: 1, c: -1, d: 0 },
  MX: { a: 1, b: 0, c: 0, d: -1 },
  MY: { a: -1, b: 0, c: 0, d: 1 },
  MXR90: { a: 0, b: 1, c: 1, d: 0 },
  MYR90: { a: 0, b: -1, c: -1, d: 0 },
});
interface Transform extends Matrix { ox: number; oy: number; orientation: string }
const IDENTITY: Transform = { ...MATRIX.R0!, ox: 0, oy: 0, orientation: 'R0' };
function parseTransform(node: SexprNode | undefined): Transform {
  if (!node || !isList(node)) return IDENTITY;
  const orientationNode = kid(node, 'orientation');
  const orientation = (orientationNode ? identifierOf(orientationNode.items[1]) : 'R0').toUpperCase();
  const matrix = MATRIX[orientation];
  if (!matrix) throw fail(`EDIF transform has an unsupported orientation "${orientation.slice(0, 32)}".`, 'UNSUPPORTED_VARIANT');
  const origin = kid(kid(node, 'origin'), 'pt');
  const ox = edifNumber(origin?.items[1]), oy = edifNumber(origin?.items[2]);
  if ((origin && (ox === null || oy === null)) || (node && kid(node, 'origin') && !origin)) throw fail('EDIF transform origin is not a valid point.');
  return { ...matrix, ox: ox ?? 0, oy: oy ?? 0, orientation };
}

/** Scale of one EDIF distance unit in millimetres (the SI distance unit is the metre; xDX uses 10 nm units). */
function distanceScaleMm(library: SexprList, diag: Diags): number {
  const numberDefinition = kid(kid(library, 'technology'), 'numberdefinition');
  for (const scale of kids(numberDefinition, 'scale')) {
    const unit = kid(scale, 'unit');
    if (!unit || fold(identifierOf(unit.items[1]) || displayOf(unit.items[1])) !== 'distance') continue;
    const values = scale.items.slice(1).filter(item => tag(item) !== 'unit').map(edifNumber).filter((value): value is number => value !== null);
    if (values.length >= 2 && values[0] !== 0 && values[1] > 0) return values[0] * values[1] * 1000;
    if (values.length === 1 && values[0] > 0) return values[0] * 1000;
  }
  diag.add('warning', 'EDIF_UNITS_DEFAULT', 'The EDIF library has no DISTANCE scale; coordinates are read as millimetres.');
  return 1;
}

// ---------------------------------------------------------------------------------------------------------------
// Library cells and views
// ---------------------------------------------------------------------------------------------------------------

const PIN_TYPE: Readonly<Record<string, SchPinType>> = {
  input: 'input', output: 'output', inout: 'bidirectional', tri_state: 'tri_state', tristate: 'tri_state', passive: 'passive',
  unspecified: 'unspecified', power_in: 'power_in', power_out: 'power_out', open_collector: 'open_collector', open_emitter: 'open_emitter',
  no_connect: 'no_connect', nc: 'no_connect',
};

interface PortLocal { at: RawPoint; body: RawPoint }
interface PortText { name: string; text: string; display: TextDisplay }
interface ViewPort {
  aliases: string[]; display: string; number: string; type: SchPinType; properties: PropertyValue[];
  local?: PortLocal; showName?: boolean; showNumber?: boolean; nameSizeRaw?: number; numberSizeRaw?: number; texts?: PortText[];
}
type ViewFigure = { kind: 'poly'; group: string; points: RawPoint[] } | { kind: 'circle'; group: string; center: RawPoint; radius: number } | { kind: 'rect'; group: string; min: RawPoint; max: RawPoint };
interface CellView {
  node: SexprList;
  libraryNames: string[]; cellNames: string[]; viewNames: string[];
  display: string;
  viewType: string;
  designatorPrefix: string;
  ports: ViewPort[];
  properties: PropertyValue[];
  figures: ViewFigure[];
  bbox: { min: RawPoint; max: RawPoint } | null;
}

function arcNodes(node: SexprNode | undefined): SexprList[] {
  if (!node || !isList(node)) return [];
  if (tag(node) === 'arc') return [node];
  const out: SexprList[] = [];
  for (const item of node.items) out.push(...arcNodes(item));
  return out;
}

/** Sample the circular arc through three EDIF points (start, a point on the arc, end) into a polyline. */
function sampleArc(first: RawPoint, through: RawPoint, last: RawPoint): RawPoint[] | null {
  const d = 2 * (first.x * (through.y - last.y) + through.x * (last.y - first.y) + last.x * (first.y - through.y));
  if (Math.abs(d) < 1e-6) return null;
  const a2 = first.x * first.x + first.y * first.y, b2 = through.x * through.x + through.y * through.y, c2 = last.x * last.x + last.y * last.y;
  const cx = (a2 * (through.y - last.y) + b2 * (last.y - first.y) + c2 * (first.y - through.y)) / d;
  const cy = (a2 * (last.x - through.x) + b2 * (first.x - last.x) + c2 * (through.x - first.x)) / d;
  const radius = Math.hypot(first.x - cx, first.y - cy);
  if (!(radius > 1e-9)) return null;
  const a0 = Math.atan2(first.y - cy, first.x - cx), am = Math.atan2(through.y - cy, through.x - cx), a1 = Math.atan2(last.y - cy, last.x - cx);
  const norm = (angle: number): number => { let value = angle % (Math.PI * 2); if (value < 0) value += Math.PI * 2; return value; };
  let sweep = norm(a1 - a0);
  if (norm(am - a0) > sweep) sweep -= Math.PI * 2;
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 16)));
  const points: RawPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    if (i === 0) points.push({ x: first.x, y: first.y });
    else if (i === steps) points.push({ x: last.x, y: last.y });
    else {
      const angle = a0 + sweep * i / steps;
      points.push({ x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius });
    }
  }
  return points;
}

/** Figures of one EDIF figure node: path, circle, rectangle and openShape/curve arcs (sampled to polylines). */
function figuresOf(node: SexprList): ViewFigure[] {
  let group = '';
  const second = node.items[1];
  if (second && isAtom(second)) group = second.value.toUpperCase();
  else if (second && isList(second) && tag(second) === 'figuregroupoverride') group = (textOf(second.items[1]) || '').toUpperCase();
  const override = kid(node, 'figuregroupoverride');
  if (override) group = (textOf(override.items[1]) || group).toUpperCase();
  const path = kid(node, 'path');
  if (path) {
    const points = pointList(path);
    return points.length >= 2 ? [{ kind: 'poly', group, points }] : [];
  }
  const circle = kid(node, 'circle');
  if (circle) {
    // EDIF 2.0 circle takes two points on a diameter (verified against the bounding boxes of real symbols).
    const first = pointOf(circle.items[1]), secondPoint = pointOf(circle.items[2]);
    if (first && secondPoint) {
      const center = { x: (first.x + secondPoint.x) / 2, y: (first.y + secondPoint.y) / 2 };
      const radius = Math.hypot(secondPoint.x - first.x, secondPoint.y - first.y) / 2;
      if (radius > 0) return [{ kind: 'circle', group, center, radius }];
    }
  }
  const rectangle = kid(node, 'rectangle');
  if (rectangle) {
    const first = pointOf(rectangle.items[1]), secondPoint = pointOf(rectangle.items[2]);
    if (first && secondPoint) return [{ kind: 'rect', group, min: { x: Math.min(first.x, secondPoint.x), y: Math.min(first.y, secondPoint.y) }, max: { x: Math.max(first.x, secondPoint.x), y: Math.max(first.y, secondPoint.y) } }];
  }
  const out: ViewFigure[] = [];
  for (const arc of arcNodes(node)) {
    const first = pointOf(arc.items[1]), through = pointOf(arc.items[2]), last = pointOf(arc.items[3]);
    if (!first || !through || !last) continue;
    const points = sampleArc(first, through, last);
    if (points && points.length >= 2) out.push({ kind: 'poly', group: group || 'ARC', points });
  }
  return out;
}

function readCellView(libraryNames: string[], cellNames: string[], cellDisplay: string, view: SexprList, groups: FigureGroups): CellView {
  const viewNames = namesOf(view.items[1]);
  const viewType = (textOf(kid(view, 'viewtype')) || '').toUpperCase();
  const iface = kid(view, 'interface');
  const designatorPrefix = textOf(kid(iface, 'designator'));
  const properties = kids(iface, 'property').map(node => parseProperty(node)).filter((p): p is PropertyValue => p !== null);
  const ports: ViewPort[] = [];
  for (const portNode of kids(iface, 'port')) {
    const aliases = [...new Set(namesOf(portNode.items[1]).map(fold))];
    const display = displayOf(portNode.items[1]) || identifierOf(portNode.items[1]);
    const direction = textOf(kid(portNode, 'direction')).toLowerCase();
    const portProperties = kids(portNode, 'property').map(node => parseProperty(node)).filter((p): p is PropertyValue => p !== null);
    ports.push({ aliases, display, number: textOf(kid(portNode, 'designator')) || display, type: PIN_TYPE[direction] ?? 'unspecified', properties: portProperties });
  }
  const aliasPort = (aliases: readonly string[]): ViewPort | undefined => {
    for (const alias of aliases) for (const port of ports) if (port.aliases.includes(alias)) return port;
    return undefined;
  };
  const symbol = kid(iface, 'symbol');
  for (const implementation of kids(symbol, 'portimplementation')) {
    const nameNode = kid(implementation, 'name');
    const port = aliasPort(namesOf(nameNode).map(fold));
    if (!port) continue;
    const connect = kid(implementation, 'connectlocation');
    const dot = kids(connect, 'figure').flatMap(figure => kids(figure, 'dot'))[0];
    const at = pointOf(kid(dot, 'pt'));
    const pinPath = kids(implementation, 'figure').map(figure => kid(figure, 'path')).find((path): path is SexprList => !!path);
    const body = pinPath ? pointList(pinPath)[0] : undefined;
    if (at) port.local = { at, body: body ?? at };
    const nameDisplayNode = findDisplay(nameNode);
    const nameDisplay = nameDisplayNode ? parseDisplay(nameDisplayNode, groups) : undefined;
    if (nameDisplay) { port.showName = nameDisplay.visible; port.nameSizeRaw = nameDisplay.sizeRaw; }
    const keywordDisplay = kids(implementation, 'keyworddisplay').find(item => textOf(item.items[1]).trim().toLowerCase() === 'designator');
    const numberDisplayNode = keywordDisplay ? findDisplay(keywordDisplay) : undefined;
    const numberDisplay = numberDisplayNode ? parseDisplay(numberDisplayNode, groups) : undefined;
    if (numberDisplay) { port.showNumber = numberDisplay.visible; port.numberSizeRaw = numberDisplay.sizeRaw; }
    const texts: PortText[] = [];
    for (const propertyDisplay of kids(implementation, 'propertydisplay')) {
      const propertyName = propertyDisplay.items[1];
      if (!propertyName) continue;
      const keys = [...new Set([...namesOf(propertyName).map(fold), ...atoms(propertyName).map(fold)])].filter(Boolean);
      const property = port.properties.find(item => item.keys.some(key => keys.includes(key)));
      const text = property?.value.trim();
      if (!property || !text) continue;
      const displayNode = findDisplay(propertyDisplay);
      const display = displayNode ? parseDisplay(displayNode, groups) : undefined;
      if (!display || !display.visible) continue;
      texts.push({ name: property.label || displayOf(propertyName) || keys[0] || 'Property', text, display });
    }
    if (texts.length) port.texts = texts;
  }
  const contents = kid(view, 'contents');
  const figures: ViewFigure[] = [];
  const sourceFigures = symbol ? kids(symbol, 'figure') : contents ? kids(contents, 'figure') : [];
  for (const figure of sourceFigures) {
    for (const parsed of figuresOf(figure)) {
      if (symbol && (parsed.group === 'PIN' || parsed.group === 'ATTRIBUTE')) continue;
      figures.push(parsed);
    }
  }
  let bbox: CellView['bbox'] = null;
  const boundingBox = (symbol && kid(symbol, 'boundingbox')) || (contents && kid(contents, 'boundingbox'));
  const rectangle = kid(boundingBox, 'rectangle');
  if (rectangle) {
    const p1 = pointOf(rectangle.items[1]), p2 = pointOf(rectangle.items[2]);
    if (p1 && p2) bbox = { min: { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y) }, max: { x: Math.max(p1.x, p2.x), y: Math.max(p1.y, p2.y) } };
  }
  return { node: view, libraryNames, cellNames, viewNames, display: cellDisplay, viewType, designatorPrefix, ports, properties, figures, bbox };
}

function intersects(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a.map(fold));
  return b.some(value => set.has(fold(value)));
}

// ---------------------------------------------------------------------------------------------------------------
// Electrical junction dots from the wire geometry of one declared net
// ---------------------------------------------------------------------------------------------------------------

interface NetSegment { a: SchPoint; b: SchPoint }
interface JunctionCandidate { x: number; y: number; dirs: Set<string> }

const JUNCTION_EPS = 0.01; // mm
const coordinateBucket = (value: number): number => Math.round(value * 1000);
const directionKey = (dx: number, dy: number): string => {
  const length = Math.hypot(dx, dy);
  if (!(length > 1e-9)) return '';
  return `${Math.round(dx / length * 1000)},${Math.round(dy / length * 1000)}`;
};

/**
 * A dot belongs where three or more wire branches of the SAME net meet at a point (a T or a four-way junction).
 * Two wires ending at the same point form a corner and a crossing of wires from different nets is not a connection;
 * both are left without a dot. Segments are split at junctions by the EDIF writer (the PADS/xDX convention), and a
 * wire ending on the interior of another wire is handled too.
 */
function junctionsOfNet(segments: readonly NetSegment[]): SchPoint[] {
  const points = new Map<string, JunctionCandidate>();
  const pointFor = (x: number, y: number): JunctionCandidate => {
    const key = `${coordinateBucket(x)},${coordinateBucket(y)}`;
    let point = points.get(key);
    if (!point) { point = { x, y, dirs: new Set() }; points.set(key, point); }
    return point;
  };
  const addDirection = (point: JunctionCandidate, dx: number, dy: number): void => {
    const key = directionKey(dx, dy);
    if (key) point.dirs.add(key);
  };
  for (const segment of segments) {
    const a = pointFor(segment.a.x, segment.a.y), b = pointFor(segment.b.x, segment.b.y);
    addDirection(a, segment.b.x - segment.a.x, segment.b.y - segment.a.y);
    addDirection(b, segment.a.x - segment.b.x, segment.a.y - segment.b.y);
  }
  const all = [...points.values()];
  const addThrough = (point: JunctionCandidate, dx: number, dy: number): void => {
    addDirection(point, dx, dy); addDirection(point, -dx, -dy);
  };
  const byY = new Map<number, JunctionCandidate[]>();
  const byX = new Map<number, JunctionCandidate[]>();
  for (const point of all) {
    const yKey = coordinateBucket(point.y), xKey = coordinateBucket(point.x);
    const ys = byY.get(yKey); if (ys) ys.push(point); else byY.set(yKey, [point]);
    const xs = byX.get(xKey); if (xs) xs.push(point); else byX.set(xKey, [point]);
  }
  for (const list of byY.values()) list.sort((a, b) => a.x - b.x);
  for (const list of byX.values()) list.sort((a, b) => a.y - b.y);
  const addInterior = (list: readonly JunctionCandidate[] | undefined, axis: 'x' | 'y', from: number, to: number, dx: number, dy: number): void => {
    if (!list) return;
    const low = from + JUNCTION_EPS, high = to - JUNCTION_EPS;
    if (high <= low) return;
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid][axis] < low) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < list.length && list[i][axis] <= high; i++) addThrough(list[i], dx, dy);
  };
  for (const segment of segments) {
    const dx = segment.b.x - segment.a.x, dy = segment.b.y - segment.a.y;
    if (Math.abs(dy) <= JUNCTION_EPS) {
      const yKey = coordinateBucket((segment.a.y + segment.b.y) / 2);
      addInterior(byY.get(yKey), 'x', Math.min(segment.a.x, segment.b.x), Math.max(segment.a.x, segment.b.x), dx, dy);
    } else if (Math.abs(dx) <= JUNCTION_EPS) {
      const xKey = coordinateBucket((segment.a.x + segment.b.x) / 2);
      addInterior(byX.get(xKey), 'y', Math.min(segment.a.y, segment.b.y), Math.max(segment.a.y, segment.b.y), dx, dy);
    } else {
      // Rare diagonal wire: check the net's points against its interior.
      const length2 = dx * dx + dy * dy;
      for (const point of all) {
        const t = ((point.x - segment.a.x) * dx + (point.y - segment.a.y) * dy) / length2;
        if (t <= 0 || t >= 1) continue;
        const distance = Math.abs((point.x - segment.a.x) * dy - (point.y - segment.a.y) * dx) / Math.sqrt(length2);
        if (distance <= JUNCTION_EPS) addThrough(point, dx, dy);
      }
    }
  }
  return all.filter(point => point.dirs.size >= 3)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map(point => ({ x: snap(point.x), y: snap(point.y) }));
}

// ---------------------------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------------------------

export const parseEdifSch: SchematicParser = (input): Schematic | null => {
  const text = new TextDecoder().decode(input.data).replace(/^\s+/, '');
  if (!/^\(\s*edif(?:\s|\(|$)/i.test(text)) return null;
  let root: SexprList;
  try {
    root = readSexpr(text, { maxChars: 64 * 1024 * 1024, maxDepth: SCHEMATIC_LIMITS.maxNestingDepth, maxNodes: SCHEMATIC_LIMITS.maxExpression }).root;
  } catch (error) {
    if (error instanceof SchematicError) throw new SchematicError(error.message, error.code, FORMAT);
    throw error;
  }
  if (tag(root) !== 'edif') return null;
  const version = kid(root, 'edifversion');
  if (version) {
    const major = edifNumber(version.items[1]);
    if (major === null || major !== 2) throw fail(`EDIF version ${version.items.slice(1).map(item => textOf(item)).join('.')} is not supported (EDIF 2.0 is required).`, 'UNSUPPORTED_VARIANT');
  }

  const diag = new Diags();
  const libraries: Array<{ node: SexprList; names: string[]; figureGroups: FigureGroups; cells: Array<{ node: SexprList; names: string[]; display: string; views: CellView[] }> }> = [];
  for (const libraryNode of kids(root, 'library')) {
    const libraryNames = namesOf(libraryNode.items[1]);
    const figureGroups = readFigureGroups(libraryNode);
    const cells: Array<{ node: SexprList; names: string[]; display: string; views: CellView[] }> = [];
    for (const cellNode of kids(libraryNode, 'cell')) {
      const cellNames = namesOf(cellNode.items[1]);
      const cellDisplay = displayOf(cellNode.items[1]) || identifierOf(cellNode.items[1]);
      const views = kids(cellNode, 'view').map(viewNode => readCellView(libraryNames, cellNames, cellDisplay, viewNode, figureGroups));
      cells.push({ node: cellNode, names: cellNames, display: cellDisplay, views });
    }
    libraries.push({ node: libraryNode, names: libraryNames, figureGroups, cells });
  }

  const design = kid(root, 'design');
  if (!design) throw fail('EDIF has no design section.');
  const designCellRef = kid(design, 'cellref');
  if (!designCellRef) throw fail('EDIF design has no cellRef.');
  const designCellNames = namesOf(designCellRef.items[1]);
  const designLibRef = kid(designCellRef, 'libraryref');
  const designLibNames = namesOf(designLibRef?.items[1]);
  const designLibrary = libraries.find(library => designLibNames.length ? intersects(library.names, designLibNames) : designLibNames.length === 0);
  if (!designLibrary) throw fail(`EDIF design refers to library "${(designLibNames[0] ?? '').slice(0, 64)}", which is not in the file.`);
  const designCell = designLibrary.cells.find(cell => intersects(cell.names, designCellNames));
  if (!designCell) throw fail(`EDIF design refers to cell "${(designCellNames[0] ?? '').slice(0, 64)}", which is not in the file.`);
  const schematicViews = designCell.views.filter(view => view.viewType === 'SCHEMATIC');
  if (!schematicViews.length) throw fail(`EDIF cell "${displayOf(designCell.node.items[1]) || 'design'}" has no SCHEMATIC view.`, 'UNSUPPORTED_VARIANT');
  const view = schematicViews[0]!;
  if (schematicViews.length > 1) diag.add('info', 'EDIF_EXTRA_VIEWS', `${schematicViews.length - 1} further SCHEMATIC view(s) of the design cell were ignored.`);
  const unitMm = distanceScaleMm(designLibrary.node, diag);
  const pageGroups = designLibrary.figureGroups;
  const viewContents = kid(view.node, 'contents');
  const pages = kids(viewContents, 'page');
  if (!pages.length) throw fail('The EDIF schematic view has no page.');
  if (pages.length > SCHEMATIC_LIMITS.maxSheetDefs) {
    throw fail(`The EDIF schematic has more than ${SCHEMATIC_LIMITS.maxSheetDefs} pages.`, 'LIMIT_EXCEEDED');
  }

  // EDIF is Y-up from the bottom-left of the sheet; the model is Y-down from the top-left, inside the same page.
  const pointToModel = (point: RawPoint, pageHeightRaw: number, transform: Transform = IDENTITY): SchPoint => {
    const x = transform.a * point.x + transform.b * point.y + transform.ox;
    const y = transform.c * point.x + transform.d * point.y + transform.oy;
    const result = { x: snap(x * unitMm), y: snap((pageHeightRaw - y) * unitMm) };
    if (Math.abs(result.x) > SCHEMATIC_LIMITS.maxCoordinateMm || Math.abs(result.y) > SCHEMATIC_LIMITS.maxCoordinateMm) {
      throw fail(`EDIF coordinate (${result.x}, ${result.y}) mm exceeds the ${SCHEMATIC_LIMITS.maxCoordinateMm} mm limit.`, 'LIMIT_EXCEEDED');
    }
    return result;
  };

  const file = sourceBaseName(input.name, input.platform);
  const stem = file.replace(/\.[^.]*$/, '') || 'schematic';
  const multiPage = pages.length > 1;

  // Back-annotation (viewMap): current board references, values and pin numbers.
  const findViewMap = (node: SexprNode | undefined): SexprList | undefined => {
    if (!node || !isList(node)) return undefined;
    for (const item of node.items) {
      if (isList(item) && tag(item) === 'viewmap') return item;
      const nested = findViewMap(item);
      if (nested) return nested;
    }
    return undefined;
  };
  const viewMap = findViewMap(designCell.node);
  const backInstances = new Map<string, { designator?: string; properties: PropertyValue[] }>();
  for (const annotation of kids(viewMap, 'instancebackannotate')) {
    const ref = kid(annotation, 'instanceref');
    const instanceId = identifierOf(ref?.items[1]).toLowerCase();
    if (!instanceId) continue;
    const designator = textOf(kid(annotation, 'designator'));
    const properties = kids(annotation, 'property').map(node => parseProperty(node)).filter((p): p is PropertyValue => p !== null);
    backInstances.set(instanceId, { ...(designator ? { designator } : {}), properties });
  }
  const backPorts = new Map<string, string>();
  for (const annotation of kids(viewMap, 'portbackannotate')) {
    const portRef = kid(annotation, 'portref');
    if (!portRef) continue;
    const instanceId = identifierOf(kid(portRef, 'instanceref')?.items[1]).toLowerCase();
    const designator = textOf(kid(annotation, 'designator'));
    if (!instanceId || !designator) continue;
    for (const alias of namesOf(portRef.items[1])) backPorts.set(`${instanceId}|${fold(alias)}`, designator);
  }

  const findView = (libraryNames: string[], cellNames: string[], viewNames: string[]): CellView | undefined => {
    for (const library of libraries) {
      if (!intersects(library.names, libraryNames)) continue;
      for (const cell of library.cells) {
        if (!intersects(cell.names, cellNames)) continue;
        for (const candidate of cell.views) if (intersects(candidate.viewNames, viewNames)) return candidate;
      }
    }
    return undefined;
  };

  // Off-page connectors and renamed nets map internal EDIF identifiers (where '+'/'-' are encoded, e.g. 053/055)
  // to the names the schematic actually prints (e.g. SENSE_SW_VCORE+).
  const designNameMap = new Map<string, string>();
  const rememberName = (node: SexprNode | undefined): void => {
    if (!node) return;
    const internal = identifierOf(node), display = displayOf(node);
    if (internal && display && internal !== display) {
      const key = fold(internal);
      if (!designNameMap.has(key)) designNameMap.set(key, display);
    }
  };
  for (const connector of kids(viewContents, 'offpageconnector')) rememberName(connector.items[1]);
  for (const page of pages) for (const netNode of kids(page, 'net')) rememberName(netNode.items[1]);
  const displayName = (raw: string): string => designNameMap.get(fold(raw)) ?? raw;

  const defs: SchSheetDef[] = [];
  const instances: SchSheetInstance[] = [];
  const allSymbols: SchSymbol[] = [];
  const declared = new Map<string, SchDeclaredNet>();
  let pinTotal = 0;
  let unsupportedViews = 0;

  const netRefs = (node: SexprList, pins: Array<{ instanceId: string; port: string }>, figures: SexprList[]): void => {
    for (const child of node.items) {
      if (!isList(child)) continue;
      const head = tag(child);
      if (head === 'joined') {
        for (const item of child.items) {
          if (!isList(item) || tag(item) !== 'portref') continue;
          const instanceId = identifierOf(kid(item, 'instanceref')?.items[1]);
          for (const alias of namesOf(item.items[1])) pins.push({ instanceId, port: alias });
        }
      } else if (head === 'net') netRefs(child, pins, figures);
      else if (head === 'figure') figures.push(child);
    }
  };

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const pageNode = pages[pageIndex]!;
    const defId = `sheet:${pageIndex + 1}`;
    const instancePath = pageIndex === 0 ? '' : defId;
    const pageDisplay = displayOf(pageNode.items[1]) || identifierOf(pageNode.items[1]);
    const sheetName = multiPage ? (pageDisplay || `Sheet ${pageIndex + 1}`) : stem;
    const pageRect = kid(kid(pageNode, 'pagesize'), 'rectangle');
    const rectA = pointOf(pageRect?.items[1]), rectB = pointOf(pageRect?.items[2]);
    const pageHeightRaw = rectA && rectB ? Math.max(rectA.y, rectB.y) : 0;
    const paper = rectA && rectB ? { width: snap(Math.abs(rectB.x - rectA.x) * unitMm), height: snap(Math.abs(rectB.y - rectA.y) * unitMm) } : undefined;
    const toModel = (point: RawPoint, transform: Transform = IDENTITY): SchPoint => pointToModel(point, pageHeightRaw, transform);
    const textGeometry = (display: TextDisplay, transform: Transform = IDENTITY): { at: SchPoint; angle: number; anchor: TextAnchor; size: number } => {
      const base = toModel(display.origin, transform);
      const size = snap(display.sizeRaw * unitMm);
      // EDIF text direction in Y-up is (cos a, sin a); the instance transform maps it, and atan2 keeps the Y-down model angle.
      const localRad = display.angle * Math.PI / 180;
      const dx = transform.a * Math.cos(localRad) + transform.b * Math.sin(localRad);
      const dy = transform.c * Math.cos(localRad) + transform.d * Math.sin(localRad);
      const angle = ((Math.atan2(dy, dx) * 180 / Math.PI) % 360 + 360) % 360;
      const rad = angle * Math.PI / 180;
      const offset = display.vertical === 'lower' ? size / 2 : display.vertical === 'upper' ? -size / 2 : 0;
      return {
        at: { x: snap(base.x - Math.sin(rad) * offset), y: snap(base.y - Math.cos(rad) * offset) },
        angle: snap(angle), anchor: display.anchor, size,
      };
    };

    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    const grow = (x: number, y: number) => { if (x < box.minX) box.minX = x; if (y < box.minY) box.minY = y; if (x > box.maxX) box.maxX = x; if (y > box.maxY) box.maxY = y; };
    const growBounds = (b: SchBounds) => { grow(b.minX, b.minY); grow(b.maxX, b.maxY); };

    const symbols: SchSymbol[] = [];
    const wires: SchWire[] = [];
    const labels: SchLabel[] = [];
    const sheetGraphics: SchGraphic[] = [];
    const segmentsByNet = new Map<string, NetSegment[]>();
    const placedById = new Map<string, { symbol: SchSymbol; pins: Map<string, string> }>();

    const addSheetPolyline = (points: SchPoint[], width = LINE_WIDTH_MM): void => {
      if (points.length < 2) return;
      sheetGraphics.push({ kind: 'poly', points, width, filled: false });
      for (const point of points) grow(point.x, point.y);
    };
    const addSheetCircle = (center: SchPoint, radius: number): void => {
      if (!(radius > 0)) return;
      sheetGraphics.push({ kind: 'circle', center, radius: snap(radius), width: LINE_WIDTH_MM, fill: 'none' });
      grow(center.x - radius, center.y - radius); grow(center.x + radius, center.y + radius);
    };
    const addSheetRect = (min: SchPoint, max: SchPoint): void => {
      sheetGraphics.push({ kind: 'rect', min, max, width: LINE_WIDTH_MM, fill: 'none' });
      grow(min.x, min.y); grow(max.x, max.y);
    };
    const addSheetFigure = (figure: ViewFigure, transform: Transform = IDENTITY): void => {
      if (figure.kind === 'poly') addSheetPolyline(figure.points.map(point => toModel(point, transform)));
      else if (figure.kind === 'circle') addSheetCircle(toModel(figure.center, transform), figure.radius * unitMm);
      else {
        const corners = [
          toModel(figure.min, transform),
          toModel({ x: figure.min.x, y: figure.max.y }, transform),
          toModel(figure.max, transform),
          toModel({ x: figure.max.x, y: figure.min.y }, transform),
        ];
        const min = { x: Math.min(...corners.map(c => c.x)), y: Math.min(...corners.map(c => c.y)) };
        const max = { x: Math.max(...corners.map(c => c.x)), y: Math.max(...corners.map(c => c.y)) };
        addSheetRect(min, max);
      }
    };
    const addLabel = (text: string, display?: TextDisplay, fallback?: RawPoint): void => {
      const value = text.trim();
      if (!value) return;
      let geometry: { at: SchPoint; angle: number; anchor: TextAnchor; size: number };
      if (display) {
        if (!display.visible) return;
        geometry = textGeometry(display);
      } else if (fallback) {
        geometry = { at: toModel(fallback), angle: 0, anchor: 'start', size: snap(DEFAULT_TEXT_HEIGHT_EDIF * unitMm) };
      } else return;
      labels.push({ id: `l${labels.length + 1}`, kind: 'global', text: value, at: geometry.at, angle: geometry.angle, anchor: geometry.anchor, size: geometry.size, plain: true, shape: 'passive' });
      grow(geometry.at.x, geometry.at.y);
    };

    // Page comment graphics: free notes, title annotations and diagram shapes printed by the original schematic.
    for (const comments of kids(pageNode, 'commentgraphics')) {
      for (const item of comments.items) {
        if (!isList(item)) continue;
        const head = tag(item);
        if (head === 'annotate' || head === 'property') {
          const note = textOf(item).trim();
          const displayNode = findDisplay(item);
          if (!note || !displayNode) continue;
          const display = parseDisplay(displayNode, pageGroups);
          if (!display || !display.visible) continue;
          const g = textGeometry(display);
          sheetGraphics.push({ kind: 'text', at: g.at, text: note, angle: g.angle, anchor: g.anchor, size: g.size });
          grow(g.at.x, g.at.y);
        } else if (head === 'figure') {
          for (const figure of figuresOf(item)) addSheetFigure(figure);
        }
      }
    }

    for (const element of pageNode.items) {
      if (!isList(element) || tag(element) !== 'instance') continue;
      const instanceNames = namesOf(element.items[1]);
      const instanceId = instanceNames[0] ?? '';
      const viewRef = kid(element, 'viewref');
      if (!viewRef) { diag.add('warning', 'EDIF_INSTANCE_VIEW', `Instance "${instanceId.slice(0, 40)}" has no viewRef and was ignored.`); continue; }
      const viewNames = namesOf(viewRef.items[1]);
      const cellRef = kid(viewRef, 'cellref');
      const cellNames = namesOf(cellRef?.items[1]);
      const libraryRef = kid(cellRef, 'libraryref');
      const libraryNames = namesOf(libraryRef?.items[1]);
      const cellView = findView(libraryNames, cellNames, viewNames);
      if (!cellView) { diag.add('warning', 'EDIF_VIEW_MISSING', `Instance "${instanceId.slice(0, 40)}" refers to a cell view that is not in the file; it was ignored.`); continue; }
      if (cellView.viewType !== 'SCHEMATIC') { unsupportedViews++; continue; }
      if (symbols.length >= SCHEMATIC_LIMITS.maxSymbolsPerDef) throw fail(`The EDIF schematic has more than ${SCHEMATIC_LIMITS.maxSymbolsPerDef} symbols.`, 'LIMIT_EXCEEDED');

      const transform = parseTransform(kid(element, 'transform'));
      const back = backInstances.get(fold(instanceId));
      const pageDesignator = textOf(kid(element, 'designator'));
      const ref = back?.designator || pageDesignator || `${cellView.designatorPrefix || 'U'}?`;
      const pageProps = kids(element, 'property').map(node => parseProperty(node, pageGroups)).filter((p): p is PropertyValue => p !== null);
      const effective = new Map<string, string>();
      const applyProps = (list: readonly PropertyValue[]): void => {
        for (const prop of list) { if (!prop.value) continue; for (const key of prop.keys) effective.set(key, prop.value); }
      };
      applyProps(cellView.properties); applyProps(pageProps); applyProps(back?.properties ?? []);
      const propertyEntries = new Map<string, SchProperty>();
      const collectProperties = (list: readonly PropertyValue[]): void => {
        for (const prop of list) {
          if (!prop.value) continue;
          const key = prop.keys[0] ?? fold(prop.label);
          if (!key) continue;
          const name = prop.label || prop.keys[0] || 'Property';
          const existing = propertyEntries.get(key);
          if (existing) { existing.name = name; existing.value = prop.value; }
          else propertyEntries.set(key, { name, value: prop.value });
        }
      };
      collectProperties(cellView.properties); collectProperties(pageProps); collectProperties(back?.properties ?? []);
      const properties = [...propertyEntries.values()];
      const lookup = (...names: string[]): string | undefined => {
        for (const name of names) { const found = effective.get(fold(name)); if (found) return found; }
        return undefined;
      };
      const value = lookup('Value', 'Part_Number_NP', 'Part Number NP') ?? cellView.display ?? '';
      const footprint = lookup('Cell_Name', 'Cell Name') ?? '';
      const datasheet = lookup('Attachment') ?? '';
      const origin = toModel({ x: transform.ox, y: transform.oy });
      const orientation = transform.orientation;
      const rotation = orientation === 'R90' || orientation === 'R270' ? 270 : orientation === 'R180' ? 180 : orientation === 'MXR90' ? 270 : orientation === 'MYR90' ? 90 : 0;
      const mirror: SchSymbol['mirror'] = orientation === 'MX' || orientation === 'MXR90' ? 'x' : orientation === 'MY' || orientation === 'MYR90' ? 'y' : 'none';

      const graphics: SchGraphic[] = [];
      for (const figure of cellView.figures) {
        if (figure.kind === 'poly') {
          const points = figure.points.map(point => toModel(point, transform));
          graphics.push({ kind: 'poly', points, width: LINE_WIDTH_MM, filled: false });
        } else if (figure.kind === 'circle') {
          const center = toModel(figure.center, transform);
          graphics.push({ kind: 'circle', center, radius: snap(figure.radius * unitMm), width: LINE_WIDTH_MM, fill: 'none' });
        } else {
          const corners = [
            toModel(figure.min, transform),
            toModel({ x: figure.min.x, y: figure.max.y }, transform),
            toModel(figure.max, transform),
            toModel({ x: figure.max.x, y: figure.min.y }, transform),
          ];
          const min = { x: Math.min(...corners.map(c => c.x)), y: Math.min(...corners.map(c => c.y)) };
          const max = { x: Math.max(...corners.map(c => c.x)), y: Math.max(...corners.map(c => c.y)) };
          graphics.push({ kind: 'rect', min, max, width: LINE_WIDTH_MM, fill: 'none' });
        }
      }

      const pagePorts = new Map<string, string>();
      for (const portInstance of kids(element, 'portinstance')) {
        const number = textOf(kid(portInstance, 'designator'));
        if (!number) continue;
        for (const alias of namesOf(portInstance.items[1])) setDefault(pagePorts, fold(alias), number);
      }

      const pins: SchPin[] = [];
      const pinByPort = new Map<string, string>();
      const seenPinIds = new Set<string>();
      for (const port of cellView.ports) {
        let number = '';
        for (const alias of port.aliases) { const override = backPorts.get(`${fold(instanceId)}|${alias}`); if (override) { number = override; break; } }
        if (!number) for (const alias of port.aliases) { const override = pagePorts.get(alias); if (override) { number = override; break; } }
        if (!number) number = port.number || port.display || '1';
        let pinId = `${instanceId}#${number}`;
        for (let n = 2; seenPinIds.has(pinId); n++) pinId = `${instanceId}#${number}@${n}`;
        seenPinIds.add(pinId);
        if (++pinTotal > SCHEMATIC_LIMITS.maxPinsTotal) throw fail(`The EDIF schematic has more than ${SCHEMATIC_LIMITS.maxPinsTotal} pins.`, 'LIMIT_EXCEEDED');
        const local = port.local ?? { at: { x: 0, y: 0 }, body: { x: 0, y: 0 } };
        const at = toModel(local.at, transform), body = toModel(local.body, transform);
        const display = port.display && !port.display.startsWith('&') && port.display !== number ? port.display : '';
        const texts = (port.texts ?? []).map(item => {
          const geometry = textGeometry(item.display, transform);
          return { name: item.name, text: item.text, at: geometry.at, angle: geometry.angle, anchor: geometry.anchor, size: geometry.size };
        });
        pins.push({
          id: pinId, number, name: display, at, body, type: port.type, hidden: false, unit: 0,
          ...(port.showNumber === false ? { showNumber: false } : {}),
          ...(port.showName === false ? { showName: false } : {}),
          ...(port.numberSizeRaw !== undefined ? { numberSize: snap(port.numberSizeRaw * unitMm) } : {}),
          ...(port.nameSizeRaw !== undefined ? { nameSize: snap(port.nameSizeRaw * unitMm) } : {}),
          ...(texts.length ? { texts } : {}),
        });
        for (const alias of port.aliases) setDefault(pinByPort, alias, pinId);
      }

      const fields: SchField[] = [];
      const designatorNode = kid(element, 'designator');
      const designatorDisplayNode = findDisplay(designatorNode);
      const designatorDisplay = designatorDisplayNode ? parseDisplay(designatorDisplayNode, pageGroups) : undefined;
      if (designatorDisplay) {
        const g = textGeometry(designatorDisplay);
        fields.push({ name: 'Reference', value: ref, at: g.at, angle: g.angle, anchor: g.anchor, size: g.size, hidden: !designatorDisplay.visible });
      }
      const cellDisplayNode = findDisplay(cellRef);
      const cellDisplay = cellDisplayNode ? parseDisplay(cellDisplayNode, pageGroups) : undefined;
      if (cellDisplay && cellView.display && cellDisplay.visible) {
        const g = textGeometry(cellDisplay);
        fields.push({ name: 'Cell', value: cellView.display, at: g.at, angle: g.angle, anchor: g.anchor, size: g.size, hidden: false });
      }
      for (const prop of pageProps) {
        if (!prop.display || !prop.display.visible) continue;
        let fieldValue = '';
        for (const key of prop.keys) { const found = effective.get(key); if (found) { fieldValue = found; break; } }
        if (!fieldValue) fieldValue = prop.value;
        if (!fieldValue) continue;
        const g = textGeometry(prop.display);
        fields.push({ name: prop.label || prop.keys[0] || 'Property', value: fieldValue, at: g.at, angle: g.angle, anchor: g.anchor, size: g.size, hidden: false });
      }
      for (const field of fields) if (!field.hidden && field.at) grow(field.at.x, field.at.y);

      const boundPoints: SchPoint[] = [];
      for (const graphic of graphics) {
        if (graphic.kind === 'poly') boundPoints.push(...graphic.points);
        else if (graphic.kind === 'circle') { boundPoints.push({ x: graphic.center.x - graphic.radius, y: graphic.center.y - graphic.radius }, { x: graphic.center.x + graphic.radius, y: graphic.center.y + graphic.radius }); }
        else if (graphic.kind === 'rect') boundPoints.push(graphic.min, graphic.max);
      }
      for (const pin of pins) {
        boundPoints.push(pin.at, pin.body);
        for (const text of pin.texts ?? []) boundPoints.push(text.at);
      }
      if (cellView.bbox) {
        for (const corner of [cellView.bbox.min, { x: cellView.bbox.min.x, y: cellView.bbox.max.y }, cellView.bbox.max, { x: cellView.bbox.max.x, y: cellView.bbox.min.y }]) boundPoints.push(toModel(corner, transform));
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const point of boundPoints) { if (point.x < minX) minX = point.x; if (point.y < minY) minY = point.y; if (point.x > maxX) maxX = point.x; if (point.y > maxY) maxY = point.y; }
      if (!Number.isFinite(minX)) { minX = origin.x; minY = origin.y; maxX = origin.x; maxY = origin.y; }
      const bounds: SchBounds = { minX: snap(minX), minY: snap(minY), maxX: snap(maxX), maxY: snap(maxY) };
      growBounds(bounds);
      if (!fields.some(field => field.name === 'Reference')) fields.unshift({ name: 'Reference', value: ref, at: { x: bounds.minX, y: snap(bounds.minY - 0.8) }, angle: 0, hidden: false });
      for (const pin of pins) pin.unit = 1;
      const symbol: SchSymbol = {
        id: instanceId || `sym${symbols.length + 1}`, libId: `${libraryNames[0] ?? 'EDIF'}:${cellNames[0] ?? 'cell'}`,
        refDefault: ref, instances: { '': { ref, unit: 1 } }, value, footprint, datasheet,
        unit: 1, unitCount: 1, at: origin, rotation, mirror, pins, graphics, fields, ...(properties.length ? { properties } : {}), virtual: false, dnp: false, bounds,
      };
      symbols.push(symbol);
      const placedKey = fold(instanceId);
      placedById.set(placedKey, { symbol, pins: pinByPort });
      for (const alias of instanceNames) placedById.set(fold(alias), { symbol, pins: pinByPort });
    }

    // Page-level port implementations are power symbols: their nested graphic cell (Sys GND bar / VCC arrow) is drawn
    // as sheet line art and their visible signal-name property is a plain text label, as in the original schematic.
    for (const portImpl of kids(pageNode, 'portimplementation')) {
      const portNameNode = kid(portImpl, 'name') ?? portImpl.items[1];
      const name = displayName(textOf(portNameNode).trim());
      const connect = kid(portImpl, 'connectlocation');
      const dot = kids(connect, 'figure').flatMap(figure => kids(figure, 'dot'))[0];
      const connectRaw = pointOf(kid(dot, 'pt')) ?? pointOf(kid(connect, 'pt'));
      const nested = kid(portImpl, 'instance');
      let nestedText = '';
      let nestedDisplay: TextDisplay | undefined;
      if (nested) {
        const nestedViewRef = kid(nested, 'viewref');
        const nestedCellRef = nestedViewRef ? kid(nestedViewRef, 'cellref') : undefined;
        const nestedLibraryRef = nestedCellRef ? kid(nestedCellRef, 'libraryref') : undefined;
        if (nestedViewRef && nestedCellRef) {
          const graphicView = findView(namesOf(nestedLibraryRef?.items[1]), namesOf(nestedCellRef.items[1]), namesOf(nestedViewRef.items[1]));
          if (graphicView) {
            const nestedTransform = parseTransform(kid(nested, 'transform'));
            for (const figure of graphicView.figures) addSheetFigure(figure, nestedTransform);
          }
        }
        for (const propertyNode of kids(nested, 'property')) {
          const prop = parseProperty(propertyNode, pageGroups);
          if (!prop) continue;
          if (!prop.keys.includes('global_signal_name') && !prop.keys.includes('global signal name')) continue;
          if (prop.value) nestedText = prop.value;
          if (prop.display) nestedDisplay = prop.display;
        }
      }
      const portDisplayNode = findDisplay(portNameNode);
      const portDisplay = portDisplayNode ? parseDisplay(portDisplayNode, pageGroups) : undefined;
      const labelText = nestedText || name;
      if (nestedDisplay || portDisplay) addLabel(labelText, nestedDisplay ?? portDisplay);
      else if (!nested && connectRaw) addLabel(labelText, undefined, connectRaw);
    }

    const wireCountLimit = (): void => { if (wires.length >= SCHEMATIC_LIMITS.maxWiresPerDef) throw fail(`The EDIF schematic has more than ${SCHEMATIC_LIMITS.maxWiresPerDef} wires.`, 'LIMIT_EXCEEDED'); };
    for (const netNode of kids(pageNode, 'net')) {
      const nameNode = netNode.items[1];
      const name = displayName(textOf(nameNode).trim());
      if (!name) { diag.add('warning', 'EDIF_NET_UNNAMED', 'An EDIF net has no name and was ignored.'); continue; }
      let net = declared.get(name);
      if (!net) { net = { name, pins: [], wires: [] }; declared.set(name, net); }
      const netDisplayNode = findDisplay(nameNode);
      if (netDisplayNode) {
        const netDisplay = parseDisplay(netDisplayNode, pageGroups);
        if (netDisplay && netDisplay.visible) addLabel(name, netDisplay);
      }
      const refs: Array<{ instanceId: string; port: string }> = [], figures: SexprList[] = [];
      netRefs(netNode, refs, figures);
      const seenPins = new Set(net.pins.map(pin => `${pin.instancePath}\0${pin.defId}\0${pin.symbolId}\0${pin.pinId}`));
      for (const ref of refs) {
        const placed = placedById.get(fold(ref.instanceId));
        if (!placed) continue;
        const pinId = placed.pins.get(fold(ref.port));
        if (!pinId) { diag.add('info', 'EDIF_PORT_UNKNOWN', `Net "${name.slice(0, 48)}" refers to port "${ref.port.slice(0, 48)}" of instance "${ref.instanceId.slice(0, 48)}", which is not in its cell view.`); continue; }
        const key = `${instancePath}\0${defId}\0${placed.symbol.id}\0${pinId}`;
        if (seenPins.has(key)) continue;
        seenPins.add(key);
        net.pins.push({ instancePath, defId, symbolId: placed.symbol.id, pinId });
      }
      let segments = segmentsByNet.get(name);
      if (!segments) { segments = []; segmentsByNet.set(name, segments); }
      for (const figure of figures) {
        const path = kid(figure, 'path');
        if (!path) continue;
        const points = pointList(path).map(point => toModel(point));
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1]!, b = points[i]!;
          if (a.x === b.x && a.y === b.y) continue;
          wireCountLimit();
          const wireId = `w${wires.length + 1}`;
          wires.push({ id: wireId, a, b }); net.wires!.push({ instancePath, defId, wireId });
          segments.push({ a, b });
          grow(a.x, a.y); grow(b.x, b.y);
        }
      }
    }

    const junctionList: SchJunction[] = [];
    for (const segments of segmentsByNet.values()) {
      for (const point of junctionsOfNet(segments)) junctionList.push({ id: `j${junctionList.length + 1}`, at: point });
    }

    const bounds: SchBounds = Number.isFinite(box.minX) ? { minX: snap(box.minX), minY: snap(box.minY), maxX: snap(box.maxX), maxY: snap(box.maxY) } : { minX: 0, minY: 0, maxX: paper?.width ?? 100, maxY: paper?.height ?? 100 };
    const def: SchSheetDef = {
      id: defId, name: sheetName, file, title: multiPage ? sheetName : stem, titleBlock: {}, ...(paper && paper.width > 0 && paper.height > 0 ? { paper } : {}),
      symbols, wires, buses: [], busEntries: [], junctions: junctionList, noConnects: [], labels, sheetRefs: [], graphics: sheetGraphics, bounds,
    };
    defs.push(def);
    instances.push({ path: instancePath, defId, name: sheetName, page: String(pageIndex + 1), parentPath: null, sheetRefId: null, childPaths: [], depth: 0 });
    for (const symbol of symbols) allSymbols.push(symbol);
  }
  if (unsupportedViews) diag.add('info', 'EDIF_GRAPHIC_INSTANCES', `${unsupportedViews} non-schematic graphic instance(s) (frames, symbols of graphic views) were skipped.`);

  // Several placed instances of one library cell with the same annotated reference are the units of one
  // multi-unit part (a multi-pin connector or a split operational amplifier); each unit gets its own number.
  const unitGroups = new Map<string, SchSymbol[]>();
  for (const symbol of allSymbols) {
    if (!symbol.refDefault || symbol.refDefault.endsWith('?')) continue;
    const key = `${symbol.libId}\0${fold(symbol.refDefault)}`;
    const group = unitGroups.get(key);
    if (group) group.push(symbol); else unitGroups.set(key, [symbol]);
  }
  for (const group of unitGroups.values()) {
    if (group.length < 2) continue;
    group.forEach((symbol, index) => {
      const unit = index + 1;
      symbol.unit = unit;
      symbol.unitCount = group.length;
      symbol.instances = { '': { ref: symbol.refDefault, unit } };
      for (const pin of symbol.pins) pin.unit = unit;
    });
  }

  const declaredNets = [...declared.values()].filter(net => net.pins.length > 0 || (net.wires?.length ?? 0) > 0);
  return {
    format: FORMAT, formatLabel: 'EDIF schematic', sourceUnit: 'mm', name: stem, defs, rootDefId: defs[0]!.id, instances,
    declaredNets, diagnostics: diag.finish(),
  };
};

/** First value wins: a back-annotated / earlier alias is never overwritten by a later duplicate alias. */
function setDefault(map: Map<string, string>, key: string, value: string): void {
  if (!map.has(key)) map.set(key, value);
}
