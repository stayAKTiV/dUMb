import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  RIGHTS_OPTIONS, engineFileUrl, engineRequest, formatBytes, formatDuration,
  isAudioExport, type AudioMasterExport, type Candidate, type ExportAsset, type ProcessingJob, type Project,
  type RightsStatus, type Source,
} from '../lib/dumb-engine'
import '../styles/dumb.css'

export const Route = createFileRoute('/editor')({
  validateSearch: (search: Record<string, unknown>) => ({ projectId: typeof search.projectId === 'string' ? search.projectId : '' }),
  component: Editor,
})

type ProjectResponse = { project: Project }
type JobResponse = { job: ProcessingJob }
type JobsResponse = { jobs: ProcessingJob[] }

function Editor() {
  const { projectId } = Route.useSearch()
  const [project, setProject] = useState<Project | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [job, setJob] = useState<ProcessingJob | null>(null)
  const [uploading, setUploading] = useState(false)
  const [selectedSourceId, setSelectedSourceId] = useState('')
  const [selectedCandidateId, setSelectedCandidateId] = useState('')
  const [aspect, setAspect] = useState('9:16')
  const [startDraft, setStartDraft] = useState('')
  const [endDraft, setEndDraft] = useState('')
  const [currentTime, setCurrentTime] = useState(0)
  const [selecting, setSelecting] = useState(false)
  const [selectionStart, setSelectionStart] = useState<{ x: number; y: number } | null>(null)
  const [selectionEnd, setSelectionEnd] = useState<{ x: number; y: number } | null>(null)
  const [region, setRegion] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const [selectedSubjectId, setSelectedSubjectId] = useState('')
  const [masterProfile, setMasterProfile] = useState('auto')
  const [rightsStatus, setRightsStatus] = useState<RightsStatus>('UNKNOWN')
  const [rightsSaving, setRightsSaving] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const uploadRef = useRef<HTMLInputElement>(null)

  const refreshProject = useCallback(async () => {
    if (!projectId) return
    const response = await engineRequest<ProjectResponse>(`/api/projects/${projectId}`)
    setProject(response.project)
    setRightsStatus(response.project.rights.status)
    setSelectedSourceId((current) => current || response.project.sources[0]?.id || '')
    setSelectedCandidateId((current) => {
      const source = response.project.sources.find((item) => item.id === selectedSourceId) ?? response.project.sources[0]
      return source?.candidates.some((candidate) => candidate.id === current) ? current : source?.candidates[0]?.id ?? ''
    })
  }, [projectId, selectedSourceId])

  useEffect(() => {
    let active = true
    if (!projectId) {
      setError('A project ID is required. Return to Projects and open a saved project.')
      setLoading(false)
      return
    }
    setJob(null)
    Promise.all([
      engineRequest<ProjectResponse>(`/api/projects/${projectId}`),
      engineRequest<JobsResponse>(`/api/projects/${projectId}/jobs`),
    ]).then(([response, jobsResponse]) => {
      if (!active) return
      setProject(response.project)
      setRightsStatus(response.project.rights.status)
      setSelectedSourceId(response.project.sources[0]?.id ?? '')
      setSelectedCandidateId(response.project.sources[0]?.candidates[0]?.id ?? '')
      const latestJob = jobsResponse.jobs.find((item) => !['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED'].includes(item.status)) ?? jobsResponse.jobs[0] ?? null
      setJob(latestJob)
      setError('')
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Could not load project.')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [projectId])

  useEffect(() => {
    if (!job || ['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED'].includes(job.status)) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const response = await engineRequest<JobResponse>(`/api/jobs/${job!.id}`)
        if (!active) return
        setJob(response.job)
        if (['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED'].includes(response.job.status)) {
          if (response.job.status !== 'FAILED' && response.job.status !== 'CANCELLED') await refreshProject()
          return
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not read processing status.')
      }
      if (active) timer = setTimeout(poll, 650)
    }
    timer = setTimeout(poll, 350)
    return () => { active = false; clearTimeout(timer) }
  }, [job?.id, job?.status, refreshProject])

  const source = useMemo(() => project?.sources.find((item) => item.id === selectedSourceId) ?? null, [project, selectedSourceId])
  const candidate = useMemo(() => source?.candidates.find((item) => item.id === selectedCandidateId) ?? null, [source, selectedCandidateId])
  const vision = source?.vision ?? null
  const visionTrack = useMemo(() => (candidate?.track?.method === 'vision_pose_tracking' ? candidate.track : null), [candidate])
  const nearestVisionPoint = useMemo(() => {
    if (!visionTrack?.keyframes.length) return null
    let nearest = visionTrack.keyframes[0]
    for (const frame of visionTrack.keyframes) { if (frame.time <= currentTime) nearest = frame; else break }
    return nearest
  }, [visionTrack, currentTime])
  const trackPathPoints = useMemo(() => {
    if (!visionTrack || !source) return ''
    const { width, height } = source.metadata
    const step = Math.max(1, Math.ceil(visionTrack.keyframes.length / 60))
    return visionTrack.keyframes
      .filter((_, index) => index % step === 0)
      .map((point) => (((point.x + point.width / 2) / width) * 100).toFixed(2) + ',' + (((point.y + point.height / 2) / height) * 100).toFixed(2))
      .join(' ')
  }, [visionTrack, source])
  const allCandidates = useMemo(() => project?.sources.flatMap((item) => item.candidates.map((clip) => ({ ...clip, sourceName: item.originalFilename }))) ?? [], [project])
  const audioExports = useMemo(() => (project?.exports.filter(isAudioExport) ?? []).slice().reverse(), [project])
  const sourceAudioExports = useMemo(() => audioExports.filter((asset) => asset.sourceId === selectedSourceId), [audioExports, selectedSourceId])
  const latestAudioExport: AudioMasterExport | null = sourceAudioExports[0] ?? null
  const audioMastering = job?.kind === 'AUDIO_MASTER' ? job : null
  const audioBusy = Boolean(audioMastering && !['EXPORTED', 'FAILED', 'CANCELLED'].includes(audioMastering.status))

  useEffect(() => {
    setStartDraft(candidate ? candidate.start.toFixed(2) : '')
    setEndDraft(candidate ? candidate.end.toFixed(2) : '')
    setAspect(candidate?.cropPlan?.aspect ?? candidate?.aspect ?? '9:16')
    setRegion(null)
    setSelecting(false)
  }, [candidate?.id])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !candidate) return
    if (Math.abs(video.currentTime - candidate.start) > 0.15) video.currentTime = candidate.start
    setCurrentTime(candidate.start)
  }, [candidate?.id, candidate?.start, source?.id])

  async function importFile(file?: File) {
    if (!file || !project) return
    setUploading(true)
    setError('')
    setJob(null)
    try {
      const response = await engineRequest<{ source: Source }>(`/api/projects/${project.id}/sources`, {
        method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) }, body: file,
      })
      await refreshProject()
      setSelectedSourceId(response.source.id)
      setSelectedCandidateId('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Import failed.')
    } finally {
      setUploading(false)
      if (uploadRef.current) uploadRef.current.value = ''
    }
  }

  async function startAnalysis() {
    if (!source) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/sources/${source.id}/analyze`, { method: 'POST' })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Analysis could not start.') }
  }

  async function saveRights() {
    if (!project) return
    setRightsSaving(true)
    try {
      await engineRequest<ProjectResponse>(`/api/projects/${project.id}/rights`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: rightsStatus }),
      })
      await refreshProject()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Rights status could not be saved.') }
    finally { setRightsSaving(false) }
  }

  async function updateCandidate(values: Partial<Pick<Candidate, 'start' | 'end' | 'reviewStatus' | 'notes' | 'aspect'>>) {
    if (!candidate) return
    setError('')
    try {
      await engineRequest<{ candidate: Candidate }>(`/api/candidates/${candidate.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(values),
      })
      await refreshProject()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Clip update failed.') }
  }

  function videoPoint(event: PointerEvent<HTMLDivElement>) {
    const rect = frameRef.current?.getBoundingClientRect()
    if (!rect) return null
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) }
  }

  function beginSelection(event: PointerEvent<HTMLDivElement>) {
    if (!selecting) return
    event.preventDefault()
    const point = videoPoint(event)
    if (!point) return
    event.currentTarget.setPointerCapture(event.pointerId)
    setSelectionStart(point)
    setSelectionEnd(point)
    setRegion(null)
    videoRef.current?.pause()
  }

  function moveSelection(event: PointerEvent<HTMLDivElement>) {
    if (!selecting || !selectionStart) return
    const point = videoPoint(event)
    if (point) setSelectionEnd(point)
  }

  function finishSelection(event: PointerEvent<HTMLDivElement>) {
    if (!selecting || !selectionStart) return
    const point = videoPoint(event)
    if (!point) return
    setSelectionEnd(point)
    const x = Math.min(selectionStart.x, point.x)
    const y = Math.min(selectionStart.y, point.y)
    const width = Math.abs(point.x - selectionStart.x)
    const height = Math.abs(point.y - selectionStart.y)
    if (width < 0.025 || height < 0.025) {
      setError('Drag a box around a visible subject, leaving some background around its edges.')
      return
    }
    setRegion({ x, y, width, height })
    setSelecting(false)
  }

  async function beginTracking() {
    if (!candidate || !region) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/candidates/${candidate.id}/track`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region, seedTime: candidate.start, aspect }),
      })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Subject tracking could not start.') }
  }

  async function startPeopleDetection() {
    if (!source) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>('/api/sources/' + source.id + '/detect', { method: 'POST' })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'People detection could not start.') }
  }

  async function beginVisionTracking() {
    if (!candidate || !selectedSubjectId) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>('/api/candidates/' + candidate.id + '/track', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subjectId: selectedSubjectId, aspect }),
      })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Automatic performer tracking could not start.') }
  }

  async function startRender() {
    if (!candidate) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/candidates/${candidate.id}/render`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aspect }),
      })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Render could not start.') }
  }

  async function startAudioMastering() {
    if (!source) return
    setError('')
    try {
      const response = await engineRequest<JobResponse>(`/api/sources/${source.id}/master-audio`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(masterProfile === 'auto' ? {} : { profile: masterProfile }),
      })
      setJob(response.job)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Audio mastering could not start.') }
  }

  const currentCrop = useMemo(() => {
    if (!candidate?.cropPlan?.keyframes.length) return null
    let nearest = candidate.cropPlan.keyframes[0]
    for (const frame of candidate.cropPlan.keyframes) { if (frame.time <= currentTime) nearest = frame; else break }
    return nearest
  }, [candidate, currentTime])
  const selectionRect = selectionStart && selectionEnd ? {
    left: `${Math.min(selectionStart.x, selectionEnd.x) * 100}%`,
    top: `${Math.min(selectionStart.y, selectionEnd.y) * 100}%`,
    width: `${Math.abs(selectionEnd.x - selectionStart.x) * 100}%`,
    height: `${Math.abs(selectionEnd.y - selectionStart.y) * 100}%`,
  } : region ? { left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.width * 100}%`, height: `${region.height * 100}%` } : null
  const busy = Boolean(job && !['READY_FOR_REVIEW', 'EXPORTED', 'FAILED', 'CANCELLED'].includes(job.status))

  if (loading) return <main className="dumb-shell editor-loading"><span className="spinner" /> Loading local project…</main>
  if (!project) return <main className="dumb-shell"><div className="workspace-shell"><div className="not-found"><p className="eyebrow">PROJECT UNAVAILABLE</p><h1>Workspace not found</h1><p>{error || 'This project could not be loaded from the local engine.'}</p><Link to="/" className="button-primary">BACK TO PROJECTS <span>↗</span></Link></div></div></main>

  return (
    <main className="dumb-shell editor-shell">
      <aside className="dumb-rail" aria-label="Main navigation"><Link to="/" className="brand-mark" aria-label="dUMb home">d<span>U</span>Mb</Link><div className="rail-divider" /><Link to="/" className="rail-link" title="Projects" aria-label="Projects"><GridIcon /></Link><div className="rail-spacer" /><div className="rail-status is-online" title="Local project" /></aside>
      <section className="workspace-shell">
        <header className="topbar"><div className="topbar-brand"><Link to="/" className="wordmark">dUMb</Link><span className="brand-divider" /><span className="topbar-product">CLIP STUDIO</span></div><div className="topbar-meta"><span className="connection-pill online"><i /> LOCAL ENGINE</span><span className="project-breadcrumb">{project.name}</span></div></header>
        <div className="editor-content">
          <div className="editor-heading"><div><p className="eyebrow">PROJECT / {project.profile.replaceAll('_', ' ').toUpperCase()}</p><h1>{project.name}</h1><p className="lede">Source → measured moments → selected subject → reviewed framing → validated export.</p></div><Link to="/" className="back-link">← ALL PROJECTS</Link></div>
          {error && <div className="notice-error" role="alert"><span>{error}</span><button onClick={() => setError('')} aria-label="Dismiss message">×</button></div>}

          <div className="editor-toolbar">
            <div className="source-switcher"><label htmlFor="source-select">SOURCE</label><select id="source-select" value={selectedSourceId} onChange={(event) => { setSelectedSourceId(event.target.value); setSelectedCandidateId(''); setSelectedSubjectId('') }} disabled={!project.sources.length}>{project.sources.length ? project.sources.map((item) => <option key={item.id} value={item.id}>{item.originalFilename}</option>) : <option value="">No video imported</option>}</select></div>
            <input ref={uploadRef} type="file" accept="video/*" hidden onChange={(event) => void importFile(event.currentTarget.files?.[0])} />
            <button className="button-secondary" onClick={() => uploadRef.current?.click()} disabled={uploading}><UploadIcon />{uploading ? 'IMPORTING…' : source ? 'IMPORT ANOTHER SOURCE' : 'IMPORT SOURCE VIDEO'}</button>
            <button className="button-primary button-compact" onClick={() => void startAnalysis()} disabled={!source || busy || uploading}>{busy && job?.kind === 'ANALYSIS' ? 'ANALYZING…' : 'ANALYZE SOURCE'}<span>↗</span></button>
          </div>

          {job && <div className={`job-strip ${job.status === 'FAILED' ? 'job-failed' : ''}`} role="status"><div className="job-label"><span className={busy ? 'pulse-dot' : 'complete-dot'} />{job.kind} / {job.status.replaceAll('_', ' ')}</div><div className="job-track"><span style={{ width: `${job.progress}%` }} /></div><div className="job-message">{job.error || job.message}</div><strong>{job.progress}%</strong>{busy && <button className="text-button" onClick={() => void engineRequest(`/api/jobs/${job.id}/cancel`, { method: 'POST' }).then(() => setJob({ ...job, status: 'CANCELLED', message: 'Cancelled by the operator' })).catch((reason) => setError(reason instanceof Error ? reason.message : 'Cancel failed.'))}>CANCEL</button>}</div>}

          <div className="studio-grid">
            <section className="studio-main">
              <div className="panel source-panel">
                <div className="panel-heading"><div><p className="eyebrow">01 / SOURCE MEDIA</p><h2>Source preview</h2></div>{source && <span className={`state-tag ${source.state === 'FAILED' ? 'state-error' : ''}`}>{source.state.replaceAll('_', ' ')}</span>}</div>
                {!source ? <div className="drop-zone"><div className="drop-glyph"><UploadIcon /></div><h3>Bring in source footage</h3><p>The selected file is streamed to local storage, then inspected by FFprobe. The source remains unchanged.</p><button className="button-primary" onClick={() => uploadRef.current?.click()} disabled={uploading}>CHOOSE VIDEO <span>↗</span></button><span className="drop-meta">LOCAL FILES · MAX {formatBytes(20 * 1024 ** 3)} DEFAULT LIMIT · VIDEO STREAM REQUIRED</span></div> : (
                  <>
                    <div className={`source-viewer ${selecting ? 'selecting-target' : ''}`} style={source.metadata.width && source.metadata.height ? { aspectRatio: `${source.metadata.width}/${source.metadata.height}`, maxWidth: `min(100%, calc(470px * ${source.metadata.width / source.metadata.height}))` } : undefined} ref={frameRef} onPointerDown={beginSelection} onPointerMove={moveSelection} onPointerUp={finishSelection} onPointerCancel={finishSelection}>
                      <video ref={videoRef} src={engineFileUrl(source.mediaUrl)} controls={!selecting} playsInline onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)} onLoadedMetadata={(event) => { if (candidate) event.currentTarget.currentTime = candidate.start }} aria-label="Source video preview" />
                      {currentCrop && source.metadata && <div className="crop-outline" aria-label="Proposed crop boundary" style={{ left: `${currentCrop.x / source.metadata.width * 100}%`, top: `${currentCrop.y / source.metadata.height * 100}%`, width: `${currentCrop.width / source.metadata.width * 100}%`, height: `${currentCrop.height / source.metadata.height * 100}%` }}><span>OUTPUT CROP</span></div>}
                      {selectionRect && <div className={`selection-rect ${selecting ? 'drawing' : 'saved'}`} style={selectionRect} />}
                      {trackPathPoints && <svg className="track-path" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points={trackPathPoints} /></svg>}
                      {visionTrack && nearestVisionPoint && source.metadata && <div className="vision-track-box" aria-label="Tracked performer position" style={{ left: (nearestVisionPoint.x / source.metadata.width * 100) + '%', top: (nearestVisionPoint.y / source.metadata.height * 100) + '%', width: (nearestVisionPoint.width / source.metadata.width * 100) + '%', height: (nearestVisionPoint.height / source.metadata.height * 100) + '%' }}><span>{(nearestVisionPoint.visibility ?? 'TRACKED').replaceAll('_', ' ')} {Math.round((nearestVisionPoint.confidence ?? 0) * 100)}%</span></div>}
                      {nearestVisionPoint?.landmarks?.map((landmark) => <span key={landmark.name} className="pose-dot" style={{ left: (landmark.x * 100) + '%', top: (landmark.y * 100) + '%' }} />)}
                      {selecting && <div className="selection-instruction">PAUSE AT CLIP START · DRAG A BOX AROUND ONE VISIBLE SUBJECT</div>}
                    </div>
                    <div className="source-metadata"><div><span>RUNTIME</span><strong>{formatDuration(source.metadata.duration)}</strong></div><div><span>FRAME SIZE</span><strong>{source.metadata.width} × {source.metadata.height}</strong></div><div><span>FRAME RATE</span><strong>{source.metadata.frameRate ? `${source.metadata.frameRate.toFixed(2)} fps${source.metadata.variableFrameRate ? ' · VFR' : ''}` : 'Unknown'}</strong></div><div><span>VIDEO</span><strong>{source.metadata.videoCodec}</strong></div><div><span>AUDIO</span><strong>{source.metadata.hasAudio ? `${source.metadata.audioCodec || 'Present'}${source.metadata.channels ? ` · ${source.metadata.channels} ch` : ''}` : 'No stream'}</strong></div><div><span>FILE SIZE</span><strong>{formatBytes(source.sizeBytes)}</strong></div></div>
                  </>
                )}
              </div>

              <div className="panel candidate-panel">
                <div className="panel-heading"><div><p className="eyebrow">02 / DISCOVERY & REVIEW</p><h2>Candidate moments</h2></div><span className="subtle-count">{allCandidates.length.toString().padStart(2, '0')} FROM ANALYSIS</span></div>
                {allCandidates.length === 0 ? <div className="candidates-empty">{source?.analysis ? 'No candidate window was generated. Try another source or adjust its profile.' : 'Run analysis to measure real frame motion, sustained scene changes and audio energy. Candidate scores are explainable signals, not semantic predictions.'}</div> : (
                  <div className="candidate-content">
                    <div className="candidate-list" role="list" aria-label="Candidate moments">
                      {allCandidates.map((item, index) => <button key={item.id} className={`candidate-choice ${candidate?.id === item.id ? 'selected' : ''}`} onClick={() => { setSelectedSourceId(item.sourceId); setSelectedCandidateId(item.id) }}><span className="candidate-number">{String(index + 1).padStart(2, '0')}</span><span className="candidate-choice-main"><strong>{formatDuration(item.start)} — {formatDuration(item.end)}</strong><small>{item.sourceName}</small></span><span className="candidate-score">{Math.round(item.score * 100)}<small> SIGNAL</small></span></button>)}
                    </div>
                    {!candidate ? <div className="candidate-detail-empty">Select a candidate to inspect its signals, boundaries and tracking.</div> : (
                      <div className="candidate-detail">
                        <div className="candidate-detail-head"><div><span className="candidate-id">MOMENT / {candidate.id.slice(0, 8).toUpperCase()}</span><h3>{formatDuration(candidate.start)} <span>to</span> {formatDuration(candidate.end)}</h3></div><span className={`review-tag ${candidate.reviewStatus.toLowerCase()}`}>{candidate.reviewStatus.replaceAll('_', ' ')}</span></div>
                        <div className="score-line"><div className="score-ring"><strong>{Math.round(candidate.score * 100)}</strong><span>SIGNAL</span></div><div className="signal-breakdown">{Object.entries(candidate.scoreBreakdown).map(([key, value]) => <div key={key} className="signal-item"><span>{key.replace(/([A-Z])/g, ' $1').toUpperCase()}</span><div className="mini-bar"><i style={{ width: `${Math.max(2, value * 100)}%` }} /></div><b>{Math.round(value * 100)}</b></div>)}</div></div>
                        <div className="signal-explanations"><span className="eyebrow">MEASURED SIGNALS</span>{candidate.signals.length ? <ul>{candidate.signals.map((signal) => <li key={signal}>{signal}</li>)}</ul> : <p>No unusually strong signal was measured in this window; the baseline continuity score is still shown.</p>}</div>
                        <div className="boundary-controls"><label>IN <input aria-label="Clip in point seconds" type="number" min="0" max={source?.metadata.duration} step="0.1" value={startDraft} onChange={(event) => setStartDraft(event.target.value)} /></label><span>→</span><label>OUT <input aria-label="Clip out point seconds" type="number" min="0" max={source?.metadata.duration} step="0.1" value={endDraft} onChange={(event) => setEndDraft(event.target.value)} /></label><button className="button-mini" onClick={() => void updateCandidate({ start: Number(startDraft), end: Number(endDraft) })}>SAVE BOUNDARIES</button></div>
                        <div className="aspect-row"><span>OUTPUT RATIO</span><div className="aspect-buttons">{['9:16', '1:1', '16:9'].map((value) => <button key={value} className={aspect === value ? 'chosen' : ''} onClick={() => { setAspect(value); if (candidate.aspect !== value) setRegion(null) }}>{value}</button>)}</div></div>

                        <div className="vision-box">
                          <div className="tracking-box-head"><div><span className="eyebrow">AUTOMATIC VISION</span><strong>{vision ? (vision.subjects.length ? vision.subjects.length + ' person(s) detected' : 'No people detected yet') : 'No people detection yet'}</strong></div><span className="tracking-method">DETECT · SELECT · FOLLOW</span></div>
                          <p>Automatic people detection finds visible performers and estimates body pose on this machine. Select one person and the camera follows their whole body through the clip. The manual target below stays available as a fallback.</p>
                          <div className="tracking-actions">
                            <button className="button-secondary" onClick={() => void startPeopleDetection()} disabled={!source || busy || uploading}>{job?.kind === 'DETECTION' && busy ? 'DETECTING PEOPLE…' : vision ? 'RE-DETECT PEOPLE' : 'DETECT PEOPLE'}</button>
                            <button className="button-primary button-compact" onClick={() => void beginVisionTracking()} disabled={!vision || !selectedSubjectId || busy}>{job?.kind === 'TRACKING' && busy ? 'FOLLOWING…' : 'TRACK SELECTED PERFORMER'}<span>↗</span></button>
                          </div>
                          {vision?.warnings?.map((warning) => <div key={warning} className="crop-warning">! {warning}</div>)}
                          {vision && vision.subjects.length > 0 && (
                            <div className="vision-subjects" role="list" aria-label="Detected people">
                              {vision.subjects.map((subjectItem) => (
                                <button key={subjectItem.id} className={'vision-subject-choice' + (selectedSubjectId === subjectItem.id ? ' selected' : '')} onClick={() => setSelectedSubjectId(subjectItem.id)}>
                                  <span className="vision-subject-name">{subjectItem.label}</span>
                                  <span className="vision-subject-meta">{Math.round(subjectItem.meanConfidence * 100)}% detection · {subjectItem.frames} samples · {formatDuration(subjectItem.firstSeen)}–{formatDuration(subjectItem.lastSeen)}</span>
                                </button>
                              ))}
                            </div>
                          )}
                          {vision && vision.subjects.length === 0 && <div className="crop-warning">! No people were detected in this source. Use the manual target box below instead.</div>}
                          {visionTrack && nearestVisionPoint && (
                            <div className="vision-track-status">
                              <span>{Math.round((nearestVisionPoint.confidence ?? 0) * 100)}% tracking now</span>
                              <span>{(nearestVisionPoint.visibility ?? '').replaceAll('_', ' ')}</span>
                              <span>{nearestVisionPoint.landmarks ? nearestVisionPoint.landmarks.length + ' landmarks' : 'no pose this frame'}</span>
                            </div>
                          )}
                        </div>

                        <div className="tracking-box"><div className="tracking-box-head"><div><span className="eyebrow">03 / SUBJECT & FRAMING</span><strong>{candidate.track ? `${Math.round(candidate.track.meanConfidence * 100)}% mean match confidence` : 'No subject track yet'}</strong></div><span className="tracking-method">{candidate.track?.method === 'vision_pose_tracking' ? 'AUTO VISION · FULL-BODY FOLLOW' : 'MANUAL TARGET'}</span></div><p>At the clip in-point, drag around one visible subject. This local tracker follows a grayscale image template; it does not infer body pose or identity.</p><div className="tracking-actions"><button className="button-secondary" onClick={() => { setRegion(null); setSelectionStart(null); setSelectionEnd(null); setSelecting(true); if (videoRef.current) { videoRef.current.pause(); videoRef.current.currentTime = candidate.start } frameRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }} disabled={!source || selecting || busy}> {selecting ? 'DRAW A TARGET BOX ABOVE' : region ? 'RESELECT SUBJECT' : 'MARK SUBJECT AT CLIP START'}</button><button className="button-primary button-compact" onClick={() => void beginTracking()} disabled={!region || busy}>{job?.kind === 'TRACKING' && busy ? 'TRACKING…' : 'TRACK & FRAME'}<span>↗</span></button></div>{candidate.cropWarnings?.map((warning) => <div key={warning} className="crop-warning">! {warning}</div>)}{candidate.cropPlan && <div className="crop-summary">Crop path: {candidate.cropPlan.keyframes.length} keyframes · {candidate.cropPlan.cropWidth} × {candidate.cropPlan.cropHeight} source pixels · {candidate.cropPlan.aspect}</div>}</div>

                        <div className="review-actions"><div className="review-note"><span>RIGHTS / {candidate.rightsStatus.replaceAll('_', ' ')}</span><small>Technical export does not establish publication permission.</small></div><button className="button-secondary reject-button" onClick={() => void updateCandidate({ reviewStatus: 'REJECTED' })} disabled={busy}>REJECT</button><button className="button-primary button-compact" onClick={() => void updateCandidate({ reviewStatus: 'APPROVED' })} disabled={busy}>APPROVE CLIP <span>✓</span></button></div>
                        {candidate.reviewStatus === 'APPROVED' && <div className="render-actions"><span>APPROVED / READY TO RENDER</span><button className="button-primary" onClick={() => void startRender()} disabled={busy || !candidate.cropPlan || candidate.cropPlan.aspect !== aspect}>RENDER {aspect} <span>↗</span></button></div>}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            <section className="panel audio-panel" id="podcast-mastering">
              <div className="panel-heading"><div><p className="eyebrow">04 / PODCAST MASTERING</p><h2>Master podcast audio</h2></div><span className="subtle-count">{audioExports.length.toString().padStart(2, '0')} MASTERED</span></div>
              <div className="audio-mastering">
                <p className="audio-note">Two-pass EBU R128 loudness analysis, voice EQ and dynamics, loudness normalization and true-peak limiting run locally. The original recording is never modified.</p>
                <div className="audio-controls">
                  <div className="audio-profile">
                    <label htmlFor="master-profile">OUTPUT PROFILE</label>
                    <select id="master-profile" value={masterProfile} onChange={(event) => setMasterProfile(event.target.value)} disabled={!source || audioBusy}>
                      <option value="auto">Auto — {source?.metadata.channels === 1 ? 'mono (−19 LUFS)' : 'stereo (−16 LUFS)'}</option>
                      <option value="stereo">Stereo — −16 LUFS</option>
                      <option value="mono">Mono — −19 LUFS</option>
                    </select>
                  </div>
                  <button className="button-primary button-compact" onClick={() => void startAudioMastering()} disabled={!source || audioBusy || uploading}>{audioBusy ? 'MASTERING…' : 'MASTER PODCAST AUDIO'}<span aria-hidden="true">↗</span></button>
                </div>
                {audioMastering && (
                  <div className={`audio-status ${['FAILED', 'CANCELLED'].includes(audioMastering.status) ? 'audio-status-error' : ''}`} role="status">
                    <div className="audio-status-head"><span className={audioBusy ? 'pulse-dot' : 'complete-dot'} />{audioMastering.status.replaceAll('_', ' ')} · {audioMastering.progress}%</div>
                    <div className="job-track"><span style={{ width: `${audioMastering.progress}%` }} /></div>
                    <div className="audio-status-message">{audioMastering.error || audioMastering.message}</div>
                    {audioBusy && <button className="text-button" onClick={() => void engineRequest(`/api/jobs/${audioMastering.id}/cancel`, { method: 'POST' }).catch((reason) => setError(reason instanceof Error ? reason.message : 'Cancel failed.'))}>CANCEL</button>}
                  </div>
                )}
                {latestAudioExport && (
                  <div className="audio-latest">
                    <div className="audio-latest-head"><strong>MASTERED ✓</strong><span>{new Date(latestAudioExport.validatedAt).toLocaleString()}</span></div>
                    <div className="audio-metrics">
                      <div><span>INTEGRATED</span><strong>{latestAudioExport.loudness.master.integratedLufs.toFixed(1)} LUFS</strong></div>
                      <div><span>TRUE PEAK</span><strong>{latestAudioExport.loudness.master.truePeakDbtp.toFixed(1)} dBTP</strong></div>
                      <div><span>LOUDNESS RANGE</span><strong>{latestAudioExport.loudness.master.lra.toFixed(1)} LU</strong></div>
                      <div><span>FORMAT</span><strong>{latestAudioExport.sampleRate / 1000} kHz · {latestAudioExport.bitDepth}-bit</strong></div>
                      <div><span>DURATION</span><strong>{formatDuration(latestAudioExport.duration)}</strong></div>
                      <div><span>TARGET</span><strong>{latestAudioExport.targetLufs} LUFS · {latestAudioExport.truePeakCeiling} dBTP</strong></div>
                    </div>
                    <div className="audio-downloads">
                      <a className="button-secondary audio-download" href={engineFileUrl(latestAudioExport.masterUrl)} download={latestAudioExport.fileName}>WAV MASTER ↓</a>
                      <a className="button-secondary audio-download" href={engineFileUrl(latestAudioExport.distributionUrl)} download={latestAudioExport.distributionFileName}>MP3 DISTRIBUTION ↓</a>
                    </div>
                  </div>
                )}
                <div className="audio-history">
                  <span className="eyebrow">EXPORT HISTORY</span>
                  {audioExports.length === 0 ? <p className="audio-empty">No mastered audio for this project yet. Mastering requires a source with an audio stream.</p> : (
                    <div className="audio-history-list">
                      {audioExports.map((asset) => (
                        <div className="audio-history-row" key={asset.id}>
                          <div className="audio-history-main">
                            <strong>{asset.fileName}</strong>
                            <span>{asset.profile.toUpperCase()} · {asset.loudness.master.integratedLufs.toFixed(1)} LUFS · {asset.sampleRate / 1000} kHz · {formatBytes(asset.sizeBytes)} WAV · {formatBytes(asset.distributionSizeBytes)} MP3</span>
                          </div>
                          <div className="audio-history-links">
                            <a href={engineFileUrl(asset.masterUrl)} download={asset.fileName}>WAV</a>
                            <a href={engineFileUrl(asset.distributionUrl)} download={asset.distributionFileName}>MP3</a>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>

            <aside className="studio-side">
              <section className="panel rights-panel"><div className="panel-heading"><div><p className="eyebrow">PROVENANCE</p><h2>Source rights</h2></div><span className="rights-lock">◎</span></div><p>Rights are operator-supplied. Public availability, cropping, or clip length does not establish permission.</p><label htmlFor="rights-status">REVIEW STATUS</label><select id="rights-status" value={rightsStatus} onChange={(event) => setRightsStatus(event.target.value as RightsStatus)}>{RIGHTS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><button className="button-secondary rights-save" onClick={() => void saveRights()} disabled={rightsSaving}>{rightsSaving ? 'SAVING…' : 'SAVE RIGHTS STATUS'}</button>{['UNKNOWN', 'RESTRICTED', 'FAIR_USE_REVIEW', 'FAIR_DEALING_REVIEW'].includes(rightsStatus) && <div className="rights-warning">{rightsStatus === 'RESTRICTED' ? 'Restricted source. Do not publish.' : 'Human rights/legal review required before publication.'}</div>}</section>
              <section className="panel analysis-panel"><div className="panel-heading"><div><p className="eyebrow">ANALYSIS RECEIPT</p><h2>What was measured</h2></div></div>{source?.analysis ? <><div className="analysis-metrics"><div><strong>{source.analysis.sampledFrames}</strong><span>grayscale frame samples</span></div><div><strong>{source.analysis.scenes.length}</strong><span>sustained scene changes</span></div><div><strong>{source.analysis.audioSamples}</strong><span>one-second audio windows</span></div></div><ul className="limitation-list">{source.analysis.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></> : <p className="analysis-empty">No analysis has been run for this source. Results are saved on this device.</p>}</section>
              <section className="panel exports-panel"><div className="panel-heading"><div><p className="eyebrow">VERIFIED DELIVERABLES</p><h2>Video exports</h2></div><span className="subtle-count">{project.exports.filter((asset) => !isAudioExport(asset)).length.toString().padStart(2, '0')}</span></div>{project.exports.every((asset) => isAudioExport(asset)) ? <p className="analysis-empty">No video export is complete yet. A file appears here only after FFmpeg output validation.</p> : <div className="export-list">{project.exports.filter((asset): asset is ExportAsset => !isAudioExport(asset)).slice().reverse().map((asset) => <div className="export-row" key={asset.id}><span className="export-check">✓</span><div className="export-name"><strong>{asset.fileName}</strong><span>{asset.aspect} · {asset.width}×{asset.height} · {formatDuration(asset.duration)}</span></div><a className="download-link" href={engineFileUrl(asset.fileUrl)} download>DOWNLOAD</a></div>)}</div>}</section>
            </aside>
          </div>
          <footer className="home-footer"><span>{project.name.toUpperCase()} / CLIP STUDIO</span><span>Original media remains on this machine · exports require review</span></footer>
        </div>
      </section>
    </main>
  )
}

function GridIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1"/><rect x="13.5" y="3.5" width="7" height="7" rx="1"/><rect x="3.5" y="13.5" width="7" height="7" rx="1"/><rect x="13.5" y="13.5" width="7" height="7" rx="1"/></svg> }
function UploadIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0L8 7m4-4 4 4M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg> }
