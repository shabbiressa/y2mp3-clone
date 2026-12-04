#!/usr/bin/env python3
"""
Y2MP3 Clone - YouTube to MP3/MP4 Converter
A functional clone of y2tomp3.com built with Flask + yt-dlp + FFmpeg.

Features (mirroring the original site):
  - Paste a YouTube URL OR search by keywords from the same box
  - Search results with thumbnails, channel names and durations
  - Built-in preview player (YouTube embed) before converting
  - MP3 conversion at 320 / 256 / 192 kbps, MP4 video download (up to 720p)
  - Live conversion progress, in-browser playback of the finished MP3
  - Dark mode, mobile responsive, no ads / no popups

Run:
  pip install flask yt-dlp        (FFmpeg must be installed on the system)
  python app.py                   -> http://localhost:5000
"""
import os
import re
import shutil
import threading
import time
import uuid

from flask import Flask, jsonify, render_template, request, send_file, abort
import yt_dlp

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DOWNLOAD_DIR = os.path.join(BASE_DIR, "downloads")
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

app = Flask(__name__)


@app.after_request
def add_cors_headers(response):
    """Allow the static frontend (e.g. hosted on Netlify) to call this API."""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return response

# ---------------------------------------------------------------------------
# In-memory job store: job_id -> dict(status, progress, title, filepath, error)
# ---------------------------------------------------------------------------
JOBS = {}
JOBS_LOCK = threading.Lock()
JOB_TTL_SECONDS = 60 * 60  # converted files are deleted after 1 hour

YOUTUBE_URL_RE = re.compile(
    r"(youtube\.com/(watch\?.*v=|shorts/|live/|embed/)|youtu\.be/)[\w-]{6,}",
    re.IGNORECASE,
)


def is_youtube_url(text: str) -> bool:
    return bool(YOUTUBE_URL_RE.search(text or ""))


def cleanup_old_jobs():
    now = time.time()
    with JOBS_LOCK:
        dead = [jid for jid, j in JOBS.items() if now - j["created"] > JOB_TTL_SECONDS]
    for jid in dead:
        folder = os.path.join(DOWNLOAD_DIR, jid)
        shutil.rmtree(folder, ignore_errors=True)
        with JOBS_LOCK:
            JOBS.pop(jid, None)


# ---------------------------------------------------------------------------
# Pages
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return render_template("index.html")


# ---------------------------------------------------------------------------
# API: search YouTube by keywords
# ---------------------------------------------------------------------------
@app.route("/api/search")
def api_search():
    query = (request.args.get("q") or "").strip()
    if not query:
        return jsonify({"error": "Empty search query"}), 400
    if is_youtube_url(query):
        return jsonify({"redirect": query})

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "socket_timeout": 15,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            result = ydl.extract_info(f"ytsearch8:{query}", download=False)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Search failed: {exc}"}), 502

    videos = []
    for entry in result.get("entries") or []:
        if not entry or not entry.get("id"):
            continue
        videos.append(
            {
                "id": entry["id"],
                "title": entry.get("title") or "Untitled",
                "channel": entry.get("channel") or entry.get("uploader") or "",
                "duration": entry.get("duration"),
                "thumbnail": f"https://i.ytimg.com/vi/{entry['id']}/hqdefault.jpg",
                "url": f"https://www.youtube.com/watch?v={entry['id']}",
            }
        )
    return jsonify({"results": videos})


# ---------------------------------------------------------------------------
# API: metadata for a single video URL
# ---------------------------------------------------------------------------
@app.route("/api/info")
def api_info():
    url = (request.args.get("url") or "").strip()
    if not is_youtube_url(url):
        return jsonify({"error": "Please paste a valid YouTube URL"}), 400
    ydl_opts = {"quiet": True, "no_warnings": True, "skip_download": True,
                "socket_timeout": 15}
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"Could not read that video: {exc}"}), 502
    return jsonify(
        {
            "id": info.get("id"),
            "title": info.get("title"),
            "channel": info.get("channel") or info.get("uploader") or "",
            "duration": info.get("duration"),
            "thumbnail": f"https://i.ytimg.com/vi/{info.get('id')}/hqdefault.jpg",
            "url": url,
        }
    )


