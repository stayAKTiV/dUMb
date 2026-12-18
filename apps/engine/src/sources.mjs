import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat, truncate } from 'node:fs/promises';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { probeMedia } from './media.mjs';

// Normalized media-source record returned by every adapter. All providers feed
// the same clipping engine through this shape.
export function createSourceRecord({ provider, sourceId, sourceUrl, originalFilename, metadata = null, sizeBytes = null, quality = null, authorizationStatus, provenance = {}, processingStatus = 'RESOLVED', warnings = [] }) {
  const allowedStatuses = new Set(['AUTHORIZED', 'AUTHORIZATION_REQUIRED', 'UPLOAD_FALLBACK_REQUIRED', 'DENIED']);
  if (!allowedStatuses.has(authorizationStatus)) throw new Error(`Unknown source authorization status: ${authorizationStatus}`);
  return {
    provider,
    sourceId,
    sourceUrl,
    originalFilename,
    duration: metadata?.duration ?? null,
    dimensions: metadata ? { width: metadata.width, height: metadata.height } : null,
    sizeBytes,
    availableQuality: quality,
    authorizationStatus,
    provenance: { ...provenance, resolvedAt: new Date().toISOString() },
    processingStatus,
    warnings,
  };
}

export class SourceAccessError extends Error {
  constructor(message, { statusCode = 400, authorizationStatus = 'DENIED', warnings = [] } = {}) {
    super(message);
    this.statusCode = statusCode;
    this.authorizationStatus = authorizationStatus;
    this.warnings = warnings;
  }
}

// --- URL validation and SSRF protection -------------------------------------

const PROVIDER_HOSTS = {
  youtube: new Set(['www.youtube.com', 'youtube.com', 'youtu.be', 'm.youtube.com', 'music.youtube.com', 'www.youtube-nocookie.com']),
  vimeo: new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com', 'api.vimeo.com']),
  gdrive: new Set(['drive.google.com', 'docs.google.com', 'www.googleapis.com', 'googleapis.com']),
  vimeocdn: new Set(['vod-progressive.akamaized.net', 'player.vimeo.com', 'downloader.vimeo.com']),
};

const PRIVATE_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata', 'metadata.google.internal']);

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    if (lower === '::1' || lower === '::' || lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
    return false;
  }
  return true;
}

async function assertPublicHost(hostname) {
  const bare = hostname.toLowerCase().replace(/\.$/, '');
  if (PRIVATE_HOSTNAMES.has(bare)) throw new SourceAccessError('Remote source points at a blocked internal host', { statusCode: 400 });
  if (isIP(bare) && isPrivateAddress(bare)) throw new SourceAccessError('Remote source points at a blocked internal address', { statusCode: 400 });
  if (isIP(bare)) return;
  let records;
  try { records = await dnsLookup(bare, { all: true, verbatim: true }); }
  catch { throw new SourceAccessError(`Remote host could not be resolved: ${hostname}`, { statusCode: 502 }); }
  if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new SourceAccessError('Remote host resolves to a blocked internal address', { statusCode: 400 });
  }
}

export function validateProviderUrl(rawUrl, provider) {
  let parsed;
  try { parsed = new URL(String(rawUrl ?? '')); }
  catch { throw new SourceAccessError('The provided source URL is not a valid URL'); }
  if (parsed.protocol !== 'https:') throw new SourceAccessError('Only https:// source URLs are accepted');
  if (parsed.username || parsed.password) throw new SourceAccessError('Source URLs must not embed credentials');
  if (!PROVIDER_HOSTS[provider]?.has(parsed.hostname.toLowerCase())) {
    throw new SourceAccessError(`URL host ${parsed.hostname} is not an accepted ${provider} host`);
  }
  return parsed;
}

