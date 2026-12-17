import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createEngineServer, listenEngine } from '../src/server.mjs';
import { readZipEntry, verifyZipArchive } from '../src/zip.mjs';

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

// Synthetic music-video-style fixture: three distinct scenes, one bright moving
// "artist" figure, a second "dancer" figure that occludes and disappears, plus
// a sine audio track whose energy alternates per scene.
function generateFixture(destination) {
  const video = [
    '-f', 'lavfi', '-i', 'color=c=0x101028:s=640x360:r=12:d=10',
    '-f', 'lavfi', '-i', 'color=c=0x281010:s=640x360:r=12:d=10',
    '-f', 'lavfi', '-i', 'color=c=0x102810:s=640x360:r=12:d=10',
    '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=44100:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=10',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=10',
  ];
  const filter = [
    '[0:v]drawbox=x=80:y=120:w=70:h=130:color=white:t=fill[a0];',
    '[1:v]drawbox=x=300:y=100:w=90:h=150:color=white:t=fill,drawbox=x=120:y=140:w=55:h=110:color=gray:t=fill[a1];',
    '[2:v]drawbox=x=\'min(120+18*t, 500)\':y=110:w=80:h=140:color=white:t=fill[a2];',
    '[a0][a1][a2]concat=n=3:v=1:a=0[outv];',
    '[3:a][4:a][5:a]concat=n=3:v=0:a=1[outa]',
  ].join('');
  return spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', ...video,
    '-filter_complex', filter, '-map', '[outv]', '-map', '[outa]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', destination,
  ], { encoding: 'utf8', timeout: 60_000 });
}