# ---------------------------------------------------------------------------
# API: conversion jobs
# ---------------------------------------------------------------------------
def run_conversion(job_id: str, url: str, fmt: str, bitrate: str):
    job_dir = os.path.join(DOWNLOAD_DIR, job_id)
    os.makedirs(job_dir, exist_ok=True)

    def hook(d):
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if not job:
                return
            if d["status"] == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                done = d.get("downloaded_bytes", 0)
                job["progress"] = int(done * 100 / total) if total else 0
                job["stage"] = "Downloading"
            elif d["status"] == "finished":
                job["progress"] = 100
                job["stage"] = "Converting"

    outtmpl = os.path.join(job_dir, "%(title).80s.%(ext)s")
    if fmt == "mp4":
        ydl_opts = {
            "format": "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/"
                      "best[height<=720][ext=mp4]/best[height<=720]/best",
            "merge_output_format": "mp4",
            "outtmpl": outtmpl,
            "progress_hooks": [hook],
            "quiet": True,
            "no_warnings": True,
            "socket_timeout": 20,
            "retries": 3,
        }
    else:
        ydl_opts = {
            "format": "bestaudio/best",
            "outtmpl": outtmpl,
            "progress_hooks": [hook],
            "quiet": True,
            "no_warnings": True,
            "socket_timeout": 20,
            "retries": 3,
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": str(bitrate),
                }
            ],
        }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
        files = [f for f in os.listdir(job_dir)
                 if f.lower().endswith(".mp3" if fmt == "mp3" else ".mp4")]
        if not files:
            raise RuntimeError("Conversion finished but no output file was produced")
        filepath = os.path.join(job_dir, files[0])
        with JOBS_LOCK:
            JOBS[job_id].update(
                status="done", progress=100, stage="Done",
                title=info.get("title"), filepath=filepath,
                filename=files[0],
            )
    except Exception as exc:  # noqa: BLE001
        with JOBS_LOCK:
            if job_id in JOBS:
                JOBS[job_id].update(status="error", stage="Failed",
                                    error=str(exc)[:400])


@app.route("/api/convert", methods=["POST"])
def api_convert():
    cleanup_old_jobs()
    data = request.get_json(force=True) or {}
    url = (data.get("url") or "").strip()
    fmt = (data.get("format") or "mp3").lower()
    bitrate = str(data.get("bitrate") or "320")
    if not is_youtube_url(url):
        return jsonify({"error": "Please paste a valid YouTube URL"}), 400
    if fmt not in ("mp3", "mp4"):
        return jsonify({"error": "Format must be mp3 or mp4"}), 400
    if fmt == "mp3" and bitrate not in ("320", "256", "192"):
        return jsonify({"error": "Bitrate must be 320, 256 or 192"}), 400

    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {
            "status": "working", "progress": 0, "stage": "Starting",
            "title": None, "filepath": None, "filename": None,
            "error": None, "created": time.time(),
        }
    threading.Thread(target=run_conversion, args=(job_id, url, fmt, bitrate),
                     daemon=True).start()
    return jsonify({"job_id": job_id})


@app.route("/api/status/<job_id>")
def api_status(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return jsonify({"error": "Job not found"}), 404
        return jsonify({k: job[k] for k in
                        ("status", "progress", "stage", "title", "error", "filename")})


@app.route("/api/download/<job_id>")
def api_download(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if not job or job.get("status") != "done" or not job.get("filepath"):
        abort(404)
    # ?inline=1 lets the browser play the file in the built-in audio player
    as_attachment = request.args.get("inline") != "1"
    return send_file(job["filepath"], as_attachment=as_attachment,
                     download_name=job["filename"])


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, threaded=True)
