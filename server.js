#!/usr/bin/env node
/**
 * Y2MP3 Clone — Node.js version (for Hostinger Web Apps and any Node host).
 *
 * Same functions as the Python version:
 *   - Paste a YouTube URL OR search by keywords from the same box
 *   - Search results with thumbnails, channel names and durations
 *   - Built-in preview player (YouTube embed)
 *   - MP3 at 320 / 256 / 192 kbps, MP4 up to 720p
 *   - Live conversion progress, in-browser MP3 playback, download
 *
 * How it works: the official standalone yt-dlp binary is downloaded once
 * into ./bin on first start; FFmpeg comes from the ffmpeg-static package.
 * No Python needed.
 */
'use strict';

const express = require('express');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

let FFMPEG = null;
try { FFMPEG = require('ffmpeg-static'); } catch (e) { FFMPEG = null; }

const ROOT = __dirname;
const BIN_DIR = path.join(ROOT, 'bin');
const YTDLP_BIN = path.join(BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_linux');
const YTDLP_ZIPAPP = path.join(BIN_DIR, 'yt-dlp.py');
const DOWNLOAD_DIR = path.join(ROOT, 'downloads');
fs.mkdirSync(BIN_DIR, { recursive: true });
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

const PORT = process.env.PORT || 3000;
const JOB_TTL_MS = 60 * 60 * 1000;
const jobs = new Map();

const YT_URL_RE = /(youtube\.com\/(watch\?.*v=|shorts\/|live\/|embed\/)|youtu\.be\/)[\w-]{6,}/i;
const isYouTubeUrl = (t) => YT_URL_RE.test(t || '');

/* ------------------------------------------------------------------ */
/* yt-dlp binary bootstrap                                             */
/* ------------------------------------------------------------------ */
function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const follow = (u) => {
      https.get(u, { headers: { 'User-Agent': 'y2mp3-clone' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return follow(res.headers.location);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('Download failed: HTTP ' + res.statusCode));
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(resolve));
        out.on('error', reject);
      }).on('error', reject);
    };
    follow(url);
  });
}

let ytdlpReady = null;
let ytRunner = null; // { cmd, prefix, env } — how to invoke yt-dlp on this host

const { spawnSync } = require('child_process');

/** Find a system Python >= 3.9 (modern yt-dlp needs it). */
function findModernPython() {
  if (process.platform === 'win32') return null;
  const candidates = [
    'python3.13', 'python3.12', 'python3.11', 'python3.10', 'python3.9',
    'python3', 'python',
    '/usr/local/bin/python3.12', '/usr/local/bin/python3.11', '/usr/local/bin/python3',
  ];
  for (const py of candidates) {
    try {
      const r = spawnSync(py, ['--version'], { windowsHide: true });
      if (r.status !== 0) continue;
      const m = String(r.stdout || r.stderr).match(/(\d+)\.(\d+)/);
      if (m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 9))) return py;
    } catch (e) { /* keep looking */ }
  }
  return null;
}

const STANDALONE_PY_DIR = path.join(BIN_DIR, 'py312');
const STANDALONE_PY = path.join(STANDALONE_PY_DIR, 'python', 'bin', 'python3');
const STANDALONE_PY_URL = 'https://github.com/astral-sh/python-build-standalone/releases/download/20241016/cpython-3.12.7%2B20241016-x86_64-unknown-linux-gnu-install_only.tar.gz';

/** Download a portable CPython 3.12 and run the yt-dlp zipapp with it.
 *  No venv is created and nothing symlinks to system paths — both of
 *  which restricted shared hosts (CloudLinux/CageFS) block. */
async function ensureStandalonePython() {
  if (!fs.existsSync(STANDALONE_PY)) {
    const tarball = path.join(BIN_DIR, 'py312.tar.gz');
    if (!fs.existsSync(tarball)) await downloadFile(STANDALONE_PY_URL, tarball);
    fs.mkdirSync(STANDALONE_PY_DIR, { recursive: true });
    const r = spawnSync('tar',
      ['-xzf', tarball, '-C', STANDALONE_PY_DIR, '--no-same-owner'],
      { windowsHide: true });
    if (!fs.existsSync(STANDALONE_PY)) {
      throw new Error('Could not unpack standalone Python' +
        (r.stderr ? ': ' + r.stderr.toString().slice(0, 200) : ''));
    }
  }
  if (!fs.existsSync(YTDLP_ZIPAPP)) {
    await downloadFile(
      'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
      YTDLP_ZIPAPP
    );
  }
  return { cmd: STANDALONE_PY, prefix: [YTDLP_ZIPAPP], env: {} };
}

/** Download and unpack the static `uv` tool (used to run yt-dlp when the
 *  host has no modern Python — e.g. Hostinger shared, which ships 3.6). */
