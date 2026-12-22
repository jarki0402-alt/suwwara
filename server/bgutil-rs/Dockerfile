# The PO token server, Rust edition (jim60105's bgutil-ytdlp-pot-provider 0.8.1 on crates.io), picked over the Node
# one (brainicism/bgutil-ytdlp-pot-provider:2.0.2) with BGUTIL_IMAGE in .env, see docker-compose.yml.
# Why (experiment E6, 2026-12-22): 4.7MB idle vs 160MB, 45-70MB while minting vs 230-270MB, ~15x less CPU per token,
# and its tokens made web_music links stream whole (12/12) where the Node server's died at ~1.1MB (0/12). The Node
# server logs "HTMLCanvasElement's getContext() not implemented" while minting (jsdom); this one runs BotGuard in V8.
#
# Built from the crates.io release with its own Cargo.lock (--locked), so a rebuild gets the same dependency tree.
# glibc (Debian), not musl: BotGuard runs in V8 via rustypipe-botguard/deno_core, whose prebuilt librusty_v8 exists only
# for glibc targets. Built on GitHub (images.yml), never on the 1GB VM.
FROM rust:1-bookworm AS build
# Bump together with the plugin in server/ytdlp-service/plugins/bgutil-rs (CLAUDE.md rule #6).
ARG VERSION=0.8.1
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install bgutil-ytdlp-pot-provider --version ${VERSION} --locked --root /out

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/bin/bgutil-pot /usr/local/bin/bgutil-pot
# Same port as the Node server: ytdlp-service talks to http://bgutil-provider:4416 whichever image runs.
EXPOSE 4416
ENTRYPOINT ["bgutil-pot"]
CMD ["server", "--host", "0.0.0.0", "--port", "4416"]
