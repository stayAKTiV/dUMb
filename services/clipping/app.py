from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import math
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urljoin, urlparse

import requests
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

ROOT = Path(os.environ.get("OPENCUT_CLIPPING_TMP", tempfile.gettempdir())) / "opencut-clipping"
MODEL_CACHE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "opencut" / "models"
MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task"
MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"
MAX_UPLOAD = 250 * 1024 * 1024
MAX_DURATION = 90 * 60
TTL = 2 * 60 * 60
MIN_REMAINDER = 8
OUTPUT_DIMENSIONS = {"portrait": (2160, 3840), "landscape": (3840, 2160), "square": (2160, 2160)}
ANALYSIS_MAX_DIMENSION = 960
VIDEO_EXTENSIONS = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".mpeg", ".mpg", ".3gp"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.mp4$")
logger = logging.getLogger(__name__)
app = FastAPI(title="OpenCut Local Clipping", docs_url=None, redoc_url=None)
_jobs: dict[str, dict[str, Any]] = {}
_lock = threading.RLock()
_model_cache_lock = threading.Lock()
_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="clip-job")


def partition_clips(duration: float, clip_seconds: int, min_remainder: int = MIN_REMAINDER) -> list[tuple[float, float]]:
    """Return (start, length) partitions, omitting a tiny trailing remainder."""
    if clip_seconds not in (30, 60) or duration <= 0:
        raise ValueError("clip_seconds must be 30 or 60 and duration must be positive")
    full = int(duration // clip_seconds)
    remainder = duration - full * clip_seconds
    result = [(i * clip_seconds, float(clip_seconds)) for i in range(full)]
    if remainder >= min_remainder or (full == 0 and remainder > 0):
        result.append((full * clip_seconds, remainder))
    return result


def crop_decision(frame_width: int, frame_height: int, boxes: list[tuple[float, float, float, float]], aspect_ratio: str, face_coverage: float) -> dict[str, Any]:
    """Use aggregate face bounds only when detections cover enough sampled frames."""
    if aspect_ratio == "landscape":
        return {"crop": None, "fallbackReason": None}
    target = {"portrait": 9 / 16, "square": 1.0}.get(aspect_ratio)
    if target is None:
        raise ValueError("aspect_ratio must be portrait, landscape, or square")
    if not boxes or face_coverage < 0.35:
        return {"crop": None, "fallbackReason": "No reliable face analysis; padded full-frame output used."}
    crop_w = min(frame_width, int(frame_height * target))
    if crop_w >= frame_width:
        return {"crop": None, "fallbackReason": None}
    leftmost = min(box[0] for box in boxes) * frame_width
    rightmost = max(box[2] for box in boxes) * frame_width
    if rightmost - leftmost > crop_w * 0.92:
        return {"crop": None, "fallbackReason": "All detected faces do not fit safely throughout the clip; padded full-frame output used."}
    center = (leftmost + rightmost) / 2
    x = max(0, min(frame_width - crop_w, int(center - crop_w / 2)))
    return {"crop": (x, 0, crop_w, frame_height), "fallbackReason": None}


def output_dimensions(aspect_ratio: str) -> tuple[int, int]:
    try:
        return OUTPUT_DIMENSIONS[aspect_ratio]
    except KeyError as exc:
        raise ValueError("aspect_ratio must be portrait, landscape, or square") from exc


def build_video_filter(decision: dict[str, Any], aspect_ratio: str) -> str:
    out_width, out_height = output_dimensions(aspect_ratio)
    crop = decision["crop"]
    if crop is not None:
        x, _, crop_width, crop_height = crop
        prefix = f"crop={crop_width}:{crop_height}:{x}:0,"
    else:
        prefix = ""
    return (
        f"{prefix}scale={out_width}:{out_height}:force_original_aspect_ratio=decrease:flags=lanczos,"
        f"pad={out_width}:{out_height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"
    )


def validate_public_url(url: str) -> tuple[str, str]:
    try:
        p = urlparse(url)
        if p.scheme not in ("http", "https") or not p.hostname or p.username or p.password:
            raise ValueError
        host = p.hostname.lower().rstrip(".")
        if host in ("drive.google.com", "docs.google.com"):
            if host != "drive.google.com":
                raise ValueError
            ids = re.findall(r"/(?:file/d|document/d|uc)/([A-Za-z0-9_-]{10,})", p.path)
            ids += parse_qs(p.query).get("id", [])
            if not ids or not re.fullmatch(r"[A-Za-z0-9_-]{10,}", ids[0]):
                raise ValueError
            target = "https://drive.google.com/uc?export=download&id=" + ids[0]
            return target, "google_drive"
        if Path(p.path).suffix.lower() not in VIDEO_EXTENSIONS:
            raise ValueError
        # DNS resolution is validated before every request and redirect.
        for addr in socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80), type=socket.SOCK_STREAM):
            ip = ipaddress.ip_address(addr[4][0])
            if not ip.is_global:
                raise ValueError
        return url, "direct"
    except (ValueError, OSError, IndexError):
        raise HTTPException(400, "source_url must be a public Google Drive shared-file link or a direct video-file URL (no credentials, private hosts, or page URLs).")


