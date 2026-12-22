FROM python:3.11-alpine

# Node.js is required by yt-dlp to evaluate YouTube's N-signatures
RUN apk add --no-cache nodejs

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# yt-dlp follows YouTube's changes, so it is always the latest at build time. The PO token plugin is NOT from pip:
# it is the Rust server's own plugin (0.8.1), kept in plugins/ and copied below. The pip plugin 2.0.2 refuses any
# server whose major version is not 2 and so never fetched a token from the Rust server (E6, 2026-12-22), while this
# one talks to both bgutil-provider images (BGUTIL_IMAGE in docker-compose.yml). A plugin that silently gets no tokens
# means YouTube hands out 360p video files as "audio" (2026-11): bump it only together with server/bgutil-rs.
# [default] brings yt-dlp-ejs, the script Node runs to solve YouTube's JavaScript challenges, pinned by yt-dlp to the
# version it expects. Without it (plain `yt-dlp` since late 2025) every web client came back with no formats: the
# web fallback after visionos silently ended at android/ios's 360p video, and the backup account (web clients only,
# visionos takes no cookies) never got audio at all (found 2026-11-18).
RUN pip install --no-cache-dir -U "yt-dlp[default]"

# yt-dlp's per-user plugin folder (<dir>/<package>/yt_dlp_plugins/...), found without installing anything.
COPY plugins/ /root/.yt-dlp/plugins/

COPY main.py .

EXPOSE 8000

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
