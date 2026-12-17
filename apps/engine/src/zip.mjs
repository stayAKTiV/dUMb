import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { createDeflateRaw, createInflateRaw } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

// Minimal, dependency-free ZIP writer and verifier. Entries are streamed from
// disk through a raw deflate transform, so archives scale to sizes far beyond
// memory. Sizes are emitted in data descriptors (general-purpose flag bit 3).

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buffer, previous = 0) {
  let crc = (previous ^ -1) >>> 0;
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function dosDateTime(isoString) {
  const date = new Date(isoString);
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((Math.max(0, date.getFullYear() - 1980)) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

function normalizeEntryName(name) {
  const clean = String(name ?? '').replace(/\\/g, '/').split('/').map((part) => part.replace(/[\u0000-\u001f\u007f]/g, '').trim()).filter((part) => part && part !== '.' && part !== '..').join('/');
  if (!clean || String(name ?? '').includes('..')) throw new Error(`Unsafe archive entry name: ${name}`);
  return clean;
}

function u16(value) { const buffer = Buffer.alloc(2); buffer.writeUInt16LE(value & 0xffff, 0); return buffer; }
function u32(value) { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value >>> 0, 0); return buffer; }

class CrcCountPassThrough {
  constructor() {
    this.bytes = 0;
    this.crc = 0;
  }
  update(chunk) {
    this.crc = crc32(chunk, this.crc);
    this.bytes += chunk.length;
  }
}

async function appendFileEntry(archiveStream, central, { name, sourcePath, isoDate, useDeflate = true }) {
  const safeName = Buffer.from(normalizeEntryName(name), 'utf8');
  const source = await stat(sourcePath);
  if (!source.isFile() || source.size === 0) throw new Error(`Archive source is empty or missing: ${sourcePath}`);
  const { dosTime, dosDate } = dosDateTime(isoDate);
  const offset = archiveStream.bytesWritten;
  const header = Buffer.concat([
    u32(0x04034b50), u16(20), u16(0x0808), u16(useDeflate ? 8 : 0),
    u16(dosTime), u16(dosDate), u32(0), u32(0), u32(0),
    u16(safeName.length), u16(0), safeName,
  ]);
  await writeAll(archiveStream, header);

  const measurements = { crc: 0, uncompressed: 0, compressed: 0 };
  const meterSource = new Transform({
    transform(chunk, _encoding, callback) {
      measurements.crc = crc32(chunk, measurements.crc);
      measurements.uncompressed += chunk.length;
      callback(null, chunk);
    },
  });
  const writeSink = new Writable({
    write(chunk, _encoding, callback) {
      measurements.compressed += chunk.length;
      archiveStream.write(chunk, callback);
    },
  });
  const readStream = createReadStream(sourcePath);
  try {
    await pipeline(readStream, meterSource, ...(useDeflate ? [createDeflateRaw({ level: 6 })] : []), writeSink);
  } catch (error) {
    readStream.destroy();
    throw error;
  }
  const descriptor = Buffer.concat([u32(0x08074b50), u32(measurements.crc), u32(measurements.compressed), u32(measurements.uncompressed)]);
  await writeAll(archiveStream, descriptor);
  central.push({
    name: safeName, crc: measurements.crc, compressedSize: measurements.compressed, uncompressedSize: measurements.uncompressed,
    method: useDeflate ? 8 : 0, dosTime, dosDate, offset,
  });
}

async function appendBufferEntry(archiveStream, central, { name, content, isoDate }) {
  const safeName = Buffer.from(normalizeEntryName(name), 'utf8');
  const payload = Buffer.from(content, 'utf8');
  const { dosTime, dosDate } = dosDateTime(isoDate);
  const offset = archiveStream.bytesWritten;
  const compressed = await deflateBuffer(payload);
  const header = Buffer.concat([
    u32(0x04034b50), u16(20), u16(0x0800), u16(8), u16(dosTime), u16(dosDate),
    u32(crc32(payload)), u32(compressed.length), u32(payload.length),
    u16(safeName.length), u16(0), safeName,
  ]);
  await writeAll(archiveStream, header);
  await writeAll(archiveStream, compressed);
  central.push({
    name: safeName, crc: crc32(payload), compressedSize: compressed.length, uncompressedSize: payload.length,
    method: 8, dosTime, dosDate, offset,
  });
}

function deflateBuffer(payload) {
  const chunks = [];
  const deflate = createDeflateRaw({ level: 9 });
  return new Promise((resolvePromise, reject) => {
    deflate.on('data', (chunk) => chunks.push(chunk));
    deflate.on('end', () => resolvePromise(Buffer.concat(chunks)));
    deflate.on('error', reject);
    deflate.end(payload);
  });
}

async function writeAll(stream, buffer) {
  return new Promise((resolvePromise, reject) => {
    stream.write(buffer, (error) => (error ? reject(error) : resolvePromise()));
  });
}

export async function createZipArchive({ destinationPath, entries, comment = '' }) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('An archive requires at least one entry');
  const seen = new Set();
  for (const entry of entries) {
    const safeName = normalizeEntryName(entry.name);
    if (seen.has(safeName)) throw new Error(`Duplicate archive entry name: ${safeName}`);
    seen.add(safeName);
  }
  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
  const temporary = `${destinationPath}.${Date.now()}.tmp`;
  const isoDate = new Date().toISOString();
  const central = [];
  const archiveStream = createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
  try {
    for (const entry of entries) {
      if (entry.content !== undefined) await appendBufferEntry(archiveStream, central, { name: entry.name, content: entry.content, isoDate });
      else await appendFileEntry(archiveStream, central, { name: entry.name, sourcePath: entry.path, isoDate, useDeflate: entry.deflate !== false });
    }
    const centralOffset = archiveStream.bytesWritten;
    const records = [];
    for (const item of central) {
      records.push(Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(item.method), u16(item.dosTime), u16(item.dosDate),
        u32(item.crc), u32(item.compressedSize), u32(item.uncompressedSize),
        u16(item.name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(item.offset), item.name,
      ]));
    }
    const centralDirectory = Buffer.concat(records);
    await writeAll(archiveStream, centralDirectory);
    const commentBuffer = Buffer.from(String(comment ?? ''), 'utf8');
    await writeAll(archiveStream, Buffer.concat([
      u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length),
      u32(centralDirectory.length), u32(centralOffset), u16(commentBuffer.length), commentBuffer,
    ]));
    await new Promise((resolvePromise, reject) => {
      archiveStream.end((error) => (error ? reject(error) : resolvePromise()));
    });
    await rename(temporary, destinationPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    archiveStream.destroy();
    throw error;
  }
  return { path: destinationPath, entryCount: central.length };
}

