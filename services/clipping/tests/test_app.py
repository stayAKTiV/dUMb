import shutil
import subprocess
import time
import uuid

import pytest
from fastapi.testclient import TestClient

from services.clipping import app as clipping

client = TestClient(clipping.app)


def test_partitioning():
    assert clipping.partition_clips(68, 30) == [(0, 30.0), (30, 30.0), (60, 8)]
    assert clipping.partition_clips(68, 30, min_remainder=8)[-1] == (60, 8)
    assert clipping.partition_clips(67.99, 30) == [(0, 30.0), (30, 30.0)]
    assert clipping.partition_clips(95, 60) == [(0, 60.0), (60, 35.0)]
    assert clipping.partition_clips(7.5, 30) == [(0, 7.5)]
    with pytest.raises(ValueError):
        clipping.partition_clips(10, 45)


def test_face_sample_times_span_full_clip():
    samples = clipping.clip_sample_times(60)
    assert len(samples) == 11
    assert samples[0] > 0 and samples[-1] > 55
    assert all(0 < sample < 60 for sample in samples)
    assert clipping.clip_sample_times(8)[-1] < 8
    assert clipping.clip_sample_times(0) == []


def test_output_profiles_and_filters():
    assert clipping.output_dimensions("portrait") == (2160, 3840)
    assert clipping.output_dimensions("landscape") == (3840, 2160)
    assert clipping.output_dimensions("square") == (2160, 2160)
    for ratio, (width, height) in clipping.OUTPUT_DIMENSIONS.items():
        vf = clipping.build_video_filter({"crop": None}, ratio)
        assert f"scale={width}:{height}" in vf
        assert f"pad={width}:{height}" in vf


def test_crop_fallbacks_and_safe_crop():
    no_faces = clipping.crop_decision(1920, 1080, [], "portrait", 0)
    assert no_faces["crop"] is None and "No reliable" in no_faces["fallbackReason"]
    low_coverage = clipping.crop_decision(1920, 1080, [(0.4, 0.1, 0.6, 0.5)], "portrait", 0.2)
    assert low_coverage["crop"] is None
    too_wide = clipping.crop_decision(1920, 1080, [(0.05, 0.1, 0.95, 0.6)], "portrait", 0.9)
    assert too_wide["crop"] is None and "All detected faces" in too_wide["fallbackReason"]
    good = clipping.crop_decision(1920, 1080, [(0.44, 0.1, 0.56, 0.6)], "portrait", 0.9)
    assert good["crop"] and good["crop"][1:] == (0, 607, 1080)
    assert clipping.crop_decision(1920, 1080, [], "landscape", 0)["fallbackReason"] is None


def test_url_validation_rejects_bad_inputs(monkeypatch):
    for bad in [
        "file:///tmp/x.mp4",
        "http://localhost/x.mp4",
        "http://127.0.0.1/x.mp4",
        "https://user:pw@example.com/a.mp4",
        "https://example.com/watch?id=1",
        "https://docs.google.com/document/d/abcdefghijk/edit",
    ]:
        with pytest.raises(Exception):
            clipping.validate_public_url(bad)
    monkeypatch.setattr(clipping.socket, "getaddrinfo", lambda *a, **k: [(None, None, None, None, ("8.8.8.8", 0))])
    assert clipping.validate_public_url("https://example.com/video.mp4")[1] == "direct"
    assert clipping.validate_public_url("https://drive.google.com/file/d/abcdefghijk/view")[1] == "google_drive"


def test_contract_validation():
    base = {"clip_seconds": "30", "aspect_ratio": "portrait"}
    assert client.get("/api/clipping/health").json() == {"status": "ok"}
    assert client.post("/api/clipping/jobs", data={"aspect_ratio": "portrait"}).status_code == 422
    assert client.post("/api/clipping/jobs", data={**base}).status_code == 400
    assert client.post("/api/clipping/jobs", data={**base, "source_url": "https://example.com/a.mp4"}).status_code == 400
    assert client.post("/api/clipping/jobs", data={"clip_seconds": "10", "aspect_ratio": "portrait", "source_url": "https://example.com/a.mp4"}).status_code == 400
    assert client.post("/api/clipping/jobs", data={"clip_seconds": "30", "aspect_ratio": "wide", "source_url": "https://example.com/a.mp4"}).status_code == 400
    assert client.post("/api/clipping/jobs", data={"clip_seconds": "30", "aspect_ratio": "portrait", "source_url": "http://localhost/a.mp4"}).status_code == 400


def test_delete_cleanup_is_idempotent(tmp_path, monkeypatch):
    monkeypatch.setattr(clipping, "ROOT", tmp_path)
    job_id = str(uuid.uuid4())
    directory = tmp_path / job_id
    directory.mkdir()
    (directory / "source.bin").write_bytes(b"x")
    with clipping._lock:
        clipping._jobs[job_id] = {"jobId": job_id, "directory": str(directory), "created": 0}
    assert client.delete(f"/api/clipping/jobs/{job_id}").status_code == 200
    assert not directory.exists()
    assert client.delete(f"/api/clipping/jobs/{job_id}").json() == {"status": "deleted"}


def test_clip_name_validation():
    assert client.get(f"/api/clipping/jobs/{uuid.uuid4()}/clips/../../etc/passwd").status_code in (400, 404)


def test_video_upload_to_download_e2e_outputs_4k(tmp_path, monkeypatch):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("FFmpeg/ffprobe unavailable")
    monkeypatch.setattr(clipping, "load_landmarker", lambda: (None, None))
    monkeypatch.setattr(clipping, "analyze_clip", lambda *_args: ([(0.44, 0.1, 0.56, 0.6)], 1.0, None))
    monkeypatch.setattr(clipping, "ROOT", tmp_path)
    source = tmp_path / "generated-input.mp4"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc=size=320x180:rate=12",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
            "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-y", str(source),
        ],
        check=True,
        timeout=30,
    )
    job_id = None
    try:
        response = client.post(
            "/api/clipping/jobs",
            data={"clip_seconds": "30", "aspect_ratio": "portrait"},
            files={"file": ("generated-input.mp4", source.read_bytes(), "video/mp4")},
        )
        assert response.status_code == 200, response.text
        job_id = response.json()["jobId"]
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            status_response = client.get(f"/api/clipping/jobs/{job_id}")
            assert status_response.status_code == 200
            result = status_response.json()
            if result["status"] in ("completed", "failed"):
                break
            time.sleep(0.2)
        assert result["status"] == "completed", result
        assert len(result["clips"]) == 1
        clip = result["clips"][0]
        assert (clip["width"], clip["height"]) == (2160, 3840)
        assert clip["faceAnalysisCoverage"] == 1.0
        assert "fallbackReason" not in clip

        download = client.get(clip["downloadUrl"])
        assert download.status_code == 200
        assert download.headers["content-type"] == "video/mp4"
        output = tmp_path / "downloaded-clip.mp4"
        output.write_bytes(download.content)
        duration, width, height = clipping.ffprobe(output)
        assert (width, height) == (2160, 3840)
        assert duration == pytest.approx(8.0, abs=0.25)
    finally:
        if job_id:
            client.delete(f"/api/clipping/jobs/{job_id}")
