/*
 * Original TRACE module (MIT). Bounded in-memory RAR extraction for ODB++ archives.
 *
 * The RAR 4/RAR 5 decompressor is the official UnRAR code compiled to WebAssembly by node-unrar-js (MIT wrapper; unrar is
 * used only in memory). The WASM bytes are inlined by the build (see vite.config.ts), so the decoder starts synchronously
 * without a network request and runs inside the same sandboxed worker as the board reader. Only the ODB++ files the reader
 * selected are ever extracted; every selected entry is checked against its declared size and CRC-32, and declared sizes
 * are bounded before decompression starts.
 */
import { ExtractorData } from 'node-unrar-js/esm/js/ExtractorData.js';
import unrarFactory from 'node-unrar-js/esm/js/unrar.js';
import wasmBase64 from 'node-unrar-js/esm/js/unrar.wasm?inline';
import { BoardFormatError } from './common';

export type RarErrorKind = 'damaged' | 'encrypted' | 'split' | 'limit' | 'memory' | 'reference' | 'unsupported';

export class RarReadError extends Error {
  constructor(readonly kind: RarErrorKind, message: string) {
    super(message);
    this.name = 'RarReadError';
  }
}

export interface RarEntry {
  name: string;
  directory: boolean;
  encrypted: boolean;
  size: number;
  packedSize: number;
  crc: number;
}

export interface RarArchiveInfo {
  volume: boolean;
  solid: boolean;
  headerEncrypted: boolean;
}

export interface RarReadLimits {
  maxEntries: number;
  maxStreamBytes: number;
  maxEntryBytes: number;
}

export interface RarHandlers {
  /** Called once after the archive header is read; throwing BoardFormatError or RarReadError stops the read. */
  onArchive?(info: RarArchiveInfo): void;
  /** Called for every header in order; return true to extract that entry's bytes (onFile then receives them). */
  onEntry(entry: RarEntry): boolean;
  /** Called once for every extracted entry, in archive order. Throwing stops the read. */
  onFile(entry: RarEntry, data: Uint8Array): void;
}

interface UnrarModule {
  RarArchive: new () => {
    open(file: string, password: string, listOnly: boolean): unknown;
    getFileHeader(): unknown;
    readFile(skip: boolean): unknown;
    delete(): void;
  };
  extractor?: unknown;
  [key: string]: unknown;
}

interface RawFileHeader {
  name: string;
  flags: { encrypted: boolean; solid: boolean; directory: boolean };
  packSize: number;
  unpSize: number;
  crc: number;
}

interface RawArcHeader {
  flags: { volume: boolean; solid: boolean; headerEncrypted: boolean };
}

let cachedModule: UnrarModule | null = null;

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function loadUnrar(): UnrarModule {
  if (cachedModule && typeof cachedModule.RarArchive === 'function') return cachedModule;
  try {
    const binary = decodeBase64(wasmBase64);
    const options: Record<string, unknown> = {
      wasmBinary: binary,
      instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
        const module = new WebAssembly.Module(binary as unknown as BufferSource);
        const instance = new WebAssembly.Instance(module, imports);
        receive(instance, module);
        return instance.exports;
      },
    };
    const ready = unrarFactory(options);
    if (ready && typeof (ready as Promise<unknown>).catch === 'function') void (ready as Promise<unknown>).catch(() => {});
    if (typeof options.RarArchive !== 'function') throw new Error('RAR bindings are missing');
    cachedModule = options as unknown as UnrarModule;
    return cachedModule;
  } catch {
    throw new RarReadError('unsupported', 'the RAR decoder could not be started.');
  }
}

class BoundedRarData extends ExtractorData {
  private readonly written = new Map<number, number>();

  constructor(unrar: unknown, data: ArrayBuffer, private readonly maxEntryBytes: number) {
    super(unrar, data, '');
  }

  protected override write(fd: number, buf: number, size: number): boolean {
    const total = (this.written.get(fd) ?? 0) + size;
    if (!Number.isSafeInteger(total) || total > this.maxEntryBytes) {
      throw new RarReadError('limit', `an entry expands beyond the ${this.maxEntryBytes}-byte limit.`);
    }
    this.written.set(fd, total);
    return super.write(fd, buf, size);
  }
}