class _NoRedirect(requests.sessions.Session):
    def __init__(self):
        super().__init__()
        self.max_redirects = 0

    def rebuild_auth(self, prepared_request, response):
        return


def download_url(url: str, target: Path, kind: str) -> None:
    current = url
    session = _NoRedirect()
    for hop in range(6):
        # Validate all redirect destinations. For Drive's supported host also allow its download redirect hosts,
        # but only if DNS resolves globally; arbitrary direct URL redirects must remain public.
        p = urlparse(current)
        host = (p.hostname or "").lower().rstrip(".")
        if hop == 0 and kind == "google_drive":
            if host != "drive.google.com":
                raise HTTPException(400, "Invalid Google Drive URL.")
        else:
            if p.scheme not in ("http", "https") or not host or p.username or p.password:
                raise HTTPException(400, "Unsafe redirect target.")
            try:
                addresses = socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80), type=socket.SOCK_STREAM)
                if not addresses or any(not ipaddress.ip_address(a[4][0]).is_global for a in addresses):
                    raise ValueError
            except (OSError, ValueError):
                raise HTTPException(400, "Redirect target is not a public host.")
        try:
            with session.get(current, stream=True, allow_redirects=False, timeout=(8, 20), headers={"User-Agent": "OpenCut-local-preview/1.0"}) as response:
                if response.is_redirect:
                    if hop == 5:
                        raise HTTPException(400, "Too many redirects while downloading source.")
                    current = urljoin(current, response.headers.get("Location", ""))
                    continue
                response.raise_for_status()
                ctype = response.headers.get("Content-Type", "").lower()
                if kind == "direct" and ctype and not (ctype.startswith("video/") or "octet-stream" in ctype):
                    raise HTTPException(400, "The URL did not return a video file.")
                length = response.headers.get("Content-Length")
                if length and int(length) > MAX_UPLOAD:
                    raise HTTPException(413, "Source exceeds the 250 MiB download limit.")
                total = 0
                with target.open("wb") as out:
                    for chunk in response.iter_content(1024 * 1024):
                        total += len(chunk)
                        if total > MAX_UPLOAD:
                            raise HTTPException(413, "Source exceeds the 250 MiB download limit.")
                        out.write(chunk)
                if total == 0:
                    raise HTTPException(400, "The source URL returned an empty file.")
                return
        except requests.RequestException as exc:
            raise HTTPException(400, "Could not download source URL; check that the public video link is accessible.") from exc
    raise HTTPException(400, "Could not safely follow source URL redirects.")


def ffprobe(path: Path) -> tuple[float, int, int]:
    try:
        raw = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", str(path)], stderr=subprocess.STDOUT, timeout=30)
        data = json.loads(raw)
        duration = float(data["format"]["duration"])
        video = next(s for s in data["streams"] if s.get("codec_type") == "video")
        if duration <= 0 or duration > MAX_DURATION:
            raise ValueError
        return duration, int(video["width"]), int(video["height"])
    except (subprocess.SubprocessError, ValueError, KeyError, StopIteration, json.JSONDecodeError) as exc:
        raise ValueError("Source is not a valid video or exceeds the 90-minute limit.") from exc


def load_landmarker():
    """Lazily obtain and checksum the model; any error gracefully selects padded output."""
    try:
        import mediapipe as mp
        with _model_cache_lock:
            MODEL_CACHE.mkdir(parents=True, exist_ok=True)
            model = MODEL_CACHE / "face_landmarker.task"
            if not model.exists() or hashlib.sha256(model.read_bytes()).hexdigest() != MODEL_SHA256:
                model.unlink(missing_ok=True)
                temp = model.with_suffix(".download")
                h = hashlib.sha256()
                with requests.get(MODEL_URL, stream=True, timeout=(10, 60)) as r:
                    r.raise_for_status()
                    with temp.open("wb") as f:
                        for b in r.iter_content(1024 * 1024):
                            h.update(b)
                            f.write(b)
                if h.hexdigest() != MODEL_SHA256:
                    temp.unlink(missing_ok=True)
                    raise RuntimeError("Face model checksum mismatch")
                temp.replace(model)
        options = mp.tasks.vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
            running_mode=mp.tasks.vision.RunningMode.IMAGE,
            num_faces=8,
        )
        return mp, mp.tasks.vision.FaceLandmarker.create_from_options(options)
    except Exception as exc:
        logger.warning("Face detector initialization failed; using padded output (%s)", type(exc).__name__)
        return None, None


