# Built from the REPO ROOT (docker-compose.yml: context ".", dockerfile discord-bot/Dockerfile) because the bot imports
# Suwwara's own Spotify matcher (server/src/importer/spotifyMatch.ts, a pure file) instead of a copy that could drift.
# discord-bot/Dockerfile.dockerignore keeps that context down to the two folders it needs.
#
# Built ON the 1GB VM, next to a running Suwwara (Chrome, Postgres, backend). The first version ran `npm ci` in both
# stages at once (BuildKit builds independent stages in parallel) plus tsc, and the VM swapped so hard SSH dropped.
# Now everything runs one step after another in ONE stage: a single `npm ci`, tsc with a capped heap (fails with an
# out-of-memory error instead of dragging the whole VM down), then dev dependencies pruned and the result copied over.

# ---- build: compile TypeScript ----
FROM node:22-alpine AS build
WORKDIR /app/discord-bot
COPY discord-bot/package*.json ./
RUN npm ci --no-audit --no-fund
COPY discord-bot/tsconfig.json ./
COPY discord-bot/src ./src
COPY server/src/importer/spotifyMatch.ts /app/server/src/importer/spotifyMatch.ts
RUN NODE_OPTIONS=--max-old-space-size=384 npm run build && npm prune --omit=dev && npm cache clean --force

# ---- ffmpeg: only what the bot uses ----
# Alpine's ffmpeg package brings every codec it was built with (x264, x265, vpx, aom, ...): ~120MB of the image and a
# ~43MB process, ~350 shared libraries loaded at every spawn, for a bot that only turns the backend's AAC (m4a; webm
# Opus/Vorbis if a song ever comes that way) into Ogg Opus from a pipe. This build has exactly that and nothing else,
# not even network protocols: the same lock-down as `-protocol_whitelist pipe`, now in the binary itself.
# The version and checksum are pinned; bump both together (https://ffmpeg.org/releases/). Compiling takes ~3 min, done
# by GitHub Actions (cached until these lines change), never on the VM, which only pulls the image.
FROM node:22-alpine AS ffmpeg
ARG FFMPEG_VERSION=9.1
ARG FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
RUN apk add --no-cache build-base nasm pkgconf opus-dev curl xz
WORKDIR /src
RUN curl -fsSLo ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
 && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c - \
 && tar xJf ffmpeg.tar.xz --strip-components=1 && rm ffmpeg.tar.xz
RUN ./configure \
      --disable-everything --disable-autodetect --disable-network --disable-doc --disable-debug \
      --disable-ffplay --disable-ffprobe --disable-avdevice \
      --enable-libopus \
      --enable-protocol=pipe \
      --enable-demuxer=mov,matroska,ogg \
      --enable-decoder=aac,opus,vorbis \
      --enable-parser=aac,opus,vorbis \
      --enable-encoder=libopus \
      --enable-muxer=ogg \
      --enable-filter=aresample,aformat,anull,abuffer,abuffersink \
 && make -j"$(nproc)" ffmpeg && strip ffmpeg

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
# ffmpeg lives HERE, never in the backend image (CLAUDE.md rule #7): it encodes the backend's AAC to Opus once per
# song for Discord voice, reading only from a pipe. One process per server that is playing, capped by
# BOT_MAX_ACTIVE_GUILDS and the container's pids_limit. Built above; libopus is its only library outside musl.
RUN apk add --no-cache opus
COPY --from=ffmpeg /src/ffmpeg /usr/local/bin/ffmpeg
COPY --from=build /app/discord-bot/package.json ./
COPY --from=build /app/discord-bot/node_modules ./node_modules
COPY --from=build /app/discord-bot/dist ./dist

ENV NODE_ENV=production
# The approval list (a small JSON file) lives on the discord-bot-data volume; the rest of the filesystem is read-only
# in compose.
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "dist/discord-bot/src/index.js"]
