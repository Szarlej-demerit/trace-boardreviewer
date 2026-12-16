import { describe, expect, it } from 'vitest';
import { buildSchematicIndex } from '../crossprobe';
import { loadSchematicDesign, parseSchematic, SchematicError } from './index';
import { pinKey } from './model';
import { netByName, netOfPin } from './testing';

const enc = (text: string) => new TextEncoder().encode(text);

const EDIF = `(edif synthetic
  (edifVersion 2 0 0)
  (edifLevel 0)
  (library Lib
    (edifLevel 0)
    (technology
      (numberDefinition
        (scale 1 (e 1 -8) (unit DISTANCE))
      )
    )
    (cell (rename RES_INT "RES")
      (cellType GENERIC)
      (view (rename RES_VIEW_INT "RES_VIEW")
        (viewType SCHEMATIC)
        (interface
          (designator "R")
          (port (rename &1 "1") (direction INOUT) (designator "1"))
          (port (rename &2 "2") (direction INOUT) (designator "9"))
          (symbol
            (boundingBox (rectangle (pt 0 -200000) (pt 2000000 200000)))
            (figure (figureGroupOverride LINE)
              (path (pointList (pt 500000 -200000) (pt 1500000 -200000) (pt 1500000 200000) (pt 500000 200000) (pt 500000 -200000)))
            )
            (figure (figureGroupOverride CIRCLE)
              (circle (pt 500000 0) (pt 1500000 0))
            )
            (portImplementation (name &1)
              (connectLocation (figure GRAPHICS (dot (pt 0 0))))
              (figure (figureGroupOverride PIN) (path (pointList (pt 500000 0) (pt 0 0))))
            )
            (portImplementation (name &2)
              (connectLocation (figure GRAPHICS (dot (pt 2000000 0))))
              (figure (figureGroupOverride PIN) (path (pointList (pt 1500000 0) (pt 2000000 0))))
            )
          )
        )
      )
    )
    (cell IC
      (cellType GENERIC)
      (view ICVIEW
        (viewType SCHEMATIC)
        (interface
          (designator "U")
          (port P (direction INPUT) (designator "1"))
          (port Q (direction OUTPUT) (designator "2"))
          (symbol
            (boundingBox (rectangle (pt 0 0) (pt 1000000 1000000)))
            (figure (figureGroupOverride LINE)
              (path (pointList (pt 0 0) (pt 1000000 0) (pt 1000000 1000000) (pt 0 1000000) (pt 0 0)))
            )
            (portImplementation (name P (display (figureGroupOverride LABEL (textHeight 250000) (visible (true))) (justify CENTERLEFT) (orientation R0) (origin (pt 0 0))))
              (connectLocation (figure GRAPHICS (dot (pt 1000000 500000))))
              (figure (figureGroupOverride PIN) (path (pointList (pt 1000000 500000) (pt 1000000 500000))))
              (keywordDisplay designator (display (figureGroupOverride ATTRIBUTE (textHeight 200000) (visible (true))) (justify CENTERLEFT) (orientation R0) (origin (pt 0 0))))
            )
            (portImplementation (name Q)
              (connectLocation (figure GRAPHICS (dot (pt 0 500000))))
              (figure (figureGroupOverride PIN) (path (pointList (pt 0 500000) (pt 0 500000))))
            )
          )
        )
      )
    )
    (cell FRAME
      (cellType GENERIC)
      (view FRAMEVIEW
        (viewType GRAPHIC)
        (interface)
        (contents (figure (figureGroupOverride LINE) (path (pointList (pt 0 0) (pt 1000000 0)))))
      )
    )
  )
  (library Board
    (edifLevel 0)
    (technology (numberDefinition (scale 1 (e 1 -8) (unit DISTANCE))))
    (cell (rename SCHEMATIC_INT "Schematic")
      (cellType GENERIC)
      (view (rename SCHVIEW_INT "SCHVIEW")
        (viewType SCHEMATIC)
        (interface
          (port VCC)
        )
        (contents
          (page (rename &1 "1")
            (pageSize (rectangle (pt 0 0) (pt 50000000 30000000)))
            (instance (rename I1 "$1I1")
              (viewRef RES_VIEW_INT (cellRef (name RES_INT (display (figureGroupOverride ATTRIBUTE (visible (true))) (justify LOWERLEFT) (orientation R0) (origin (pt 11000000 19000000)))) (libraryRef Lib)))
              (transform (orientation R90) (origin (pt 10000000 20000000)))
              (portInstance &1 (designator (stringDisplay "1")))
              (portInstance &2 (designator (stringDisplay "8")))
              (designator (stringDisplay "R?" (display (figureGroupOverride ATTRIBUTE (visible (true))) (justify LOWERLEFT) (orientation R0) (origin (pt 11000000 18000000)))))
              (property Value (string (stringDisplay "9k" (display (figureGroupOverride ATTRIBUTE (visible (true))) (justify LOWERLEFT) (orientation R0) (origin (pt 12000000 18000000))))))
            )
            (instance (rename I2 "$1I2")
              (viewRef ICVIEW (cellRef IC (libraryRef Lib)))
              (transform (orientation MXR90) (origin (pt 30000000 20000000)))
              (portInstance P (designator (stringDisplay "1")))
              (portInstance Q (designator (stringDisplay "2")))
              (designator (stringDisplay "U?"))
            )
            (instance (rename I3 "$1I3")
              (viewRef FRAMEVIEW (cellRef FRAME (libraryRef Lib)))
              (transform (origin (pt 0 0)))
            )
            (portImplementation (name VCC)
              (connectLocation (figure GRAPHICS (dot (pt 5000000 1000000))))
            )
            (net
              (name GND
                (display (figureGroupOverride LABEL (visible (true))) (justify LOWERLEFT) (orientation R0) (origin (pt 12000000 17000000)))
              )
              (joined
                (globalPortRef GND)
                (portRef &2 (instanceRef I1))
                (portRef Q (instanceRef I2))
              )
              (figure NET (path (pointList (pt 10000000 22000000) (pt 15000000 22000000))))
            )
            (net
              (rename &N2 (stringDisplay "VCC" (display (visible (false)) (orientation R0) (origin (pt 0 0)))))
              (joined
                (globalPortRef VCC)
                (portRef &1 (instanceRef I1))
                (portRef P (instanceRef I2))
              )
              (net
                (rename &N3 (stringDisplay "VCC_A" (display (visible (false)) (orientation R0) (origin (pt 0 0)))))
                (joined (portRef &1 (instanceRef I1)))
                (figure NET (path (pointList (pt 10000000 20000000) (pt 15000000 20000000))))
              )
            )
          )
        )
      )
      (viewMap
        (instanceBackAnnotate
          (instanceRef I1 (viewRef SCHVIEW_INT))
          (designator "R1")
          (property Value (string "10k"))
        )
        (instanceBackAnnotate
          (instanceRef I2 (viewRef SCHVIEW_INT))
          (designator "U1")
        )
        (portBackAnnotate
          (portRef &2 (instanceRef I1 (viewRef SCHVIEW_INT)))
          (designator "2")
        )
      )
    )
  )
  (design synthetic
    (cellRef (rename SCHEMATIC_INT "Schematic") (libraryRef Board))
  )
)`;