async function fetchValidated(url, { provider, redirects = 3, headers, signal } = {}) {
  let current = url;
  for (let hop = 0; hop <= redirects; hop++) {
    const parsed = new URL(current);
    const hostAllowed = PROVIDER_HOSTS[provider]?.has(parsed.hostname.toLowerCase());
    const isMediaCdn = provider === 'vimeo' && PROVIDER_HOSTS.vimeocdn.has(parsed.hostname.toLowerCase());
    if (!hostAllowed && !isMediaCdn) throw new SourceAccessError(`Redirect to a non-${provider} host is blocked: ${parsed.hostname}`);
    if (parsed.protocol !== 'https:') throw new SourceAccessError('Redirect to a non-https address is blocked');
    await assertPublicHost(parsed.hostname);
    const response = await fetch(parsed, { redirect: 'manual', headers, signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      response.body?.cancel();
      if (!location) throw new SourceAccessError(`Remote server returned ${response.status} without a redirect target`, { statusCode: 502 });
      current = new URL(location, parsed).toString();
      continue;
    }
    return response;
  }
  throw new SourceAccessError(`Too many redirects while resolving the remote source (limit ${redirects})`, { statusCode: 502 });
}

// --- YouTube -----------------------------------------------------------------

export function parseYouTubeUrl(rawUrl) {
  const parsed = validateProviderUrl(rawUrl, 'youtube');
  let id = null;
  if (parsed.hostname === 'youtu.be') id = parsed.pathname.split('/').filter(Boolean)[0] ?? null;
  else if (parsed.pathname === '/watch') id = parsed.searchParams.get('v');
  else {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (['shorts', 'embed', 'live', 'v'].includes(parts[0]) && parts[1]) id = parts[1];
  }
  if (!id || !/^[-_\w]{11}$/.test(id)) throw new SourceAccessError('The YouTube URL does not contain a valid video identifier');
  return { videoId: id, canonicalUrl: `https://www.youtube.com/watch?v=${id}` };
}

// Metadata only. Downloading YouTube media is not attempted: the platform's
// terms do not authorize it and this engine must not bypass download
// protections. Metadata resolution is therefore never reported as media
// retrieval; the operator must supply an authorized original file.
export async function resolveYouTubeSource(rawUrl, { signal } = {}) {
  const { videoId, canonicalUrl } = parseYouTubeUrl(rawUrl);
  const warnings = ['YouTube does not authorize direct original-file downloads through this engine. Import the video by uploading an authorized original file.'];
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    const response = await fetchValidated(endpoint, { provider: 'youtube', redirects: 0, signal });
    if (!response.ok) {
      return { record: createSourceRecord({ provider: 'youtube', sourceId: videoId, sourceUrl: canonicalUrl, originalFilename: `youtube-${videoId}`, authorizationStatus: 'UPLOAD_FALLBACK_REQUIRED', provenance: { httpStatus: response.status }, warnings }), metadata: null };
    }
    const info = await response.json();
    warnings.push(`Metadata resolved for "${info.title}" by ${info.author_name ?? 'unknown uploader'}; this does not mean the media file was retrieved.`);
    return {
      record: createSourceRecord({
        provider: 'youtube', sourceId: videoId, sourceUrl: canonicalUrl,
        originalFilename: sanitizeRemoteFilename(info.title) || `youtube-${videoId}`,
        authorizationStatus: 'UPLOAD_FALLBACK_REQUIRED',
        provenance: { title: info.title, authorName: info.author_name, authorUrl: info.author_url, thumbnailUrl: info.thumbnail_url, embeddable: info.html?.includes('iframe') ?? false },
        warnings,
      }),
      metadata: null,
    };
  } catch (error) {
    if (error instanceof SourceAccessError) throw error;
    return { record: createSourceRecord({ provider: 'youtube', sourceId: videoId, sourceUrl: canonicalUrl, originalFilename: `youtube-${videoId}`, authorizationStatus: 'UPLOAD_FALLBACK_REQUIRED', provenance: { resolutionError: error.message }, warnings }), metadata: null };
  }
}

// --- Vimeo -------------------------------------------------------------------

export function parseVimeoUrl(rawUrl) {
  const parsed = validateProviderUrl(rawUrl, 'vimeo');
  const match = /^\/(?:video\/)?(\d{6,})\/?$/.exec(parsed.pathname);
  if (!match) throw new SourceAccessError('The Vimeo URL does not contain a valid numeric video id');
  return { videoId: match[1], canonicalUrl: `https://vimeo.com/${match[1]}` };
}

function vimeoToken() {
  const token = (process.env.DUMB_VIMEO_ACCESS_TOKEN ?? '').trim();
  return token || null;
}

