/*
 * Original TRACE module (MIT). Bounded RAR header scanner for ODB++ sniffing and pre-extraction limits.
 *
 * Sources: RAR 4.x and RAR 5.0 archive format facts as published in the RAR technote and the RAR 5.0 format description
 * (marker signatures, block headers, vint encoding, file header fields, extra-area records). No RAR implementation code is used.
 *
 * Only headers are read: file data is skipped by its declared packed size, never decompressed. Work is linear in the number of
 * headers (capped by the caller) and never throws; a damaged or truncated header ends the scan with what was read so far.
 */
export type RarVersion = 4 | 5;

export interface RarScannedEntry {
  name: string;
  directory: boolean;
  encrypted: boolean;
  link: boolean;
  size: number;
}

export interface RarScan {
  version: RarVersion;
  entries: RarScannedEntry[];
  headerEncrypted: boolean;
  volume: boolean;
  solid: boolean;
  /** The header cap was reached while another header was still possible. */
  tooMany: boolean;
  /** An end-of-archive block was reached. */
  complete: boolean;
}

/** RAR 4 (7-byte marker ending in 00) or RAR 5 (8-byte marker ending in 01 00) at the start of `data`. */
export function rarVersion(data: Uint8Array): RarVersion | null {
  if (!(data instanceof Uint8Array) || data.length < 7) return null;
  if (data[0] !== 0x52 || data[1] !== 0x61 || data[2] !== 0x72 || data[3] !== 0x21 || data[4] !== 0x1a || data[5] !== 0x07) return null;
  if (data[6] === 0x00) return 4;
  if (data[6] === 0x01 && data.length >= 8 && data[7] === 0x00) return 5;
  return null;
}

const u16 = (data: Uint8Array, at: number): number => data[at] | data[at + 1] << 8;
const u32 = (data: Uint8Array, at: number): number => (data[at] | data[at + 1] << 8 | data[at + 2] << 16 | data[at + 3] << 24) >>> 0;
const DEFAULT_MAX_NAME = 1024;
const decoder = new TextDecoder('utf-8');

/** A NUL-terminated RAR 4 name (the ANSI part of a Unicode name) or a RAR 5 UTF-8 name. */
function decodeName(bytes: Uint8Array): string {
  const nul = bytes.indexOf(0);
  return decoder.decode(nul < 0 ? bytes : bytes.subarray(0, nul));
}

/** RAR 5 variable-length integer: 7 little-endian bits per byte, bit 7 = continuation, up to 10 bytes. */
function readVint(data: Uint8Array, at: number, end: number): { value: number; next: number } | null {
  let value = 0, mul = 1, pos = at;
  for (let index = 0; index < 10; index++) {
    if (pos >= end) return null;
    const byte = data[pos++];
    value += (byte & 0x7f) * mul;
    if (!Number.isSafeInteger(value)) return null;
    if ((byte & 0x80) === 0) return { value, next: pos };
    mul *= 128;
    if (mul > Number.MAX_SAFE_INTEGER) return null;
  }
  return null;
}

function scanRar4(data: Uint8Array, maxEntries: number, maxNameBytes: number, out: RarScan): void {
  let at = 7;
  while (at + 7 <= data.length) {
    const type = data[at + 2], flags = u16(data, at + 3), headSize = u16(data, at + 5);
    if (headSize < 7 || at + headSize > data.length) return;
    if (type === 0x73) {
      if (flags & 0x0001) out.volume = true;
      if (flags & 0x0008) out.solid = true;
      if (flags & 0x0080) { out.headerEncrypted = true; return; }
      const addSize = (flags & 0x8000) !== 0 ? (headSize >= 11 ? u32(data, at + 7) : NaN) : 0;
      if (!Number.isSafeInteger(addSize)) return;
      const next = at + headSize + addSize;
      if (next <= at || next > data.length) return;
      at = next;
      continue;
    }
    if (type === 0x7b) { out.complete = true; return; }
    if (type === 0x74) {
      if (out.entries.length >= maxEntries) { out.tooMany = true; return; }
      if (headSize < 32) return;
      const large = (flags & 0x0100) !== 0;
      if (large && headSize < 40) return;
      const lowPack = u32(data, at + 7), lowUnp = u32(data, at + 11);
      let packSize = lowPack, unpSize = lowUnp;
      if (large) {
        const highPack = u32(data, at + 32), highUnp = u32(data, at + 36);
        packSize += highPack * 0x1_0000_0000;
        unpSize += highUnp * 0x1_0000_0000;
        if (!Number.isSafeInteger(packSize) || !Number.isSafeInteger(unpSize)) return;
      }
      const nameLength = u16(data, at + 26);
      const nameAt = at + 32 + (large ? 8 : 0);
      if (nameAt + nameLength > at + headSize) return;
      const name = nameLength <= maxNameBytes ? decodeName(data.subarray(nameAt, nameAt + nameLength)) : '';
      const hostOS = data[at + 15], attr = u32(data, at + 28);
      const directory = (hostOS === 3 ? (attr & 0xf000) === 0x4000 : (attr & 0x10) !== 0) || /[\\/]$/.test(name);
      const link = hostOS === 3 && (attr & 0xf000) === 0xa000;
      out.entries.push({ name, directory, encrypted: (flags & 0x0004) !== 0, link, size: unpSize });
      const next = at + headSize + packSize;
      if (!Number.isSafeInteger(next) || next <= at || next > data.length) return;
      at = next;
      continue;
    }
    const addSize = (flags & 0x8000) !== 0 ? (headSize >= 11 ? u32(data, at + 7) : NaN) : 0;
    if (!Number.isSafeInteger(addSize)) return;
    const next = at + headSize + addSize;
    if (next <= at || next > data.length) return;
    at = next;
  }
}

