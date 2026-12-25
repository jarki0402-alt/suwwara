# ---- build: compile TypeScript ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app

# Nothing but Node here: yt-dlp runs in ytdlp-service, this backend only proxies the bytes of URLs it resolves
# (src/youtube/stream.ts, src/routes/audio.ts), so it never remuxes either (no ffmpeg). The Python + yt-dlp + pip
# bgutil plugin that used to be installed here were left over from when the backend ran yt-dlp itself: never
# executed, ~60MB of image, and a plugin version that no longer matches the PO token server (CLAUDE.md rule #6).
COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist

ENV NODE_ENV=production
EXPOSE 8787

# busybox wget, not `node -e`: a second Node every 30s cost ~48MB RSS and a CPU burst each time (measured), on a VM
# whose one shared vCPU is also streaming audio. --spider fails on any non-2xx, same check as before.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:8787/ || exit 1

CMD ["node", "dist/index.js"]
