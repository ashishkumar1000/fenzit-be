import { deflateRawSync } from 'zlib';
import { ZipGuardError, assertZipWithinLimit } from './zip-guard';

interface ZipEntry {
  name: string;
  method?: number;
  data?: Buffer;
  raw?: Buffer;
  centralCompressed?: number;
  centralLocalOffset?: number;
}

interface BuiltZip {
  buffer: Buffer;
  cdOffset: number;
  eocdOffset: number;
  entries: Array<{ centralOffset: number; localOffset: number }>;
}

/** Builds a real zip with local headers, central directory and EOCD. */
function buildZip(entries: ZipEntry[], comment = Buffer.alloc(0)): BuiltZip {
  const localParts: Buffer[] = [];
  const prepared: Array<{
    name: Buffer;
    method: number;
    compressed: Buffer;
    uncompressedSize: number;
    localOffset: number;
    centralCompressed?: number;
    centralLocalOffset?: number;
  }> = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 0;
    const name = Buffer.from(entry.name);
    const data = entry.data ?? Buffer.alloc(0);
    const compressed =
      entry.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const localOffset = offset;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localParts.push(local, compressed);
    offset += local.length + compressed.length;
    prepared.push({
      name,
      method,
      compressed,
      uncompressedSize: data.length,
      localOffset,
      centralCompressed: entry.centralCompressed,
      centralLocalOffset: entry.centralLocalOffset,
    });
  }

  const cdOffset = offset;
  const centralParts: Buffer[] = [];
  const offsets: Array<{ centralOffset: number; localOffset: number }> = [];
  for (const entry of prepared) {
    const centralOffset = offset;
    const central = Buffer.alloc(46 + entry.name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt32LE(
      entry.centralCompressed ?? entry.compressed.length,
      20,
    );
    central.writeUInt32LE(entry.uncompressedSize, 24);
    central.writeUInt16LE(entry.name.length, 28);
    central.writeUInt32LE(entry.centralLocalOffset ?? entry.localOffset, 42);
    entry.name.copy(central, 46);
    centralParts.push(central);
    offsets.push({ centralOffset, localOffset: entry.localOffset });
    offset += central.length;
  }

  const cdSize = offset - cdOffset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);

  return {
    buffer: Buffer.concat([...localParts, ...centralParts, eocd, comment]),
    cdOffset,
    eocdOffset: cdOffset + cdSize,
    entries: offsets,
  };
}

