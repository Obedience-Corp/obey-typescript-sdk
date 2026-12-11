# Development

Requires Node.js 24 and `just`.

```sh
just setup              # npm ci
just build              # compile src/ to dist/
just lint               # type-check, format and lint checks
just test unit          # in-memory unit tests for src/core
just test conformance   # verify the corpus manifest, then run every fixture
just test process       # spawn, backpressure, shutdown and discovery against a fake obey, in Docker
just test consumer      # pack from a clean tree via prepack, install offline into a strict consumer, run an example, in Docker
just test installed     # packed SDK against stable Obey installed by released Festival, in Docker (networked)
just release check      # pack the committed tree, check its files, npm publish --dry-run; never publishes
```

Releases are published by hand; see [releasing](releasing.md).

`test/conformance/` is a byte-exact copy of the Go SDK corpus; its source
commit is in `test/conformance/source.json`. Do not edit fixtures by hand:
`just conformance check` fails on any changed, missing or extra file. See
[compatibility](compatibility.md) for the fixture coverage.
