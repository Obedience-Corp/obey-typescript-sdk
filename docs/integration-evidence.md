# Integration evidence

## Pools on Obey 0.15.0, native macOS, 2026-12-21

The built SDK from this release branch (source identical to `94a758c`) ran
natively on macOS arm64 with Node.js 26, against the published Obey 0.15.0
macOS arm64 binary, byte-identical to the one in the public release archive.
The daemon was a separate, isolated instance with its own home, socket and
data directory, configured with one pool, `smokepool`: a single local Ollama
member, `local`, with a 32768 token context and 2 slots. Inference ran on the
local model only.

- **`pools("smokepool")`** returned member `local`, up, 2 slots, context
  32768.
- **`machines()`** succeeded with no paired machines.
- **`runPrompt` on the pool with a camp and `minContext: 8192`** completed
  with `poolMember` `local` and `node` `local`.
- **`runPrompt` with `minContext: 2000000`** was refused: no member's context
  holds it. The SDK rejected with `ObeyError` code `indeterminate_creation`.
- **`usageRollup({ since: "24h", by: ["machine"] })`** returned a row for
  machine `local`.
- **The same `runPrompt` without a camp** ran final-only on run protocol 1
  (`result.protocol.version` 1) and returned `poolMember` and `node` as empty
  strings. Obey's final-only output does not carry them, and the SDK chooses
  the live protocol 2 only when the run has a camp, from the call or the
  client.

Not run against a real daemon: `machineStatus` and any paired machine.

## Obey 0.15.0 installed-release verification, 2026-12-21

Clean SDK candidate `94a758c5fccce340c506af8e881f296e1fd3b20e` passed
`OBEY_EXPECT_VERSION=0.15.0 just test installed` on Linux arm64 (Docker on
macOS), with Node.js v24.24.0. The candidate was packed before the version
bump to 0.4.0; its tarball SHA-256 was
`be8d58b67372809911b8de16baaaf3a6506caba4cb82f45035609c854397bc62`, and the
consumer's four self-tests passed.

| Component | Version         | Provenance            |
| --------- | --------------- | --------------------- |
| Festival  | 0.3.46          | bootstrap: latest     |
| camp      | v0.23.0         | commit `5c081720d73c` |
| Obey      | 0.15.0 (stable) | commit `a4c2a762`     |

Obey came from verified `official-obey`, marketplace commit
`2d36e623135f329a9501b03f0a0cfa198819bbdc`, executable SHA-256
`2eec2eaeb9d054c83d69045e1401060da3bb8943450a190bd442bae5c72bfd3a`.

- **Capabilities and status.** The doctor document advertised 19 protocols,
  among them `obey.pools.status`, `obey.machines.list`,
  `obey.machines.status`, `obey.usage.rollup` and `obey.session.min_context`,
  each at version 1. `status()` reported 17 daemon features and version
  `0.15.0`, read from `daemon_version`.
- **Discovery, one-shot and persistent.** Discovery made no endpoint requests
  for inventory and left no sessions. `runPrompt` negotiated protocol v2,
  returned the exact fixture answer from one provider request and stopped its
  session. `createSession`, `send`, `wait`, a same-key resend that came back
  deduplicated, `state` and `stop` passed.
- **Session timers, approve and cancel.** As in the 0.13.0 run below: the 10
  minute timer was listed by two clients, cancelled, and a second cancel failed
  with `not_found`; the 2 second prompt timer fired 2.1 seconds after it was
  set and started no turn. `call_fixture_3` for `camp_command` was held for
  approval, approved and ran once. The cancelled turn reported
  `TURN_CANCELLED`.
- **Daemon unavailable.** Typed `daemon_unavailable`, no automatic start.

The provider fixture served 9 requests in total. Live events were advertised
but not verified by this lane.

This lane does not call `pools`, `machines`, `machineStatus`, `usageRollup`
or `minContext`, and serves no pool turn. The run below covers those calls.

## Native macOS with the host Obey, 2026-12-11

SDK source `a6151b2f4b5276d6b66b9184f9501376d8d0fe47` ran natively on macOS
26.5 (build 25F71), arm64, with Node.js v24.12.0. No container was involved.

| Component | Version           | Provenance                                                                                                    |
| --------- | ----------------- | ------------------------------------------------------------------------------------------------------------- |
| Obey CLI  | 0.12.0            | Obey installer, commit `fe532c26`, SHA-256 `ce007805e6cd7fe83391fa4d72a307bb6a64b834710729fca756878a931bc4cf` |
| Daemon    | development build | already running on the host; not restarted or reconfigured                                                    |

- **Process lane.** Unit 86/86 and conformance 71/71 (68 fixtures match the
  manifest), then the process suite against the fake `obey` three times,
  87/87 each, with `TMPDIR` in a scratch directory. A shell that ignores
  SIGTERM while a `sleep` descendant holds its stdout
  (`trap "" TERM; echo ready; sleep 5; true`, 0.5 s grace) closed in 501 to
  502 ms each run; the shell was reaped and the orphaned descendant was left
  to exit on its own.
- **Capabilities and status.** The 0.12.0 CLI advertised 13 protocols,
  session run v1 and v2 among them, and no session timers. `status()` read
  a non-empty version from `daemon_version` (a development build string) and
  19 daemon features.
- **Discovery.** Seven providers listed, each with `onDevice` undefined, as
  expected from a CLI that predates the field. `models` answered for every
  provider; two reported `timeout` and `authentication_failed` as typed
  states. `observe` with `follow` delivered 18 events in 4 seconds and ended
  `canceled` on abort.
