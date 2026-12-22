# Obey TypeScript SDK v0.4.1

```sh
npm install @obedience-corp/obey-sdk@0.4.1
```

- `runPrompt` and `streamPrompt` now set `Result.poolMember` and `Result.node` on a
  run without a camp. This needs Obey 0.15.2 or later; with an older Obey both stay
  empty, as before.

No API changes.

Verified live on macOS arm64 against Obey 0.15.2 with an isolated daemon: without a
camp, a run on a one-member local pool reported the member and machine, and a plain
Ollama run reported only the machine. Paired machines were not run live.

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
  ID) that served a turn. `turn.wait` sets them for any turn that ran on a
  pool. `runPrompt` and `streamPrompt` set them only on a live run (run
  protocol 2), which needs a camp on the call or the client. A run without a
  camp is final-only and returns both as empty strings. They are also empty when the provider is not a
  pool or Obey is older than 0.15.0.
- Token and cost counters from `usageRollup` are `bigint`. The paired-machine
  fingerprint and credential ID are not typed fields; they stay in `raw`.

ESM-only, Node.js 24+, Apache-2.0, no runtime dependencies. Tested on Linux
against a fake `obey`, including the new calls, and against stable Obey
0.15.0 installed by Festival, covering discovery, one-shot and persistent
sessions, timers, approve and cancel. On macOS arm64, the published Obey
0.15.0 with a one-member local pool served `pools`, `machines`,
`usageRollup`, a pool run with `minContext`, and `poolMember` and `node` on a
run with a camp. `machineStatus` and paired machines were not run against a
real daemon. Windows is unverified.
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
