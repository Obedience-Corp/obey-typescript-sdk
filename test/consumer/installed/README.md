# Public installed-binary consumer

Run from the repository root:

```sh
just test installed
```

The driver packs the candidate SDK and installs only that tarball into this
independent application. It then bootstraps released Festival and installs
stable Obey from the verified official marketplace. The check runs the real
daemon with an isolated camp and a deterministic OpenAI-compatible loopback
provider that uses a dummy key. All configuration, sockets, databases and child
processes stay inside a disposable non-root Docker container. Only evidence is
exported, and the driver removes its own container on success or failure.

The application requires both `OBEY_SDK_TEST_CONTAINER=1` and Docker's
isolation marker before any fixture write. Do not run it directly on the host.
`lifecycle.test.ts` has the same guards.

What it checks:

- **Discovery:** typed provider and model catalogs, metadata-only inventory,
  selected refresh, requirement refusal, and no discovery sessions or inference.
- **One-shot execution and cleanup:** verified through SDK results and
  independent CLI readbacks.
- **Persistent execution:** create, send, wait, same-key deduplication, state
  and stop when the release advertises it; a typed refusal with no mutation
  otherwise. It never treats an absent capability as success.
- **Session timers:** list on two clients, cancel, `not_found`, and a 2 second
  prompt timer delivered to the client as a `timer_fired` event.
- **Approve:** a supervised tool call approved through `respondApproval`.
- **Cancel:** a held turn cancelled through `turn.cancel`.
- **Daemon unavailable:** after its own daemon stops, discovery and runs fail
  with a typed error and the daemon is not started automatically.

Settings:

- `FESTIVAL_VERSION` selects the bootstrap version (`latest` by default).
- `OBEY_EXPECT_VERSION` fails the run unless Festival installed that version.
- `OBEY_REQUIRE_PERSISTENT=1` fails when stable Obey lacks the persistent APIs.
- `OBEY_SDK_INSTALLED_OUTPUT` selects the evidence directory
  (`.test-output/installed` by default).

See [integration evidence](../../../docs/integration-evidence.md).