describe('EDIF schematic parser', () => {
  const design = loadSchematicDesign({ name: 'board.eds', data: enc(EDIF) });
  const { schematic, connectivity } = design;
  const def = schematic.defs[0]!;

  it('is detected by content and fills the schematic model in millimetres, Y down', () => {
    expect(parseSchematic({ name: 'anything.txt', data: enc(EDIF) }).format).toBe('edif');
    expect(schematic).toMatchObject({ format: 'edif', formatLabel: 'EDIF schematic', sourceUnit: 'mm', name: 'board', rootDefId: 'sheet:1' });
    expect(def.file).toBe('board.eds');
    expect(def.paper).toEqual({ width: 500, height: 300 });
    expect(def.symbols.map(symbol => symbol.refDefault)).toEqual(['R1', 'U1']);
    expect(def.symbols[0]).toMatchObject({ value: '10k', libId: 'Lib:RES_INT', rotation: 270, mirror: 'none', at: { x: 100, y: 100 } });
    expect(def.symbols[0]!.properties).toEqual([{ name: 'Value', value: '10k' }]);
    expect(def.wires).toHaveLength(2);
    expect(def.labels).toEqual([
      expect.objectContaining({ kind: 'global', plain: true, text: 'VCC', at: { x: 50, y: 290 }, size: 3.5 }),
      expect.objectContaining({ kind: 'global', plain: true, text: 'GND', at: { x: 120, y: 128.25 }, anchor: 'start' }),
    ]);
    expect(schematic.diagnostics.map(diag => diag.code)).toEqual(['EDIF_GRAPHIC_INSTANCES']);
  });

  it('applies EDIF orientations and back-annotated pin numbers', () => {
    const r1 = def.symbols.find(symbol => symbol.refDefault === 'R1')!;
    expect(r1.pins.map(pin => [pin.number, pin.at])).toEqual([['1', { x: 100, y: 100 }], ['2', { x: 100, y: 80 }]]);
    expect(r1.graphics.map(graphic => graphic.kind)).toEqual(['poly', 'circle']);
    expect(r1.graphics[1]).toMatchObject({ kind: 'circle', center: { x: 100, y: 90 }, radius: 5 });
    expect(r1.fields).toEqual([
      expect.objectContaining({ name: 'Reference', value: 'R1', at: { x: 110, y: 118.25 }, size: 3.5 }),
      expect.objectContaining({ name: 'Cell', value: 'RES', at: { x: 110, y: 108.25 }, size: 3.5 }),
      expect.objectContaining({ name: 'Value', value: '10k', at: { x: 120, y: 118.25 }, size: 3.5 }),
    ]);
    const u1 = def.symbols.find(symbol => symbol.refDefault === 'U1')!;
    expect(u1.pins.map(pin => [pin.number, pin.at])).toEqual([['1', { x: 305, y: 90 }], ['2', { x: 305, y: 100 }]]);
    expect(u1.pins[0]).toMatchObject({ nameSize: 2.5, numberSize: 2 });
    expect(r1.pins.find(pin => pin.number === '2')?.id).toBe('I1#2');
  });

  it('declares nets from joined port references, including nested net wire groups', () => {
    expect(schematic.declaredNets?.map(net => net.name)).toEqual(['GND', 'VCC']);
    const gnd = netByName(connectivity, 'GND')!;
    expect(gnd.members.map(member => `${member.ref}.${member.pinNumber}`).sort()).toEqual(['R1.2', 'U1.2']);
    expect(gnd.wires).toHaveLength(1);
    const vcc = netByName(connectivity, 'VCC')!;
    expect(vcc.members.map(member => `${member.ref}.${member.pinNumber}`).sort()).toEqual(['R1.1', 'U1.1']);
    expect(vcc.wires).toHaveLength(1);
    const r1 = def.symbols.find(symbol => symbol.refDefault === 'R1')!;
    expect(netOfPin(connectivity, r1.id, '2')?.name).toBe('GND');
    expect(connectivity.pinNet[pinKey('', r1.id, r1.pins[0]!.id)]).toBe(vcc.id);
    expect(connectivity.diagnostics.filter(diag => diag.severity !== 'info')).toEqual([]);
  });

  it('groups placed instances of one cell with the same annotated reference as the units of a part', () => {
    const second = `(instance (rename I4 "$1I4")
              (viewRef RES_VIEW_INT (cellRef (name RES_INT) (libraryRef Lib)))
              (transform (orientation R0) (origin (pt 5000000 5000000)))
              (portInstance &1 (designator (stringDisplay "1")))
              (portInstance &2 (designator (stringDisplay "2")))
              (designator (stringDisplay "R?"))
            )
            (portImplementation (name VCC)`;
    const multi = EDIF
      .replace('            (portImplementation (name VCC)', `            ${second}`)
      .replace('        (instanceBackAnnotate\n          (instanceRef I2', '        (instanceBackAnnotate\n          (instanceRef I4 (viewRef SCHVIEW_INT))\n          (designator "R1")\n          (property Value (string "10k"))\n        )\n        (instanceBackAnnotate\n          (instanceRef I2');
    const parsed = loadSchematicDesign({ name: 'board.eds', data: enc(multi) });
    const units = parsed.schematic.defs[0]!.symbols.filter(symbol => symbol.refDefault === 'R1');
    expect(units.map(symbol => [symbol.unit, symbol.unitCount])).toEqual([[1, 2], [2, 2]]);
    expect(units[1]!.instances['']).toEqual({ ref: 'R1', unit: 2 });
    expect(units[1]!.pins.every(pin => pin.unit === 2)).toBe(true);
    expect(buildSchematicIndex([parsed]).stats).toMatchObject({ parts: 2, duplicateAnnotations: 0 });
  });

  it('draws junction dots only where three or more branches of the same net meet, never at crossings', () => {
    const wired = EDIF
      .replace('              (figure NET (path (pointList (pt 10000000 22000000) (pt 15000000 22000000))))\n            )', '              (figure NET (path (pointList (pt 10000000 22000000) (pt 15000000 22000000))))\n              (figure NET (path (pointList (pt 12000000 22000000) (pt 12000000 20000000))))\n            )')
      .replace('              (joined\n                (globalPortRef VCC)', '              (figure NET (path (pointList (pt 12500000 23000000) (pt 12500000 21000000))))\n              (joined\n                (globalPortRef VCC)');
    const parsed = loadSchematicDesign({ name: 'board.eds', data: enc(wired) });
    const junctionPoints = parsed.schematic.defs[0]!.junctions.map(junction => junction.at);
    expect(junctionPoints).toEqual([{ x: 120, y: 80 }]);
    expect(parsed.connectivity.nets.find(net => net.name === 'GND')?.wires).toHaveLength(2);
  });

  it('imports every page of a multi-page EDIF as sibling sheets and joins nets with the same declared name across pages', () => {
    const TWO_PAGES = `(edif pages
      (edifVersion 2 0 0)
      (library L
        (technology (numberDefinition (scale 1 (e 1 -8) (unit DISTANCE))))
        (cell C
          (view V (viewType SCHEMATIC)
            (interface
              (designator "R")
              (port 1 (direction INOUT) (designator "1"))
              (symbol
                (boundingBox (rectangle (pt 0 0) (pt 2000000 1000000)))
                (portImplementation (name 1)
                  (connectLocation (figure GRAPHICS (dot (pt 0 0))))
                  (figure (figureGroupOverride PIN) (path (pointList (pt 0 0) (pt 1000000 0))))
                )
              )
            )
          )
        )
      )
      (library B
        (technology (numberDefinition (scale 1 (e 1 -8) (unit DISTANCE))))
        (cell S
          (view SV (viewType SCHEMATIC)
            (interface)
            (contents
              (page (rename P1 "Page One")
                (pageSize (rectangle (pt 0 0) (pt 50000000 30000000)))
                (commentGraphics (figure BOX (rectangle (pt 1000000 1000000) (pt 5000000 4000000))))
                (instance I1 (viewRef V (cellRef C (libraryRef L))) (transform (origin (pt 10000000 20000000))) (designator (stringDisplay "R1")))
                (net (name SIG) (joined (portRef 1 (instanceRef I1))) (figure NET (path (pointList (pt 10000000 20000000) (pt 15000000 20000000)))))
              )
              (page (rename P2 "Page Two")
                (pageSize (rectangle (pt 0 0) (pt 50000000 30000000)))
                (instance I2 (viewRef V (cellRef C (libraryRef L))) (transform (orientation R90) (origin (pt 20000000 10000000))) (designator (stringDisplay "R2")))
                (net (name SIG) (joined (portRef 1 (instanceRef I2))) (figure NET (path (pointList (pt 20000000 10000000) (pt 25000000 10000000)))))
              )
            )
          )
        )
      )
      (design pages (cellRef S (libraryRef B)))
    )`;
    const parsed = loadSchematicDesign({ name: 'two.eds', data: enc(TWO_PAGES) });
    expect(parsed.schematic.defs.map(def => [def.id, def.name, def.symbols.length, def.wires.length])).toEqual([
      ['sheet:1', 'Page One', 1, 1],
      ['sheet:2', 'Page Two', 1, 1],
    ]);
    expect(parsed.schematic.instances.map(instance => [instance.path, instance.defId, instance.name, instance.page, instance.parentPath])).toEqual([
      ['', 'sheet:1', 'Page One', '1', null],
      ['sheet:2', 'sheet:2', 'Page Two', '2', null],
    ]);
    expect(parsed.schematic.defs[0]!.graphics).toEqual([expect.objectContaining({ kind: 'rect' })]);
    const sig = parsed.schematic.declaredNets!.find(net => net.name === 'SIG')!;
    expect(sig.pins).toEqual([
      { instancePath: '', defId: 'sheet:1', symbolId: 'I1', pinId: 'I1#1' },
      { instancePath: 'sheet:2', defId: 'sheet:2', symbolId: 'I2', pinId: 'I2#1' },
    ]);
    expect(sig.wires).toEqual([
      { instancePath: '', defId: 'sheet:1', wireId: 'w1' },
      { instancePath: 'sheet:2', defId: 'sheet:2', wireId: 'w1' },
    ]);
    expect(parsed.connectivity.nets.find(net => net.name === 'SIG')?.members.map(member => member.ref)).toEqual(['R1', 'R2']);
    expect(parsed.schematic.diagnostics.map(diagnostic => diagnostic.code)).not.toContain('EDIF_EXTRA_PAGES');
  });

  it('samples EDIF openShape arcs into polylines (inductor windings)', () => {
    const withArc = EDIF.replace(
      '            (figure (figureGroupOverride CIRCLE)\n              (circle (pt 500000 0) (pt 1500000 0))\n            )',
      '            (figure (figureGroupOverride CIRCLE)\n              (circle (pt 500000 0) (pt 1500000 0))\n            )\n            (figure (figureGroupOverride ARC)\n              (openShape (curve (arc (pt 500000 0) (pt 1000000 500000) (pt 1500000 0))))\n            )',
    );
    const parsed = loadSchematicDesign({ name: 'board.eds', data: enc(withArc) });
    const r1 = parsed.schematic.defs[0]!.symbols.find(symbol => symbol.refDefault === 'R1')!;
    expect(r1.graphics.map(graphic => graphic.kind)).toEqual(['poly', 'circle', 'poly']);
    const arc = r1.graphics[2]!;
    expect(arc.kind).toBe('poly');
    if (arc.kind !== 'poly') throw new Error('expected arc polyline');
    expect(arc.points).toHaveLength(17);
    expect(arc.points[0]).toEqual({ x: 100, y: 95 });
    expect(arc.points[8]).toEqual({ x: 95, y: 90 });
    expect(arc.points[16]).toEqual({ x: 100, y: 85 });
  });

  it('prints the display names of off-page connector identifiers instead of internal encoded names', () => {
    const renamed = EDIF
      .replace('        (contents\n          (page (rename &1 "1")', '        (contents\n          (offPageConnector (rename VCC053 "VCC+"))\n          (page (rename &1 "1")')
      .replace('            (portImplementation (name VCC)', '            (portImplementation (name VCC053)');
    const parsed = loadSchematicDesign({ name: 'board.eds', data: enc(renamed) });
    expect(parsed.schematic.defs[0]!.labels.map(label => label.text)).toContain('VCC+');
    expect(parsed.schematic.defs[0]!.labels.map(label => label.text)).not.toContain('VCC053');
  });

  it('shows visible port propertyDisplay texts such as Pin_ID and skips hidden Pin_Type', () => {
    const WITH_PIN_ATTRIBUTES = `(edif pins
      (edifVersion 2 0 0)
      (edifLevel 0)
      (library Lib
        (edifLevel 0)
        (technology
          (numberDefinition (scale 1 (e 1 -8) (unit DISTANCE)))
          (figureGroup ATTRIBUTE (textHeight 350000))
        )
        (cell IC
          (cellType GENERIC)
          (view ICVIEW
            (viewType SCHEMATIC)
            (interface
              (designator "U")
              (port VIN_0
                (direction INPUT)
                (designator "1")
                (property (rename Pin_ID "Pin ID") (string "VIN"))
                (property (rename Pin_Type "Pin Type") (string "POWER"))
              )
              (symbol
                (boundingBox (rectangle (pt 0 0) (pt 1000000 1000000)))
                (portImplementation
                  (name VIN_0
                    (display
                      (figureGroupOverride LABEL (textHeight 100000) (visible (false)))
                      (justify CENTERRIGHT)
                      (orientation R0)
                      (origin (pt -250000 0))
                    )
                  )
                  (connectLocation (figure GRAPHICS (dot (pt 0 0))))
                  (figure (figureGroupOverride PIN) (path (pointList (pt 500000 0) (pt 0 0))))
                  (propertyDisplay Pin_ID
                    (display
                      (figureGroupOverride ATTRIBUTE (visible (true)) (userData visibleName (false)))
                      (justify CENTERLEFT)
                      (orientation R0)
                      (origin (pt 750000 0))
                    )
                  )
                  (keywordDisplay designator
                    (display
                      (figureGroupOverride ATTRIBUTE (visible (true)))
                      (justify LOWERRIGHT)
                      (orientation R0)
                      (origin (pt 250000 0))
                    )
                  )
                  (propertyDisplay Pin_Type
                    (display
                      (figureGroupOverride ATTRIBUTE (textHeight 254000) (visible (false)) (userData visibleName (false)))
                      (justify UPPERLEFT)
                      (orientation R0)
                      (origin (pt 0 0))
                    )
                  )
                )
              )
            )
          )
        )
      )
      (library Board
        (edifLevel 0)
        (technology (numberDefinition (scale 1 (e 1 -8) (unit DISTANCE))))
        (cell (rename SCH "Schematic")
          (cellType GENERIC)
          (view SCHVIEW
            (viewType SCHEMATIC)
            (interface (port VCC))
            (contents
              (page (rename P1 "1")
                (pageSize (rectangle (pt 0 0) (pt 50000000 30000000)))
                (instance (rename I1 "$1I1")
                  (viewRef ICVIEW (cellRef IC (libraryRef Lib)))
                  (transform (orientation R0) (origin (pt 10000000 20000000)))
                  (portInstance VIN_0 (designator (stringDisplay "1")))
                  (designator (stringDisplay "U1"))
                )
              )
            )
          )
        )
      )
      (design x (cellRef (rename SCH "Schematic") (libraryRef Board)))
    )`;
    const parsed = loadSchematicDesign({ name: 'pins.eds', data: enc(WITH_PIN_ATTRIBUTES) });
    const symbol = parsed.schematic.defs[0]!.symbols.find(item => item.refDefault === 'U1')!;
    const pin = symbol.pins.find(item => item.number === '1')!;
    expect(pin).toMatchObject({ name: 'VIN_0', showName: false, nameSize: 1, numberSize: 3.5 });
    expect(pin.showNumber).not.toBe(false);
    expect(pin.texts).toEqual([{ name: 'Pin ID', text: 'VIN', at: { x: 107.5, y: 100 }, angle: 0, anchor: 'start', size: 3.5 }]);
  });

  it('rejects malformed or unsupported EDIF with a structured error naming the format', () => {
    const failure = (text: string) => { try { parseSchematic({ name: 'bad.eds', data: enc(text) }); } catch (error) { return error as SchematicError; } throw new Error('expected failure'); };
    expect(failure('(edif x (edifVersion 1 0 0))')).toMatchObject({ code: 'UNSUPPORTED_VARIANT', format: 'edif' });
    expect(failure('(edif x (edifVersion 2 0 0) (design d (cellRef c (libraryRef l))))')).toMatchObject({ code: 'INVALID_FORMAT', format: 'edif' });
    expect(failure('(edif x (edifVersion 2 0 0) (library L (cell C (view V (viewType SCHEMATIC) (contents)))) (design d (cellRef C (libraryRef L))))').message).toContain('no page');
  });
});