test('Build 04 end to end: chunked upload, music-video analysis, tracking, batch render, verified ZIP export', { skip: !(ffmpegAvailable && ffprobeAvailable), timeout: 300_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dumb-build04-e2e-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fixture = join(workspace, 'music-video-fixture.mp4');
  const generated = generateFixture(fixture);
  assert.equal(generated.status, 0, `fixture generation failed: ${generated.stderr}`);
  const fixtureBytes = await stat(fixture).then((info) => info.size);

  const { server } = await createEngineServer({ dataDir: join(workspace, 'state'), maxUploadBytes: 512 * 1024 * 1024 });
  const address = await listenEngine(server, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const api = async (path, options = {}) => {
    const response = await fetch(`${base}${path}`, options);
    const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    return { response, body };
  };
  const expectOk = async (path, options = {}) => {
    const { response, body } = await api(path, options);
    if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path}: ${response.status} ${body?.error ?? response.statusText}`);
    return body;
  };
  const waitForJob = async (jobId, terminalStates) => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const body = await expectOk(`/api/jobs/${jobId}`);
      if (terminalStates.includes(body.job.status)) {
        assert.notEqual(body.job.status, 'FAILED', body.job.error ?? body.job.message);
        assert.notEqual(body.job.status, 'CANCELLED');
        return body.job;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for job ${jobId}`);
  };
  const terminalReview = ['READY_FOR_REVIEW', 'SOURCE_READY', 'EXPORTED', 'ARCHIVED', 'FAILED', 'CANCELLED'];

  // STEP 0: a music-video project with a configurable 15s clip target.
  const { project } = await expectOk('/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Build 04 E2E', profile: 'music_video', clipDuration: 15 }),
  });
  assert.equal(project.profile, 'music_video');
  assert.equal(project.clipDuration, 15);

  // STEP 1: chunked, resumable upload of the fixture in three parts.
  const { session } = await expectOk(`/api/projects/${project.id}/upload-sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'music-video-fixture.mp4', sizeBytes: fixtureBytes }),
  });
  const chunkSize = Math.ceil(fixtureBytes / 3);
  for (let offset = 0; offset < fixtureBytes; offset += chunkSize) {
    const chunk = (await readFile(fixture)).subarray(offset, Math.min(fixtureBytes, offset + chunkSize));
    const { response, body } = await api(`/api/upload-sessions/${session.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': String(offset) }, body: chunk,
    });
    assert.ok(response.ok, `chunk upload failed: ${response.status} ${body?.error}`);
    assert.equal(body.session.offset, Math.min(fixtureBytes, offset + chunk.length));
  }
  // An interrupted/replayed chunk at the wrong offset must be refused with the
  // expected offset so a client can resume instead of corrupting the file.
  const conflicted = await api(`/api/upload-sessions/${session.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0' }, body: Buffer.alloc(10),
  });
  assert.equal(conflicted.response.status, 409);
  assert.equal(conflicted.body.expectedOffset, fixtureBytes);
  const status = await expectOk(`/api/upload-sessions/${session.id}`);
  assert.equal(status.session.offset, fixtureBytes);
  const { source } = await expectOk(`/api/upload-sessions/${session.id}/complete`, { method: 'POST' });
  assert.equal(source.sourceProvider, 'upload');
  assert.equal(source.metadata.duration, 30);
  assert.equal(source.metadata.width, 640);
  assert.ok(source.metadata.hasAudio);
  assert.ok(source.metadata.variableFrameRate === false);

  // STEP 2: analysis with the music-video profile. People detection runs but
  // the synthetic figures are not real people, so candidates must still be
  // generated from measured audio/visual signals with an explicit warning.
  const analysisJob = await expectOk(`/api/sources/${source.id}/analyze`, { method: 'POST' });
  const finishedAnalysis = await waitForJob(analysisJob.job.id, terminalReview);
  assert.equal(finishedAnalysis.status, 'READY_FOR_REVIEW');
  const afterAnalysis = await expectOk(`/api/sources/${source.id}`);
  assert.ok(afterAnalysis.source.candidates.length >= 1, 'music-video candidates were generated');
  const firstCandidate = afterAnalysis.source.candidates[0];
  for (const field of ['primaryCharacterIdentity', 'clipQualityScore', 'sceneDescription', 'reasonForSelection', 'suggestedAspectRatios', 'cropConfidence']) {
    assert.ok(field in firstCandidate, `candidate field ${field} missing`);
  }
  assert.ok(
    afterAnalysis.source.analysis.warnings.some((warning) => /people detection was unavailable|not detected/i.test(warning))
    || afterAnalysis.source.candidates.some((candidate) => candidate.warnings.some((warning) => /No tracked people|primary artist/i.test(warning))),
    'the absence of detected people must be reported explicitly',
  );

  // Regeneration honours the configured duration and clears previous candidates.
  const regenerated = await expectOk(`/api/sources/${source.id}/candidates/generate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetSeconds: 15 }),
  });
  assert.ok(regenerated.candidates.length >= 1);
  for (const candidate of regenerated.candidates) assert.equal(candidate.duration, 15);

  // STEP 3: primary-artist selection requires real detection results.
  const primaryArtistAttempt = await api(`/api/sources/${source.id}/primary-artist`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subjectId: 'P1' }),
  });
  assert.equal(primaryArtistAttempt.response.status, 409);

  // STEP 4: manual subject tracking (the synthetic figures are not detected as
  // people), review, then a batch render across two candidates and two aspects.
  const candidates = (await expectOk(`/api/sources/${source.id}`)).source.candidates;
  assert.ok(candidates.length >= 2, 'at least two candidates exist for the batch');
  const regionA = { x: 0.1, y: 0.3, width: 0.25, height: 0.4 };
  const regionB = { x: 0.4, y: 0.28, width: 0.2, height: 0.42 };
  const trackA = await expectOk(`/api/candidates/${candidates[0].id}/track`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ region: regionA, seedTime: candidates[0].start, aspect: '9:16' }),
  });
  await waitForJob(trackA.job.id, ['READY_FOR_REVIEW', 'FAILED', 'CANCELLED']);
  const trackB = await expectOk(`/api/candidates/${candidates[1].id}/track`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ region: regionB, seedTime: candidates[1].start, aspect: '1:1' }),
  });
  await waitForJob(trackB.job.id, ['READY_FOR_REVIEW', 'FAILED', 'CANCELLED']);
  await expectOk(`/api/candidates/${candidates[0].id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'APPROVED' }),
  });
  await expectOk(`/api/candidates/${candidates[1].id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewStatus: 'APPROVED' }),
  });
  const batch = await expectOk(`/api/projects/${project.id}/render-batch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quality: 'compact', items: [{ candidateId: candidates[0].id, aspect: '9:16' }, { candidateId: candidates[1].id, aspect: '1:1' }] }),
  });
  assert.equal(batch.queuedJobIds.length, 2);
  const rendered = [];
  for (const jobId of batch.queuedJobIds) {
    const job = await waitForJob(jobId, ['EXPORTED', 'FAILED', 'CANCELLED']);
    assert.equal(job.status, 'EXPORTED');
    rendered.push(job.result);
  }
  const projectAfterRender = await expectOk(`/api/projects/${project.id}`);
  const exportsForDownload = projectAfterRender.project.exports;
  assert.equal(exportsForDownload.length, 2);
  const vertical = exportsForDownload.find((asset) => asset.aspect === '9:16');
  const square = exportsForDownload.find((asset) => asset.aspect === '1:1');
  assert.deepEqual([vertical.width, vertical.height], [1080, 1920]);
  assert.deepEqual([square.width, square.height], [1080, 1080]);
  assert.ok(vertical.hasAudio, 'audio is preserved through rendering');
  assert.equal(vertical.quality, 'compact');

  const individual = await api(`/api/exports/${vertical.id}/file`);
  assert.ok(individual.response.ok);
  assert.ok((await individual.response.arrayBuffer()).byteLength > 1000);

  // STEP 5: archive packaging, integrity verification and download.
  const archiveJob = await expectOk(`/api/projects/${project.id}/export-archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const finishedArchive = await waitForJob(archiveJob.job.id, ['ARCHIVED', 'FAILED', 'CANCELLED']);
  assert.equal(finishedArchive.status, 'ARCHIVED');
  assert.equal(finishedArchive.result.clipCount, 2);
  const archiveId = finishedArchive.result.archiveId;
  const archiveMeta = await expectOk(`/api/archives/${archiveId}`);
  assert.equal(archiveMeta.archive.verified, true);

  const archiveResponse = await fetch(`${base}/api/archives/${archiveId}/file`);
  assert.ok(archiveResponse.ok);
  const archivePath = join(workspace, 'downloaded-archive.zip');
  await writeFile(archivePath, Buffer.from(await archiveResponse.arrayBuffer()));
  const report = await verifyZipArchive(archivePath);
  assert.equal(report.ok, true);
  const names = report.entries.map((entry) => entry.name);
  assert.ok(names.some((name) => name.startsWith('dUMb-Music-Video-Clips/vertical-9x16/') && name.endsWith('.mp4')));
  assert.ok(names.some((name) => name.startsWith('dUMb-Music-Video-Clips/square-1x1/') && name.endsWith('.mp4')));
  assert.ok(names.includes('dUMb-Music-Video-Clips/manifest.json'));
  assert.ok(names.includes('dUMb-Music-Video-Clips/README.txt'));
  const manifest = JSON.parse((await readZipEntry(archivePath, 'dUMb-Music-Video-Clips/manifest.json')).toString('utf8'));
  assert.equal(manifest.clipCount, 2);
  assert.equal(manifest.project.profile, 'music_video');
  for (const clip of manifest.clips) {
    assert.ok(clip.sourceTimestamps.start !== null);
    assert.equal(clip.sourceProvenance.provider, 'upload');
    assert.ok(clip.width > 0 && clip.height > 0);
    assert.ok('primaryCharacterIdentity' in clip);
    assert.equal(clip.quality, 'compact');
  }
  const readme = (await readZipEntry(archivePath, 'dUMb-Music-Video-Clips/README.txt')).toString('utf8');
  assert.match(readme, /dUMb Music Video Clips/);

  // Failed or partially rendered clips never enter the archive: there are only
  // the two validated exports above, and the archive contains exactly two clips.
  assert.equal(manifest.clips.filter((clip) => clip.aspect === '9:16').length, 1);
  assert.equal(manifest.clips.filter((clip) => clip.aspect === '1:1').length, 1);
});
