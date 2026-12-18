import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  engineFileUrl, engineRequest, formatBytes, formatDuration, isAudioExport,
  chunkedUpload, EXPORT_QUALITY_OPTIONS, MUSIC_VIDEO_DURATIONS,
  type ArchiveRecord, type Candidate, type ExportAsset, type MusicVideoCandidate, type ProcessingJob, type Project, type RemoteSourceRecord,
} from '../lib/dumb-engine'
import '../styles/dumb.css'

export const Route = createFileRoute('/music-video')({
  validateSearch: (search: Record<string, unknown>) => ({ projectId: typeof search.projectId === 'string' ? search.projectId : '' }),
  component: MusicVideoStudio,
})

type ProjectResponse = { project: Project }
type JobResponse = { job: ProcessingJob }
type JobsResponse = { jobs: ProcessingJob[] }

const STEP_LABELS = ['SOURCE', 'ANALYSIS', 'CLIP DISCOVERY', 'RENDER', 'EXPORT'] as const
const TERMINAL_JOB_STATES = ['READY_FOR_REVIEW', 'SOURCE_READY', 'EXPORTED', 'ARCHIVED', 'FAILED', 'CANCELLED']
const ACTIVE_JOB_STATES = ['PROBING', 'PREPARING', 'ANALYSING', 'DETECTING_SUBJECTS', 'TRACKING', 'GENERATING_CANDIDATES', 'RENDER_QUEUED', 'RENDERING', 'VALIDATING', 'PACKAGING']