export async function resolveVimeoSource(rawUrl, { signal } = {}) {
  const { videoId, canonicalUrl } = parseVimeoUrl(rawUrl);
  const token = vimeoToken();
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  try {
    const endpoint = `https://api.vimeo.com/videos/${videoId}`;
    const response = await fetchValidated(endpoint, { provider: 'vimeo', redirects: 2, headers, signal });
    if (response.status === 401 || response.status === 403) {
      response.body?.cancel();
      return { record: createSourceRecord({ provider: 'vimeo', sourceId: videoId, sourceUrl: canonicalUrl, originalFilename: `vimeo-${videoId}`, authorizationStatus: 'AUTHORIZATION_REQUIRED', provenance: { httpStatus: response.status }, warnings: ['Vimeo authorization is required. Configure the server-side DUMB_VIMEO_ACCESS_TOKEN for this engine.'] }), metadata: null };
    }
    if (response.status === 404) {
      response.body?.cancel();
      throw new SourceAccessError('The Vimeo video does not exist or is not visible with the current authorization', { statusCode: 404 });
    }
    if (!response.ok) {
      response.body?.cancel();
      return { record: createSourceRecord({ provider: 'vimeo', sourceId: videoId, sourceUrl: canonicalUrl, originalFilename: `vimeo-${videoId}`, authorizationStatus: 'AUTHORIZATION_REQUIRED', provenance: { httpStatus: response.status }, warnings: ['Vimeo metadata could not be read with the current authorization.'] }), metadata: null };
    }
    const info = await response.json();
    const files = Array.isArray(info.files) ? info.files : [];
    const downloadable = info.privacy?.download !== false && Array.isArray(info.download) ? info.download : [];
    const progressive = (downloadable.length ? downloadable : files)
      .filter((file) => file.type === 'video/mp4' && typeof file.link === 'string')
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
    const best = progressive[0] ?? null;
    return {
      record: createSourceRecord({
        provider: 'vimeo', sourceId: videoId, sourceUrl: canonicalUrl,
        originalFilename: sanitizeRemoteFilename(info.name) || `vimeo-${videoId}`,
        duration: typeof info.duration === 'number' ? info.duration : null,
        dimensions: best?.width && best?.height ? { width: best.width, height: best.height } : null,
        sizeBytes: typeof best?.size === 'number' ? best.size : null,
        quality: progressive.slice(0, 5).map((file) => ({ label: file.quality ?? String(file.height ?? 'unknown'), width: file.width ?? null, height: file.height ?? null, sizeBytes: file.size ?? null })),
        authorizationStatus: best ? 'AUTHORIZED' : 'AUTHORIZATION_REQUIRED',
        provenance: { title: info.name, ownerName: info.user?.name ?? null, privacy: info.privacy?.view ?? 'unknown', bestFileHeight: best?.height ?? null },
        processingStatus: best ? 'READY' : 'RESOLVED',
        warnings: best ? [] : ['The Vimeo account permits viewing but exposes no downloadable original file. Upload the authorized original instead.'],
      }),
      metadata: null,
      download: best ? { url: best.link, sizeBytes: best.size ?? null, filename: best.public_name ?? null } : null,
    };
  } catch (error) {
    if (error instanceof SourceAccessError) throw error;
    throw new SourceAccessError(`Vimeo metadata resolution failed: ${error.message}`, { statusCode: 502 });
  }
}

// --- Google Drive ------------------------------------------------------------

function gdriveCredentials() {
  const clientId = (process.env.DUMB_GDRIVE_CLIENT_ID ?? '').trim();
  const clientSecret = (process.env.DUMB_GDRIVE_CLIENT_SECRET ?? '').trim();
  const refreshToken = (process.env.DUMB_GDRIVE_REFRESH_TOKEN ?? '').trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

let cachedAccessToken = null;

export async function getGoogleAccessToken(signal, fetchToken = fetch) {
  const credentials = gdriveCredentials();
  if (!credentials) throw new SourceAccessError('Google Drive authorization is not configured. Set DUMB_GDRIVE_CLIENT_ID, DUMB_GDRIVE_CLIENT_SECRET and DUMB_GDRIVE_REFRESH_TOKEN on the local engine.', { statusCode: 401 });
  if (cachedAccessToken?.expiresAt > Date.now() + 30_000) return cachedAccessToken.token;
  const response = await fetchToken('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken, grant_type: 'refresh_token' }),
    signal,
  });
  if (!response.ok) {
    response.body?.cancel();
    throw new SourceAccessError('Google Drive token refresh failed; check the configured credentials', { statusCode: 401 });
  }
  const payload = await response.json();
  if (typeof payload.access_token !== 'string') throw new SourceAccessError('Google Drive token response was invalid', { statusCode: 502 });
  cachedAccessToken = { token: payload.access_token, expiresAt: Date.now() + (Number(payload.expires_in) || 3600) * 1000 };
  return cachedAccessToken.token;
}

