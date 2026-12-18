// Profile tests — genre profiles, delivery profiles, and validation.
// These tests do NOT require FFmpeg.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SONIC_PROFILES, GENRE_PROFILES, DELIVERY_PROFILES,
  validateSonicConfig, validateDeliveryProfile,
} from '../src/sonic/profiles.mjs';

test('Genre profiles: all expected genres are present', () => {
  const expectedGenres = [
    'afrobeats', 'afropop', 'amapiano', 'afro-fusion', 'hiphop',
    'rnb', 'soul', 'acoustic', 'electronic', 'live_performance',
  ];
  for (const genre of expectedGenres) {
    assert.ok(GENRE_PROFILES[genre], `Missing genre profile: ${genre}`);
    assert.ok(GENRE_PROFILES[genre].label, `Genre ${genre} missing label`);
    assert.ok(GENRE_PROFILES[genre].domain, `Genre ${genre} missing domain`);
    assert.ok(GENRE_PROFILES[genre].notes, `Genre ${genre} missing notes`);
  }
});

test('Genre profiles are included in SONIC_PROFILES', () => {
  for (const [name, profile] of Object.entries(GENRE_PROFILES)) {
    assert.ok(SONIC_PROFILES[name], `Genre ${name} not in SONIC_PROFILES`);
  }
});

test('Delivery profiles: all expected delivery profiles are present', () => {
  const expectedDeliveries = [
    'production_master', 'streaming_master', 'loud_club_master',
    'broadcast_master', 'listening_copy',
  ];
  for (const delivery of expectedDeliveries) {
    assert.ok(DELIVERY_PROFILES[delivery], `Missing delivery profile: ${delivery}`);
    assert.ok(DELIVERY_PROFILES[delivery].label, `Delivery ${delivery} missing label`);
    assert.ok(DELIVERY_PROFILES[delivery].format, `Delivery ${delivery} missing format`);
    assert.ok(DELIVERY_PROFILES[delivery].description, `Delivery ${delivery} missing description`);
  }
});

test('Production master has null targetLufs (no loudness normalization)', () => {
  const prod = DELIVERY_PROFILES.production_master;
  assert.equal(prod.targetLufs, null, 'Production master should have null targetLufs');
  assert.equal(prod.format, 'WAV');
  assert.equal(prod.codec, 'pcm_s24le');
  assert.equal(prod.bitDepth, 24);
  assert.equal(prod.sampleRate, 48000);
});

test('Streaming master targets -14 LUFS and -1 dBTP', () => {
  const stream = DELIVERY_PROFILES.streaming_master;
  assert.equal(stream.targetLufs, -14);
  assert.equal(stream.truePeakCeiling, -1.0);
});

test('Loud/club master targets -9 LUFS and -0.3 dBTP', () => {
  const loud = DELIVERY_PROFILES.loud_club_master;
  assert.equal(loud.targetLufs, -9);
  assert.equal(loud.truePeakCeiling, -0.3);
});

test('Broadcast master targets -23 LUFS (EBU R128)', () => {
  const broadcast = DELIVERY_PROFILES.broadcast_master;
  assert.equal(broadcast.targetLufs, -23);
  assert.equal(broadcast.truePeakCeiling, -1.0);
});

test('validateSonicConfig works with genre profiles', () => {
  const config = validateSonicConfig({ profile: 'afrobeats' });
  assert.equal(config.profile, 'afrobeats');
  assert.equal(config.domain, 'music');
  assert.equal(config.targetLufs, -14);
  assert.equal(config.truePeakCeiling, -1.0);
  assert.equal(config.tone, 'warm');
  assert.equal(config.dynamics, 'punchy');
});

test('validateSonicConfig works with amapiano profile', () => {
  const config = validateSonicConfig({ profile: 'amapiano' });
  assert.equal(config.profile, 'amapiano');
  assert.equal(config.targetLufs, -13);
  assert.equal(config.tone, 'warm');
  assert.equal(config.dynamics, 'punchy');
});

test('validateSonicConfig rejects unknown profile', () => {
  assert.throws(() => validateSonicConfig({ profile: 'nonexistent' }), /Unknown SONiC profile/);
});

test('validateDeliveryProfile works with streaming_master', () => {
  const delivery = validateDeliveryProfile({ delivery: 'streaming_master' });
  assert.equal(delivery.profile, 'streaming_master');
  assert.equal(delivery.targetLufs, -14);
  assert.equal(delivery.truePeakCeiling, -1.0);
  assert.equal(delivery.format, 'WAV');
});

test('validateDeliveryProfile works with production_master', () => {
  const delivery = validateDeliveryProfile({ delivery: 'production_master' });
  assert.equal(delivery.profile, 'production_master');
  assert.equal(delivery.targetLufs, null);
  assert.equal(delivery.format, 'WAV');
  assert.equal(delivery.codec, 'pcm_s24le');
});

test('validateDeliveryProfile rejects unknown delivery', () => {
  assert.throws(() => validateDeliveryProfile({ delivery: 'nonexistent' }), /Unknown delivery profile/);
});

test('validateDeliveryProfile defaults to streaming_master', () => {
  const delivery = validateDeliveryProfile({});
  assert.equal(delivery.profile, 'streaming_master');
});

test('Legacy profiles are preserved for backward compatibility', () => {
  const legacyProfiles = [
    'music_streaming', 'music_loud', 'podcast_stereo', 'podcast_mono',
    'broadcast', 'voiceover', 'live', 'restoration',
  ];
  for (const profile of legacyProfiles) {
    assert.ok(SONIC_PROFILES[profile], `Legacy profile ${profile} missing`);
  }
});

test('validateSonicConfig still works with legacy profiles', () => {
  const config = validateSonicConfig({ profile: 'podcast_stereo' });
  assert.equal(config.profile, 'podcast_stereo');
  assert.equal(config.targetLufs, -16);
  assert.equal(config.truePeakCeiling, -1.5);
});

test('Genre profile override: targetLufs can be customized', () => {
  const config = validateSonicConfig({ profile: 'afrobeats', targetLufs: -12 });
  assert.equal(config.targetLufs, -12);
});

test('Genre profile override: truePeakCeiling can be customized', () => {
  const config = validateSonicConfig({ profile: 'hiphop', truePeakCeiling: -0.5 });
  assert.equal(config.truePeakCeiling, -0.5);
});
