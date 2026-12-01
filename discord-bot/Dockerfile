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

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
# ffmpeg lives HERE, never in the backend image (CLAUDE.md rule #7): it encodes the backend's AAC to Opus once per
# song for Discord voice, reading only from a pipe. One process per server that is playing, capped by
# BOT_MAX_ACTIVE_GUILDS and the container's pids_limit.
RUN apk add --no-cache ffmpeg
COPY --from=build /app/discord-bot/package.json ./
COPY --from=build /app/discord-bot/node_modules ./node_modules
COPY --from=build /app/discord-bot/dist ./dist

ENV NODE_ENV=production
# The approval list (a small JSON file) lives on the discord-bot-data volume; the rest of the filesystem is read-only
# in compose.
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "dist/discord-bot/src/index.js"]