- **One-shot and persistent**, on the local `ollama` provider with
  `lfm3-omni:latest`. `runPrompt` used protocol v2 and stopped its session.
  `streamPrompt` was live (`session_created`, `receipt`, `message_delta`,
  `completion`, `terminal`). `createSession`, `send` with an idempotency key,
  `wait`, a same-key resend that returned the same turn with `deduplicated`
  true, `state` (`TURN_COMPLETED`) and `stop` all passed.
- **Session timers.** `session.timers()` rejected with
  `unsupported_protocol` before running anything, since the CLI does not
  advertise `session_timers`.
- **Abort.** Aborting a `streamPrompt` signal after `session_created` failed
  the iteration with `canceled`; `result()` settled 7 ms later and the child,
  checked by PID, had been reaped.

Every session the run created was stopped. No other session, provider or
file under `~/.obey` was touched, and all inference ran on the local model.

## Obey 0.13.0 with timers, approve and cancel, 2026-12-10

Clean SDK candidate `4749914668e75b98c514884e4154cb77bfa6300c` passed
`just test installed` on Linux arm64 (Docker on macOS), with Node.js v24.22.2.
The packed tarball's SHA-256 was
`4adb033100c1a6d572b2d6d8608adf7deaaf125581f9b6c608c40f3bf0bec59b`, and the
consumer's four self-tests passed.

| Component | Version         | Provenance            |
| --------- | --------------- | --------------------- |
| Festival  | 0.3.43          | bootstrap: latest     |
| camp      | v0.22.0         | commit `25d1bd061394` |
| Obey      | 0.13.0 (stable) | commit `72756a38`     |

Obey came from verified `official-obey`, marketplace commit
`84151d79cfeb15a3d88f3a1367c5a1538743c5c8`, executable SHA-256
`21f233ece4ad242bf56e78aa358c9714d2eb7499b0a05419a28d7d612ce88549`.

- **Capabilities and status.** The doctor document advertised 14 protocols,
  including session timers v1 and v2. `status()` reported 17 daemon features
  and version `0.13.0`, read from `daemon_version`.
- **Discovery, one-shot and persistent.** As in the run below: protocol v2 for
  `runPrompt`, and create, send, wait, same-key deduplication, state and stop.
- **Session timers.** The model's 10 minute timer was listed identically by
  two clients, cancelled, and a second cancel failed with `not_found`. The 2
  second prompt timer arrived as `timer_fired` 2.1 seconds after it was set,
  with no turn and the prompt intact; no provider request followed and the
  stopped session read back with two turns.
- **Approve.** `call_fixture_3` for `camp_command` waited in
  `pendingApprovals()`, was approved, and the tool result reached the provider.
- **Cancel.** The held turn reported `TURN_CANCELLED`, `wait` failed with
  `canceled`, and `state` read `TURN_CANCELLED`.
- **Daemon unavailable.** Typed `daemon_unavailable`, no automatic start.

The provider fixture served 9 chat requests in total, every scripted step was
used, and no credentials or paid inference were involved.

## Obey 0.13.0 installed-release verification

Clean SDK candidate `d475db88e241bba6592c86009db3cf1c73d624c8` passed
`just test installed` on Linux arm64 (Docker on macOS), with Node.js v24.22.2.
Released Festival 0.3.43 installed verified stable Obey 0.13.0 (build commit
`72756a38`) from marketplace commit
`84151d79cfeb15a3d88f3a1367c5a1538743c5c8`. Executable SHA-256:
`21f233ece4ad242bf56e78aa358c9714d2eb7499b0a05419a28d7d612ce88549`.

The consumer installed only the packed SDK and passed a strict type-check.
Discovery made no endpoint requests for inventory and exactly one for the
explicit refresh, reported tools-off and live requirements unsupported, and
left no sessions or inference. `runPrompt` negotiated protocol v2, returned
the exact fixture answer from one provider request, and the CLI read the owned
session back as STOPPED with one turn. The release advertises the persistent
protocols, so the check ran `createSession`, `send` and `wait`, a same-key
resend that came back deduplicated without another provider request, `state`,
and `stop`, then read the session back as STOPPED. With its daemon stopped,
discovery returned `daemon_unavailable`, the run failed typed, and nothing
started a daemon.

`OBEY_EXPECT_VERSION=0.0.1` against the same release failed before the
consumer ran: `Expected Obey 0.0.1, but Festival installed 0.13.0`.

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

- **Capabilities and status:** a valid doctor document, and `status()`
  reports the daemon features with a non-empty version that matches
  `obey version`.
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
- **Session timers, when `session_timers` v2 is advertised:** a session
  created with `timerOwner` and `timerPromptsToClient`. The fixture scripts
  the model's `timer` tool to set a 10 minute timer; `timers()` lists it, and
  a second client lists the same timers. `cancelTimer` returns it, `timers()`
  is then empty, and cancelling it again fails with `not_found`. With `attach`
  open past its marker, the model sets a 2 second timer with a prompt; a
  `timer_fired` event with no turn arrives carrying the prompt, no provider
  request follows, `timers()` is empty, and the stopped session reads back
  with two turns. When not advertised, the timer options must fail with
  `unsupported_protocol`.
- **Approve, when advertised:** in a supervised session the fixture scripts a
  `camp_command` call. It waits in `pendingApprovals()` with its scripted call
  ID and arguments and no further provider request. After `respondApproval`
  approves it, the turn finishes, the provider receives the tool result, and
  nothing is left pending.
- **Cancel, when advertised:** the fixture holds the turn's provider request
  open. `turn.cancel()` reports `TURN_CANCELLED`, `wait` fails with
  `canceled`, and `state` reports the turn cancelled.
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

The fixture answers with the fixed text by default; a step can script a tool
call with a fresh call ID, or hold a request open until the check releases
it. Every scripted step must be used.

This proves orchestration against the public daemon with a loopback provider.
It does not prove external model quality, live event fidelity or tools-off
enforcement.
