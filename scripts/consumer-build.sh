#!/usr/bin/env bash
# Runs inside the disposable container with no network. /sdk is the read-only source,
# /tools holds only TypeScript and @types/node, /fake is the fake obey executable.
set -euo pipefail
[ "${OBEY_SDK_TEST_CONTAINER:-}" = 1 ] || { echo 'consumer lane requires the isolated container' >&2; exit 1; }
mkdir -p "$HOME" /tmp/src /tmp/pack /tmp/work /tmp/empty-cache
tsc=/tools/node_modules/.bin/tsc
node --version
"$tsc" --version

tar -C /sdk --exclude=./node_modules --exclude=./dist --exclude=./.git -cf - . | tar -C /tmp/src -xf -
ln -s /tools/node_modules /tmp/src/node_modules
(cd /tmp/src && "$tsc" -p tsconfig.build.json)
(cd /tmp/src && npm pack --silent --offline --cache /tmp/empty-cache --pack-destination /tmp/pack >/tmp/pack/name)
tarball=/tmp/pack/$(cat /tmp/pack/name)

tar -tzf "$tarball" | sed 's|^package/||' | sort >/tmp/pack/actual.txt
{
  printf '%s\n' package.json README.md LICENSE
  (cd /tmp/src/src && find . -name '*.ts' | sed 's|^\./||; s|\.ts$||') | while read -r module; do
    printf 'dist/%s.js\ndist/%s.js.map\ndist/%s.d.ts\ndist/%s.d.ts.map\n' "$module" "$module" "$module" "$module"
  done
} | sort >/tmp/pack/expected.txt
if ! diff -u /tmp/pack/expected.txt /tmp/pack/actual.txt; then
  echo 'packed file list differs from the expected dist/ set' >&2
  exit 1
fi
mkdir /tmp/pack/unpacked
tar -C /tmp/pack/unpacked -xzf "$tarball" package/LICENSE package/package.json
cmp /sdk/LICENSE /tmp/pack/unpacked/package/LICENSE || { echo 'packed LICENSE differs from the source LICENSE' >&2; exit 1; }
license=$(node -p 'require("/tmp/pack/unpacked/package/package.json").license')
[ "$license" = Apache-2.0 ] || { echo "packed package.json license is $license" >&2; exit 1; }
printf 'packed %s: %s files, only package.json, README.md, LICENSE (Apache-2.0) and dist/\n' "$(basename "$tarball")" "$(wc -l </tmp/pack/actual.txt | tr -d ' ')"

cp "$tarball" /tmp/work/sdk.tgz
mkdir /tmp/work/basic
cp /sdk/test/consumer/basic/package.json /sdk/test/consumer/basic/tsconfig.json /sdk/test/consumer/basic/main.ts /tmp/work/basic/
cd /tmp/work/basic
npm install --offline --no-audit --no-fund --cache /tmp/empty-cache --ignore-scripts >/dev/null
if [ "$(ls node_modules | grep -v '^\.' )" != "@obedience-corp" ] || [ "$(ls node_modules/@obedience-corp)" != obey-sdk ]; then
  echo "unexpected consumer dependencies: $(ls -A node_modules)" >&2
  exit 1
fi
printf 'installed offline with an empty cache: only @obedience-corp/obey-sdk\n'

mkdir -p node_modules/@types
ln -s /tools/node_modules/@types/node node_modules/@types/node
ln -s /tools/node_modules/undici-types node_modules/undici-types
"$tsc" -p tsconfig.json
printf 'strict consumer type-check passed (skipLibCheck false, @types/node)\n'

cat >/tmp/work/plan.json <<'PLAN'
{
  "doctor": {"lines": ["{\"schema\":\"obey.doctor\",\"version\":1,\"status\":\"pass\",\"capabilities\":{\"session_run\":{\"protocol\":\"obey.session.run\",\"versions\":[1]}}}"]},
  "doctor --capabilities-only": {"lines": ["{\"schema\":\"obey.doctor\",\"version\":3,\"status\":\"unknown\",\"capabilities\":{\"provider_list\":{\"protocol\":\"obey.providers.list\",\"versions\":[1]}}}"]},
  "providers": {"lines": ["{\"schema\":\"obey.providers.list\",\"version\":1,\"observed_at\":\"2026-10-30T00:00:00Z\",\"daemon_version\":\"0.5.0\",\"providers\":[{\"id\":\"profile-a\",\"type\":\"openai\",\"revision\":\"r1\",\"enabled\":true,\"health\":\"unknown\"}],\"diagnostics\":[]}"]},
  "run": {"lines": [
    "{\"protocol\":\"obey.session.run\",\"version\":1,\"type\":\"session_created\",\"session_id\":\"s1\",\"campaign_id\":\"c1\"}",
    "{\"protocol\":\"obey.session.run\",\"version\":1,\"type\":\"assistant_content\",\"session_id\":\"s1\",\"content\":\"Done\",\"final\":true}",
    "{\"protocol\":\"obey.session.run\",\"version\":1,\"type\":\"usage\",\"session_id\":\"s1\",\"input_tokens\":3,\"output_tokens\":2,\"cached_tokens\":9007199254740993,\"latency_ms\":12}",
    "{\"protocol\":\"obey.session.run\",\"version\":1,\"type\":\"terminal\",\"session_id\":\"s1\",\"status\":\"completed\"}"
  ]}
}
PLAN
output=$(node main.ts /fake/fake-obey.mjs /tmp/work/plan.json)
printf 'example output: %s\n' "$output"
expected='{"protocols":["session_run"],"text":"Done","cachedTokens":"9007199254740993","kinds":["session_created","completion","activity","terminal"],"providers":["profile-a"],"closedCode":"closed_client"}'
[ "$output" = "$expected" ] || { echo "unexpected example output, want $expected" >&2; exit 1; }
printf 'consumer lane passed\n'