async function ensureUv() {
  const uvDir = path.join(BIN_DIR, 'uv-x86_64-unknown-linux-gnu');
  const uvx = path.join(uvDir, 'uvx');
  if (fs.existsSync(uvx)) return uvx;
  const tarball = path.join(BIN_DIR, 'uv.tar.gz');
  await downloadFile(
    'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-unknown-linux-gnu.tar.gz',
    tarball
  );
  // --no-same-owner: tar otherwise exits non-zero on shared hosting where
  // the extracting user cannot chown files to the archive's uid/gid,
  // even though the files themselves extracted fine.
  const r = spawnSync('tar', ['-xzf', tarball, '-C', BIN_DIR, '--no-same-owner'],
    { windowsHide: true });
  if (!fs.existsSync(uvx)) {
    throw new Error('Could not unpack uv' + (r.stderr ? ': ' + r.stderr.toString().slice(0, 200) : ''));
  }
  fs.chmodSync(uvx, 0o755);
  return uvx;
}

function ensureYtDlp() {
  if (!ytdlpReady) {
    ytdlpReady = (async () => {
      const mode = (process.env.Y2_YTDLP_MODE || 'auto').toLowerCase();

      // Route 1: system Python >= 3.9 + yt-dlp zipapp.
      // (The standalone PyInstaller binary cannot map shared libraries on
      // restricted shared hosting, so it is only a last resort.)
      if (mode === 'auto' || mode === 'zipapp') {
        const py = findModernPython();
        if (py) {
          if (!fs.existsSync(YTDLP_ZIPAPP)) {
            await downloadFile(
              'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
              YTDLP_ZIPAPP
            );
          }
          ytRunner = { cmd: py, prefix: [YTDLP_ZIPAPP], env: {} };
          console.log('yt-dlp route: zipapp via ' + py);
          return ytRunner;
        }
        if (mode === 'zipapp') throw new Error('No Python >= 3.9 found for zipapp mode');
      }

      // Route 2: portable standalone CPython 3.12 + zipapp. No venv, no
      // symlinks to system paths — safe on CageFS-style shared hosting.
      if (mode === 'auto' || mode === 'standalone') {
        try {
          ytRunner = await ensureStandalonePython();
          console.log('yt-dlp route: standalone python + zipapp');
          return ytRunner;
        } catch (e) {
          if (mode === 'standalone') throw e;
          console.error('standalone python route failed, falling back:', e.message);
        }
      }

      // Route 3: uv (static binary) with managed Python only — uvx must
      // not build its tool env on the old system Python, and must not
      // symlink into system paths.
      if (mode === 'auto' || mode === 'uv') {
        try {
          const uvx = await ensureUv();
          ytRunner = {
            cmd: uvx,
            prefix: ['--python', '3.12', 'yt-dlp'],
            env: {
              UV_CACHE_DIR: path.join(BIN_DIR, '.uv-cache'),
              UV_TOOL_DIR: path.join(BIN_DIR, '.uv-tools'),
              UV_PYTHON_INSTALL_DIR: path.join(BIN_DIR, '.uv-python'),
              UV_PYTHON_PREFERENCE: 'only-managed',
              UV_MANAGED_PYTHON: '1',
            },
          };
          console.log('yt-dlp route: uvx (managed python)');
          return ytRunner;
        } catch (e) {
          if (mode === 'uv') throw e;
          console.error('uv route failed, falling back:', e.message);
        }
      }

      // Route 3 (last resort): standalone binary — fine on a normal
      // VPS/local machine, blocked on some shared hosts.
      if (!fs.existsSync(YTDLP_BIN)) {
        const asset = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_linux';
        await downloadFile(
          'https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + asset,
          YTDLP_BIN
        );
        fs.chmodSync(YTDLP_BIN, 0o755);
      }
      ytRunner = { cmd: YTDLP_BIN, prefix: [], env: {} };
      console.log('yt-dlp route: standalone binary');
      return ytRunner;
    })();
  }
  return ytdlpReady;
}

const COOKIES_FILE = path.join(BIN_DIR, 'cookies.txt');

/** Args added to every yt-dlp call.
 *  - Multiple player clients: datacenter IPs (shared hosting, VPS) often
 *    get "Sign in to confirm you're not a bot" on the default web client;
 *    the TV/iOS/Safari clients are challenged far less often.
 *  - If a cookies.txt (exported from a signed-in YouTube session) is
 *    placed in bin/, it is used automatically. */
function commonYtArgs() {
  const a = ['--extractor-args', 'youtube:player_client=android,android_vr'];
  if (fs.existsSync(COOKIES_FILE)) a.push('--cookies', COOKIES_FILE);
  return a;
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytRunner.cmd, [...ytRunner.prefix, ...commonYtArgs(), ...args],
      { windowsHide: true, env: { ...process.env, ...(ytRunner.env || {}) } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error((err || out || 'yt-dlp failed').trim().slice(0, 400)));
    });
  });
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */
const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'public')));

app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Empty search query' });
  if (isYouTubeUrl(q)) return res.json({ redirect: q });
  try {
    await ensureYtDlp();
    const raw = await runYtDlp([
      'ytsearch8:' + q, '--dump-single-json', '--flat-playlist', '--no-check-certificates',
      '--no-warnings', '--socket-timeout', '15',
    ]);
    const data = JSON.parse(raw);
    const results = (data.entries || []).filter((e) => e && e.id).map((e) => ({
      id: e.id,
      title: e.title || 'Untitled',
      channel: e.channel || e.uploader || '',
      duration: e.duration || null,
      thumbnail: 'https://i.ytimg.com/vi/' + e.id + '/hqdefault.jpg',
      url: 'https://www.youtube.com/watch?v=' + e.id,
    }));
    res.json({ results });
  } catch (err) {
    res.status(502).json({ error: 'Search failed: ' + err.message });
  }
});

