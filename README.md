# Y2MP3 Clone — YouTube to MP3 Converter

A working clone of [y2tomp3.com](https://y2tomp3.com/) with all its functions:
search or paste a link, preview the video, convert to MP3 (320/256/192 kbps)
or MP4 (up to 720p), watch live progress, play the MP3 in the browser, download.

## What's inside

| File | Purpose |
|---|---|
| `app.py` | Flask backend — search, video info, conversion jobs (yt-dlp + FFmpeg), progress + download APIs |
| `templates/index.html` | Frontend — hero search box, results grid, converter studio with preview player, dark mode, steps, bitrate table, FAQ |
| `requirements.txt` | Python dependencies |
| `downloads/` | Converted files land here per job and are auto-deleted after 1 hour |

## Run it on your own computer

Requirements: Python 3.10+ and FFmpeg installed (`ffmpeg` on PATH).

```bash
pip install -r requirements.txt
python app.py
```

Then open http://localhost:5000 in your browser.

## Put it online (so anyone can use it)

Any Python host works, for example a small VPS:

```bash
pip install -r requirements.txt gunicorn
gunicorn -w 2 -b 0.0.0.0:8000 app:app
```

Put Nginx/Caddy in front for HTTPS, or use a platform like Render/Railway
(start command: `gunicorn -w 2 -b 0.0.0.0:$PORT app:app`, and make sure the
image includes FFmpeg).

## How it works

1. **Search** — keyword searches run through yt-dlp's `ytsearch`, returning
   thumbnails, channel names and durations. A pasted URL skips search and
   opens the studio directly.
2. **Preview** — the studio embeds the YouTube player so the video can be
   checked before converting.
3. **Convert** — a background job downloads the best audio (or ≤720p video)
   with yt-dlp and encodes MP3 with FFmpeg at the chosen bitrate. The page
   polls `/api/status/<job_id>` for live progress.
4. **Download / play** — the finished file is served from
   `/api/download/<job_id>`; MP3s also load into the built-in audio player.

## Notes

- YouTube occasionally rate-limits or bot-checks heavy traffic. If conversions
  start failing on a busy server, update yt-dlp (`pip install -U yt-dlp`) —
  that fixes most breakage.
- Use it only for content you have the rights to (your own uploads, Creative
  Commons, public domain, royalty-free). Respect copyright and YouTube's
  Terms of Service.
