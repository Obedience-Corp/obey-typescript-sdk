# Obey TypeScript SDK

Run agent work through the Obey daemon from Node.js: one-shot prompts, streamed
activity, and durable sessions that keep running after your process exits.

> **Status: 0.3.0.** This is a 0.x release, so the API may change in a minor
> version before 1.0. It is ESM-only and needs Node.js 24 or later. It is tested
> on Linux; Windows is unverified. `ObeyClient` covers one-shot runs,
> capabilities, discovery, durable sessions, turns, approvals, controls,
> observation and session timers. All of it is tested against a fake `obey`
> executable, and discovery, one-shot runs, persistent sessions, timers,
> approve and cancel have passed against stable Obey 0.13.0 installed by
> released Festival ([evidence](docs/integration-evidence.md)). See
> [release notes](docs/release-notes.md) and [API overview](#api-overview).

## What Obey is

Obey is the overseer in the Festival tools: a local agent runtime daemon. One
`obey serve` process per machine keeps a ledger of agent sessions in SQLite.
A session enters the ledger in one of two ways:

- Your code asks Obey to start it. Obey owns that session and can drive it.
- A person starts a supported agent CLI in their own terminal, and Obey's
  bridge hooks record it. Obey lists it and follows its activity, but it stays
  observe-only.

Agents are composed from daemon configuration, not hard-coded in your app. The
operator defines provider profiles (adapter type, endpoint, credential
reference, default model, concurrency) and agent profiles (provider, model,
mode, tool and skill grants, budgets). A session also has an execution mode,
such as `supervised`, `plan` or `discussion`. Your code names a provider and
model, and optionally an agent, agent profile or mode.

The Obey daemon is proprietary and installed separately through the Festival
installer. This SDK talks to it through the installed `obey` CLI: it spawns
`obey` with an argument array, writes the prompt on stdin and reads versioned
JSON records. It needs Node.js; a browser cannot spawn a process.

## Why build on the daemon

Take one scenario: your service accepts a request, starts an agent on it, and
is redeployed halfway through. If you call a model API or shell out to an
agent CLI yourself, you write:

- process supervision for the agent, and cleanup when your service dies first
- a record of each prompt before dispatch, so a crash does not lose it
- retries that cannot start the same agent work twice
- a queue for prompts that arrive while the agent is still busy
- a rule for when the provider call may have run but you never saw the result
- plumbing that carries a tool approval to a person and the answer back
- an adapter, a credential store and a model list for each provider
- a history store, and a way to watch sessions you did not start

With the SDK, the daemon holds that state:

- A session you create belongs to the daemon and outlives your process. Only
  an explicit `session.stop()` ends it.
- Each accepted turn is committed to the daemon's database, with its prompt and
  queue position, before the provider is called.
- Every `send` carries an idempotency key. Sending again on the same session
  with the same key returns the original turn instead of running new work.
- A turn sent while another is running is accepted as queued. Queued is
  success, not completion.
- If the daemon cannot tell whether interrupted work took effect, the turn
  becomes `TURN_RECOVERY_REQUIRED` and later turns in that session wait.
  Nothing is replayed silently. Obey does not promise exactly-once execution
  across providers; it makes the ambiguity durable and visible.
- In supervised mode, a gated tool call waits for an explicit decision you send
  with `respondApproval`.
- One call shape reaches every provider profile the operator configured: agent
  CLIs, local model runtimes and HTTP model endpoints. Credentials stay in
  Obey's own store. The SDK never reads or collects them.

The redeploy, with the SDK (0.2 API). Your service stores the session reference
and an idempotency key it generated before sending:

```ts
import { ObeyClient } from "@obedience-corp/obey-sdk";

const client = ObeyClient.fromPath({ camp: "my-camp" });
try {
  const job = await jobs.load(jobId); // your store: prompt, key, saved session ref
  const session = job.sessionRef
    ? await client.openSession(JSON.parse(job.sessionRef))
    : await client.createSession({ provider: "your-provider", model: "your-model" });
  if (!job.sessionRef) await jobs.saveSessionRef(jobId, JSON.stringify(session.ref));

  const turn = await session.send(job.prompt, { idempotencyKey: job.key });
  const result = await turn.wait();
  console.log(result.text);
} finally {
  await client.close();
}
```

After a restart the same code runs again. `send` with the saved key returns
the turn the daemon already accepted, and `wait` resolves with its result,
whether it finished while your service was down or is still running. Session
creation is never retried for you, so save the reference as soon as you have it.

## What you can build

Items 1 to 3 need the 0.2 release.

1. **A job service that survives restarts.** Persist an idempotency key per
   job, `send`, and `wait`. A redeploy neither loses nor repeats accepted work.
2. **An approval inbox.** Create sessions in `supervised` mode, list
   `session.pendingApprovals()`, and let a person approve or deny each call.
3. **A camp activity monitor.** `client.observe({ follow: true })` streams
   activity across the sessions in a camp, including sessions people started in
   their own terminal that the bridge recorded. Those stay observe-only, and
   sessions outside a camp do not appear in a camp's stream.
4. **A provider and model picker.** `client.providers()`,
   `client.models(provider)` and `client.preflight(request)` read what the operator configured, so your UI never
   keeps its own provider list.
5. **A transcript exporter.** Page through `session.transcript()` with its
   opaque cursor and write the history wherever you need it.

## Installation

```sh
npm install @obedience-corp/obey-sdk
```

Requirements:

- Node.js 24 or later. ESM-only, no runtime dependencies, bundled types.
- TypeScript consumers need `@types/node` (`npm install -D @types/node`) with
  `"types": ["node"]` or the default type roots. The declarations use
  `AbortSignal` and `AsyncDisposable` from Node's types.
- `moduleResolution` `nodenext`, `node16` or `bundler` resolve the package
  through `exports`. TypeScript 5 with `node10` resolves the top-level `types`;
  TypeScript 7 no longer accepts `node10`. The package ships `src/` so source
  and declaration maps lead go-to-definition to the TypeScript source.
- The `obey` CLI on `PATH`, installed through the Festival installer.
- A running Obey daemon with your camp, provider and model configured. The SDK
  never starts, stops or configures the daemon.

## Quick start

Use a camp, provider and model configured in your daemon.

```ts
import { ObeyClient } from "@obedience-corp/obey-sdk";

const client = ObeyClient.fromPath({ camp: "my-camp" });
try {
  const result = await client.runPrompt("Summarize the current project", {
    provider: "your-provider",
    model: "your-model",
    signal: AbortSignal.timeout(120_000),
  });
  console.log(result.text);
} finally {
  await client.close();
}
```

Streaming, from inside the same `try` block:

```ts
const stream = await client.streamPrompt("Explain this repo", { provider: "p", model: "m" });
for await (const event of stream) {
  console.log(event.kind, event.delta?.text);
}
const result = await stream.result();
```

A one-shot run creates its own session and cleans it up when it finishes. Use
sessions when the work must outlive your process.

Answering approvals on a supervised session (0.2 API):

```ts
for (const approval of await session.pendingApprovals()) {
  console.log(approval.callId, approval.toolName);
}

// After a person picks a call and decides:
await session.respondApproval({
  callId: chosenCallId,
  approve: false,
  reason: "outside this task",
});
```

## API overview

| Workflow                   | API                                                                         | Release | Status      |
| -------------------------- | --------------------------------------------------------------------------- | ------- | ----------- |
| Discover routes            | `providers`, `models`, `refreshModels`, `preflight`                         | 0.1     | Implemented |
| Check the daemon           | `capabilities`, `refreshCapabilities`, `status`                             | 0.1     | Implemented |
| Run a prompt               | `runPrompt`, `streamPrompt`                                                 | 0.1     | Implemented |
| Create or reopen a session | `createSession`, `openSession`                                              | 0.2     | Implemented |
| Submit durable work        | `session.send`                                                              | 0.2     | Implemented |
| Inspect or recover a turn  | `openTurn`, `turn.state`, `turn.wait`                                       | 0.2     | Implemented |
| Read history and activity  | `session.transcript`, `session.attach`, `client.observe`                    | 0.2     | Implemented |
| Handle approvals           | `session.pendingApprovals`, `session.respondApproval`                       | 0.2     | Implemented |
| Control work explicitly    | `turn.cancel`, `session.stop`                                               | 0.2     | Implemented |
| Session timers             | `timerOwner`, `session.timers`, `session.cancelTimer`, `timer_fired` events | 0.3     | Implemented |

`preflight` is a snapshot, not a reservation: `ready` means every reported
check is ready, `hasFailures` means some check is explicitly unavailable or
unsupported, and an `unknown` check is neither. `camp` and `workingDirectory`
scoped preflight is refused with `unsupported_capability` until the CLI
supports it.

Options are plain readonly objects, validated at runtime, merged over the
client's `sessionDefaults`. Returned objects are frozen. Every method takes
`signal?: AbortSignal`; that is the whole cancellation API.

Every rejection from the SDK is an `ObeyError`, discriminated by `code`, with
the context needed for recovery: `session`, `turnId`, `idempotencyKey`,
`acceptanceIndeterminate`, `decisionIndeterminate`, `stderrTail`, `rawRecord`
and `cause`. Use `isObeyError(value)` rather than `instanceof`. Unknown daemon
codes still type-check as `string`:

`binary_not_found`, `canceled`, `closed_client`, `command_error`,
`daemon_error`, `indeterminate_acceptance`, `indeterminate_creation`,
`invalid_input`, `invalid_options`, `output_limit`, `protocol_error`,
`scope_mismatch`, `stream_misuse`, `timeout`, `unsupported_capability`,
`unsupported_protocol`, and the codes the Go SDK also emits:
`incomplete_stream`, `approval_required`, `unexpected_queue`,
`recovery_required`, `result_unavailable`.

**Integers.** Fields that are 64-bit on the wire are `bigint`: token counts,
`costUsdTicks`, sequences, turn ordinals and versions, snapshot versions,
`droppedCount`. 32-bit fields such as `queuePosition` and `daemonCode`,
protocol versions, and durations such as `latencyMs` are `number`, and a value
outside their range is a `protocol_error`. A value is never rounded; a fraction
or exponent in an integer field is a `protocol_error`. `JSON.stringify`
cannot serialize `bigint`, so use the exported `toJSONSafe(value)`, which writes
them as decimal strings. `rawRecord` keeps the exact text the CLI sent.

## Lifecycle rules worth knowing

- **Closing detaches.** `await client.close()` ends this client's child
  processes. It never signals the daemon or stops a session. The SDK installs
  no process signal handlers, so call `close()` in your own shutdown path.
- **Two timeouts.** `signal` is your deadline; it ends the subprocess, not
  daemon work. `runTimeoutMs` is forwarded to the CLI: `undefined` keeps its
  30-minute default and `0` disables it.
- **Acceptance is not completion.** `send` resolves when the daemon accepts the
  turn. Call `turn.wait()` for the result.
- **Persist your key first.** Without an `idempotencyKey`, the SDK generates
  one (32 hex characters, as the Go SDK does) before starting the CLI and
  reports it on the turn and on any error. To recover after a crash, store
  your own key before calling `send` and resend with the same key.
- **Uncertain sends say so.** A send that may have been accepted rejects with
  `indeterminate_acceptance`, `acceptanceIndeterminate: true`, the key, and
  the turn ID and receipt when one arrived. Resend with the same key or open
  the turn; never send again with a new key.
- **Nothing is retried or approved for you.** Run, create, send, approve,
  cancel and stop are never retried automatically. There is no auto-approval,
  and one-shot runs never answer approvals.
- **Recovery is reported, not repaired.** `turn.wait()` rejects with
  `recovery_required` and `partial` holding what was read; `turn.state()`
  reports `TURN_RECOVERY_REQUIRED`. Neither resolves or replays the turn.
- **Waiting only observes.** Aborting `turn.wait()` ends the wait. It never
  cancels the turn or stops the session.
- **One consumer per stream.** A second concurrent iterator rejects with
  `stream_misuse`. `break` out of `for await` closes the stream.
- **Cancellation is explicit.** `turn.cancel()` cancels one turn;
  `session.stop()` ends the session.
- **Unknowns are kept.** Event `kind` is a union of known kinds plus `string`,
  so give `switch` statements a default branch.

## Compatibility

The SDK reads the CLI's advertised protocols and the daemon's features before
each operation. It never infers support from a version number. An operation the
installed Obey cannot serve rejects with `unsupported_protocol` or
`unsupported_capability` before anything is created.

| Obey                         | Supported                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| 0.12.0 and later             | Everything in 0.1 and 0.2: one-shot prompts with live events, discovery, sessions and controls |
| Advertising `session_timers` | Session timers: v1 for `timerOwner`, v2 for `timerPromptsToClient`; 0.13.0 advertises both     |

Platforms: tested on Linux. macOS uses the same code path but has not had a
native lifecycle run. Windows is unverified: one-shot prompts may work, but
graceful shutdown is unsupported.

Behavior follows the [Obey Go SDK](https://github.com/Obedience-Corp/obey-go-sdk),
whose conformance corpus is vendored in `test/conformance/`. The Python SDK,
`obey-sdk`, follows the same contract. Text that is not valid UTF-8
is decoded as Go decodes it: each invalid byte becomes U+FFFD, and so does an
escaped lone surrogate in a JSON string. Raw record text keeps the original
bytes.

## Development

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

Releases are published by hand; see [releasing](docs/releasing.md).

`test/conformance/` is a byte-exact copy of the Go SDK corpus; its source
commit is in `test/conformance/source.json`. Do not edit fixtures by hand:
`just conformance check` fails on any changed, missing or extra file. See
[docs/compatibility.md](docs/compatibility.md) for the fixture coverage.

## License

[Apache License 2.0](LICENSE). The license covers this SDK; the Obey daemon is
distributed separately under its own terms.
