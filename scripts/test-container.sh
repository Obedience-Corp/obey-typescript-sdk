#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:?expected process}
case "$mode" in
 process) pattern=${OBEY_SDK_PROCESS_PATTERN:-'test/process/**/*.test.ts'} ;;
 *) echo 'expected process' >&2; exit 2 ;;
esac
image=${OBEY_SDK_NODE_IMAGE:-node:24-bookworm}
printf 'Process selector: %s\nImage: %s\n' "$pattern" "$image"
command -v docker >/dev/null || { echo 'Docker is required; start Docker/Colima then retry just test process' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'Docker daemon unavailable; start Docker/Colima then retry' >&2; exit 1; }
docker run --init --rm --read-only --network=none \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/sdk-home -e TMPDIR=/tmp/scratch \
 -e OBEY_SDK_TEST_CONTAINER=1 -v "$PWD:/workspace:ro" -w /workspace \
 "$image" bash -c 'set -e; mkdir -p "$HOME" "$TMPDIR"; node --version; exec node --test --test-concurrency=1 "$1"' sdk "$pattern"
