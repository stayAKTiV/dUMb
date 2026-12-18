import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { MOVENET_MODEL, getModelDirectory } from './model-manifest.mjs';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set(['www.kaggle.com', 'storage.googleapis.com']);

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readTarText(header, start, length) {
  const value = header.subarray(start, start + length);
  const nul = value.indexOf(0);
  return value.subarray(0, nul < 0 ? value.length : nul).toString('utf8');
}

function readTarOctal(header, start, length) {
  const value = readTarText(header, start, length).trim();
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) throw new Error('Model archive contains an invalid tar size field');
  return Number.parseInt(value, 8);
}

export function extractVerifiedModelArchive(archive) {
  if (!Buffer.isBuffer(archive) || archive.length > MAX_ARCHIVE_BYTES) throw new Error('MoveNet archive is missing or exceeds the 32 MB safety limit');
  if (sha256(archive) !== MOVENET_MODEL.archiveSha256 || archive.length !== MOVENET_MODEL.archiveBytes) {
    throw new Error('MoveNet archive SHA-256 or size does not match the pinned official version 1 artifact');
  }
  const tar = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE_BYTES });
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readTarText(header, 0, 100);
    const prefix = readTarText(header, 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const size = readTarOctal(header, 124, 12);
    const type = header[156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (type !== 0 && type !== 48) throw new Error(`MoveNet archive contains an unsupported entry type: ${path}`);
    if (!Object.hasOwn(MOVENET_MODEL.files, path)) throw new Error(`MoveNet archive contains an unexpected file: ${path}`);
    if (dataEnd > tar.length || files.has(path)) throw new Error(`MoveNet archive has a truncated or duplicate file: ${path}`);
    const expected = MOVENET_MODEL.files[path];
    const contents = Buffer.from(tar.subarray(dataStart, dataEnd));
    if (contents.length !== expected.bytes || sha256(contents) !== expected.sha256) throw new Error(`MoveNet file failed checksum validation: ${path}`);
    files.set(path, contents);
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (files.size !== Object.keys(MOVENET_MODEL.files).length) throw new Error('MoveNet archive does not contain the complete pinned model');
  const model = JSON.parse(files.get('model.json').toString('utf8'));
  const shardPaths = model.weightsManifest?.flatMap((group) => group.paths ?? []) ?? [];
  const expectedShards = Object.keys(MOVENET_MODEL.files).filter((name) => name.endsWith('.bin')).sort();
  if (model.format !== 'graph-model' || JSON.stringify(shardPaths.slice().sort()) !== JSON.stringify(expectedShards)) {
    throw new Error('MoveNet model.json does not match the pinned graph-model shard manifest');
  }
  return files;
}

async function downloadArchive() {
  const response = await fetch(MOVENET_MODEL.downloadUrl, { signal: AbortSignal.timeout(90_000), headers: { accept: 'application/octet-stream', 'cache-control': 'no-cache' } });
  const finalUrl = new URL(response.url);
  if (!response.ok) throw new Error(`MoveNet download failed with HTTP ${response.status}`);
  if (finalUrl.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(finalUrl.hostname)) throw new Error('MoveNet download redirected to an unapproved host');
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader && Number(lengthHeader) !== MOVENET_MODEL.archiveBytes) throw new Error('MoveNet download size differs from the pinned artifact');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new Error('MoveNet download exceeds the 32 MB safety limit');
  return bytes;
}

export async function installModel(destination = getModelDirectory()) {
  const target = resolve(destination);
  if (!isAbsolute(target)) throw new Error('MoveNet model destination must be an absolute path');
  const files = extractVerifiedModelArchive(await downloadArchive());
  const stage = join(dirname(target), `.${MOVENET_MODEL.id}-${process.pid}-${Date.now()}`);
  try {
    await mkdir(stage, { recursive: true, mode: 0o700 });
    for (const [name, contents] of files) await writeFile(join(stage, name), contents, { mode: 0o600, flag: 'wx' });
    await writeFile(join(stage, 'MODEL-LICENSE.txt'), `Model: ${MOVENET_MODEL.name}, version ${MOVENET_MODEL.version}\nLicense: ${MOVENET_MODEL.license}\nSource: ${MOVENET_MODEL.source}\nLicense details: ${MOVENET_MODEL.licenseUrl}\nSHA-256 values are pinned in dUMb apps/engine/src/vision/model-manifest.mjs.\n`, { mode: 0o600, flag: 'wx' });
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rm(target, { recursive: true, force: true });
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return target;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const destination = await installModel(process.argv[2] ? resolve(process.argv[2]) : getModelDirectory());
    console.log(`Verified ${MOVENET_MODEL.name} ${MOVENET_MODEL.version} (${MOVENET_MODEL.license}) at ${destination}`);
  } catch (error) {
    console.error(`MoveNet setup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
