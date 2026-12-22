# Build context: server/innertube-service.
#
# Static musl binary in a bare Alpine image (~7 MB binary, ~5 MB RSS idle, E6). musl because the result needs no
# glibc at runtime and links fully static: rustls instead of OpenSSL, and innertube-rs's QuickJS (rquickjs, compiled
# from C by its build script, unused at runtime here since VISIONOS needs no player JS) links in statically too.
FROM rust:1-alpine AS build
# clang/cmake/make/g++: rquickjs's C build. gcompat: innertube-rs's build.rs runs the vendored protoc from
# protoc-bin-vendored, a glibc binary.
RUN apk add --no-cache musl-dev cmake clang perl make g++ git gcompat
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# Cache mounts only speed up local rebuilds; a plain `docker build` on a clean CI runner fills them from scratch.
# --locked: the image is built from exactly the versions that were tested.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked && cp target/release/innertube-service /innertube-service

FROM alpine:3.21
# wget (busybox, already in the base) is enough for a compose healthcheck on /health. No CA bundle needed: reqwest's
# rustls-tls carries its own roots.
COPY --from=build /innertube-service /usr/local/bin/innertube-service
USER nobody
EXPOSE 8080
ENTRYPOINT ["innertube-service"]
