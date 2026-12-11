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

Once the version in `package.json` is on npm, the dry run fails with "You
cannot publish over the previously published versions" after the package
check passes. That is expected on `main` between releases; it passes again
after the next version bump.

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
its links to `docs/`, `examples/` and LICENSE. GitHub renders them as they are.
npm does not ship `docs/` or `examples/`; npmjs.com rewrites relative paths
from the `repository` field, images to
`https://raw.githubusercontent.com/Obedience-Corp/obey-typescript-sdk/HEAD/<path>`
and links to `https://github.com/Obedience-Corp/obey-typescript-sdk/blob/HEAD/<path>`.
Because they point at `HEAD`, a moved or renamed file breaks the published
page for every version, so keep these paths stable. The README text itself is
the one in the published tarball and changes on npm only with the next
publish.

## Release history

- **0.3.1** (2026-12-11). The first publish. The annotated tag `v0.3.1` was
  pushed on `4a5612c` before the publish, after `just release check` passed on
  that commit, rather than after it as described above. An owner then
  published it; the registry's shasum
  `c7ef1527b657b3c17105e5714cf55a991344645a` matches the dry-run tarball. A
  GitHub Release was created for the tag. 0.3.0 was prepared but never
  published.

## Provenance

Provenance attestations (`npm publish --provenance`) need a supported CI
provider with OIDC, such as GitHub Actions. A manual publish cannot produce
them, so releases have no provenance until a release workflow exists.
