import { createFileRoute, Link } from '@tanstack/react-router'
import '../styles/dumb.css'

export const Route = createFileRoute('/studio')({ component: Studio })

const rooms = [
  { number: '01', title: 'Podcast room', detail: 'Conversation, interviews and multi-mic sessions', state: 'DESIGN WORKSPACE', kind: 'podcast', href: '/', action: 'OPEN PROJECTS' },
  { number: '02', title: 'Music production', detail: 'Recording projects, audio engineering and mastering', state: 'SONiC ENGINE AVAILABLE', kind: 'audio', href: '/', action: 'OPEN AUDIO PROJECTS' },
  { number: '03', title: 'Visual production', detail: 'Camera-led sessions, artist content and studio shoots', state: 'WORKSPACE IN DEVELOPMENT', kind: 'visual', href: '/music-video', action: 'OPEN MUSIC VIDEO' },
  { number: '04', title: 'Editing & clipping', detail: 'Review footage, track performers and validate exports', state: 'PROCESSING WORKSPACE', kind: 'editing', href: '/', action: 'OPEN PROJECTS' },
]

function EyeMark() {
  return (
    <svg viewBox="0 0 64 40" role="img" aria-label="dUMb open left eyelid insignia" className="studio-eye-mark">
      <path d="M7 24 C18 7 43 4 57 22 C45 34 22 37 7 24Z" fill="white" />
      <path d="M10 21 C20 8 43 5 56 20" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
      <path d="M16 13 L11 5 M25 8 L23 1 M35 7 L36 0 M45 11 L50 4" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M20 23 C28 18 39 18 47 23 C39 29 28 29 20 23Z" fill="#111" />
    </svg>
  )
}

function Studio() {
  return (
    <main className="dumb-shell studio-shell">
      <aside className="dumb-rail" aria-label="Main navigation">
        <Link to="/studio" className="brand-mark" aria-label="dUMb studio"><EyeMark /></Link>
        <div className="rail-divider" />
        <Link to="/studio" className="rail-link active" aria-label="Studio overview" title="Studio overview">⌂</Link>
        <Link to="/" className="rail-link" aria-label="Projects" title="Projects">▤</Link>
        <Link to="/music-video" search={{ projectId: '' }} className="rail-link" aria-label="Music video" title="Music video">▣</Link>
        <div className="rail-spacer" />
        <span className="studio-rail-label">REM</span>
      </aside>
      <section className="workspace-shell">
        <header className="topbar">
          <div className="topbar-brand"><span className="wordmark">dUMb</span><span className="brand-divider" /><span className="topbar-product">STUDIO / PRODUCTION FLOOR</span></div>
          <div className="topbar-meta"><span className="topbar-date">PRIVATE CREATIVE WORKSPACE</span></div>
        </header>
        <div className="studio-content">
          <section className="studio-welcome">
            <div className="studio-welcome-copy">
              <p className="eyebrow">RADAR MUSIC / dUMb STUDIO</p>
              <h1>The production floor.</h1>
              <p className="lede">A practical home for recording, conversation, visual production and post-production.</p>
              <div className="studio-location"><span /> STUDIO DESIGN REFERENCE · ABUJA, NIGERIA</div>
            </div>
            <div className="studio-room-photo" role="img" aria-label="Studio production room with podcast seating, microphones, production desk and warm practical lighting">
              <div className="studio-photo-caption"><span>REFERENCE ENVIRONMENT</span><strong>Real rooms. Real production.</strong></div>
            </div>
          </section>

          <section className="studio-section-heading">
            <div><p className="eyebrow">WORK AREAS</p><h2>Choose a workspace</h2></div>
            <span className="studio-count">04 PRODUCTION AREAS</span>
          </section>

          <section className="studio-room-grid" aria-label="Production workspaces">
            {rooms.map((room) => (
              <article className={`studio-room-card studio-room-${room.kind}`} key={room.number}>
                <div className="studio-room-card-top"><span className="studio-room-number">{room.number} / ROOM</span><span className="studio-room-indicator" /></div>
                <div className="studio-room-icon" aria-hidden="true">{room.kind === 'podcast' ? '◉' : room.kind === 'audio' ? '♫' : room.kind === 'visual' ? '▣' : '▤'}</div>
                <h3>{room.title}</h3>
                <p>{room.detail}</p>
                <span className="studio-room-state">{room.state}</span>
                <Link to={room.href as '/' | '/music-video'} search={room.href === '/music-video' ? { projectId: '' } : undefined} className="studio-room-action">{room.action}<span>↗</span></Link>
              </article>
            ))}
          </section>

          <section className="studio-bottom-grid">
            <article className="studio-note-panel">
              <p className="eyebrow">DESIGN PRINCIPLE</p>
              <h2>Built around the work.</h2>
              <p>The studio interface follows the real production room: practical spaces, visible equipment, clear workflows and tools that do a defined job. No speculative control-room graphics.</p>
            </article>
            <article className="studio-note-panel studio-identity-panel">
              <EyeMark />
              <div><p className="eyebrow">dUMb SIGNATURE</p><h2>Open left eyelid.</h2><p>Solid-white eyelid silhouette with lashes. The mark stays simple, legible and consistent.</p></div>
            </article>
          </section>
          <footer className="studio-footer">dUMb STUDIO · RADAR MUSIC · REM <span>PROTOTYPE WORKSPACE</span></footer>
        </div>
      </section>
    </main>
  )
}
