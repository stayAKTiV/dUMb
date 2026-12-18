import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SourceAccessError,
  createSourceRecord,
  downloadRemoteSource,
  parseGoogleDriveUrl,
  parseVimeoUrl,
  parseYouTubeUrl,
  resolveYouTubeSource,
  validateProviderUrl,
} from '../src/sources.mjs';

test('YouTube URLs are parsed across supported shapes and canonicalized', () => {
  assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeUrl('https://youtu.be/dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ').canonicalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('YouTube URL parsing rejects invalid ids, non-https and lookalike hosts', () => {
  assert.throws(() => parseYouTubeUrl('https://www.youtube.com/watch?v=short'), SourceAccessError);
  assert.throws(() => parseYouTubeUrl('http://www.youtube.com/watch?v=dQw4w9WgXcQ'), /https/);
  assert.throws(() => parseYouTubeUrl('https://youtube.evil.example/watch?v=dQw4w9WgXcQ'), /not an accepted/);
});

test('Vimeo and Google Drive URLs are parsed and validated', () => {
  assert.equal(parseVimeoUrl('https://vimeo.com/123456789').videoId, '123456789');
  assert.equal(parseVimeoUrl('https://vimeo.com/video/123456789').videoId, '123456789');
  assert.throws(() => parseVimeoUrl('https://vimeo.com/notanumber'), SourceAccessError);
  assert.equal(parseGoogleDriveUrl('https://drive.google.com/file/d/1AbC_deF-123456789/view').fileId, '1AbC_deF-123456789');
  assert.equal(parseGoogleDriveUrl('https://drive.google.com/open?id=1AbC_deF-123456789').fileId, '1AbC_deF-123456789');
  assert.throws(() => parseGoogleDriveUrl('https://drive.google.com/file/d/short/view'), SourceAccessError);
  assert.throws(() => parseGoogleDriveUrl('https://evil.example/file/d/1AbC_deF-123456789/view'), /not an accepted/);
});

test('provider URL validation blocks credentials, plaintext and internal hosts', () => {
  assert.throws(() => validateProviderUrl('https://user:pass@drive.google.com/file/d/x/view', 'gdrive'), /credentials/);
  assert.throws(() => validateProviderUrl('http://vimeo.com/123456', 'vimeo'), /https/);
  assert.throws(() => validateProviderUrl('https://127.0.0.1:8788/api', 'vimeo'), /not an accepted/);
});

test('normalized source records carry the complete common shape', () => {
  const record = createSourceRecord({
    provider: 'vimeo', sourceId: '123', sourceUrl: 'https://vimeo.com/123', originalFilename: 'video.mp4',
    metadata: { duration: 31.5, width: 1920, height: 1080 }, sizeBytes: 42_000_000,
    quality: [{ label: '1080p', width: 1920, height: 1080 }], authorizationStatus: 'AUTHORIZED',
    provenance: { title: 'Music video' }, processingStatus: 'READY',
  });
  assert.equal(record.provider, 'vimeo');
  assert.equal(record.dimensions.width, 1920);
  assert.equal(record.duration, 31.5);
  assert.equal(record.authorizationStatus, 'AUTHORIZED');
  assert.ok(record.provenance.resolvedAt);
  assert.throws(() => createSourceRecord({ provider: 'vimeo', sourceId: '1', sourceUrl: 'u', originalFilename: 'f', authorizationStatus: 'MAYBE' }), /authorization status/i);
});

test('YouTube resolution returns metadata with an explicit upload fallback and never claims media retrieval', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const url = String(input instanceof URL ? input : input?.url ?? input);
    if (!url.startsWith('https://www.youtube.com/oembed')) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify({ title: 'Test music video', author_name: 'An Artist', thumbnail_url: 'https://i.ytimg.com/x.jpg', html: '<iframe' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { record, metadata, download } = await resolveYouTubeSource('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(record.authorizationStatus, 'UPLOAD_FALLBACK_REQUIRED');
  assert.equal(record.provider, 'youtube');
  assert.equal(record.provenance.title, 'Test music video');
  assert.equal(metadata, null);
  assert.equal(download, undefined);
  assert.ok(record.warnings.some((warning) => /authorized original file/i.test(warning)));
  assert.ok(record.warnings.some((warning) => /does not mean the media file was retrieved/i.test(warning)));
});

test('YouTube resolution stays graceful when oEmbed metadata is unavailable', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response('not found', { status: 404 });
  const { record } = await resolveYouTubeSource('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(record.authorizationStatus, 'UPLOAD_FALLBACK_REQUIRED');
  assert.ok(record.provenance.httpStatus === 404);
});

test('remote downloads stream to disk, enforce size limits and support resume ranges', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sources-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const payload = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251));
  let seenHeaders = null;
  globalThis.fetch = async (url, options = {}) => {
    seenHeaders = options.headers ?? {};
    const range = seenHeaders.range ?? '';
    if (range === 'bytes=2048-') {
      const body = payload.subarray(2048);
      return new Response(new Blob([body]), { status: 206, headers: { 'content-length': String(body.length), 'content-range': `bytes 2048-${payload.length - 1}/${payload.length}` } });
    }
    return new Response(new Blob([payload]), { status: 200, headers: { 'content-length': String(payload.length) } });
  };

  const destination = join(workspace, 'downloaded.bin');
  const bytes = await downloadRemoteSource({ url: 'https://vod-progressive.akamaized.net/file.mp4', provider: 'vimeo', destinationPath: destination, sizeBytes: payload.length, maxBytes: 1024 ** 3 });
  assert.equal(bytes, payload.length);
  assert.deepEqual(await readFile(destination), payload);

  const resumed = join(workspace, 'resumed.bin');
  const partial = Buffer.alloc(2048, 7);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(resumed, partial);
  let resumedHeader = null;
  globalThis.fetch = async (url, options = {}) => {
    resumedHeader = options.headers?.range ?? null;
    const range = resumedHeader ?? '';
    if (range === 'bytes=2048-') {
      const body = payload.subarray(2048);
      return new Response(new Blob([body]), { status: 206, headers: { 'content-length': String(body.length), 'content-range': `bytes 2048-${payload.length - 1}/${payload.length}` } });
    }
    return new Response(new Blob([payload]), { status: 200, headers: { 'content-length': String(payload.length) } });
  };
  const resumedBytes = await downloadRemoteSource({ url: 'https://vod-progressive.akamaized.net/file.mp4', provider: 'vimeo', destinationPath: resumed, sizeBytes: payload.length, maxBytes: 1024 ** 3, onProgress: () => {} });
  assert.equal(resumedBytes, payload.length);
  assert.equal(resumedHeader, 'bytes=2048-');
  assert.deepEqual(await readFile(resumed), Buffer.concat([partial, payload.subarray(2048)]));

  await assert.rejects(
    downloadRemoteSource({ url: 'https://vod-progressive.akamaized.net/huge.mp4', provider: 'vimeo', destinationPath: join(workspace, 'huge.bin'), sizeBytes: 3 * 1024 ** 3, maxBytes: 1024 ** 3 }),
    /exceeding the .* ingestion limit/i,
  );
});

test('remote downloads reject redirect chains that leave the provider or point at internal hosts', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-sources-ssrf-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
  await assert.rejects(
    downloadRemoteSource({ url: 'https://vod-progressive.akamaized.net/file.mp4', provider: 'vimeo', destinationPath: join(workspace, 'x.bin'), sizeBytes: null, maxBytes: 1024 ** 3 }),
    /blocked/i,
  );
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/file.bin' } });
  await assert.rejects(
    downloadRemoteSource({ url: 'https://vod-progressive.akamaized.net/file.mp4', provider: 'vimeo', destinationPath: join(workspace, 'y.bin'), sizeBytes: null, maxBytes: 1024 ** 3 }),
    /non-vimeo host|blocked/i,
  );
});
