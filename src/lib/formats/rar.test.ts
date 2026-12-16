import { describe, expect, it } from 'vitest';
import { BoardFormatError } from './common';
import { detectFormat, parseBoardDetailed } from './dispatch';
import { containerKind, normalizeEntryPath, odbTail, readContainer, resolveLimits, sniffContainer } from './odbpp-archive';
import { parseOdbpp, readOdbpp, sniffOdbpp } from './odbpp';
import { sniffOdbppHead } from './odbpp-sniff';
import { bytesOf, rar4Of, rar5Of, rooted, writeJob, zipOf } from './odbpp-fixture';
import { rarEntryNames, scanRar } from './rar-format';

const limits = (overrides: Parameters<typeof resolveLimits>[0] = {}) => resolveLimits(overrides);
const failure = (action: () => unknown): BoardFormatError => {
  try { action(); } catch (error) { if (error instanceof BoardFormatError) return error; throw error; }
  throw new Error('expected a BoardFormatError');
};
const SNIFF = 64 * 1024;
const job = writeJob();
const folder = rooted(job, 'odb/');
const expectedKeys = Object.keys(folder).filter(path => odbTail(normalizeEntryPath(path)!)).map(path => normalizeEntryPath(path)!).sort();
function prng(seed: number) { let state = seed >>> 0 || 1; return () => (state = (state ^ state << 13) >>> 0, state = (state ^ state >>> 17) >>> 0, state = (state ^ state << 5) >>> 0, state / 2 ** 32); }
const noise = (length: number, seed = length) => { const random = prng(seed), out = new Uint8Array(length); for (let index = 0; index < length; index++) out[index] = Math.floor(random() * 256); return out; };