function scanRar5(data: Uint8Array, maxEntries: number, maxNameBytes: number, out: RarScan): void {
  let at = 8;
  while (at + 5 <= data.length) {
    const sizeField = readVint(data, at + 4, data.length);
    if (!sizeField || sizeField.value < 2) return;
    const bodyStart = sizeField.next, bodyEnd = bodyStart + sizeField.value;
    if (!Number.isSafeInteger(bodyEnd) || bodyEnd > data.length) return;
    let pos = bodyStart;
    const typeField = readVint(data, pos, bodyEnd);
    if (!typeField) return;
    pos = typeField.next;
    const flagsField = readVint(data, pos, bodyEnd);
    if (!flagsField) return;
    pos = flagsField.next;
    const type = typeField.value, flags = flagsField.value;
    let extraSize = 0, dataSize = 0;
    if (flags & 0x0001) {
      const extraField = readVint(data, pos, bodyEnd);
      if (!extraField) return;
      extraSize = extraField.value; pos = extraField.next;
    }
    if (flags & 0x0002) {
      const dataField = readVint(data, pos, bodyEnd);
      if (!dataField) return;
      dataSize = dataField.value; pos = dataField.next;
    }
    if (extraSize > bodyEnd - pos) return;
    const extraStart = bodyEnd - extraSize;
    if (type === 4) { out.headerEncrypted = true; return; }
    if (type === 5) { out.complete = true; return; }
    if (type === 1) {
      const archiveFlags = readVint(data, pos, extraStart);
      if (!archiveFlags) return;
      if (archiveFlags.value & 0x0001) out.volume = true;
      if (archiveFlags.value & 0x0004) out.solid = true;
    } else if (type === 2) {
      if (out.entries.length >= maxEntries) { out.tooMany = true; return; }
      const take = () => { const field = readVint(data, pos, extraStart); if (!field) return null; pos = field.next; return field.value; };
      const fileFlags = take(); if (fileFlags === null) return;
      const unpSize = take(); if (unpSize === null) return;
      const attr = take(); if (attr === null) return;
      if (fileFlags & 0x0002) { if (pos + 4 > extraStart) return; pos += 4; }
      if (fileFlags & 0x0004) { if (pos + 4 > extraStart) return; pos += 4; }
      const compInfo = take(); if (compInfo === null) return;
      const hostOS = take(); if (hostOS === null) return;
      const nameLength = take(); if (nameLength === null) return;
      if (nameLength > extraStart - pos) return;
      const name = nameLength <= maxNameBytes ? decoder.decode(data.subarray(pos, pos + nameLength)) : '';
      pos += nameLength;
      let encrypted = false, link = false;
      let extraPos = extraStart, guard = 0;
      while (extraPos < bodyEnd && guard++ < 4096) {
        const recordSize = readVint(data, extraPos, bodyEnd);
        if (!recordSize || recordSize.value === 0) break;
        const recordAt = recordSize.next, recordEnd = recordAt + recordSize.value;
        if (!Number.isSafeInteger(recordEnd) || recordEnd > bodyEnd) break;
        const recordType = readVint(data, recordAt, recordEnd);
        if (!recordType) break;
        if (recordType.value === 0x01) encrypted = true;
        if (recordType.value === 0x05) link = true;
        extraPos = recordEnd;
      }
      out.entries.push({ name, directory: (fileFlags & 0x0001) !== 0, encrypted, link, size: unpSize });
    }
    const next = bodyEnd + ((flags & 0x0002) ? dataSize : 0);
    if (!Number.isSafeInteger(next) || next <= at || next > data.length) return;
    at = next;
  }
}

/**
 * Walks the header chain of a RAR archive without unpacking anything. Stops at `maxEntries`, the end block, a damaged header
 * or the end of `data`; the result with tooMany tells a caller that the archive holds at least maxEntries + 1 headers.
 */
export function scanRar(data: Uint8Array, maxEntries = 4096, maxNameBytes = DEFAULT_MAX_NAME): RarScan | null {
  if (!(data instanceof Uint8Array)) return null;
  const version = rarVersion(data);
  if (!version) return null;
  const out: RarScan = { version, entries: [], headerEncrypted: false, volume: false, solid: false, tooMany: false, complete: false };
  if (maxEntries < 1) { out.tooMany = true; return out; }
  try {
    if (version === 4) scanRar4(data, maxEntries, maxNameBytes, out); else scanRar5(data, maxEntries, maxNameBytes, out);
  } catch { /* total: a hostile head yields what was read so far */ }
  return out;
}

/** Entry names visible in `data` (at most maxEntries), for structure sniffing. Never throws. */
export function rarEntryNames(data: Uint8Array, maxEntries = 4096, maxNameBytes = DEFAULT_MAX_NAME): string[] {
  const scan = scanRar(data, maxEntries, maxNameBytes);
  return scan ? scan.entries.map(entry => entry.name).filter(Boolean) : [];
}
