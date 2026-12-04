# Deploying the Y2MP3 Clone — Netlify (frontend) + Render (backend)

**Why two parts?** Netlify hosts static websites and short serverless
functions only. The converter is a long-running Python server that downloads
video and runs FFmpeg — that cannot run on Netlify. So:

- **Netlify** hosts the page (design, search box, studio, player) — folder
  `deploy/netlify/`
- **Render** (free tier works) runs the converter backend — the included
  `Dockerfile` already has Python + FFmpeg + yt-dlp set up

The Netlify page forwards every `/api/*` call to the backend, so visitors
just use one normal website address.

---

## Step 1 — Put the backend on Render (about 5 minutes)

1. Push this project folder to a GitHub repo (or use Render's "Public Git
   repository" option with your repo URL).
2. Go to https://render.com → **New +** → **Web Service** → pick the repo.
3. Render will detect the `Dockerfile`. Settings:
   - **Runtime:** Docker
   - **Plan:** Free (or Starter for always-on)
   - **Port:** Render sets `$PORT` automatically — the Dockerfile uses it.
4. Click **Create Web Service** and wait for the first build (~3–5 min).
5. Copy your backend URL, e.g. `https://y2mp3-clone.onrender.com`
   Test it: open `https://YOUR-URL/api/search?q=test` in a browser — you
   should see JSON results.

> Free-tier services sleep after ~15 minutes idle; the first conversion
> after that takes ~30–60 seconds to wake up. The Starter plan avoids this.

## Step 2 — Put your backend URL in the Netlify config

Open `deploy/netlify/netlify.toml` and replace
`https://YOUR-BACKEND-URL.onrender.com` with your real Render URL from
Step 1. Save the file.

## Step 3 — Deploy the frontend to Netlify (about 1 minute)

Easiest way (no Git needed):

1. Go to https://app.netlify.com/drop
2. Drag the whole **`deploy/netlify`** folder onto the page.
3. Netlify gives you a live URL like `https://y2mp3-clone.netlify.app`
   (you can rename it under Site settings → Site name).

Alternative: connect the GitHub repo in Netlify with **Publish directory**
set to `deploy/netlify`.

## Step 4 — Test the live site

Open your Netlify URL, paste a YouTube link, click Convert, and download
the MP3. Done — the site now works exactly like the local version.

---

## Notes

- **Custom domain:** Netlify → Domain settings → add your domain, then
  point your DNS as Netlify instructs. HTTPS is automatic.
- **If conversions start failing months later:** YouTube changes things
  often. Rebuild the backend with the latest yt-dlp
  (`pip install -U yt-dlp`, commit, Render redeploys automatically).
- **Costs:** Netlify free tier + Render free tier = $0 to start.
