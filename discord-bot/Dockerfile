# Built from the REPO ROOT (docker-compose.yml: context ".", dockerfile discord-bot/Dockerfile) because the bot imports
# Suwwara's own Spotify matcher (server/src/importer/spotifyMatch.ts, a pure file) instead of a copy that could drift.
# discord-bot/Dockerfile.dockerignore keeps that context down to the two folders it needs.

# ---- build: compile TypeScript ----
FROM node:22-alpine AS build
WORKDIR /app/discord-bot
COPY discord-bot/package*.json ./
RUN npm ci
COPY discord-bot/tsconfig.json ./
COPY discord-bot/src ./src
COPY server/src/importer/spotifyMatch.ts /app/server/src/importer/spotifyMatch.ts
RUN npm run build

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
# ffmpeg lives HERE, never in the backend image (CLAUDE.md rule #7): it encodes the backend's AAC to Opus once per
# song for Discord voice, reading only from a pipe. One process per server that is playing, capped by
# BOT_MAX_ACTIVE_GUILDS and the container's pids_limit.
RUN apk add --no-cache ffmpeg
COPY discord-bot/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/discord-bot/dist ./dist

ENV NODE_ENV=production
# The approval list and 7-day stats (a small JSON file) live on the discord-bot-data volume; the rest of the
# filesystem is read-only in compose.
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "dist/discord-bot/src/index.js"]