describe('assertZipWithinLimit', () => {
  it('accepts a valid stored and deflated zip within the inflated budget', () => {
    const zip = buildZip([
      { name: 'a.txt', data: Buffer.from('hello') },
      { name: 'b.txt', method: 8, data: Buffer.from('x'.repeat(500)) },
    ]);
    expect(() => assertZipWithinLimit(zip.buffer, 600)).not.toThrow();
  });

  it('accepts a zip whose EOCD is followed by a comment', () => {
    const zip = buildZip(
      [{ name: 'a.txt', data: Buffer.from('abc') }],
      Buffer.from('sheet comment'),
    );
    expect(() => assertZipWithinLimit(zip.buffer, 3)).not.toThrow();
  });

  it('allows the budget boundary but refuses one byte over (stored)', () => {
    const zip = buildZip([
      { name: 'a.txt', data: Buffer.from('123456') },
      { name: 'b.txt', data: Buffer.from('abcdef') },
    ]);
    expect(() => assertZipWithinLimit(zip.buffer, 12)).not.toThrow();
    expect(() => assertZipWithinLimit(zip.buffer, 11)).toThrow(
      new ZipGuardError('too_much_data'),
    );
  });

  it('counts real inflated bytes, not declared sizes (deflate bomb)', () => {
    const zip = buildZip([
      { name: 'bomb.txt', method: 8, data: Buffer.from('a'.repeat(5000)) },
    ]);
    expect(() => assertZipWithinLimit(zip.buffer, 4999)).toThrow(ZipGuardError);
    expect(() => assertZipWithinLimit(zip.buffer, 5000)).not.toThrow();
  });

  it('refuses a zip with more than 300 entries', () => {
    const entries = Array.from({ length: 301 }, (_, i) => ({
      name: `f${i}.txt`,
      data: Buffer.from(''),
    }));
    const zip = buildZip(entries);
    expect(() => assertZipWithinLimit(zip.buffer, 1024)).toThrow(ZipGuardError);
    try {
      assertZipWithinLimit(zip.buffer, 1024);
    } catch (err) {
      expect((err as ZipGuardError).reason).toBe('too_much_data');
    }
  });

  it('refuses zip64 entry markers as too much data', () => {
    const oversizedSize = buildZip([
      { name: 'a.txt', data: Buffer.from('a'), centralCompressed: 0xffffffff },
    ]);
    const oversizedOffset = buildZip([
      { name: 'a.txt', data: Buffer.from('a'), centralLocalOffset: 0xffffffff },
    ]);
    expect(() => assertZipWithinLimit(oversizedSize.buffer, 100)).toThrow(
      new ZipGuardError('too_much_data'),
    );
    expect(() => assertZipWithinLimit(oversizedOffset.buffer, 100)).toThrow(
      new ZipGuardError('too_much_data'),
    );
  });

  it('rejects a buffer with no EOCD signature or too short to hold one', () => {
    const noEocd = Buffer.alloc(64, 0);
    expect(() => assertZipWithinLimit(noEocd, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );
    expect(() => assertZipWithinLimit(Buffer.from('tiny'), 100)).toThrow(
      new ZipGuardError('unreadable'),
    );
  });

  it('rejects a malformed central-directory entry', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('a') }]);
    const broken = Buffer.from(zip.buffer);
    broken.writeUInt32LE(0, zip.entries[0].centralOffset);
    expect(() => assertZipWithinLimit(broken, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );

    const truncated = zip.buffer.subarray(0, zip.cdOffset + 10);
    expect(() => assertZipWithinLimit(truncated, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );
  });

  it('rejects a malformed local header or data range', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('hello') }]);
    const brokenLocal = Buffer.from(zip.buffer);
    brokenLocal.writeUInt32LE(0, 0);
    expect(() => assertZipWithinLimit(brokenLocal, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );

    const oversizedData = buildZip([
      { name: 'a.txt', data: Buffer.from('hello') },
    ]);
    oversizedData.buffer.writeUInt32LE(
      999,
      oversizedData.entries[0].centralOffset + 20,
    );
    expect(() => assertZipWithinLimit(oversizedData.buffer, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );
  });

  it('rejects an unsupported compression method and corrupt deflate data as unreadable', () => {
    const unsupported = buildZip([
      { name: 'a.txt', method: 9, data: Buffer.from('a') },
    ]);
    expect(() => assertZipWithinLimit(unsupported.buffer, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );

    const corrupt = buildZip([
      {
        name: 'a.txt',
        method: 8,
        raw: Buffer.from([0xff, 0xff, 0xff, 0xff]),
      },
    ]);
    expect(() => assertZipWithinLimit(corrupt.buffer, 100)).toThrow(
      new ZipGuardError('unreadable'),
    );
  });

  it('refuses a second deflated entry that exceeds the remaining cumulative budget', () => {
    const zip = buildZip([
      { name: 'a.txt', method: 8, data: Buffer.from('ab') },
      { name: 'b.txt', method: 8, data: Buffer.from('cd') },
    ]);
    expect(() => assertZipWithinLimit(zip.buffer, 3)).toThrow(
      new ZipGuardError('too_much_data'),
    );
  });

  it('refuses a deflated entry expanding one byte after exact budget exhaustion', () => {
    const zip = buildZip([
      { name: 'a.txt', method: 8, data: Buffer.from('ab') },
      { name: 'b.txt', method: 8, data: Buffer.from('c') },
    ]);
    expect(() => assertZipWithinLimit(zip.buffer, 2)).toThrow(
      new ZipGuardError('too_much_data'),
    );
  });
});
