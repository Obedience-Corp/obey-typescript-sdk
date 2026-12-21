# Obey TypeScript SDK v0.4.0

Pools and paired machines. The new calls need Obey 0.15.0 or later.

```sh
npm install @obedience-corp/obey-sdk@0.4.0
```

- Pools and paired machines: `pools`, `machines`, `machineStatus` and
  `usageRollup`, and a `minContext` option on `createSession` and the run
  calls. Each call checks its capability first and rejects with
  `unsupported_protocol` on an older Obey, before running anything.
- `Result.poolMember` and `Result.node`, and the same fields on completion
  events, name the pool member and the machine (`local` or a paired machine
  ID) that served a turn. Both are empty strings when the provider is not a
  pool or Obey is older than 0.15.0.
- Token and cost counters from `usageRollup` are `bigint`. The paired-machine
  fingerprint and credential ID are not typed fields; they stay in `raw`.

ESM-only, Node.js 24+, Apache-2.0, no runtime dependencies. Tested on Linux
against a fake `obey`, including the new calls, and against stable Obey
0.15.0 installed by Festival. That run covered discovery, one-shot and
persistent sessions, timers, approve and cancel, and confirmed that 0.15.0
advertises the pool, machine, usage and minimum context protocols; it did not
call the new methods against a real daemon. Windows is unverified.
This is a 0.x release: the API may change in a minor version.

See [compatibility](compatibility.md) and
[integration evidence](integration-evidence.md).

# Obey TypeScript SDK v0.3.1

The first published TypeScript SDK, at parity with the Obey Go SDK v0.3.1.
Version 0.3.0 was prepared but never published.

```sh
npm install @obedience-corp/obey-sdk@0.3.1
```

- One-shot runs: `runPrompt` and `streamPrompt`, with run protocol v2 live
  events when advertised and a final-only fallback otherwise.
- Capabilities, daemon status and typed provider/model discovery:
  `capabilities`, `status`, `providers`, `models`, `refreshModels` and
  `preflight`.
- Durable sessions: `createSession`, `openSession`, `send` with idempotency
  keys, `openTurn`, `turn.state`, `turn.wait`, transcripts, `attach` and
  `observe`.
- Approvals and controls: `pendingApprovals`, `respondApproval`,
  `turn.cancel` and `session.stop`.
- Session timers: `timerOwner`, `timerPromptsToClient`, `session.timers`,
  `session.cancelTimer` and `timer_fired` events. Timers need an Obey that
  advertises `session_timers` (version 2 for `timerPromptsToClient`); otherwise
  these return `unsupported_protocol` before creating anything.
- `ProviderInfo.onDevice` reports whether what a provider is sent stays on
  this machine: a local runtime or OpenAI-compatible server on a loopback
  address, or Apple's on-device model. It is undefined from an Obey that
  predates it; treat that as not on device.
- int64 and uint64 values are `bigint`, so counters and sequences keep full
  precision.

ESM-only, Node.js 24+, Apache-2.0, no runtime dependencies. Tested on Linux
against a fake `obey` and against stable Obey 0.13.0, and on macOS 26.5 arm64
with Node.js 24.12 against a fake `obey` and Obey CLI 0.12.0. Windows is
unverified.
This is a 0.x release: the API may change in a minor version.

See [compatibility](compatibility.md) and
[integration evidence](integration-evidence.md).