export function parseGoogleDriveUrl(rawUrl) {
  const parsed = validateProviderUrl(rawUrl, 'gdrive');
  let fileId = null;
  const host = parsed.hostname.toLowerCase();
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    if (parsed.pathname.startsWith('/file/d/')) fileId = parsed.pathname.split('/')[3] ?? null;
    else if (parsed.pathname === '/open') fileId = parsed.searchParams.get('id');
    else if (parsed.pathname.startsWith('/uc')) fileId = parsed.searchParams.get('id');
    else if (parsed.pathname.startsWith('/document/d/') || parsed.pathname.startsWith('/drive/')) fileId = null;
  }
  if (!fileId || !/^[-_\w]{10,}$/.test(fileId)) throw new SourceAccessError('The Google Drive URL does not contain a valid file id');
  return { fileId, canonicalUrl: `https://drive.google.com/file/d/${fileId}/view` };
}

export async function resolveGoogleDriveSource(rawUrl, { signal } = {}) {
  const { fileId, canonicalUrl } = parseGoogleDriveUrl(rawUrl);
  const token = await getGoogleAccessToken(signal);
  const response = await fetchValidated(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,videoMediaMetadata,permissions`, {
    provider: 'gdrive', redirects: 2, headers: { authorization: `Bearer ${token}` }, signal,
  });
  if (response.status === 401) {
    response.body?.cancel();
    cachedAccessToken = null;
    throw new SourceAccessError('Google Drive rejected the stored authorization; refresh the configured credentials', { statusCode: 401 });
  }
  if (response.status === 403 || response.status === 404) {
    response.body?.cancel();
    throw new SourceAccessError('The Google Drive file is not accessible with the configured authorization', { statusCode: 404 });
  }
  if (!response.ok) throw new SourceAccessError(`Google Drive metadata request failed (${response.status})`, { statusCode: 502 });
  const info = await response.json();
  if (!String(info.mimeType ?? '').startsWith('video/')) {
    throw new SourceAccessError(`The Google Drive file is not a video (${info.mimeType ?? 'unknown type'})`);
  }
  const width = info.videoMediaMetadata?.width ? Number(info.videoMediaMetadata.width) : null;
  const height = info.videoMediaMetadata?.height ? Number(info.videoMediaMetadata.height) : null;
  const sizeBytes = info.size ? Number(info.size) : null;
  return {
    record: createSourceRecord({
      provider: 'gdrive', sourceId: fileId, sourceUrl: canonicalUrl,
      originalFilename: sanitizeRemoteFilename(info.name) || `drive-${fileId}`,
      dimensions: width && height ? { width, height } : null,
      sizeBytes,
      quality: width && height ? [{ label: 'original', width, height }] : [],
      authorizationStatus: 'AUTHORIZED',
      provenance: { title: info.name, mimeType: info.mimeType, downloadUrl: `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media` },
      processingStatus: 'READY',
      warnings: [],
    }),
    metadata: null,
    download: { url: `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, sizeBytes, filename: info.name ?? null },
  };
}

// --- Streaming download ------------------------------------------------------

