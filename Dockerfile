# Y2MP3 Clone backend — Python + FFmpeg image
# Works on Render, Railway, Fly.io, or any Docker host.
FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt gunicorn

COPY app.py .
COPY templates ./templates

ENV PORT=8000
CMD ["sh", "-c", "gunicorn -w 2 --threads 4 --timeout 600 -b 0.0.0.0:$PORT app:app"]
