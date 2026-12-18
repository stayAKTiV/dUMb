import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, createZipArchive, readZipEntry, verifyZipArchive } from '../src/zip.mjs';

test('crc32 matches known test vectors', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('archives organize entries by aspect, round-trip bytes and verify structurally', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-zip-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const media = Buffer.from(Array.from({ length: 200_000 }, (_, index) => (index * 31) % 251));
  await writeFile(join(workspace, 'clip.mp4'), media);
  const archivePath = join(workspace, 'clips.zip');
  await createZipArchive({
    destinationPath: archivePath,
    entries: [
      { name: 'dUMb-Music-Video-Clips/vertical-9x16/clip-01-9x16.mp4', path: join(workspace, 'clip.mp4') },
      { name: 'dUMb-Music-Video-Clips/square-1x1/clip-01-1x1.mp4', path: join(workspace, 'clip.mp4') },
      { name: 'dUMb-Music-Video-Clips/landscape-16x9/clip-01-16x9.mp4', path: join(workspace, 'clip.mp4') },
      { name: 'dUMb-Music-Video-Clips/previews/clip-01-9x16.jpg', content: 'preview bytes' },
      { name: 'dUMb-Music-Video-Clips/manifest.json', content: JSON.stringify({ clipCount: 3 }) },
      { name: 'dUMb-Music-Video-Clips/README.txt', content: 'readme' },
    ],
  });
  const report = await verifyZipArchive(archivePath);
  assert.equal(report.ok, true);
  assert.equal(report.entryCount, 6);
  const extracted = await readZipEntry(archivePath, 'dUMb-Music-Video-Clips/vertical-9x16/clip-01-9x16.mp4');
  assert.deepEqual(extracted, media);
  const manifest = JSON.parse((await readZipEntry(archivePath, 'dUMb-Music-Video-Clips/manifest.json')).toString('utf8'));
  assert.equal(manifest.clipCount, 3);
  const names = report.entries.map((entry) => entry.name);
  assert.ok(names.some((name) => name.startsWith('dUMb-Music-Video-Clips/vertical-9x16/')));
  assert.ok(names.some((name) => name.startsWith('dUMb-Music-Video-Clips/square-1x1/')));
  assert.ok(names.some((name) => name.startsWith('dUMb-Music-Video-Clips/landscape-16x9/')));
});

test('verification detects corrupted entry data through the CRC check', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-zip-corrupt-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const archivePath = join(workspace, 'clips.zip');
  await createZipArchive({ destinationPath: archivePath, entries: [{ name: 'a.bin', content: Array.from({ length: 20000 }, (_, index) => String.fromCharCode(48 + (index * 7) % 79)).join('') }] });
  const bytes = await readFileBuffer(archivePath);
  const eocdIndex = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const centralOffset = bytes.readUInt32LE(eocdIndex + 16);
  const localOffset = bytes.readUInt32LE(centralOffset + 42);
  const dataStart = localOffset + 30 + bytes.readUInt16LE(localOffset + 26) + bytes.readUInt16LE(localOffset + 28);
  bytes[dataStart + 10] ^= 0xff;
  await writeFile(archivePath, bytes);
  await assert.rejects(verifyZipArchive(archivePath), (error) => /decoded to|corrupt|unexpected|invalid/i.test(error.message));
});

test('unsafe and duplicate entry names are rejected before anything is written', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-zip-unsafe-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await assert.rejects(
    createZipArchive({ destinationPath: join(workspace, 'x.zip'), entries: [{ name: '../escape.mp4', content: 'x' }] }),
    /Unsafe archive entry name/,
  );
  await assert.rejects(
    createZipArchive({ destinationPath: join(workspace, 'x.zip'), entries: [{ name: 'a/b.mp4', content: 'x' }, { name: 'a//b.mp4', content: 'y' }] }),
    /Duplicate archive entry name/,
  );
  await assert.rejects(
    createZipArchive({ destinationPath: join(workspace, 'x.zip'), entries: [] }),
    /at least one entry/i,
  );
});

async function readFileBuffer(path) {
  const { readFile } = await import('node:fs/promises');
  return readFile(path);
}

async function safeVerify(path) {
  try { return await verifyZipArchive(path); } catch { return null; }
}
