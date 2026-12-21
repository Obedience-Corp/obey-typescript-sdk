# SDK guide

How the Obey TypeScript SDK works, and the rules it follows. The
[README](../README.md) covers installation and a first program.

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

[`examples/durable-job.ts`](../examples/durable-job.ts) shows the pattern:
store an idempotency key before sending, and after a restart the same `send`
returns the turn the daemon already accepted, and `wait` resolves with its
result whether it finished while your service was down or is still running.
Session creation is never retried for you, so save the session reference as
soon as you have it.

## What you can build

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
   keeps its own provider list. Each provider's `onDevice` says whether what it
   is sent stays on this machine; it is undefined from an older Obey, which you
   should treat as not on device.
5. **A transcript exporter.** Page through `session.transcript()` with its
   opaque cursor and write the history wherever you need it.

## TypeScript setup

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

## API overview

| Workflow                   | API                                                                         | Since |
| -------------------------- | --------------------------------------------------------------------------- | ----- |
| Discover routes            | `providers`, `models`, `refreshModels`, `preflight`                         | 0.1   |
| Pools and machines         | `pools`, `machines`, `machineStatus`, `usageRollup`, option `minContext`    | 0.4   |
| Check the daemon           | `capabilities`, `refreshCapabilities`, `status`                             | 0.1   |
| Run a prompt               | `runPrompt`, `streamPrompt`                                                 | 0.1   |
| Create or reopen a session | `createSession`, `openSession`                                              | 0.2   |
| Submit durable work        | `session.send`                                                              | 0.2   |
| Inspect or recover a turn  | `openTurn`, `turn.state`, `turn.wait`                                       | 0.2   |
| Read history and activity  | `session.transcript`, `session.attach`, `client.observe`                    | 0.2   |
| Handle approvals           | `session.pendingApprovals`, `session.respondApproval`                       | 0.2   |
| Control work explicitly    | `turn.cancel`, `session.stop`                                               | 0.2   |
| Session timers             | `timerOwner`, `session.timers`, `session.cancelTimer`, `timer_fired` events | 0.3   |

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

| Obey                         | Supported                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 0.12.0 and later             | One-shot prompts with live events, discovery, sessions and controls                                                                  |
| Advertising `session_timers` | Session timers: v1 for `timerOwner`, v2 for `timerPromptsToClient`; 0.13.0 advertises both                                           |
| 0.15.0 and later             | Pools and paired machines: `pools`, `machines`, `machineStatus`, `usageRollup`, `minContext`, and `poolMember` and `node` on results |

Platforms: tested on Linux and on macOS 26.5 arm64. Windows is unverified:
one-shot prompts may work, but graceful shutdown is unsupported.

Behavior follows the [Obey Go SDK](https://github.com/Obedience-Corp/obey-go-sdk),
whose conformance corpus is vendored in `test/conformance/`. The Python SDK,
`obey-sdk`, follows the same contract. Text that is not valid UTF-8
is decoded as Go decodes it: each invalid byte becomes U+FFFD, and so does an
escaped lone surrogate in a JSON string. Raw record text keeps the original
bytes.
