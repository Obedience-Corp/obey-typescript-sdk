#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image=${OBEY_SDK_NODE_IMAGE:-node:24-bookworm}
command -v docker >/dev/null || { echo 'Docker is required; start Docker/Colima then retry just test consumer' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'Docker daemon unavailable; start Docker/Colima then retry' >&2; exit 1; }
typescript=$(node -p 'require("./package.json").devDependencies.typescript')
types_node=$(node -p 'require("./package.json").devDependencies["@types/node"]')
tools=$(docker volume create)
trap 'docker volume rm "$tools" >/dev/null' EXIT
printf 'Image: %s\nTools: typescript@%s @types/node@%s (fetched into a throwaway volume; the SDK install itself is offline)\n' "$image" "$typescript" "$types_node"
docker run --init --rm --read-only \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/home -e npm_config_cache=/tmp/npm-cache -v "$tools:/tools" \
 "$image" bash -c 'set -e; mkdir -p "$HOME"; cd /tools; npm init -y >/dev/null; npm install --no-audit --no-fund --save-exact "typescript@$1" "@types/node@$2" >/dev/null; ls node_modules/@typescript' tools "$typescript" "$types_node"
docker run --init --rm --read-only --network=none \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/home -e OBEY_SDK_TEST_CONTAINER=1 \
 -v "$PWD:/sdk:ro" -v "$tools:/tools:ro" -v "$PWD/test/process/fake-obey.mjs:/fake/fake-obey.mjs:ro" \
 "$image" bash /sdk/scripts/consumer-build.sh
