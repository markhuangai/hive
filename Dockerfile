FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM rust:1.100.1-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS server
WORKDIR /build/server
COPY --from=web /build/web/dist /build/web/dist
COPY server/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/server/target \
    cargo build --locked --release && install -m 0555 target/release/hive /hive

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN install -d -m 0700 -o 10001 -g 10001 /data /snapshots && install -d -m 0770 -o 10001 -g 10001 /run/hive
COPY --from=server /hive /usr/local/bin/hive
USER 10001:10001
ENV HIVE_DATA_DIR=/data
ENTRYPOINT ["hive"]
CMD ["serve"]