function entryOf(header: RawFileHeader): RarEntry {
  if (!header || typeof header.name !== 'string' || !Number.isSafeInteger(header.unpSize) || header.unpSize < 0
    || !Number.isSafeInteger(header.packSize) || header.packSize < 0) {
    throw new RarReadError('damaged', 'the RAR archive has an invalid file header.');
  }
  return {
    name: header.name,
    directory: !!header.flags?.directory,
    encrypted: !!header.flags?.encrypted,
    size: header.unpSize,
    packedSize: header.packSize,
    crc: Number.isFinite(header.crc) ? header.crc >>> 0 : 0,
  };
}

function classify(error: unknown): never {
  if (error instanceof RarReadError || error instanceof BoardFormatError) throw error;
  const reason = typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined;
  if (typeof reason === 'string' && reason.startsWith('ERAR_')) {
    switch (reason) {
      case 'ERAR_MISSING_PASSWORD':
      case 'ERAR_BAD_PASSWORD':
        throw new RarReadError('encrypted', 'encrypted RAR archives are not supported.');
      case 'ERAR_EREFERENCE':
        throw new RarReadError('reference', 'the RAR archive references another volume; split archives are not supported.');
      case 'ERAR_BAD_DATA':
        throw new RarReadError('damaged', 'the RAR archive is damaged (a member failed its integrity check).');
      case 'ERAR_BAD_ARCHIVE':
      case 'ERAR_UNKNOWN_FORMAT':
        throw new RarReadError('damaged', 'the RAR archive is damaged or not a RAR file.');
      case 'ERAR_NO_MEMORY':
        throw new RarReadError('memory', 'the RAR archive exceeds the memory budget.');
      default:
        throw new RarReadError('damaged', `the RAR archive could not be read (${reason}).`);
    }
  }
  const message = error instanceof Error ? error.message.slice(0, 120) : '';
  throw new RarReadError('damaged', message ? `the RAR archive is damaged (${message}).` : 'the RAR archive is damaged.');
}

/**
 * Reads one RAR archive in memory: lists every header (counted and bounded against maxEntries/maxStreamBytes), asks the
 * handlers which entries to extract, then extracts only those entries and hands their bytes to onFile. Nothing is written to
 * disk. Any failure is a RarReadError (or the BoardFormatError a handler threw).
 */
export function processRar(data: Uint8Array, limits: RarReadLimits, handlers: RarHandlers): void {
  let module: UnrarModule | null = null;
  let extractor: BoundedRarData | null = null;
  try {
    module = loadUnrar();
    extractor = new BoundedRarData(module, data as unknown as ArrayBuffer, limits.maxEntryBytes);
    module.extractor = extractor;
    const listing = extractor.getFileList() as { arcHeader: RawArcHeader; fileHeaders: Iterable<RawFileHeader> };
    const arc = listing.arcHeader;
    const info: RarArchiveInfo = { volume: !!arc.flags.volume, solid: !!arc.flags.solid, headerEncrypted: !!arc.flags.headerEncrypted };
    handlers.onArchive?.(info);
    if (info.volume) throw new RarReadError('split', 'multi-volume (split) RAR archives are not supported.');
    if (info.headerEncrypted) throw new RarReadError('encrypted', 'encrypted RAR archives are not supported.');
    const selected = new Set<string>();
    let count = 0, declared = 0;
    for (const header of listing.fileHeaders) {
      count++;
      if (count > limits.maxEntries) throw new RarReadError('limit', `more than ${limits.maxEntries} entries.`);
      const entry = entryOf(header);
      if (!entry.directory) {
        declared += entry.size;
        if (!Number.isSafeInteger(declared) || declared > limits.maxStreamBytes) {
          throw new RarReadError('limit', `the decompressed archive exceeds ${limits.maxStreamBytes} bytes.`);
        }
      }
      if (handlers.onEntry(entry)) selected.add(entry.name);
    }
    if (selected.size > 0) {
      const extracted = extractor.extract({ files: (header: RawFileHeader) => selected.has(header.name) }) as { files: Iterable<{ fileHeader: RawFileHeader; extraction?: Uint8Array }> };
      for (const file of extracted.files) {
        const entry = entryOf(file.fileHeader);
        if (!selected.has(entry.name)) continue;
        if (!(file.extraction instanceof Uint8Array)) throw new RarReadError('damaged', 'an entry could not be extracted.');
        handlers.onFile(entry, file.extraction);
      }
    }
  } catch (error) {
    classify(error);
  } finally {
    const internal = extractor as unknown as { _archive?: { delete(): void } | null; closeArc?: () => void } | null;
    try { if (internal?._archive) internal.closeArc?.(); } catch { /* the archive is already closed after an unrar failure */ }
    if (module) module.extractor = null;
  }
}
