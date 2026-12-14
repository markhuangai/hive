FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /opt/hive/runner
COPY package.json package-lock.json CLAUDE-AGENT-SDK-LICENSE.md ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
 && node -e 'const sdk = require("./node_modules/@anthropic-ai/claude-agent-sdk/package.json"); const binary = "@anthropic-ai/claude-agent-sdk-linux-" + process.arch; const cli = require("node:child_process").execFileSync(require.resolve(binary + "/claude"), ["--version"], {encoding:"utf8"}); if (!process.report.getReport().header.glibcVersionRuntime || require(binary + "/package.json").version !== sdk.version || !cli.startsWith(sdk.claudeCodeVersion + " ")) throw Error("Mismatched SDK binary");' \
 && npm cache clean --force
COPY src/ src/
RUN install -d -o 10001 -g 10001 -m 0770 /run/hive
USER 0:10001
CMD ["node", "src/main.ts"]
