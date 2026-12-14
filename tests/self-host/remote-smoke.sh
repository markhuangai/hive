#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../runners/claude"
HIVE_WORKER_TEST_MODE=compose node --test test/remote.test.ts
