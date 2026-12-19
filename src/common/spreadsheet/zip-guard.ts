import { inflateRawSync } from 'zlib';

/** Why a zip was refused: not a readable zip, or it holds more than the budget. */
export class ZipGuardError extends Error {
  constructor(readonly reason: 'unreadable' | 'too_much_data') {
    super(reason);
    this.name = 'ZipGuardError';
  }
}

const MAX_ENTRIES = 300;

/**
 * Refuses an .xlsx (a zip) whose entries inflate past `maxInflatedBytes`,
 * before ExcelJS loads it into memory. It counts the bytes that really come
 * out (zlib `maxOutputLength`), not the sizes the zip declares, so a crafted
 * file cannot lie its way past. Reads the central directory, as JSZip does,
 * so it covers exactly the entries ExcelJS would inflate.
 */
export function assertZipWithinLimit(
  buffer: Buffer,
  maxInflatedBytes: number,
): void {
  const eocd = findEndOfCentralDirectory(buffer);
  const entries = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  if (entries > MAX_ENTRIES) throw new ZipGuardError('too_much_data');
  let used = 0;
  for (let i = 0; i < entries; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) {
      throw new ZipGuardError('unreadable');
    }
    const method = buffer.readUInt16LE(at + 10);
    const compressed = buffer.readUInt32LE(at + 20);
    const local = buffer.readUInt32LE(at + 42);
    // 0xFFFFFFFF marks zip64: no template is that big.
    if (compressed === 0xffffffff || local === 0xffffffff)
      throw new ZipGuardError('too_much_data');
    at +=
      46 +
      buffer.readUInt16LE(at + 28) +
      buffer.readUInt16LE(at + 30) +
      buffer.readUInt16LE(at + 32);

    if (
      local + 30 > buffer.length ||
      buffer.readUInt32LE(local) !== 0x04034b50
    ) {
      throw new ZipGuardError('unreadable');
    }
    const start =
      local +
      30 +
      buffer.readUInt16LE(local + 26) +
      buffer.readUInt16LE(local + 28);
    if (start + compressed > buffer.length)
      throw new ZipGuardError('unreadable');
    const data = buffer.subarray(start, start + compressed);
    used += inflatedSize(method, data, maxInflatedBytes - used);
    if (used > maxInflatedBytes) throw new ZipGuardError('too_much_data');
  }
}

function inflatedSize(method: number, data: Buffer, budget: number): number {
  if (method === 0) {
    if (data.length > budget) throw new ZipGuardError('too_much_data');
    return data.length;
  }
  if (method !== 8) throw new ZipGuardError('unreadable');
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(budget, 1) })
      .length;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE')
      throw new ZipGuardError('too_much_data');
    throw new ZipGuardError('unreadable');
  }
}

/** The end-of-central-directory record sits in the last 22 + 65535 bytes. */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const stop = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= stop; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new ZipGuardError('unreadable');
}
