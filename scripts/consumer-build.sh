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
# The package's own prepack builds dist/, exactly as npm pack and npm publish do from a clean checkout.
[ ! -e /tmp/src/dist ] || { echo 'source tree unexpectedly has dist/ before pack' >&2; exit 1; }
(cd /tmp/src && npm pack --json --offline --cache /tmp/empty-cache --pack-destination /tmp/pack >/tmp/pack/pack.json)
tarball=/tmp/pack/$(node -p 'require("/tmp/pack/pack.json")[0].filename')

mkdir /tmp/pack/unpacked
tar -C /tmp/pack/unpacked -xzf "$tarball"
# The same check prepublishOnly runs before any npm publish.
(cd /tmp/src && node scripts/check-package.mjs /tmp/pack/unpacked/package)
printf 'packed %s from a tree with no dist/\n' "$(basename "$tarball")"
# The guard must refuse a tarball without built code, with a stray file, or marked private.
refuses() {
  rm -rf /tmp/pack/bad && cp -R /tmp/pack/unpacked/package /tmp/pack/bad && "$@"
  if (cd /tmp/src && node scripts/check-package.mjs /tmp/pack/bad >/dev/null 2>&1); then
    echo "package check accepted a broken tarball: $*" >&2
    exit 1
  fi
}
refuses rm /tmp/pack/bad/dist/index.js
refuses touch /tmp/pack/bad/.env
refuses node -e 'const f="/tmp/pack/bad/package.json",p=require(f);p.private=true;require("fs").writeFileSync(f,JSON.stringify(p))'
printf 'package check refuses missing dist/index.js, an unexpected file and private: true\n'

cp "$tarball" /tmp/work/sdk.tgz
mkdir /tmp/work/basic
cp /sdk/test/consumer/basic/package.json /sdk/test/consumer/basic/tsconfig.json /sdk/test/consumer/basic/main.ts /tmp/work/basic/
cd /tmp/work/basic
npm install --offline --no-audit --no-fund --cache /tmp/empty-cache --ignore-scripts >/dev/null
if [ "$(ls node_modules | grep -v '^\.' )" != "@obedience-corp" ] || [ "$(ls node_modules/@obedience-corp)" != obey-sdk ]; then
  echo "unexpected consumer dependencies: $(ls -A node_modules)" >&2
  exit 1
fi
want=$(node -p 'require("/sdk/package.json").version')
got=$(node -p 'require("./node_modules/@obedience-corp/obey-sdk/package.json").version')
[ "$got" = "$want" ] || { echo "consumer installed $got, want $want" >&2; exit 1; }
printf 'installed %s offline with an empty cache: only @obedience-corp/obey-sdk\n' "$got"

mkdir -p node_modules/@types
ln -s /tools/node_modules/@types/node node_modules/@types/node
ln -s /tools/node_modules/undici-types node_modules/undici-types
"$tsc" -p tsconfig.json
printf 'strict consumer type-check passed (skipLibCheck false, @types/node)\n'
# The same strict consumer under each module resolution mode.
for mode in "node16 node16" "nodenext nodenext" "esnext bundler"; do
  set -- $mode
  "$tsc" -p tsconfig.json --module "$1" --moduleResolution "$2"
  printf 'type-check passed with module %s, moduleResolution %s\n' "$1" "$2"
done
if node10=$("$tsc" -p tsconfig.json --module commonjs --moduleResolution node10 2>&1); then
  printf 'type-check passed with moduleResolution node10\n'
else
  printf 'moduleResolution node10 rejected by TypeScript %s: %s\n' "$("$tsc" --version | cut -d" " -f2)" "$(printf '%s' "$node10" | head -1)"
fi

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

# Every README sample and every file in examples/: strict type-check against the installed
# package, then run against the fake obey placed on PATH as `obey`.
cp -R /sdk/examples /tmp/work/basic/examples
cp /sdk/test/consumer/examples/tsconfig.json /tmp/work/basic/tsconfig.samples.json
samples=$(node /sdk/test/consumer/examples/readme-samples.mjs /sdk/README.md /tmp/work/basic/readme)
"$tsc" -p tsconfig.samples.json
printf 'type-checked %s README samples and %s examples\n' "$samples" "$(ls examples/*.ts | wc -l | tr -d ' ')"
node /sdk/test/consumer/examples/plan.ts >/tmp/work/samples-plan.json
mkdir -p /tmp/bin
printf '#!/bin/sh\nexec node /fake/fake-obey.mjs "$@"\n' >/tmp/bin/obey
chmod +x /tmp/bin/obey
run_sample() {
  out=$(PATH=/tmp/bin:$PATH FAKE_OBEY_PLAN=/tmp/work/samples-plan.json OBEY_CAMP=c1 OBEY_PROVIDER=p OBEY_MODEL=m \
    JOB_STATE=/tmp/work/job.json node "$1") || { echo "$1 failed: $out" >&2; exit 1; }
  printf '  %s: %s\n' "$1" "$(printf '%s' "$out" | tr '\n' '|')"
}
for sample in readme/*.ts examples/*.ts; do
  run_sample "$sample"
done
# A restarted job reopens its saved session and resends with its saved key.
printf '{"prompt":"p","key":"saved-key","session":{"campId":"c1","sessionId":"s1"}}' >/tmp/work/job.json
run_sample examples/durable-job.ts
[ ! -e /tmp/work/job.json ] || { echo 'durable-job left its state behind' >&2; exit 1; }
printf 'ran every README sample and example against the fake obey\n'
printf 'consumer lane passed\n'