function MusicVideoStudio() {
  const { projectId } = Route.useSearch()
  const [project, setProject] = useState<Project | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [step, setStep] = useState(1)
  const [job, setJob] = useState<ProcessingJob | null>(null)
  const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number } | null>(null)
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteProvider, setRemoteProvider] = useState<'youtube' | 'vimeo' | 'gdrive'>('youtube')
  const [remoteRecord, setRemoteRecord] = useState<RemoteSourceRecord | null>(null)
  const [targetSeconds, setTargetSeconds] = useState(30)
  const [quality, setQuality] = useState('balanced')
  const [selectedAspect, setSelectedAspect] = useState('9:16')
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([])
  const [startDraft, setStartDraft] = useState('')
  const [endDraft, setEndDraft] = useState('')
  const [selectedSubjectId, setSelectedSubjectId] = useState('')
  const [archive, setArchive] = useState<ArchiveRecord | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)

  const selectedSourceId = useMemo(() => project?.sources.at(-1)?.id ?? '', [project])
  const source = useMemo(() => project?.sources.find((item) => item.id === selectedSourceId) ?? null, [project, selectedSourceId])
  const candidates = (source?.candidates ?? []) as MusicVideoCandidate[]
  const selectedCandidate = useMemo(
    () => candidates.find((item) => item.id === selectedCandidateIds[0]) ?? candidates[0] ?? null,
    [candidates, selectedCandidateIds],
  )
  const approvedCandidates = candidates.filter((item) => item.reviewStatus === 'APPROVED')
  const validatedExports = (project?.exports ?? []).filter((asset): asset is ExportAsset => !isAudioExport(asset) && asset.status === 'EXPORTED')
  const busy = Boolean(job && ACTIVE_JOB_STATES.includes(job.status))

  const refresh = useCallback(async () => {
    if (!projectId) return
    const response = await engineRequest<ProjectResponse>(`/api/projects/${projectId}`)
    setProject(response.project)
  }, [projectId])

  useEffect(() => {
    let active = true
    if (!projectId) {
      setError('A project ID is required. Create a music-video project from the project home first.')
      setLoading(false)
      return
    }
    Promise.all([
      engineRequest<ProjectResponse>(`/api/projects/${projectId}`),
      engineRequest<JobsResponse>(`/api/projects/${projectId}/jobs`),
    ]).then(([projectResponse, jobsResponse]) => {
      if (!active) return
      setProject(projectResponse.project)
      setTargetSeconds(projectResponse.project.clipDuration ?? 30)
      const latest = jobsResponse.jobs.find((item) => ACTIVE_JOB_STATES.includes(item.status)) ?? jobsResponse.jobs[0] ?? null
      setJob(latest)
      const archives = projectResponse.project.archives ?? []
      setArchive(archives.at(-1) ?? null)
      const sources = projectResponse.project.sources
      const completed = sources.some((item) => item.analysis?.status === 'COMPLETE')
      setStep(sources.length === 0 ? 1 : completed ? 3 : 2)
      setError('')
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Could not load the project.')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [projectId])

  useEffect(() => {
    if (!job || TERMINAL_JOB_STATES.includes(job.status)) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const response = await engineRequest<JobResponse>(`/api/jobs/${job!.id}`)
        if (!active) return
        setJob(response.job)
        if (TERMINAL_JOB_STATES.includes(response.job.status)) {
          await refresh()
          if (response.job.kind === 'ARCHIVE' && response.job.status === 'ARCHIVED') {
            const updated = await engineRequest<ProjectResponse>(`/api/projects/${projectId}`)
            setArchive((updated.project.archives ?? []).at(-1) ?? null)
          }
          return
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not read processing status.')
      }
      if (active) timer = setTimeout(poll, 700)
    }
    timer = setTimeout(poll, 400)
    return () => { active = false; clearTimeout(timer) }
  }, [job?.id, job?.status, refresh, projectId])

  useEffect(() => {
    setStartDraft(selectedCandidate ? selectedCandidate.start.toFixed(2) : '')
    setEndDraft(selectedCandidate ? selectedCandidate.end.toFixed(2) : '')
  }, [selectedCandidate?.id])

  async function importFile(file?: File) {
    if (!file || !project) return
    setError('')
    setUploadProgress({ sent: 0, total: file.size })
    try {
      await chunkedUpload(project.id, file, { onProgress: (sent, total) => setUploadProgress({ sent, total }) })
      await refresh()
      setStep(2)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Upload failed.')
    } finally { setUploadProgress(null) }
  }

  async function connectRemote() {
    if (!project || !remoteUrl.trim()) return
    setError('')
    setRemoteRecord(null)
    try {
      const response = await engineRequest<{ source: RemoteSourceRecord; downloadable: boolean; job?: ProcessingJob }>(
        `/api/projects/${project.id}/sources/remote`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: remoteProvider, url: remoteUrl.trim() }) },
      )
      setRemoteRecord(response.source)
      if (response.job) setJob(response.job)
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The remote source could not be resolved.')
    }
  }

  async function startAnalysis() {
    if (!source) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/sources/${source.id}/analyze`, { method: 'POST' })
      setJob(response.job)
      setStep(2)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Analysis could not start.') }
  }

  async function selectPrimaryArtist(subjectId: string) {
    if (!source) return
    setError('')
    try {
      await engineRequest(`/api/sources/${source.id}/primary-artist`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subjectId }),
      })
      setSelectedSubjectId(subjectId)
      await refresh()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Primary-artist selection failed.') }
  }

  async function regenerate() {
    if (!source) return
    setError('')
    try {
      await engineRequest(`/api/sources/${source.id}/candidates/generate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ targetSeconds, primarySubjectId: selectedSubjectId || undefined }),
      })
      await refresh()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Clip discovery could not be regenerated.') }
  }

  async function saveBoundaries() {
    if (!selectedCandidate) return
    setError('')
    try {
      await engineRequest(`/api/candidates/${selectedCandidate.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ start: Number(startDraft), end: Number(endDraft) }),
      })
      await refresh()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Boundary update failed.') }
  }

  async function setReview(candidate: Candidate, reviewStatus: 'APPROVED' | 'PENDING') {
    setError('')
    try {
      await engineRequest(`/api/candidates/${candidate.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewStatus }),
      })
      setSelectedCandidateIds((current) => reviewStatus === 'APPROVED' ? [...new Set([...current, candidate.id])] : current.filter((id) => id !== candidate.id))
      await refresh()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Clip review update failed.') }
  }

  async function trackSelectedPerformer(candidate: Candidate) {
    if (!selectedSubjectId) {
      setError('Select the primary artist in the Analysis step first.')
      return
    }
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/candidates/${candidate.id}/track`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId: selectedSubjectId, aspect: selectedAspect }),
      })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Automatic performer tracking could not start.') }
  }

  async function startBatchRender() {
    if (!project) return
    const items = approvedCandidates
      .filter((candidate) => candidate.cropPlan)
      .map((candidate) => ({ candidateId: candidate.id, aspect: candidate.cropPlan!.aspect }))
    if (!items.length) {
      setError('Approve clips with a tracked crop path before rendering. Track the primary artist for each approved clip first.')
      return
    }
    setError('')
    try {
      const response = await engineRequest<{ queuedJobIds: string[] }>(`/api/projects/${project.id}/render-batch`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items, quality }),
      })
      const latest = await engineRequest<JobResponse>(`/api/jobs/${response.queuedJobIds.at(-1)}`)
      setJob(latest.job)
      setStep(4)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Batch render could not start.') }
  }

  async function packageArchive() {
    if (!project) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/projects/${project.id}/export-archive`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
      setJob(response.job)
      setStep(5)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Archive packaging could not start.') }
  }

  if (loading) return <main className="dumb-shell editor-loading"><span className="spinner" /> Loading music video studio…</main>
  if (!project) return <main className="dumb-shell"><div className="workspace-shell"><div className="not-found"><p className="eyebrow">PROJECT UNAVAILABLE</p><h1>Music video studio</h1><p>{error || 'This project could not be loaded from the local engine.'}</p><Link to="/" className="button-primary">BACK TO PROJECTS <span>↗</span></Link></div></div></main>

  const uploadPercent = uploadProgress ? Math.round((uploadProgress.sent / Math.max(1, uploadProgress.total)) * 100) : 0

  return (
    <main className="dumb-shell editor-shell">
      <aside className="dumb-rail" aria-label="Main navigation"><Link to="/" className="brand-mark" aria-label="dUMb home">d<span>U</span>Mb</Link><div className="rail-divider" /><Link to="/" className="rail-link" title="Projects" aria-label="Projects"><GridIcon /></Link><div className="rail-spacer" /><div className="rail-status is-online" title="Local project" /></aside>
      <section className="workspace-shell">
        <header className="topbar"><div className="topbar-brand"><Link to="/" className="wordmark">dUMb</Link><span className="brand-divider" /><span className="topbar-product">MUSIC VIDEO STUDIO</span></div><div className="topbar-meta"><span className="connection-pill online"><i /> LOCAL ENGINE</span><span className="project-breadcrumb">{project.name}</span></div></header>
        <div className="editor-content">
          <div className="editor-heading"><div><p className="eyebrow">MUSIC VIDEO / {project.profile.replaceAll('_', ' ').toUpperCase()}</p><h1>{project.name}</h1><p className="lede">Source → artist-focused analysis → clip discovery → batch render → one ZIP archive.</p></div><Link to="/" className="back-link">← ALL PROJECTS</Link></div>
          {error && <div className="notice-error" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss message">×</button></div>}

          <ol className="mv-steps" aria-label="Workflow steps">
            {STEP_LABELS.map((label, index) => (
              <li key={label} className={step === index + 1 ? 'current' : step > index + 1 ? 'done' : ''}>
                <button onClick={() => setStep(index + 1)} disabled={index + 1 > 2 && !source?.analysis}><span>{String(index + 1).padStart(2, '0')}</span>{label}</button>
              </li>
            ))}
          </ol>

          {job && <div className={`job-strip ${job.status === 'FAILED' ? 'job-failed' : ''}`} role="status"><div className="job-label"><span className={busy ? 'pulse-dot' : 'complete-dot'} />{job.kind} / {job.status.replaceAll('_', ' ')}</div><div className="job-track"><span style={{ width: `${job.progress}%` }} /></div><div className="job-message">{job.error || job.message}</div><strong>{job.progress}%</strong>{busy && <button className="text-button" onClick={() => void engineRequest(`/api/jobs/${job.id}/cancel`, { method: 'POST' }).then(() => setJob({ ...job, status: 'CANCELLED', message: 'Cancelled by the operator' })).catch((reason) => setError(reason instanceof Error ? reason.message : 'Cancel failed.'))}>CANCEL</button>}</div>}
          {uploadProgress && <div className="job-strip" role="status"><div className="job-label"><span className="pulse-dot" />UPLOAD / STREAMING</div><div className="job-track"><span style={{ width: `${uploadPercent}%` }} /></div><div className="job-message">{formatBytes(uploadProgress.sent)} of {formatBytes(uploadProgress.total)} — resumable chunked upload</div><strong>{uploadPercent}%</strong></div>}

          <div className="studio-grid">
            <section className="studio-main">
              {step === 1 && (
                <div className="panel source-panel">
                  <div className="panel-heading"><div><p className="eyebrow">STEP 1 / SOURCE</p><h2>Bring in the music video</h2></div></div>
                  <div className="mv-source-grid">
                    <div className="drop-zone">
                      <div className="drop-glyph"><UploadIcon /></div>
                      <h3>Direct upload</h3>
                      <p>MP4, MOV, WebM and other FFmpeg-readable files. Streamed to disk in resumable chunks — large files never touch browser memory.</p>
                      <input type="file" accept="video/*" hidden id="mv-file-input" onChange={(event) => void importFile(event.currentTarget.files?.[0])} />
                      <button className="button-primary" onClick={() => document.getElementById('mv-file-input')?.click()} disabled={Boolean(uploadProgress)}>CHOOSE VIDEO <span>↗</span></button>
                    </div>
                    <div className="mv-remote">
                      <h3>Remote source</h3>
                      <div className="mv-provider-row" role="radiogroup" aria-label="Source provider">
                        {(['youtube', 'vimeo', 'gdrive'] as const).map((provider) => (
                          <button key={provider} className={remoteProvider === provider ? 'chosen' : ''} onClick={() => setRemoteProvider(provider)}>{provider === 'gdrive' ? 'GOOGLE DRIVE' : provider.toUpperCase()}</button>
                        ))}
                      </div>
                      <label className="mv-url-label" htmlFor="mv-remote-url">VIDEO URL</label>
                      <input id="mv-remote-url" type="url" placeholder={remoteProvider === 'gdrive' ? 'https://drive.google.com/file/d/…' : remoteProvider === 'vimeo' ? 'https://vimeo.com/123456789' : 'https://www.youtube.com/watch?v=…'} value={remoteUrl} onChange={(event) => setRemoteUrl(event.target.value)} />
                      <button className="button-secondary" onClick={() => void connectRemote()} disabled={!remoteUrl.trim() || busy}>CONNECT SOURCE</button>
                      {remoteRecord && (
                        <div className="mv-remote-result" role="status">
                          <strong>{remoteRecord.originalFilename}</strong>
                          <span className={`mv-auth-tag auth-${remoteRecord.authorizationStatus}`}>{remoteRecord.authorizationStatus.replaceAll('_', ' ')}</span>
                          {remoteRecord.duration !== null && <span>{formatDuration(remoteRecord.duration)}</span>}
                          {remoteRecord.dimensions && <span>{remoteRecord.dimensions.width}×{remoteRecord.dimensions.height}</span>}
                          <ul>{remoteRecord.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                          {remoteRecord.authorizationStatus !== 'AUTHORIZED' && <p className="mv-fallback-note">Use direct upload above with an authorized original file to continue.</p>}
                        </div>
                      )}
                      <p className="drop-meta">PROVIDER CREDENTIALS STAY ON THE LOCAL ENGINE · SERVER-SIDE ONLY</p>
                    </div>
                  </div>
                  {source && (
                    <div className="source-metadata"><div><span>IMPORTED</span><strong>{source.originalFilename}</strong></div><div><span>RUNTIME</span><strong>{formatDuration(source.metadata.duration)}</strong></div><div><span>FRAME SIZE</span><strong>{source.metadata.width} × {source.metadata.height}</strong></div><div><span>AUDIO</span><strong>{source.metadata.hasAudio ? source.metadata.audioCodec || 'Present' : 'No stream'}</strong></div><div><span>SIZE</span><strong>{formatBytes(source.sizeBytes)}</strong></div></div>
                  )}
                </div>
              )}

              {step === 2 && source && (
                <div className="panel source-panel">
                  <div className="panel-heading"><div><p className="eyebrow">STEP 2 / ANALYSIS</p><h2>Understand the performance</h2></div><span className={`state-tag ${source.state === 'FAILED' ? 'state-error' : ''}`}>{source.state.replaceAll('_', ' ')}</span></div>
                  <div className={`source-viewer`} style={{ aspectRatio: `${source.metadata.width}/${source.metadata.height}`, maxWidth: `min(100%, calc(470px * ${source.metadata.width / source.metadata.height}))` }}>
                    <video ref={videoRef} src={engineFileUrl(source.mediaUrl)} controls playsInline aria-label="Music video preview" />
                  </div>
                  <div className="tracking-actions">
                    <button className="button-primary" onClick={() => void startAnalysis()} disabled={busy}>{source.analysis ? 'RE-ANALYZE SOURCE' : 'ANALYZE MUSIC VIDEO'}<span>↗</span></button>
                    <span className="mv-hint">Decodes sampled frames, measures motion, scene changes and audio energy, detects people and estimates pose.</span>
                  </div>
                  {source.vision && source.vision.subjects.length > 0 && (
                    <div className="vision-box">
                      <div className="tracking-box-head"><div><span className="eyebrow">PRIMARY ARTIST</span><strong>{source.vision.subjects.length} person(s) detected — select the artist to follow</strong></div><span className="tracking-method">IDENTITY · CONTINUITY</span></div>
                      <div className="vision-subjects" role="list" aria-label="Detected people">
                        {source.vision.subjects.map((subject) => (
                          <button key={subject.id} className={'vision-subject-choice' + (selectedSubjectId === subject.id || source.primaryArtistSubjectId === subject.id ? ' selected' : '')} onClick={() => void selectPrimaryArtist(subject.id)}>
                            <span className="vision-subject-name">{subject.label}</span>
                            <span className="vision-subject-meta">{Math.round(subject.meanConfidence * 100)}% detection · {subject.frames} samples · {formatDuration(subject.firstSeen)}–{formatDuration(subject.lastSeen)}</span>
                          </button>
                        ))}
                      </div>
                      {source.primaryArtistSubjectId && <p className="mv-hint">Primary artist locked to {source.primaryArtistSubjectId}. Clip discovery now centres on this identity; re-identification after occlusion keeps the same person.</p>}
                    </div>
                  )}
                  {source.vision && source.vision.subjects.length === 0 && <div className="crop-warning">! No people were detected. Clips will be scored on measured audio and visual signals; the primary artist can be corrected later in Clip Studio.</div>}
                </div>
              )}

              {step === 3 && source && (
                <div className="panel candidate-panel">
                  <div className="panel-heading"><div><p className="eyebrow">STEP 3 / CLIP DISCOVERY</p><h2>Generated clip candidates</h2></div><span className="subtle-count">{candidates.length.toString().padStart(2, '0')} CANDIDATES</span></div>
                  <div className="mv-discovery-controls">
                    <span>CLIP LENGTH</span>
                    <div className="aspect-buttons" role="radiogroup" aria-label="Clip length">
                      {MUSIC_VIDEO_DURATIONS.map((seconds) => <button key={seconds} className={targetSeconds === seconds ? 'chosen' : ''} onClick={() => setTargetSeconds(seconds)}>{seconds}s</button>)}
                    </div>
                    <button className="button-secondary button-compact" onClick={() => void regenerate()} disabled={busy || !source.analysis}>REGENERATE</button>
                  </div>
                  {candidates.length === 0 ? <div className="candidates-empty">Run the analysis first, then regenerate candidates for the selected clip length.</div> : (
                    <div className="candidate-list" role="list" aria-label="Clip candidates">
                      {candidates.map((candidate, index) => (
                        <div key={candidate.id} className={`mv-candidate ${selectedCandidate?.id === candidate.id ? 'selected' : ''}`} role="listitem">
                          <button className="mv-candidate-main" onClick={() => { setSelectedCandidateIds([candidate.id]) }}>
                            <span className="candidate-number">{String(index + 1).padStart(2, '0')}</span>
                            <span className="candidate-choice-main">
                              <strong>{formatDuration(candidate.start)} — {formatDuration(candidate.end)}</strong>
                              <small>{candidate.sceneDescription ?? candidate.signals[0] ?? ''}</small>
                              <small className="mv-reason">{candidate.reasonForSelection ?? ''}</small>
                            </span>
                            <span className="candidate-score">{Math.round(candidate.clipQualityScore ?? candidate.score * 100)}<small> SIGNAL</small></span>
                          </button>
                          <div className="mv-candidate-actions">
                            {candidate.cropConfidence != null && <span className="mv-pill">CROP {Math.round((candidate.cropConfidence ?? 0) * 100)}%</span>}
                            {candidate.characterTrackingConfidence != null && <span className="mv-pill">TRACK {Math.round((candidate.characterTrackingConfidence ?? 0) * 100)}%</span>}
                            {candidate.suggestedAspectRatios?.map((ratio) => <span key={ratio} className="mv-pill">{ratio}</span>)}
                            <button className="button-mini" onClick={() => void setReview(candidate, candidate.reviewStatus === 'APPROVED' ? 'PENDING' : 'APPROVED')}>{candidate.reviewStatus === 'APPROVED' ? 'DESELECT' : 'SELECT'}</button>
                          </div>
                          {candidate.warnings?.map((warning) => <div key={warning} className="crop-warning">! {warning}</div>)}
                        </div>
                      ))}
                    </div>
                  )}
                  {selectedCandidate && (
                    <div className="candidate-detail">
                      <div className="candidate-detail-head"><div><span className="candidate-id">MOMENT / {selectedCandidate.id.slice(0, 8).toUpperCase()}</span><h3>{formatDuration(selectedCandidate.start)} <span>to</span> {formatDuration(selectedCandidate.end)}</h3></div><span className={`review-tag ${selectedCandidate.reviewStatus.toLowerCase()}`}>{selectedCandidate.reviewStatus.replaceAll('_', ' ')}</span></div>
                      <div className="boundary-controls"><label>IN <input aria-label="Clip in point seconds" type="number" min="0" max={source.metadata.duration} step="0.1" value={startDraft} onChange={(event) => setStartDraft(event.target.value)} /></label><span>→</span><label>OUT <input aria-label="Clip out point seconds" type="number" min="0" max={source.metadata.duration} step="0.1" value={endDraft} onChange={(event) => setEndDraft(event.target.value)} /></label><button className="button-mini" onClick={() => void saveBoundaries()}>SAVE BOUNDARIES</button></div>
                      <div className="aspect-row"><span>OUTPUT RATIO</span><div className="aspect-buttons">{['9:16', '1:1', '16:9'].map((value) => <button key={value} className={selectedAspect === value ? 'chosen' : ''} onClick={() => setSelectedAspect(value)}>{value}</button>)}</div></div>
                      <div className="tracking-actions">
                        <button className="button-primary button-compact" onClick={() => void trackSelectedPerformer(selectedCandidate)} disabled={busy || !selectedSubjectId}>{selectedCandidate.cropPlan ? `RE-TRACK ${selectedAspect}` : `TRACK ARTIST · ${selectedAspect}`}<span>↗</span></button>
                        <span className="mv-hint">{selectedSubjectId ? `Character-locked follow of ${selectedSubjectId} with occlusion re-acquisition.` : 'Select the primary artist in the Analysis step to enable automatic tracking. Manual region marking remains available in Clip Studio.'}</span>
                      </div>
                      {selectedCandidate.cropPlan && <div className="crop-summary">Crop path: {selectedCandidate.cropPlan.keyframes.length} keyframes · {selectedCandidate.cropPlan.cropWidth} × {selectedCandidate.cropPlan.cropHeight} source pixels · {selectedCandidate.cropPlan.aspect}</div>}
                      {selectedCandidate.cropWarnings?.map((warning) => <div key={warning} className="crop-warning">! {warning}</div>)}
                      <div className="review-actions"><button className="button-secondary reject-button" onClick={() => void setReview(selectedCandidate, 'PENDING')} disabled={busy}>DESELECT</button><button className="button-primary button-compact" onClick={() => void setReview(selectedCandidate, 'APPROVED')} disabled={busy}>SELECT CLIP <span>✓</span></button></div>
                    </div>
                  )}
                </div>
              )}

              {step === 4 && (
                <div className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">STEP 4 / RENDER</p><h2>Batch render selected clips</h2></div><span className="subtle-count">{approvedCandidates.length.toString().padStart(2, '0')} SELECTED</span></div>
                  <div className="mv-discovery-controls">
                    <span>QUALITY</span>
                    <div className="aspect-buttons" role="radiogroup" aria-label="Export quality">
                      {EXPORT_QUALITY_OPTIONS.map(([value, label]) => <button key={value} className={quality === value ? 'chosen' : ''} onClick={() => setQuality(value)}>{label}</button>)}
                    </div>
                  </div>
                  {approvedCandidates.length === 0 ? <div className="candidates-empty">Select and track clips in the discovery step first. Each clip needs a character-locked crop path before rendering.</div> : (
                    <div className="candidate-list" role="list" aria-label="Approved clips">
                      {approvedCandidates.map((candidate) => (
                        <div key={candidate.id} className="mv-candidate" role="listitem">
                          <div className="mv-candidate-main">
                            <span className="candidate-choice-main"><strong>{formatDuration(candidate.start)} — {formatDuration(candidate.end)}</strong><small>{candidate.cropPlan ? `Tracked · ${candidate.cropPlan.aspect} · ${Math.round((candidate.trackingConfidence ?? 0) * 100)}% mean confidence` : 'No crop path yet — track the artist first'}</small></span>
                            <span className={`state-tag ${candidate.cropPlan ? '' : 'state-error'}`}>{candidate.cropPlan ? 'READY' : 'NEEDS TRACK'}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="review-actions"><button className="button-primary" onClick={() => void startBatchRender()} disabled={busy || !approvedCandidates.some((candidate) => candidate.cropPlan)}>BATCH RENDER {approvedCandidates.filter((candidate) => candidate.cropPlan).length} CLIP(S) <span>↗</span></button></div>
                  {(project?.exports ?? []).length > 0 && <div className="export-list">{project!.exports.filter((asset): asset is ExportAsset => !isAudioExport(asset)).slice().reverse().map((asset) => <div className="export-row" key={asset.id}><span className={asset.status === 'EXPORTED' ? 'export-check' : 'pulse-dot'} /><div className="export-name"><strong>{asset.fileName}</strong><span>{asset.aspect} · {asset.width}×{asset.height} · {formatDuration(asset.duration)}{asset.quality ? ` · ${asset.quality}` : ''}</span></div>{asset.status === 'EXPORTED' && <a className="download-link" href={engineFileUrl(asset.fileUrl)} download>DOWNLOAD</a>}</div>)}</div>}
                </div>
              )}

              {step === 5 && (
                <div className="panel">
                  <div className="panel-heading"><div><p className="eyebrow">STEP 5 / EXPORT</p><h2>Validated clips & archive</h2></div><span className="subtle-count">{validatedExports.length.toString().padStart(2, '0')} VALIDATED</span></div>
                  {validatedExports.length === 0 ? <div className="candidates-empty">No validated exports yet. Render clips in the previous step; only files that passed FFprobe and full-decode validation appear here.</div> : (
                    <>
                      <div className="analysis-metrics"><div><strong>{validatedExports.length}</strong><span>validated clips</span></div><div><strong>{formatBytes(validatedExports.reduce((sum, asset) => sum + asset.sizeBytes, 0))}</strong><span>total export size</span></div><div><strong>{new Set(validatedExports.map((asset) => asset.aspect)).size}</strong><span>aspect ratios</span></div></div>
                      <div className="export-list">{project.exports.filter((asset): asset is ExportAsset => !isAudioExport(asset) && asset.status === 'EXPORTED').map((asset) => <div className="export-row" key={asset.id}><span className="export-check">✓</span><div className="export-name"><strong>{asset.fileName}</strong><span>{asset.aspect} · {asset.width}×{asset.height} · {formatDuration(asset.duration)}</span></div><a className="download-link" href={engineFileUrl(asset.fileUrl)} download>DOWNLOAD</a></div>)}</div>
                      <div className="review-actions">
                        <button className="button-primary" onClick={() => void packageArchive()} disabled={busy || validatedExports.length === 0}>PACKAGE ZIP ARCHIVE <span>↗</span></button>
                        {archive && <a className="download-link" href={engineFileUrl(archive.fileUrl)} download>DOWNLOAD {archive.fileName} · {formatBytes(archive.sizeBytes)}</a>}
                      </div>
                      {archive && <div className="crop-summary">Archive verified: {archive.clipCount} clip(s), {archive.entryCount} entries, CRC-checked structure. Includes manifest.json with timestamps, provenance, identity and scores.</div>}
                    </>
                  )}
                </div>
              )}
            </section>

            <aside className="studio-side">
              <section className="panel"><div className="panel-heading"><div><p className="eyebrow">PIPELINE</p><h2>How this works</h2></div></div>
                <ul className="limitation-list">
                  <li>All sources feed the same local clipping engine; provider credentials never reach the browser.</li>
                  <li>Music-video discovery scores artist visibility, performance intensity, close-ups and audio energy from decoded frames.</li>
                  <li>Clips may overlap to preserve key moments; substantially repetitive windows are suppressed.</li>
                  <li>Only clips that passed FFprobe and full-decode validation are packaged into the ZIP archive.</li>
                  <li>Job state persists locally — leaving this page never loses processing work.</li>
                </ul>
              </section>
              <section className="panel"><div className="panel-heading"><div><p className="eyebrow">JOBS</p><h2>Recent activity</h2></div></div>
                <p className="analysis-empty">{job ? `${job.kind} · ${job.status.replaceAll('_', ' ')} · ${job.progress}%` : 'No jobs yet for this project.'}</p>
                {job?.error && <div className="crop-warning">! {job.error}</div>}
              </section>
              <section className="panel"><div className="panel-heading"><div><p className="eyebrow">RIGHTS</p><h2>{project.rights.status.replaceAll('_', ' ')}</h2></div></div>
                <p className="analysis-empty">Technical export does not establish publication permission. Review rights in Clip Studio.</p>
              </section>
            </aside>
          </div>
          <footer className="home-footer"><span>{project.name.toUpperCase()} / MUSIC VIDEO STUDIO</span><span>Original media remains on this machine · exports require review</span></footer>
        </div>
      </section>
    </main>
  )
}

function GridIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></svg> }
function UploadIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0L8 7m4-4 4 4M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg> }
