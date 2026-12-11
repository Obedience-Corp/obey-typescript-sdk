#!/usr/bin/env bash
# Checks that the committed tree is publishable. It never publishes and never logs in.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain)" ] || { echo 'commit or stash every change first: the check packs the committed tree' >&2; exit 1; }
command -v docker >/dev/null || { echo 'Docker is required; start Docker/Colima then retry just release check' >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo 'Docker daemon unavailable; start Docker/Colima then retry' >&2; exit 1; }
image=${OBEY_SDK_NODE_IMAGE:-node:24-bookworm}
head=$(git rev-parse HEAD)
name=$(node -p 'require("./package.json").name')
version=$(node -p 'require("./package.json").version')
printf 'Checking %s@%s at %s in %s (networked for npm ci; no credentials mounted)\n' "$name" "$version" "$head" "$image"

# git archive holds only committed files: no dist/, node_modules or local edits.
git archive --format=tar HEAD | docker run -i --init --rm --read-only \
 --tmpfs /tmp:rw,exec,nosuid,nodev,size=1g \
 -e HOME=/tmp/home -e npm_config_cache=/tmp/npm-cache -e npm_config_update_notifier=false \
 "$image" bash -c '
set -euo pipefail
mkdir -p "$HOME" /tmp/src && cd /tmp/src && tar -xf -
[ ! -e dist ] || { echo "committed tree contains dist/" >&2; exit 1; }
npm ci --ignore-scripts --no-audit --no-fund >/dev/null
node scripts/check-package.mjs
# Runs prepublishOnly (the same check) and prepack, then reports what would upload.
if ! npm publish --dry-run >/tmp/publish.log 2>&1; then cat /tmp/publish.log >&2; echo "npm publish --dry-run failed" >&2; exit 1; fi
grep -E "package check|notice (name|version|filename|total files|package size|unpacked size|shasum)|Publishing to" /tmp/publish.log
'
printf '\nThe tree is publishable. To publish, an owner of the @obedience-corp npm scope runs, from a clean\ncheckout of %s:\n\n  npm ci\n  npm publish\n\nSee docs/releasing.md. Nothing was published.\n' "$head"
