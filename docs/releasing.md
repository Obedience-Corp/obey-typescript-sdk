# Release the SDK

Releases are published to npm by hand as `@obedience-corp/obey-sdk`. There is
no release workflow. The Apache-2.0 LICENSE must ship in the package.

## Prepare

1. Verify against the current public Obey release with `just test installed`
   and record the result in `docs/integration-evidence.md`. Claim only what the
   run shows.
2. Set the version in `package.json` and the lockfile
   (`npm version <x.y.z> --no-git-tag-version`), and add a section to
   `docs/release-notes.md`. Keep the README, `docs/compatibility.md` and the
   platform claims consistent with the evidence.
3. Run `just lint`, `just test unit`, `just test conformance`,
   `just test process` and `just test consumer`. Merge the reviewed change to
   `main`.

## Check

From a clean checkout of `main`:

```sh
just release check
```

This copies the committed tree into a disposable container, installs the
locked development dependencies, packs it (`prepack` builds `dist/`), checks
the packed files, and runs `npm publish --dry-run`. It prints the publish
command and never publishes or logs in.

## Publish

You need to be logged in to npm (`npm login`) as an owner of the
`@obedience-corp` scope. From the same clean checkout:

```sh
npm ci
npm publish
```

`publishConfig.access` is `public`, because a scoped package is restricted by
default. `prepublishOnly` runs `scripts/check-package.mjs`, which packs the
tree and stops the publish if the tarball is missing built code or LICENSE,
ships unexpected files, has source maps that point at unshipped sources, or is
marked private. It is a content check, not a lock: an owner can still publish
whatever passes it.

Then tag the published commit (`git tag -a v<x.y.z>` and push the tag) and
check the result from a clean directory with
`npm view @obedience-corp/obey-sdk@<x.y.z>`.

npm versions are immutable. To correct a published release, fix `main` and
publish a new version; deprecate the bad one with `npm deprecate` if needed.

## README links and banner

The README uses relative paths for the banner (`docs/images/banner.jpg`) and for
its links to `docs/`, `examples/` and LICENSE. GitHub renders them for anyone
who can see the repository. npm does not ship `docs/` or `examples/`; when
npmjs.com renders the README it rewrites relative paths from the `repository`
field. Observed on the chalk package page: `media/logo.svg` became
`https://raw.githubusercontent.com/chalk/chalk/HEAD/media/logo.svg` and relative
links became `https://github.com/chalk/chalk/blob/HEAD/...`. For this package the
banner becomes
`https://raw.githubusercontent.com/Obedience-Corp/obey-typescript-sdk/HEAD/docs/images/banner.jpg`,
which only serves once the repository is public. Until then the npm page shows a
broken banner and the relative links lead to a 404. The npm version badge reads
"not found" until the first publish.

## Provenance

Provenance attestations (`npm publish --provenance`) need a supported CI
provider with OIDC, such as GitHub Actions. A manual publish cannot produce
them, so releases have no provenance until a release workflow exists.
