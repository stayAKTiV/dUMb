import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle, ArrowDownToLine, Check, ChevronDown, Clapperboard, Film,
  Link2, LoaderCircle, MonitorPlay, Sparkles, Trash2, Upload, Video, X,
} from "lucide-react";
import "./ClippingStudio.css";

type AspectRatio = "portrait" | "landscape" | "square";
type JobStatus = "queued" | "processing" | "completed" | "failed" | "cancelled" | string;
type Clip = {
  name: string;
  duration: number;
  url: string;
  downloadUrl: string;
  width?: number;
  height?: number;
  faceAnalysisCoverage?: number;
  fallbackReason?: string;
};
type Job = {
  jobId: string;
  status: JobStatus;
  progress?: number;
  sourceName: string;
  sourceDuration: number;
  clipSeconds: number;
  aspectRatio: AspectRatio;
  error?: string;
  clips?: Clip[];
};

const API = "/api/clipping/jobs";
const ACCEPT = "video/*,.mp4,.mov,.m4v,.webm,.mkv";

function formatTime(seconds?: number) {
  if (!Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds ?? 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
function readableError(body: unknown, fallback: string) {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") return body.error;
  return fallback;
}

export default function ClippingStudio() {
  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState("");
  const [clipSeconds, setClipSeconds] = useState<30 | 60>(30);
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("portrait");
  const [job, setJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeController = useRef<AbortController | null>(null);
  const jobRef = useRef<Job | null>(null);
  jobRef.current = job;

  const chooseFile = (candidate?: File) => {
    if (!candidate) return;
    setFile(candidate);
    setSourceUrl("");
    setError("");
  };

  const submitJob = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || (!file && !sourceUrl.trim())) return;
    setError("");
    setJob(null);
    setBusy(true);
    const controller = new AbortController();
    activeController.current = controller;
    const body = new FormData();
    if (file) body.append("file", file);
    else body.append("source_url", sourceUrl.trim());
    body.append("clip_seconds", String(clipSeconds));
    body.append("aspect_ratio", aspectRatio);
    try {
      const response = await fetch(API, { method: "POST", body, signal: controller.signal });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(readableError(payload, `Could not start the job (${response.status}).`));
      if (!payload?.jobId) throw new Error("The server response did not include a job ID.");
      setJob(payload as Job);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Something went wrong while submitting your video.");
    } finally {
      if (activeController.current === controller) activeController.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  useEffect(() => {
    if (!job?.jobId || !["queued", "processing"].includes(job.status)) return;
    const controller = new AbortController();
    activeController.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch(`${API}/${encodeURIComponent(job.jobId)}`, { signal: controller.signal });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(readableError(payload, `Could not check job status (${response.status}).`));
        const next = payload as Job;
        setJob(next);
        if (["queued", "processing"].includes(next.status)) timer = setTimeout(poll, 1500);
        else if (next.status === "failed") setError(next.error || "Clip generation failed. Please try another source.");
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "Could not check job status.");
          setJob((current) => current ? { ...current, status: "failed" } : current);
        }
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      if (activeController.current === controller) activeController.current = null;
    };
  }, [job?.jobId, job?.status]);

  const deleteJob = useCallback(async () => {
    const current = jobRef.current;
    if (!current || removing) return;
    setRemoving(true);
    setError("");
    activeController.current?.abort();
    try {
      const response = await fetch(`${API}/${encodeURIComponent(current.jobId)}`, { method: "DELETE" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(readableError(payload, `Could not delete this job (${response.status}).`));
      }
      setJob(null);
      setFile(null);
      setSourceUrl("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete this job.");
    } finally {
      setRemoving(false);
    }
  }, [removing]);

  useEffect(() => () => activeController.current?.abort(), []);
  const working = busy || !!job && ["queued", "processing"].includes(job.status);
  const progress = Math.max(0, Math.min(100, job?.progress ?? (busy ? 8 : 0)));

  return (
    <main className="clip-studio">
      <header className="cs-header">
        <a className="cs-brand" href="/" aria-label="OpenCut home">
          <span className="cs-brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span>opencut</span>
        </a>
        <span className="cs-header-divider" aria-hidden="true" />
        <div className="cs-header-title"><span className="cs-header-icon"><Clapperboard size={17} /></span><span>Clip Studio</span></div>
        <span className="cs-header-pill"><span /> AI-assisted editing</span>
      </header>

      <div className="cs-content">
        <section className="cs-intro">
          <div className="cs-eyebrow"><Sparkles size={14} /> LONG VIDEO IN. SHORT CLIPS OUT.</div>
          <h1>Turn long videos into <span>short stories.</span></h1>
          <p>Create sequential 30- or 60-second cuts. Every clip exports in 4K-class dimensions.</p>
        </section>

        <form className="cs-workspace" onSubmit={submitJob}>
          <div className="cs-panel-heading"><div><span className="cs-step">01</span><div><h2>Choose your source</h2><p>Start with a video file or a public link.</p></div></div><Film size={19} aria-hidden="true" /></div>
          <div className="cs-source-grid">
            <button type="button" className={`cs-dropzone${dragging ? " is-dragging" : ""}${file ? " has-file" : ""}`} onClick={() => inputRef.current?.click()} onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={(e) => { e.preventDefault(); setDragging(false); chooseFile(e.dataTransfer.files?.[0]); }} aria-label="Choose or drop a video file">
              <input ref={inputRef} type="file" accept={ACCEPT} hidden onChange={(e) => chooseFile(e.currentTarget.files?.[0])} aria-label="Choose video file" />
              <span className="cs-drop-icon">{file ? <Video size={21} /> : <Upload size={21} />}</span>
              {file ? <><strong className="cs-filename">{file.name}</strong><span>{(file.size / 1024 / 1024).toFixed(1)} MB · Tap to replace</span></> : <><strong>Drop your video here</strong><span>or <u>browse files</u> · MP4, MOV, WebM</span></>}
            </button>
            <div className="cs-or" aria-hidden="true"><span>OR</span></div>
            <div className="cs-link-source"><label htmlFor="cs-source-url">Import from a link</label><div className="cs-url-wrap"><Link2 size={16} aria-hidden="true" /><input id="cs-source-url" type="url" placeholder="Paste a video or Drive link" value={sourceUrl} onChange={(e) => { setSourceUrl(e.target.value); if (e.target.value) setFile(null); setError(""); }} disabled={working || !!job} /><button type="button" aria-label="Clear link" className="cs-clear-url" onClick={() => setSourceUrl("")} disabled={!sourceUrl}><X size={15} /></button></div><p>Public direct video URLs and publicly shared Google Drive files only.</p></div>
          </div>

          <div className="cs-settings-grid">
            <fieldset className="cs-setting"><legend>Clip length</legend><div className="cs-choice-row">{([30, 60] as const).map((length) => <button key={length} type="button" className={`cs-choice${clipSeconds === length ? " selected" : ""}`} aria-pressed={clipSeconds === length} onClick={() => setClipSeconds(length)} disabled={working || !!job}>{length} seconds</button>)}</div></fieldset>
            <fieldset className="cs-setting"><legend>Output format</legend><div className="cs-ratios">{(["portrait", "landscape", "square"] as const).map((ratio) => <button key={ratio} type="button" className={`cs-ratio${aspectRatio === ratio ? " selected" : ""}`} aria-pressed={aspectRatio === ratio} onClick={() => setAspectRatio(ratio)} disabled={working || !!job}><span className={`cs-ratio-shape ${ratio}`} aria-hidden="true" />{ratio === "square" ? "Square 2160p" : `${ratio[0].toUpperCase() + ratio.slice(1)} 4K`}</button>)}</div></fieldset>
          </div>

          {!job && <button className="cs-generate" type="submit" disabled={working || (!file && !sourceUrl.trim())}>{working ? <><LoaderCircle size={18} className="cs-spin" /> Uploading video…</> : <>Generate clips <ChevronDown className="cs-arrow" size={17} /></>}</button>}
        </form>

        <aside className="cs-note"><span className="cs-note-icon"><MonitorPlay size={17} /></span><p><strong>Automatic framing, with a safe fallback.</strong> It uses face detections from sampled frames; it does not yet identify the active speaker or track full-body pose. If the detected group will not fit safely, the output stays wide.</p></aside>

        {error && <div className="cs-error" role="alert"><AlertCircle size={18} /><span>{error}</span>{job?.jobId && <button className="cs-retry" onClick={() => { setError(""); setJob({ ...job, status: "processing" }); }}>Retry status</button>}</div>}

        {job && <section className="cs-results" aria-live="polite" aria-busy={working}>
          <div className="cs-results-heading"><div><span className="cs-step">02</span><div><h2>{working ? "Finding your moments" : job.status === "completed" ? "Your clips are ready" : "Clip job"}</h2><p>{working ? `Working on ${job.sourceName || "your video"} · ${job.clipSeconds}s ${job.aspectRatio} clips` : `${job.sourceName || "Video"} · ${formatTime(job.sourceDuration)}`}</p></div></div><button className="cs-delete" type="button" onClick={deleteJob} disabled={removing} aria-label="Delete source and clips">{removing ? <LoaderCircle size={15} className="cs-spin" /> : <Trash2 size={15} />}<span>{removing ? "Deleting…" : "Delete source & clips"}</span></button></div>
          {working && <div className="cs-progress"><div className="cs-progress-label"><span><LoaderCircle size={14} className="cs-spin" /> {job.status === "queued" ? "In the queue" : "Processing your video"}</span><span>{job.progress == null ? "" : `${Math.round(progress)}%`}</span></div><div className="cs-progress-track" role="progressbar" aria-label="Clip generation progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.progress == null ? undefined : Math.round(progress)}><span style={{ width: job.progress == null ? "34%" : `${progress}%` }} /></div><p>This can take a little while. You can leave this tab open.</p></div>}
          {job.status === "completed" && (!job.clips || job.clips.length === 0) && <div className="cs-empty"><Check size={20} /><p>The job finished, but no clips were returned.</p></div>}
          {!!job.clips?.length && <div className="cs-clip-grid">{job.clips.map((clip, index) => <article className="cs-clip-card" key={`${clip.name}-${index}`}><div className="cs-video-wrap"><video controls preload="metadata" playsInline src={clip.url} aria-label={`Preview ${clip.name}`} /><span className="cs-clip-index">CLIP {String(index + 1).padStart(2, "0")}</span></div><div className="cs-clip-info"><div className="cs-clip-title-row"><h3>{clip.name || `Clip ${index + 1}`}</h3><span className="cs-duration">{formatTime(clip.duration)}</span></div><div className="cs-clip-meta"><span>{job.aspectRatio} · {clip.width && clip.height ? `${clip.width} × ${clip.height}` : "4K-class export"}</span>{clip.faceAnalysisCoverage !== undefined && <span className="cs-confidence" title="Share of sampled frames in which a face was detected">Face coverage {Math.round(clip.faceAnalysisCoverage * 100)}%</span>}</div>{clip.fallbackReason && <p className="cs-fallback"><AlertCircle size={13} /> {clip.fallbackReason}</p>}<a className="cs-download" href={clip.downloadUrl} download><ArrowDownToLine size={16} /> Download clip</a></div></article>)}</div>}
          {job.status === "failed" && <div className="cs-empty is-failed"><AlertCircle size={20} /><p>{job.error || "This job could not be completed."}</p></div>}
        </section>}
        <footer className="cs-footer"><span><span className="cs-footer-dot" /> Your footage stays yours.</span><span>Made for the moments that matter.</span></footer>
      </div>
    </main>
  );
}
