#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image=${OBEY_SDK_NODE_IMAGE:-node:24-bookworm}
command -v docker >/dev/null || { echo 'Docker is required; start Docker/Colima then retry just test consumer' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'Docker daemon unavailable; start Docker/Colima then retry' >&2; exit 1; }
tools=$(docker volume create)
trap 'docker volume rm "$tools" >/dev/null' EXIT
printf 'Image: %s\nTools: npm ci from package-lock.json into a throwaway volume (networked); the SDK pack, install and run are offline\n' "$image"
docker run --init --rm --read-only \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/home -e npm_config_cache=/tmp/npm-cache \
 -v "$PWD/package.json:/lock/package.json:ro" -v "$PWD/package-lock.json:/lock/package-lock.json:ro" -v "$tools:/tools" \
 "$image" bash -c 'set -e; mkdir -p "$HOME"; cp /lock/package.json /lock/package-lock.json /tools/; cd /tools; npm ci --ignore-scripts --no-audit --no-fund >/dev/null; printf "typescript %s, @types/node %s\n" "$(node -p "require(\"./node_modules/typescript/package.json\").version")" "$(node -p "require(\"./node_modules/@types/node/package.json\").version")"'
docker run --init --rm --read-only --network=none \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/home -e OBEY_SDK_TEST_CONTAINER=1 \
 -v "$PWD:/sdk:ro" -v "$tools:/tools:ro" -v "$PWD/test/process/fake-obey.mjs:/fake/fake-obey.mjs:ro" \
 "$image" bash /sdk/scripts/consumer-build.sh
