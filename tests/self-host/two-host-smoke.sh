#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
HIVE_GUEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/hive-guests-XXXXXXXX")
export HIVE_GUEST_ROOT
trap 'python3 -c "import os, shutil; shutil.rmtree(os.environ[\"HIVE_GUEST_ROOT\"])"' EXIT
bash tests/self-host/guest.sh prepare
cd runners/claude
HIVE_WORKER_TEST_MODE=guest node --test test/remote.test.ts
