import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ENGINE_URL, engineRequest, formatBytes, formatDuration, isAudioExport, PROFILE_OPTIONS, type Project } from '../lib/dumb-engine'
import '../styles/dumb.css'

export const Route = createFileRoute('/')({ component: Home })

type ProjectListResponse = { projects: Project[] }
type HealthResponse = { healthy: boolean; runtime: string }

function Home() {
  const navigate = useNavigate()
  const [projects, setProjects] = useState<Project[]>([])
  const [online, setOnline] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [profile, setProfile] = useState('biography')
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    let mounted = true
    Promise.all([
      engineRequest<HealthResponse>('/api/health'),
      engineRequest<ProjectListResponse>('/api/projects'),
    ]).then(([health, result]) => {
      if (!mounted) return
      setOnline(health.healthy)
      setProjects(result.projects)
      setError('')
    }).catch((reason: unknown) => {
      if (!mounted) return
      setOnline(false)
      setError(reason instanceof Error ? reason.message : 'The local engine could not be reached.')
    }).finally(() => { if (mounted) setLoading(false) })
    return () => { mounted = false }
  }, [])

  const stats = useMemo(() => {
    const sources = projects.flatMap((project) => project.sources)
    const candidates = sources.flatMap((source) => source.candidates)
    const exports = projects.flatMap((project) => project.exports)
    return {
      projects: projects.length,
      sources: sources.length,
      review: candidates.filter((candidate) => candidate.reviewStatus === 'PENDING' || candidate.reviewStatus === 'REVISION').length,
      exports: exports.filter((asset) => asset.status === 'EXPORTED').length,
      failed: sources.filter((source) => source.state === 'FAILED').length,
    }
  }, [projects])

  async function createProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim() || creating) return
    setCreating(true)
    setError('')
    try {
      const result = await engineRequest<{ project: Project }>('/api/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: name.trim(), profile }),
      })
      await navigate({ to: '/editor', search: { projectId: result.project.id } })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Project creation failed.')
    } finally { setCreating(false) }
  }

  return (
    <main className="dumb-shell">
      <aside className="dumb-rail" aria-label="Main navigation">
        <Link to="/" className="brand-mark" aria-label="dUMb home">d<span>U</span>Mb</Link>
        <div className="rail-divider" />
        <Link to="/" className="rail-link active" aria-label="Projects" title="Projects"><GridIcon /></Link>
        <a href="#recent-projects" className="rail-link" aria-label="Recent projects" title="Recent projects"><FilmIcon /></a>
        <a href="#export-overview" className="rail-link" aria-label="Exports" title="Exports"><ExportIcon /></a>
        <div className="rail-spacer" />
        <div className={`rail-status ${online ? 'is-online' : ''}`} title={online ? 'Local engine connected' : 'Local engine disconnected'} />
      </aside>

      <section className="workspace-shell">
        <header className="topbar">
          <div className="topbar-brand"><Link to="/studio" className="wordmark">dUMb STUDIO</Link><span className="brand-divider" /> <span className="topbar-product">INTELLIGENT CLIPPING ENGINE</span></div>
          <div className="topbar-meta"><span className={`connection-pill ${online ? 'online' : 'offline'}`}><i />{online ? 'LOCAL ENGINE CONNECTED' : 'ENGINE OFFLINE'}</span><span className="topbar-date">MEDIA WORKSPACE</span></div>
        </header>

        <div className="home-content">
          <div className="home-heading-row">
            <div>
              <p className="eyebrow">PRODUCTION / PROJECTS</p>
              <h1>Your editing floor.</h1>
              <p className="lede">Local-first video analysis, subject-aware framing, and reviewed exports.</p>
            </div>
            <div className="heading-index"><span className="index-dot" /> WORKSPACE 01</div>
          </div>

          {!online && (
            <div className="engine-alert" role="status">
              <div className="alert-glyph">!</div>
              <div className="alert-copy"><strong>Start the local processing engine</strong><span>{error || `Connect to ${ENGINE_URL} to open local projects.`}</span></div>
              <code>moon run engine:dev</code>
            </div>
          )}
          {online && error && <div className="notice-error" role="alert">{error}</div>}

          <section className="stats-grid" aria-label="Workspace totals">
            <Stat label="PROJECTS" value={stats.projects} detail="Saved locally" />
            <Stat label="SOURCES" value={stats.sources} detail="Media ingested" />
            <Stat label="TO REVIEW" value={stats.review} detail="Awaiting an editor" accent />
            <Stat label="VALIDATED EXPORTS" value={stats.exports} detail={stats.failed ? `${stats.failed} failed source${stats.failed > 1 ? 's' : ''}` : 'Output verified'} />
          </section>

          <div className="dashboard-columns">
            <section className="panel project-panel" id="recent-projects">
              <div className="panel-heading"><div><p className="eyebrow">YOUR WORK</p><h2>Projects</h2></div><Link to="/music-video" search={{ projectId: '' }} className="button-secondary button-compact" style={{ alignSelf: 'center' }}>MUSIC VIDEO STUDIO <span>↗</span></Link><span className="subtle-count">{stats.projects.toString().padStart(2, '0')} SAVED</span></div>
              {loading ? <div className="loading-line"><span className="spinner" /> Connecting to local workspace…</div> : projects.length === 0 ? (
                <div className="empty-state"><div className="empty-icon"><FilmIcon /></div><h3>No projects yet</h3><p>Create a project, then import a source video to begin a real local analysis.</p></div>
              ) : (
                <div className="project-list">
                  {projects.map((project) => {
                    const sourceCount = project.sources.length
                    const candidateCount = project.sources.reduce((sum, source) => sum + source.candidates.length, 0)
                    const completed = project.exports.length
                    const lastSource = project.sources.at(-1)
                    return (
                      <Link key={project.id} to="/editor" search={{ projectId: project.id }} className="project-row">
                        <div className="project-symbol"><FilmIcon /></div>
                        <div className="project-main"><strong>{project.name}</strong><span>{project.profile.replaceAll('_', ' ')} · updated {new Date(project.updatedAt).toLocaleDateString()}</span></div>
                        <div className="project-metrics"><span>{sourceCount} source{sourceCount === 1 ? '' : 's'}</span><span>{candidateCount} candidate{candidateCount === 1 ? '' : 's'}</span><span>{completed} export{completed === 1 ? '' : 's'}</span></div>
                        <div className="project-last">{lastSource ? formatDuration(lastSource.metadata.duration) : '—'}</div>
                        <span className="row-arrow" aria-hidden="true">↗</span>
                      </Link>
                    )
                  })}
                </div>
              )}
            </section>

            <section className="panel create-panel">
              <div className="panel-heading"><div><p className="eyebrow">START A CUT</p><h2>New project</h2></div><div className="panel-number">01</div></div>
              <form onSubmit={createProject} className="create-form">
                <label htmlFor="project-name">Project name</label>
                <input id="project-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Wildlife — winter field notes" maxLength={120} required disabled={!online || creating} />
                <label htmlFor="analysis-profile">Analysis profile</label>
                <select id="analysis-profile" value={profile} onChange={(event) => setProfile(event.target.value)} disabled={!online || creating}>
                  {PROFILE_OPTIONS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
                <p className="form-note">Profiles adjust how measurable visual and audio signals are weighted. They do not claim to identify events.</p>
                <button className="button-primary" type="submit" disabled={!online || creating || !name.trim()}>{creating ? 'CREATING…' : 'CREATE PROJECT'}<span aria-hidden="true">↗</span></button>
              </form>
            </section>
          </div>

          <section className="panel export-overview" id="export-overview">
            <div className="panel-heading"><div><p className="eyebrow">DELIVERY</p><h2>Recent exports</h2></div><span className="subtle-count">VALIDATED OUTPUTS ONLY</span></div>
            {projects.flatMap((project) => project.exports.map((asset) => ({ ...asset, projectName: project.name }))).length === 0 ? (
              <div className="exports-empty">Finished exports appear here only after file, stream, resolution, duration, and decode checks.</div>
            ) : (
              <div className="export-list">
                {projects.flatMap((project) => project.exports.map((asset) => ({ ...asset, projectName: project.name }))).slice(-4).reverse().map((asset) => (
                  <div key={asset.id} className="export-row"><span className="export-check">✓</span><div className="export-name"><strong>{asset.fileName}</strong><span>{asset.projectName} · {isAudioExport(asset) ? `PODCAST ${asset.profile.toUpperCase()}` : asset.aspect} · {formatDuration(asset.duration)} · {formatBytes(asset.sizeBytes)}</span></div><span className="validated-tag">VALIDATED</span></div>
                ))}
              </div>
            )}
          </section>

          <footer className="home-footer"><span>dUMb / MEDIA FORUM OS</span><span>Local processing · Human review · No auto-publishing</span></footer>
        </div>
      </section>
    </main>
  )
}

function Stat({ label, value, detail, accent = false }: { label: string; value: number; detail: string; accent?: boolean }) {
  return <div className={`stat-card ${accent ? 'stat-accent' : ''}`}><span className="stat-label">{label}</span><strong>{String(value).padStart(2, '0')}</strong><span className="stat-detail">{detail}</span></div>
}

function GridIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1"/><rect x="13.5" y="3.5" width="7" height="7" rx="1"/><rect x="3.5" y="13.5" width="7" height="7" rx="1"/><rect x="13.5" y="13.5" width="7" height="7" rx="1"/></svg> }
function FilmIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M7 4.5v15M17 4.5v15M3 9h4m-4 6h4m10-6h4m-4 6h4"/></svg> }
function ExportIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m0 0L8 7m4-4 4 4M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg> }
