FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS web
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM rust:1.100.1-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85 AS compiled
ARG HIVE_BUILD_REVISION=development
WORKDIR /build/server
COPY --from=web /build/web/dist /build/web/dist
COPY server/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/server/target \
    cargo build --locked --release && install -m 0555 target/release/hive /hive && install -m 0555 target/release/hive-session /hive-session

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS dependencies
WORKDIR /opt/hive
COPY runners/claude/package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS codex-package
WORKDIR /build
COPY runners/claude/package*.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit && \
    install -m 0555 node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex /codex && \
    test "$(/codex --version)" = "codex-cli $(node -p 'require("./package.json").devDependencies["@openai/codex"]')"

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runtime
ARG HIVE_BUILD_REVISION=development
LABEL org.opencontainers.image.source="https://github.com/markhuangai/hive" \
      org.opencontainers.image.revision=$HIVE_BUILD_REVISION
WORKDIR /opt/hive
COPY --from=dependencies /opt/hive/node_modules ./node_modules
COPY runners/claude/package.json .
COPY runners/claude/src/contract.ts runners/claude/src/gateway.ts runners/claude/src/hive.ts runners/claude/src/http.ts runners/claude/src/native-stream.ts runners/claude/src/pricing.ts runners/claude/src/provider.ts runners/claude/src/tool-policy.ts runners/claude/src/vault.ts ./src/

FROM runtime AS worker
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates libcurl3-gnutls libexpat1 && \
    find /var/lib/apt/lists -mindepth 1 -delete && install -d -m 0755 /var/lib/hive-tools
COPY installers/ ./installers/
COPY --from=compiled /hive-session /bin/hive-session
COPY runners/claude/src/attempts.ts runners/claude/src/installers.ts runners/claude/src/local-tool.ts runners/claude/src/remote.ts runners/claude/src/session.ts ./src/
RUN printf '%s' "$HIVE_BUILD_REVISION" > revision
ENTRYPOINT ["node","src/remote.ts"]

FROM worker AS claude
LABEL ai.hive.variant="claude"
ENV HIVE_HARNESS=claude
RUN apt-get update && apt-get install -y --no-install-recommends gnupg gpgv jq coreutils && \
    find /var/lib/apt/lists -mindepth 1 -delete && install -d -m 0755 /usr/local/share/hive-cli
COPY scripts/install-claude.sh /opt/hive/install-claude.sh

FROM worker AS codex
LABEL ai.hive.variant="codex"
ENV HIVE_HARNESS=codex
COPY --from=codex-package /codex /usr/local/bin/codex
COPY runners/claude/CODEX-LICENSE runners/claude/CODEX-NOTICE /usr/share/doc/codex/

FROM runtime AS server
LABEL ai.hive.variant="server"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && find /var/lib/apt/lists -mindepth 1 -delete && \
    install -d -m 0700 -o 10001 -g 10001 /data /snapshots && \
    install -d -m 0770 -o 10001 -g 10001 /run/hive /run/workers
COPY --from=compiled /hive /usr/local/bin/hive
COPY runners/claude/src/main.ts runners/claude/src/health.ts ./src/
USER 10001:10001
ENV HIVE_DATA_DIR=/data
ENTRYPOINT ["hive"]
CMD ["serve"]