app.get('/api/info', async (req, res) => {
  const url = (req.query.url || '').trim();
  if (!isYouTubeUrl(url)) return res.status(400).json({ error: 'Please paste a valid YouTube URL' });
  try {
    await ensureYtDlp();
    const raw = await runYtDlp(['-j', '--no-warnings', '--no-check-certificates', '--skip-download',
      '--socket-timeout', '15', url]);
    const info = JSON.parse(raw);
    res.json({
      id: info.id,
      title: info.title,
      channel: info.channel || info.uploader || '',
      duration: info.duration || null,
      thumbnail: 'https://i.ytimg.com/vi/' + info.id + '/hqdefault.jpg',
      url,
    });
  } catch (err) {
    res.status(502).json({ error: 'Could not read that video: ' + err.message });
  }
});

function cleanupOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.created > JOB_TTL_MS) {
      fs.rmSync(path.join(DOWNLOAD_DIR, id), { recursive: true, force: true });
      jobs.delete(id);
    }
  }
}

async function runConversion(jobId, url, format, bitrate) {
  const job = jobs.get(jobId);
  const jobDir = path.join(DOWNLOAD_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const outTmpl = path.join(jobDir, '%(title).80s.%(ext)s');
  const args = [url, ...commonYtArgs(), '--no-playlist', '--no-warnings', '--no-check-certificates', '--newline',
    '--socket-timeout', '20', '--retries', '3', '-o', outTmpl];
  if (FFMPEG) args.push('--ffmpeg-location', FFMPEG);
  if (format === 'mp4') {
    args.push('-f', 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
      '--merge-output-format', 'mp4');
  } else {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3',
      '--audio-quality', bitrate + 'K');
  }

  try {
    await ensureYtDlp();
    await new Promise((resolve, reject) => {
      const child = spawn(ytRunner.cmd, [...ytRunner.prefix, ...args],
        { windowsHide: true, env: { ...process.env, ...(ytRunner.env || {}) } });
      let errTail = '';
      const onData = (d) => {
        const text = d.toString();
        errTail = (errTail + text).slice(-600);
        const m = text.match(/\[download\]\s+([\d.]+)%/);
        if (m) {
          job.progress = Math.min(99, Math.floor(parseFloat(m[1])));
          job.stage = 'Downloading';
        }
        if (/\[ExtractAudio\]|\[Merger\]|Post-process/.test(text)) {
          job.progress = 100;
          job.stage = 'Converting';
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(errTail.trim().slice(0, 400) || 'Conversion failed'));
      });
    });

    const ext = format === 'mp3' ? '.mp3' : '.mp4';
    const files = fs.readdirSync(jobDir).filter((f) => f.toLowerCase().endsWith(ext));
    if (!files.length) throw new Error('Conversion finished but no output file was produced');
    job.status = 'done';
    job.progress = 100;
    job.stage = 'Done';
    job.filename = files[0];
    job.filepath = path.join(jobDir, files[0]);
    // Best-effort title from the filename
    job.title = files[0].replace(/\.[^.]+$/, '');
  } catch (err) {
    job.status = 'error';
    job.stage = 'Failed';
    job.error = String(err.message || err).slice(0, 400);
  }
}

app.post('/api/convert', (req, res) => {
  cleanupOldJobs();
  const body = req.body || {};
  const url = (body.url || '').trim();
  const format = (body.format || 'mp3').toLowerCase();
  const bitrate = String(body.bitrate || '320');
  if (!isYouTubeUrl(url)) return res.status(400).json({ error: 'Please paste a valid YouTube URL' });
  if (!['mp3', 'mp4'].includes(format)) return res.status(400).json({ error: 'Format must be mp3 or mp4' });
  if (format === 'mp3' && !['320', '256', '192'].includes(bitrate)) {
    return res.status(400).json({ error: 'Bitrate must be 320, 256 or 192' });
  }
  const jobId = crypto.randomBytes(6).toString('hex');
  jobs.set(jobId, {
    status: 'working', progress: 0, stage: 'Starting', title: null,
    filepath: null, filename: null, error: null, created: Date.now(),
  });
  runConversion(jobId, url, format, bitrate);
  res.json({ job_id: jobId });
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({
    status: job.status, progress: job.progress, stage: job.stage,
    title: job.title, error: job.error, filename: job.filename,
  });
});

app.get('/api/download/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.filepath) return res.status(404).end();
  if (req.query.inline === '1') return res.sendFile(job.filepath);
  res.download(job.filepath, job.filename);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Y2MP3 Clone (Node) listening on port ' + PORT);
  ensureYtDlp()
    .then(() => console.log('yt-dlp ready'))
    .catch((e) => console.error('yt-dlp download failed:', e.message));
});