describe('RAR containers (RAR 4 and RAR 5)', () => {
  it('reads stored RAR 4 and RAR 5 archives with the same product model as a ZIP', () => {
    const reference = parseOdbpp({ name: 'job.zip', data: zipOf(folder) })!;
    for (const [version, data] of [
      ['rar4', rar4Of(folder)], ['rar5', rar5Of(folder)],
      ['rar4 solid', rar4Of(folder, { archiveFlags: 0x0008 })], ['rar5 solid', rar5Of(folder, { archiveFlags: 0x0004 })],
    ] as const) {
      const tree = readContainer(data, limits())!;
      expect([...tree.files.keys()].sort(), version).toEqual(expectedKeys);
      expect(tree.container, version).toBe('rar');
      const board = parseOdbpp({ name: 'job.rar', data })!;
      expect(board.components.map(component => component.ref).sort(), version).toEqual(reference.components.map(component => component.ref).sort());
      expect(board.pins.length, version).toBe(reference.pins.length);
      expect(board.nets.map(net => net.name).sort(), version).toEqual(reference.nets.map(net => net.name).sort());
      expect(readOdbpp({ name: 'job.rar', data })!.root, version).toBe('odb');
      expect(parseOdbpp({ name: 'job.rar', data })!.name, version).toBe('job');
      expect(containerKind(data), version).toBe('rar');
    }
  });

  it('walks RAR headers without unpacking: names, sizes, flags and the entry cap', () => {
    for (const data of [rar4Of(folder), rar5Of(folder)]) {
      const scan = scanRar(data, 4096)!;
      expect(scan.entries.map(entry => entry.name)).toEqual(Object.keys(folder));
      expect(scan.entries[0]).toMatchObject({ name: 'odb/matrix/matrix', directory: false, encrypted: false, link: false, size: bytesOf(folder['odb/matrix/matrix']).length });
      expect(scan.tooMany).toBe(false);
      expect(rarEntryNames(data)).toEqual(Object.keys(folder));
      const limited = scanRar(data, 3)!;
      expect(limited.entries).toHaveLength(3);
      expect(limited.tooMany).toBe(true);
      expect(scanRar(data.subarray(0, 20), 4096)?.entries ?? []).toEqual(expect.any(Array));
    }
    expect(scanRar(Uint8Array.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01]))).toBeNull(); // incomplete RAR 5 marker
    expect(scanRar(bytesOf('not a rar'))).toBeNull();
  });

  it('reads a RAR 5 file with an extra-area record and handles roots two directories deep', () => {
    const extra = { 'export/odb/matrix/matrix': Uint8Array.from([2, 0x7f, 0]) };
    const data = rar5Of(rooted(rooted(job, 'odb/'), 'export/'), { extra });
    const scan = scanRar(data, 4096)!;
    expect(scan.entries.some(entry => entry.name === 'export/odb/matrix/matrix')).toBe(true);
    const tree = readContainer(data, limits())!;
    expect(tree.files.has('export/odb/matrix/matrix')).toBe(true);
    expect(parseOdbpp({ name: 'nested.rar', data })!.components.length).toBeGreaterThan(0);
  });

  it('ignores unsafe paths and links, and discloses them', () => {
    for (const make of [rar4Of, rar5Of]) {
      const data = make({ '../evil/matrix/matrix': 'x', '/abs/misc/info': 'y', ...folder });
      const tree = readContainer(data, limits())!;
      expect(tree.unsafePaths).toBe(2);
      expect([...tree.files.keys()].sort()).toEqual(expectedKeys);
    }
    const link = rar4Of({ ...folder, 'odb/steps/pcb/profile': '' }, { link: ['odb/steps/pcb/profile'] });
    const tree = readContainer(link, limits())!;
    expect(tree.links).toBe(1);
    expect(tree.files.has('odb/steps/pcb/profile')).toBe(false);
    expect([...tree.files.keys()].sort()).toEqual(expectedKeys.filter(key => key !== 'odb/steps/pcb/profile'));
  });

  it('refuses encrypted entries and encrypted or multi-volume archive headers', () => {
    for (const make of [rar4Of, rar5Of]) {
      const encrypted = make(folder, { encrypt: ['odb/misc/info'] });
      expect(failure(() => readContainer(encrypted, limits())).code).toBe('UNSUPPORTED_VARIANT');
      // An encrypted entry that is not part of the product model is ignored.
      const unused = make({ ...folder, 'readme.txt': 'hello' }, { encrypt: ['readme.txt'] });
      expect([...readContainer(unused, limits())!.files.keys()].sort()).toEqual(expectedKeys);
      const split = make(folder, { archiveFlags: 0x0001 });
      expect(failure(() => readContainer(split, limits())).code).toBe('UNSUPPORTED_VARIANT');
    }
    expect(failure(() => readContainer(rar4Of(folder, { archiveFlags: 0x0080 }), limits())).code).toBe('UNSUPPORTED_VARIANT');
  });

  it('stops at the entry, file, kept-byte and stream budgets before unpacking', () => {
    for (const make of [rar4Of, rar5Of]) {
      expect(failure(() => readContainer(make(folder), limits({ maxEntries: 2 }))).code).toBe('LIMIT_EXCEEDED');
      expect(failure(() => readContainer(make(folder), limits({ maxKeptBytes: 50 }))).code).toBe('LIMIT_EXCEEDED');
      expect(failure(() => readContainer(make(folder, { unpSizeOverride: { 'odb/misc/info': 1 << 20 } }), limits({ maxEntryBytes: 1024 }))).code).toBe('LIMIT_EXCEEDED');
      expect(failure(() => readContainer(make(folder), limits({ maxStreamBytes: 100 }))).code).toBe('LIMIT_EXCEEDED');
      expect(failure(() => readContainer(make(folder), limits({ maxArchiveBytes: 10 }))).code).toBe('LIMIT_EXCEEDED');
    }
    // A layer file over its own budget is dropped and disclosed, not a failure.
    const layerBytes = Object.entries(folder).filter(([path]) => /layers\/.*\/(?:features|tools)$/.test(path)).reduce((sum, [, data]) => sum + bytesOf(data).length, 0);
    const layer = readContainer(rar5Of({ ...folder, 'odb/steps/pcb/layers/top/features': 'F 0\n'.repeat(100) }), limits({ maxAuxBytes: layerBytes + 20 }))!;
    expect(layer.auxDropped).toEqual(['odb/steps/pcb/layers/top/features']);
    expect(layer.files.has('odb/matrix/matrix')).toBe(true);
  });

  it('reports damaged RAR data as a format error, never as another error', () => {
    for (const make of [rar4Of, rar5Of]) {
      const data = make(folder);
      const corrupted = make(folder, { crcOverride: { 'odb/misc/info': 0x12345678 } });
      expect(failure(() => readContainer(corrupted, limits())).code).toBe('INVALID_FORMAT');
      for (const cut of [7, 20, data.length >> 1]) {
        const piece = data.subarray(0, cut);
        try { readContainer(piece, limits()); } catch (error) { expect(error, `cut ${cut}`).toBeInstanceOf(BoardFormatError); }
      }
      const sizeLie = make(folder, { unpSizeOverride: { 'odb/matrix/matrix': 5 } });
      expect(failure(() => readContainer(sizeLie, limits())).code).toBe('INVALID_FORMAT');
    }
    const random = prng(0x5a17);
    const samples = [rar4Of(folder), rar5Of(folder)];
    let errors = 0, trees = 0;
    for (let round = 0; round < 300; round++) {
      const sample = samples[round % samples.length], bytes = sample.slice();
      const flips = 1 + Math.floor(random() * 6);
      for (let flip = 0; flip < flips; flip++) bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
      const cut = random() < 0.3 ? Math.floor(random() * bytes.length) : bytes.length;
      try { if (readContainer(bytes.subarray(0, cut), limits({ maxStreamBytes: 8 << 20 }))) trees++; }
      catch (error) { expect(error, `round ${round}`).toBeInstanceOf(BoardFormatError); errors++; }
    }
    expect(errors + trees).toBeGreaterThan(200);
  });
});