// Structural + content verification: walk the end-of-central-directory record,
// every central directory entry and every local header, then fully decode each
// entry and compare sizes and CRC32 values. Returns per-entry results.
export async function verifyZipArchive(archivePath) {
  const info = await stat(archivePath);
  if (!info.isFile() || info.size < 22) throw new Error('Archive is missing or too small to be a ZIP file');
  const chunks = [];
  const stream = createReadStream(archivePath);
  for await (const chunk of stream) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);

  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_536); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('End of central directory record was not found');
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize > eocd) throw new Error('Central directory extends past the end-of-central-directory record');

  const entries = [];
  let pointer = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (pointer + 46 > bytes.length || bytes.readUInt32LE(pointer) !== 0x02014b50) throw new Error(`Central directory entry ${index} is corrupt`);
    const method = bytes.readUInt16LE(pointer + 10);
    const crc = bytes.readUInt32LE(pointer + 16);
    const compressedSize = bytes.readUInt32LE(pointer + 20);
    const uncompressedSize = bytes.readUInt32LE(pointer + 24);
    const nameLength = bytes.readUInt16LE(pointer + 28);
    const extraLength = bytes.readUInt16LE(pointer + 30);
    const commentLength = bytes.readUInt16LE(pointer + 32);
    const localOffset = bytes.readUInt32LE(pointer + 42);
    const name = bytes.subarray(pointer + 46, pointer + 46 + nameLength).toString('utf8');
    pointer += 46 + nameLength + extraLength + commentLength;

    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Local header for ${name} is corrupt`);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) throw new Error(`Entry ${name} extends past the end of the archive`);

    const compressed = bytes.subarray(dataStart, dataEnd);
    let decoded;
    if (method === 0) decoded = compressed;
    else if (method === 8) decoded = await inflateBuffer(compressed);
    else throw new Error(`Entry ${name} uses an unsupported compression method ${method}`);
    if (decoded.length !== uncompressedSize) throw new Error(`Entry ${name} decoded to ${decoded.length} bytes, expected ${uncompressedSize}`);
    const actualCrc = crc32(decoded);
    entries.push({
      name, method, sizeBytes: uncompressedSize, compressedSize, crc32: actualCrc,
      matchesCrc: actualCrc === crc, ok: actualCrc === crc,
    });
  }
  return { entryCount: entries.length, sizeBytes: info.size, entries, ok: entries.every((entry) => entry.ok) };
}

function inflateBuffer(compressed) {
  const chunks = [];
  const inflate = createInflateRaw();
  return new Promise((resolvePromise, reject) => {
    inflate.on('data', (chunk) => chunks.push(chunk));
    inflate.on('end', () => resolvePromise(Buffer.concat(chunks)));
    inflate.on('error', reject);
    inflate.end(compressed);
  });
}

// Extracts one entry by name (used by tests and by safe single-file re-delivery).
export async function readZipEntry(archivePath, entryName) {
  const report = await verifyZipArchive(archivePath);
  const entry = report.entries.find((item) => item.name === entryName);
  if (!entry) throw new Error(`Archive does not contain the entry ${entryName}`);
  const bytes = await readFile(archivePath);
  const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let cursor = bytes.readUInt32LE(eocd + 16);
  for (let index = 0; index < report.entryCount; index++) {
    const method = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name !== entryName) continue;
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(start, start + compressedSize);
    if (method === 0) return compressed;
    return inflateBuffer(compressed);
  }
  throw new Error(`Archive does not contain the entry ${entryName}`);
}
