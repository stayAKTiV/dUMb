import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VISION_TEST_FIXTURE } from './model-manifest.mjs';

const destination = join(tmpdir(), 'dumb-vision-test-assets', VISION_TEST_FIXTURE.fileName);
const allowedHost = 'cdn.pixabay.com';

async function prepareFixture() {
  await mkdir(join(tmpdir(), 'dumb-vision-test-assets'), { recursive: true, mode: 0o700 });
  try {
    const existing = await readFile(destination);
    if (existing.length === VISION_TEST_FIXTURE.bytes && createHash('sha256').update(existing).digest('hex') === VISION_TEST_FIXTURE.sha256) return destination;
  } catch { /* Download into a temporary file below. */ }
  const response = await fetch(VISION_TEST_FIXTURE.url, { signal: AbortSignal.timeout(60_000), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(`Fixture download failed with HTTP ${response.status}`);
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== allowedHost) throw new Error('Fixture download redirected to an unapproved host');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== VISION_TEST_FIXTURE.bytes || createHash('sha256').update(bytes).digest('hex') !== VISION_TEST_FIXTURE.sha256) {
    throw new Error('The pinned Pixabay dance fixture failed size or SHA-256 validation');
  }
  await writeFile(destination, bytes, { mode: 0o600 });
  return destination;
}

try {
  console.log(`Verified ${VISION_TEST_FIXTURE.license} fixture by ${VISION_TEST_FIXTURE.author} at ${await prepareFixture()}`);
} catch (error) {
  console.error(`Test fixture setup failed: ${error.message}`);
  process.exitCode = 1;
}
