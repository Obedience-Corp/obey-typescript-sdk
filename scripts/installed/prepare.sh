#!/usr/bin/env bash
set -euo pipefail
[ "${OBEY_SDK_TEST_CONTAINER:-}" = 1 ] && [ -f /.dockerenv ] || { echo 'Disposable Docker fixture required' >&2; exit 2; }
[ "$(id -u)" != 0 ] || { echo 'Non-root fixture user required' >&2; exit 2; }
mkdir -p "$HOME/.local/bin" /evidence
if command -v obey >/dev/null; then echo 'Fixture is not fresh: Obey exists before installation' >&2; exit 1; fi

# Candidate SDK: build and pack the read-only source; the consumer installs only the tarball.
src=/demo/sdk-src
mkdir -p "$src" /demo/pack
tar -C /sdk --exclude=./node_modules --exclude=./dist --exclude=./.git --exclude=./.test-output -cf - . | tar -C "$src" -xf -
(cd "$src" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)
# prepack builds dist/, the same path the consumer lane and npm publish take.
(cd "$src" && npm pack --json --pack-destination /demo/pack >/demo/pack/pack.json)
tarball=/demo/pack/$(node -p 'require("/demo/pack/pack.json")[0].filename')
cp "$tarball" /demo/sdk.tgz
sha256sum /demo/sdk.tgz | sed 's|/demo/sdk.tgz|sdk.tgz|' > /evidence/sdk-package.sha256

consumer=/demo/consumer
mkdir -p "$consumer"
cp /sdk/test/consumer/installed/package.json /sdk/test/consumer/installed/tsconfig.json /sdk/test/consumer/installed/*.ts "$consumer/"
cd "$consumer"
npm install --offline --no-audit --no-fund --ignore-scripts >/dev/null
if [ "$(ls node_modules | grep -v '^\.')" != "@obedience-corp" ] || [ "$(ls node_modules/@obedience-corp)" != obey-sdk ]; then
 echo "unexpected consumer dependencies: $(ls -A node_modules)" >&2
 exit 1
fi
cmp /sdk/LICENSE node_modules/@obedience-corp/obey-sdk/LICENSE || { echo 'installed SDK lacks the source LICENSE' >&2; exit 1; }
mkdir -p node_modules/@types
ln -s "$src/node_modules/@types/node" node_modules/@types/node
ln -s "$src/node_modules/undici-types" node_modules/undici-types
"$src/node_modules/.bin/tsc" -p tsconfig.json
printf 'Consumer installed the packed SDK only and passed a strict type-check\n'
node --test fixture.test.ts lifecycle.test.ts
printf '%s\n' "revision=$SDK_SOURCE_REVISION" "dirty=$SDK_SOURCE_DIRTY" > /evidence/sdk-source.txt
node --version > /evidence/node-version.txt

curl --fail --silent --show-error --location --retry 3 --connect-timeout 15 --max-time 120 \
 https://raw.githubusercontent.com/Obedience-Corp/festival/main/install.sh -o /demo/festival-install.sh
VERSION="${FESTIVAL_VERSION:-latest}" INSTALL_DIR="$HOME/.local/bin" \
 bash /demo/festival-install.sh --no-shell > /evidence/festival-bootstrap.log 2>&1
festival version > /evidence/festival-version.txt
camp --version > /evidence/camp-version.txt
sha256sum "$HOME/.local/bin/festival" > /evidence/festival-binary.sha256
printf 'Released Festival prepared; Obey is not installed yet.\n'