export function sanitizeRemoteFilename(value) {
  const clean = String(value ?? '').replace(/[\\/\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  return clean || '';
}

// Streams a remote file to a local destination with size enforcement, resumable
// ranges and per-redirect SSRF validation. Returns the written byte count.
export async function downloadRemoteSource({ url, provider, destinationPath, sizeBytes, maxBytes, signal, onProgress = () => {} }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new SourceAccessError('The remote download limit is not configured');
  if (sizeBytes && sizeBytes > maxBytes) {
    throw new SourceAccessError(`The remote file is ${Math.round(sizeBytes / 1024 ** 3)} GB, exceeding the ${Math.round(maxBytes / 1024 ** 3)} GB ingestion limit`, { statusCode: 413 });
  }
  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
  let existingBytes = 0;
  try { existingBytes = (await stat(destinationPath)).size; } catch { existingBytes = 0; }
  if (sizeBytes && existingBytes > sizeBytes) await truncate(destinationPath, 0);
  if (sizeBytes && existingBytes === sizeBytes) return existingBytes;

  const token = provider === 'gdrive' ? await getGoogleAccessToken(signal) : null;
  const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}) };
  if (existingBytes > 0) headers.range = `bytes=${existingBytes}-`;
  const response = await fetchValidated(url, { provider, redirects: 4, headers, signal });
  if (response.status === 416) {
    response.body?.cancel();
    if (sizeBytes && existingBytes === sizeBytes) return existingBytes;
    throw new SourceAccessError('The remote server rejected the resume range; restart the download', { statusCode: 502 });
  }
  if (existingBytes > 0 && response.status !== 206) {
    response.body?.cancel();
    await truncate(destinationPath, 0);
    return downloadRemoteSource({ url, provider, destinationPath, sizeBytes, maxBytes, signal, onProgress });
  }
  if (!response.ok && response.status !== 206) {
    response.body?.cancel();
    throw new SourceAccessError(`The remote source could not be downloaded (${response.status})`, { statusCode: 502 });
  }
  const contentLength = Number(response.headers.get('content-length') ?? '0') || 0;
  if (response.status === 200 && contentLength && contentLength > maxBytes) {
    response.body?.cancel();
    throw new SourceAccessError(`The remote file exceeds the ${Math.round(maxBytes / 1024 ** 3)} GB ingestion limit`, { statusCode: 413 });
  }
  if (!response.body) throw new SourceAccessError('The remote source returned an empty body', { statusCode: 502 });
  const writeStream = createWriteStream(destinationPath, { flags: existingBytes > 0 && response.status === 206 ? 'a' : 'w', mode: 0o600 });
  let received = existingBytes;
  let limitHit = false;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (sizeBytes && received > sizeBytes) limitHit = true;
      if (received > maxBytes) { limitHit = true; callback(new SourceAccessError(`The remote download exceeded the ${Math.round(maxBytes / 1024 ** 3)} GB ingestion limit`, { statusCode: 413 })); return; }
      onProgress({ received, total: sizeBytes || contentLength || null });
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limiter, writeStream);
  } catch (error) {
    if (!signal?.aborted) await rm(destinationPath, { force: true }).catch(() => {});
    throw error;
  }
  if (limitHit && sizeBytes && received > sizeBytes) {
    await rm(destinationPath, { force: true }).catch(() => {});
    throw new SourceAccessError('The remote file is larger than its declared size and was rejected', { statusCode: 413 });
  }
  if (sizeBytes && received !== sizeBytes) {
    throw new SourceAccessError(`The remote download stopped early (${received} of ${sizeBytes} bytes); retry to resume`, { statusCode: 502 });
  }
  return received;
}

// Full remote ingestion: resolve adapter record, download into managed storage,
// probe with FFprobe, and return the engine source object. Only used after the
// adapter reports AUTHORIZED access.
export async function ingestRemoteSource({ rawUrl, provider, destinationPath, maxBytes, signal, onProgress = () => {} }) {
  const resolvers = { youtube: resolveYouTubeSource, vimeo: resolveVimeoSource, gdrive: resolveGoogleDriveSource };
  const resolver = resolvers[provider];
  if (!resolver) throw new SourceAccessError(`Unsupported remote source provider: ${provider}`);
  onProgress({ stage: 'resolving', message: `Resolving ${provider} source metadata.` });
  const resolved = await resolver(rawUrl, { signal });
  if (resolved.record.authorizationStatus !== 'AUTHORIZED' || !resolved.download) {
    return { record: resolved.record, metadata: null, downloaded: false };
  }
  onProgress({ stage: 'downloading', message: `Downloading the authorized original file from ${provider}.` });
  const bytes = await downloadRemoteSource({
    url: resolved.download.url, provider, destinationPath: resolve(destinationPath),
    sizeBytes: resolved.download.sizeBytes, maxBytes, signal,
    onProgress: ({ received, total }) => onProgress({ stage: 'downloading', received, total }),
  });
  onProgress({ stage: 'probing', message: 'Validating the downloaded media with FFprobe.' });
  const metadata = await probeMedia(destinationPath);
  return { record: { ...resolved.record, sizeBytes: bytes, processingStatus: 'INGESTED' }, metadata, downloaded: true };
}
