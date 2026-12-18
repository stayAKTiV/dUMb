// SONiC multitrack mixer (Phase 4).
// Mixes N real tracks (per-track gain and pan) into a stereo bus, then runs the
// SONiC mastering chain on the bus. This is true multitrack mixing of supplied
// tracks — it is NOT source separation and never claims to recover original stems.

import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runProcess } from '../media.mjs';
import { probeAudio } from './analyze.mjs';
import { masterWithSonic } from './master.mjs';
import { validateSonicConfig } from './profiles.mjs';

const MIX_TIMEOUT = 20 * 60_000;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// Validate and normalize the track list. Each track: { path, gainDb?, pan? }.
// pan is -1 (hard left) … 0 (centre) … +1 (hard right).
export function validateTracks(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) throw new Error('At least one track is required to mix');
  if (tracks.length > 32) throw new Error('A mix supports at most 32 tracks');
  return tracks.map((track, index) => {
    if (!track || typeof track.path !== 'string' || track.path.length === 0) {
      throw new Error(`Track ${index + 1} is missing a file path`);
    }
    const gainDb = track.gainDb === undefined ? 0 : Number(track.gainDb);
    if (!Number.isFinite(gainDb) || gainDb < -60 || gainDb > 24) {
      throw new Error(`Track ${index + 1} gainDb must be between -60 and 24`);
    }
    const pan = track.pan === undefined ? 0 : Number(track.pan);
    if (!Number.isFinite(pan) || pan < -1 || pan > 1) {
      throw new Error(`Track ${index + 1} pan must be between -1 and 1`);
    }
    return { path: resolve(track.path), gainDb, pan: clamp(pan, -1, 1) };
  });
}

// Build the FFmpeg filter_complex for the mix bus. Each input is normalized to
// stereo, gain-adjusted, panned, then summed with amix (normalize=0 so the
// summed level is the true sum, not an average).
export function buildMixGraph(tracks) {
  const parts = [];
  const labels = [];
  tracks.forEach((track, index) => {
    const gain = 10 ** (track.gainDb / 20);
    // pan filter: c0/c1 are output channels; left = cos, right = sin of the pan angle.
    const angle = (track.pan + 1) * Math.PI / 4;
    const left = Math.cos(angle).toFixed(4);
    const right = Math.sin(angle).toFixed(4);
    parts.push(
      `[${index}:a]aformat=channel_layouts=stereo,volume=${gain.toFixed(4)},pan=stereo|c0=${left}*c0|c1=${right}*c1[t${index}]`,
    );
    labels.push(`[t${index}]`);
  });
  parts.push(`${labels.join('')}amix=inputs=${tracks.length}:normalize=0:dropout_transition=0[mix]`);
  return { filterComplex: parts.join(';'), outputLabel: '[mix]' };
}

async function renderMix({ tracks, destinationPath, signal, onProgress }) {
  await mkdir(dirname(resolve(destinationPath)), { recursive: true });
  const { filterComplex, outputLabel } = buildMixGraph(tracks);
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const track of tracks) args.push('-i', track.path);
  args.push(
    '-filter_complex', filterComplex, '-map', outputLabel,
    '-ar', '48000', '-c:a', 'pcm_s24le',
    '-progress', 'pipe:1', '-nostats', resolve(destinationPath),
  );
  await runProcess('ffmpeg', args, {
    timeoutMs: MIX_TIMEOUT, signal, maxOutput: 1024 * 1024,
    onProgress: ({ progress }) => onProgress({ stage: 'MIXING', progress: 5 + progress * 0.25, message: `FFmpeg mixed ${Math.round(progress)}% of the tracks.` }),
  });
  const file = await stat(resolve(destinationPath));
  if (!file.isFile() || file.size < 44) throw new Error('Mixed audio output is empty or unreadable');
  return file.size;
}

// Full mix: validate tracks → probe each → render the stereo bus → master the
// bus with the SONiC chain. Returns the mix facts and the mastering report.
export async function mixTracks({
  tracks, destinationPath, mixPath, config, signal, onProgress = () => {},
}) {
  const normalized = validateTracks(tracks);
  const settings = validateSonicConfig(config);
  const output = resolve(destinationPath);
  const busPath = resolve(mixPath ?? output.replace(/\.wav$/i, '.mix.wav'));
  for (const track of normalized) {
    if (output === track.path || busPath === track.path) {
      throw new Error('Mix outputs must not overwrite a source track');
    }
  }

  onProgress({ stage: 'PROBING', progress: 2, message: 'Probing each track.' });
  const probed = [];
  for (const track of normalized) {
    const metadata = await probeAudio(track.path);
    probed.push({ path: track.path, gainDb: track.gainDb, pan: track.pan, channels: metadata.channels, duration: metadata.duration, sampleRate: metadata.sampleRate });
  }

  onProgress({ stage: 'MIXING', progress: 5, message: 'Summing tracks into the stereo mix bus.' });
  const busSizeBytes = await renderMix({ tracks: normalized, destinationPath: busPath, signal, onProgress });

  onProgress({ stage: 'MASTERING', progress: 30, message: 'Mastering the mix bus with the SONiC chain.' });
  const master = await masterWithSonic({
    sourcePath: busPath, destinationPath: output, config: settings, signal,
    onProgress: (event) => onProgress({ ...event, progress: 30 + event.progress * 0.7 }),
  });

  return {
    tracks: probed,
    bus: { path: busPath, sizeBytes: busSizeBytes },
    master,
    completedAt: new Date().toISOString(),
  };
}
