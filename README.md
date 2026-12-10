# obey-typescript-sdk

TypeScript SDK for the Obey daemon. It drives the installed `obey` CLI as a
subprocess and decodes its versioned JSON and NDJSON output. It is the
TypeScript counterpart of
[obey-go-sdk](https://github.com/Obedience-Corp/obey-go-sdk) and follows the
same behavior contract.

## Status

Pre-release. Nothing is published and the package is marked private.

What exists today:

- The repository scaffold: package manifest, TypeScript and Biome
  configuration, `just` recipes.
- A byte-exact copy of the Go SDK conformance corpus in `test/conformance/`,
  with a recipe that checks every file against the manifest hashes.
- `src/core/`: the pure protocol core. It decodes and validates CLI records,
  builds results and errors, decodes capability and turn documents, builds the
  `obey run` argument list and splits NDJSON bytes. It imports nothing from
  `node:` and creates no timers.
- Public exports: the value types, `ObeyError`, `isObeyError` and
  `toJSONSafe`.

There is no client API yet: nothing spawns the CLI. The planned public API is
a client with one-shot prompts, streaming, and daemon-owned sessions and
turns, matching the Go SDK.

## Integers

Integer fields are validated against their original JSON text and are never
rounded; a fraction or exponent is a `protocol_error`. Raw fields hold the
exact text the CLI wrote. Fields that are 64-bit on the wire (token counts,
cost ticks, sequences, cursors, turn and snapshot versions, drop counts) are
`bigint`. Fields that are 32-bit on the wire (queue positions, daemon codes),
protocol and report versions, and millisecond durations are `number`; a value
outside the safe-integer range there is a `protocol_error`. This typing is
pending owner confirmation and may change before 0.1.

`JSON.stringify` throws on `bigint`; `toJSONSafe(value)` renders them as
decimal strings.

## Requirements

- Node.js 24 or newer.
- `just` and npm for development.

## Development

```sh
just setup              # npm ci
just build              # compile src/ to dist/
just lint               # type-check, format and lint checks
just test unit          # in-memory unit tests for src/core
just test conformance   # verify the corpus manifest, then run every fixture
```

The package is ESM-only and has no runtime dependencies.

## Conformance corpus

`test/conformance/` is copied from `obey-go-sdk`. The source commit is
recorded in `test/conformance/source.json`. Do not edit fixtures by hand:
`just conformance check` fails if any file differs from `manifest.json`, if a
manifest entry is missing, or if an extra fixture is present.

See [docs/compatibility.md](docs/compatibility.md) for supported versions.