def clip_sample_times(length: float) -> list[float]:
    if length <= 0:
        return []
    count = min(11, max(3, math.ceil(length / 5)))
    return [(index + 0.5) * length / count for index in range(count)]


def analyze_clip(path: Path, offset: float, length: float, width: int, height: int, landmarker: tuple[Any, Any] | None = None) -> tuple[list[tuple[float, float, float, float]], float, str | None]:
    mp, detector = landmarker if landmarker is not None else load_landmarker()
    if detector is None:
        return [], 0.0, "Face-landmarker model unavailable; padded full-frame output used."
    owns_detector = landmarker is None
    import cv2
    cap = cv2.VideoCapture(str(path))
    boxes: list[tuple[float,float,float,float]] = []
    sample_count = 0
    detected_frames = 0
    try:
        for sec in clip_sample_times(length):
            cap.set(cv2.CAP_PROP_POS_MSEC, (offset + sec) * 1000)
            ok, frame = cap.read()
            if not ok:
                continue
            sample_count += 1
            if max(frame.shape[:2]) > ANALYSIS_MAX_DIMENSION:
                scale = ANALYSIS_MAX_DIMENSION / max(frame.shape[:2])
                frame = cv2.resize(frame, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            result = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
            frame_has_face = False
            for face in result.face_landmarks:
                xs, ys = [v.x for v in face], [v.y for v in face]
                box = (max(0,min(xs)), max(0,min(ys)), min(1,max(xs)), min(1,max(ys)))
                boxes.append(box)
                frame_has_face = True
            detected_frames += int(frame_has_face)
    except Exception as exc:
        logger.warning("Face analysis failed; using padded output (%s)", type(exc).__name__)
        return [], 0.0, "Face analysis failed; padded full-frame output used."
    finally:
        cap.release()
        if owns_detector:
            detector.close()
    if not boxes or not sample_count:
        return [], 0.0, "No faces detected; padded full-frame output used."
    # Treat coverage as detection availability, not speaker identity or a calibrated confidence.
    coverage = detected_frames / sample_count
    if sample_count < 3 or length < 3:
        coverage = 0.0
    return boxes, coverage, None


def process_job(job_id: str) -> None:
    with _lock:
        job = _jobs.get(job_id)
        if not job: return
        job["status"] = "processing"; job["progress"] = 5
    directory = Path(job["directory"])
    landmarker: tuple[Any, Any] = (None, None)
    try:
        source = Path(job["source_path"])
        duration, width, height = ffprobe(source)
        job.update(sourceDuration=duration, progress=12)
        partitions = partition_clips(duration, job["clipSeconds"])
        if not partitions:
            raise ValueError("No non-empty clip partitions were produced.")
        if job["aspectRatio"] != "landscape":
            landmarker = load_landmarker()
        clips: list[dict[str, Any]] = []
        for idx, (start, length) in enumerate(partitions, 1):
            if job["aspectRatio"] == "landscape":
                boxes, face_coverage, why = [], 0.0, None
            else:
                boxes, face_coverage, why = analyze_clip(source, start, length, width, height, landmarker)
            decision = crop_decision(width, height, boxes, job["aspectRatio"], face_coverage)
            fallback = why or decision["fallbackReason"]
            output_name = f"clip-{idx:03d}.mp4"
            output = directory / output_name
            out_width, out_height = output_dimensions(job["aspectRatio"])
            vf = build_video_filter(decision, job["aspectRatio"])
            cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-filter_threads", "2", "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{length:.3f}", "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-threads:v", "4", "-c:a", "aac", "-b:a", "192k", "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart", "-y", str(output)]
            subprocess.run(cmd, check=True, timeout=max(180, int(length * 10)), capture_output=True)
            output_duration, actual_width, actual_height = ffprobe(output)
            if (actual_width, actual_height) != (out_width, out_height):
                raise RuntimeError("Encoded output dimensions did not match the selected profile.")
            if abs(output_duration - length) > max(0.3, length * 0.02):
                raise RuntimeError("Encoded output duration did not match the requested segment.")
            clip = {"name": output_name, "duration": output_duration, "width": actual_width, "height": actual_height, "url": f"/api/clipping/jobs/{job_id}/clips/{output_name}", "downloadUrl": f"/api/clipping/jobs/{job_id}/clips/{output_name}"}
            if decision["crop"] is not None:
                clip["faceAnalysisCoverage"] = round(face_coverage, 3)
            if fallback:
                clip["fallbackReason"] = fallback
            clips.append(clip)
            with _lock:
                if job_id in _jobs:
                    _jobs[job_id].update(clips=clips, progress=12 + int(88 * idx / max(1, len(partitions))))
        with _lock:
            if job_id in _jobs:
                _jobs[job_id].update(status="completed", progress=100, clips=clips)
    except Exception as exc:
        logger.warning("Clip job %s failed (%s)", job_id, type(exc).__name__)
        with _lock:
            if job_id in _jobs:
                # Internal exception details can contain filesystem paths; provide actionable but sanitized text.
                _jobs[job_id].update(status="failed", error="Video processing failed. Confirm the source is a valid video and FFmpeg supports its codecs, then retry.")
    finally:
        if landmarker[1] is not None:
            try:
                landmarker[1].close()
            except Exception as exc:
                logger.warning("Face detector cleanup failed (%s)", type(exc).__name__)


def cleanup_expired() -> None:
    cutoff = time.time() - TTL
    with _lock:
        expired = [key for key, val in _jobs.items() if val["created"] < cutoff]
        for key in expired:
            item = _jobs.pop(key)
            shutil.rmtree(item["directory"], ignore_errors=True)


@app.get("/api/clipping/health")
def health():
    cleanup_expired()
    return {"status": "ok"}


@app.post("/api/clipping/jobs")
async def create_job(file: UploadFile | None = File(default=None), source_url: str | None = Form(default=None), clip_seconds: int = Form(...), aspect_ratio: str = Form(...)):
    cleanup_expired()
    if clip_seconds not in (30, 60):
        raise HTTPException(400, "clip_seconds must be 30 or 60.")
    if aspect_ratio not in ("portrait", "landscape", "square"):
        raise HTTPException(400, "aspect_ratio must be portrait, landscape, or square.")
    if (file is None) == (source_url is None):
        raise HTTPException(400, "Provide exactly one source: either file or source_url.")
    job_id = str(uuid.uuid4())
    directory = ROOT / job_id
    directory.mkdir(parents=True, mode=0o700, exist_ok=False)
    source = directory / "source.bin"
    try:
        if file is not None:
            total = 0
            with source.open("wb") as out:
                while data := await file.read(1024 * 1024):
                    total += len(data)
                    if total > MAX_UPLOAD:
                        raise HTTPException(413, "Upload exceeds the 250 MiB limit.")
                    out.write(data)
            source_name = Path(file.filename or "upload.mp4").name[:200]
        else:
            url, kind = validate_public_url(source_url or "")
            download_url(url, source, kind)
            source_name = Path(urlparse(source_url or "").path).name[:200] or "google-drive-video"
        duration, _, _ = ffprobe(source)
        job = {"jobId": job_id, "status": "queued", "progress": 0, "sourceName": source_name, "sourceDuration": duration, "clipSeconds": clip_seconds, "aspectRatio": aspect_ratio, "clips": [], "created": time.time(), "directory": str(directory), "source_path": str(source)}
        with _lock: _jobs[job_id] = job
        _pool.submit(process_job, job_id)
        return {k: job[k] for k in ("jobId", "status", "sourceName", "sourceDuration", "clipSeconds", "aspectRatio")}
    except Exception:
        shutil.rmtree(directory, ignore_errors=True)
        raise


@app.get("/api/clipping/jobs/{job_id}")
def get_job(job_id: str):
    cleanup_expired()
    with _lock: job = _jobs.get(job_id)
    if not job: raise HTTPException(404, "Job not found or expired.")
    return {k: job[k] for k in ("jobId", "status", "progress", "sourceName", "sourceDuration", "clipSeconds", "aspectRatio", "clips")} | ({"error": job["error"]} if job.get("error") else {})


@app.get("/api/clipping/jobs/{job_id}/clips/{name}")
def get_clip(job_id: str, name: str):
    cleanup_expired()
    if not SAFE_NAME.fullmatch(name) or name in (".", ".."):
        raise HTTPException(400, "Invalid clip filename.")
    with _lock: job = _jobs.get(job_id)
    if not job: raise HTTPException(404, "Job not found or expired.")
    path = (Path(job["directory"]) / name).resolve()
    if Path(job["directory"]).resolve() not in path.parents or not path.is_file():
        raise HTTPException(404, "Clip not found.")
    return FileResponse(path, media_type="video/mp4", filename=name)


@app.delete("/api/clipping/jobs/{job_id}")
def delete_job(job_id: str):
    cleanup_expired()
    with _lock:
        job = _jobs.pop(job_id, None)
    if job:
        shutil.rmtree(job["directory"], ignore_errors=True)
    return {"status": "deleted"}
