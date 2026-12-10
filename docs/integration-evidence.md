# Integration evidence

## Public installed-release check

`just test installed` mirrors the Go SDK's installed lane. It builds and packs
the candidate SDK from the read-only source and installs only that tarball into
a clean, independent Node.js consumer (`test/consumer/installed`). The consumer
must have exactly one dependency, the SDK, and must pass a strict type-check
with `skipLibCheck` off. The tarball tests the current source; it is not a
published SDK version.

Released Festival installs stable Obey from its verified official marketplace
in a disposable, non-root Docker container. The test records installer
receipts, marketplace verification, versions, source provenance and hashes of
the executable and the packed SDK in `.test-output/installed/`. Runtime
sockets and databases stay inside the container. The only provider is an
in-process OpenAI-compatible loopback fixture with a dummy key. The lane needs
network access for npm and for the public Festival and Obey downloads. It
needs no model credentials and no private checkout.

The image is `node:24-bookworm` plus `python3` for the Go lane's receipt
check, which is reused unchanged (`scripts/installed/verify-install.py`,
`install-obey.sh`).

Assertions:

- **Discovery:** metadata-only provider inventory with zero endpoint
  requests; selected model IDs with unknown capabilities preserved; exactly
  one fetch for an explicit refresh; structured preflight; tools-off and live
  requirements reported unsupported. Discovery must leave the session set
  empty and the inference count at zero.
- **One-shot run:** the exact prompt response, the negotiated protocol, exact
  session and camp identity, one provider request, and an independent CLI
  readback of one turn with the session stopped.
- **Persistent operations, when advertised:** `createSession`, `send` and
  `wait`, same-key deduplication, `state` and an explicit `stop`. Otherwise
  the check requires a typed `unsupported_protocol` refusal, identical session
  sets before and after, and no additional provider request.
- **Daemon unavailable:** after it stops its own daemon, provider discovery
  must return a typed `daemon_unavailable` and a run must fail typed, without
  automatic daemon startup or another provider request.

To certify a specific release:

```sh
FESTIVAL_VERSION=0.3.43 OBEY_EXPECT_VERSION=0.13.0 just test installed
```

The expected version must match the Festival receipt before the daemon starts,
and the installed executable's version must match that receipt. A mismatch
fails instead of silently certifying another release. Record
`installed-release.json` and `sdk-report.json` together to tie installation
provenance to behavior.

This proves orchestration against the public daemon with a loopback provider.
It does not prove external model quality, live event fidelity or tools-off
enforcement.
