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

There is no client API yet. The planned public API is a client with one-shot
prompts, streaming, and daemon-owned sessions and turns, matching the Go SDK.

## Requirements

- Node.js 24 or newer.
- `just` and npm for development.

## Development

```sh
just setup              # npm ci
just build              # compile src/ to dist/
just lint               # type-check, format and lint checks
just test conformance   # verify the vendored corpus against its manifest
```

The package is ESM-only and has no runtime dependencies.

## Conformance corpus

`test/conformance/` is copied from `obey-go-sdk`. The source commit is
recorded in `test/conformance/source.json`. Do not edit fixtures by hand:
`just conformance check` fails if any file differs from `manifest.json`, if a
manifest entry is missing, or if an extra fixture is present.

See [docs/compatibility.md](docs/compatibility.md) for supported versions.
