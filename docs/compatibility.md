# Compatibility

Status: 0.4.1, a 0.x release. The process layer and client are tested against a fake
`obey` executable in a container (`just test process`) and natively on macOS. The installed-release
lane (`just test installed`) runs the packed SDK against stable Obey installed
by released Festival; see [integration evidence](integration-evidence.md).

| Item               | Target                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js            | 24 or newer                                                                                                                                                                                                                    |
| Module format      | ESM only                                                                                                                                                                                                                       |
| Obey CLI           | 0.12.0 or newer; capabilities are read from `obey doctor --json`, as the Go SDK does                                                                                                                                           |
| Discovery          | `obey doctor --json --capabilities-only`, then `obey.providers.list`/`models`/`check` version 1                                                                                                                                |
| Sessions           | `obey.session.create`/`send`/`attach`/`approve`/`stop`, `obey.turn.cancel`, `obey.observe` version 1; reads need `obey.machine.error` version 1                                                                                |
| Session timers     | `obey.session.timers` version 1 for `timerOwner`, `timers` and `cancelTimer`; version 2 for `timerPromptsToClient`                                                                                                             |
| Pools and machines | `obey.pools.status`, `obey.machines.list`, `obey.machines.status`, `obey.usage.rollup` and `obey.session.min_context` version 1 for `pools`, `machines`, `machineStatus`, `usageRollup` and `minContext`; Obey 0.15.0 or later |
| Behavior reference | `obey-go-sdk` v0.3.1                                                                                                                                                                                                           |
| Conformance corpus | `obey-go-sdk` v0.3.1, commit `fde44475ba2675c2aa36e1780ffbb3bff9492347`, 68 fixtures, no `corpus_version` yet                                                                                                                  |

`Result.poolMember` and `Result.node` come from the turn's latest attempt in
`turn.wait`, and from a live run (run protocol 2) in `runPrompt` and
`streamPrompt`. The SDK chooses a live run only when the run has a camp, from the call or the
client, and the daemon reports the features live runs need. A run without a
camp is final-only, and returns both with Obey 0.15.2 or later.

`status().version` reads `daemon_version` and falls back to `version`. Obey
0.13.0 sends only `daemon_version`; the Go SDK v0.3.1 reads only `version`, so its
`DaemonStatus.Version` is empty against that release. The Python SDK makes the
same choice as this one.

Conformance status: 67 of 68 fixtures are asserted against `src/core`.
`legacy_read_failure` has no stdout records, so the process lane replays it
instead: as in Go, the read rejects with `protocol_error`, the exit code and
the stderr tail, and the stderr text is not classified.

The SDK reads capabilities from the CLI and the daemon and never infers
support from a version number.

| Platform | Process lane                                                                            | Shutdown                                              |
| -------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Linux    | `node:24-bookworm` container                                                            | SIGTERM, grace period, SIGKILL                        |
| macOS    | Native on macOS 26.5 arm64, Node.js v24.12.0                                            | SIGTERM, grace period, SIGKILL                        |
| Windows  | Not run; the no-graceful-step path is tested on Linux by selecting the Windows contract | Kill after the grace period; cleanup reported unknown |

Verified combinations with a real CLI and daemon:

| SDK candidate | Obey               | Installed by                          | Platform         | Result                                                                                                                                                                    |
| ------------- | ------------------ | ------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d475db8`     | 0.13.0 (stable)    | Festival 0.3.43                       | Linux arm64      | Discovery, one-shot and persistent pass                                                                                                                                   |
| `4749914`     | 0.13.0 (stable)    | Festival 0.3.43                       | Linux arm64      | Also timers, approve and cancel pass                                                                                                                                      |
| `a6151b2`     | CLI 0.12.0         | Obey installer                        | macOS 26.5 arm64 | Discovery, one-shot, persistent and abort pass; timers unsupported by the CLI                                                                                             |
| `94a758c`     | 0.15.0 (stable)    | Festival 0.3.46                       | Linux arm64      | Discovery, one-shot, persistent, timers, approve and cancel pass; pool, machine, usage and minimum context protocols advertised                                           |
| `94a758c`     | 0.15.0 (published) | Obey release archive, isolated daemon | macOS arm64      | `pools`, `machines`, `usageRollup`, `minContext` placement and refusal pass; `poolMember` and `node` set on a run with a camp, empty without one; `machineStatus` not run |