describe('RAR sniffing and dispatch', () => {
  it('identifies the product model from RAR headers in the sniff window', () => {
    for (const [version, data] of [['rar4', rar4Of(folder)], ['rar5', rar5Of(folder)]] as const) {
      const found = sniffOdbppHead(data.subarray(0, SNIFF), data.length)!;
      expect(found.container, version).toBe('rar');
      expect(found.confidence, version).toBeGreaterThan(60);
      expect(found.confidence, version).toBeLessThan(90);
      expect(found.reason, version).toMatch(/RAR/);
    }
    const photo = noise(80 * 1024);
    const late = rar5Of({ 'photos/board.jpg': photo, ...folder });
    expect(sniffOdbppHead(late.subarray(0, SNIFF), late.length)).toMatchObject({ container: 'rar', confidence: 5 });
    expect(sniffContainer(late, limits())!.paths).toContain('odb/matrix/matrix');
    expect(parseOdbpp({ name: 'late.rar', data: late })!.components.length).toBeGreaterThan(0);
    expect(sniffOdbpp(late)).toMatchObject({ id: 'odbpp', container: 'rar', confidence: 0.98 });
  });

  it('explains encrypted or split RARs even when their entry names are hidden', () => {
    const encrypted = rar4Of(folder, { archiveFlags: 0x0080 });
    expect(sniffOdbppHead(encrypted.subarray(0, SNIFF), encrypted.length)).toMatchObject({ container: 'rar', confidence: 5 });
    expect(sniffOdbpp(encrypted)).toBeNull();
    expect(failure(() => parseOdbpp({ name: 'secret.rar', data: encrypted })).code).toBe('UNSUPPORTED_VARIANT');
    expect(failure(() => parseBoardDetailed({ name: 'secret.rar', data: encrypted })).message).toMatch(/encrypted RAR/);
    const split = rar5Of(folder, { archiveFlags: 0x0001 });
    expect(failure(() => parseOdbpp({ name: 'part1.rar', data: split })).code).toBe('UNSUPPORTED_VARIANT');
  });

  it('keeps a RAR of other files possible but declines it cleanly', () => {
    const other = rar5Of({ 'docs/readme.txt': 'hello' });
    expect(sniffOdbppHead(other.subarray(0, SNIFF), other.length)).toMatchObject({ container: 'rar', confidence: 5 });
    expect(sniffOdbpp(other)).toBeNull();
    expect(parseOdbpp({ name: 'docs.rar', data: other })).toBeNull();
    expect(detectFormat({ name: 'docs.rar', data: other }).map(candidate => candidate.adapter.id)).toEqual(['odbpp']);
    expect(() => parseBoardDetailed({ name: 'docs.rar', data: other })).toThrow(expect.objectContaining({ code: 'UNRECOGNIZED' }));
  });

  it('reads RAR archives through the ODB++ adapter by content, whatever the extension', () => {
    for (const name of ['job.rar', 'JOB.RAR', 'upload.bin']) {
      const result = parseBoardDetailed({ name, data: rar5Of(folder) });
      expect(result.adapter).toBe('odbpp');
      expect(result.board.components.length).toBeGreaterThan(0);
    }
  });

  it('is total on hostile RAR heads', () => {
    const random = prng(0xbadf00d);
    const starts: number[][] = [[0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00], [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00], [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]];
    for (const start of starts) for (let round = 0; round < 80; round++) {
      const data = Uint8Array.from({ length: 200 + Math.floor(random() * 4000) }, () => Math.floor(random() * 256));
      data.set(start.slice(0, Math.min(start.length, data.length)));
      try {
        const found = sniffOdbppHead(data, data.length + (round % 3) * 1000);
        if (found) { expect(Number.isInteger(found.confidence) && found.confidence > 0 && found.confidence < 90).toBe(true); expect(found.reason.length).toBeGreaterThan(0); }
      } catch (error) { throw new Error(`RAR sniff threw: ${String(error)}`); }
    }
  });
});
