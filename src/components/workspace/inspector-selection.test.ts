import { describe, expect, it } from 'vitest';
import type { WorkspaceApi } from '../../app/api';
import { symbolKey } from '../../lib/schematic/model';
import { buildSchematic, SheetBuilder } from '../../lib/schematic/testing';
import { selectedSchematicSymbol } from './Inspector';

describe('the selected schematic symbol shown in the Selection panel', () => {
  const sheet = new SheetBuilder('root', 'root').part('R1', [{ n: '1', x: 0, y: 0 }], { id: 'sym-r1', libId: 'Device:R', value: '10k' });
  const schematic = buildSchematic([sheet]);
  const design = { schematic, connectivity: { nets: [], pinNet: {}, wireNet: {} } };
  const documents = [{ record: { id: 'sch', kind: 'schematic', name: 'main.kicad_sch', path: '/x/main.kicad_sch', size: 1 }, status: 'ready', design }] as unknown as WorkspaceApi['state']['documents'];
  const view = (selection: Record<string, string> = {}) => ({ documentId: 'sch', instancePath: '', selection }) as WorkspaceApi['state']['probe']['schematic'];

  it('finds the symbol the schematic selection points at, with its value and library id', () => {
    const symbol = selectedSchematicSymbol(view({ symbolKey: symbolKey('', 'sym-r1') }), documents);
    expect(symbol).toMatchObject({ id: 'sym-r1', libId: 'Device:R', value: '10k' });
    expect(selectedSchematicSymbol(view(), documents)).toBeNull();
    expect(selectedSchematicSymbol(null, documents)).toBeNull();
  });

  it('has a library id even when the symbol has no value', () => {
    const noValue = new SheetBuilder('root', 'root').part('R1', [{ n: '1', x: 0, y: 0 }], { id: 'sym-r1', libId: 'Device:R', value: '' });
    const docs = [{ record: { id: 'sch', kind: 'schematic', name: 'main.kicad_sch', path: '/x/main.kicad_sch', size: 1 }, status: 'ready', design: { schematic: buildSchematic([noValue]), connectivity: { nets: [], pinNet: {}, wireNet: {} } } }] as unknown as WorkspaceApi['state']['documents'];
    expect(selectedSchematicSymbol(view({ symbolKey: symbolKey('', 'sym-r1') }), docs)).toMatchObject({ libId: 'Device:R', value: '' });
  });
});
