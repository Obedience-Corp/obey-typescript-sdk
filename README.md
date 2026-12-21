<p align="center">
  <img src="docs/images/banner.jpg" alt="Obey banner" width="400">
</p>

<h1 align="center">Obey TypeScript SDK</h1>

<p align="center">Start and follow agent work through the Obey daemon from Node.js.</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node-24%2B-5FA04E?logo=nodedotjs&amp;logoColor=white" alt="Node 24+"></a>
  <a href="https://www.npmjs.com/package/@obedience-corp/obey-sdk"><img src="https://img.shields.io/npm/v/@obedience-corp/obey-sdk.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://github.com/Obedience-Corp/festival"><img src="https://img.shields.io/badge/built%20with-Festival-7c3aed.svg" alt="Built with Festival"></a>
</p>

<p align="center">
  <a href="#installation">Installation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#examples">Examples</a> ·
  <a href="docs/guide.md">API</a>
</p>

Obey is a daemon that runs on your machine and keeps a record of every agent
session on it. With this SDK, your Node.js program can send a prompt to any
provider and model you have configured in Obey, and follow the work as it runs.

The daemon owns each session, so the work outlives your process. A redeploy
does not lose a turn Obey accepted, and resending with the same key returns
that turn instead of running it again. You can also approve tool calls before
they run, and let an agent set timers that fire later.

## Installation

```sh
npm install @obedience-corp/obey-sdk
```

You need:

- Node.js 24 or later. The package is ESM-only and has no runtime dependencies.
- The `obey` CLI on your `PATH`, installed with the
  [Festival installer](https://github.com/Obedience-Corp/festival).
- A running Obey daemon with a camp, a provider and a model configured. The SDK
  never starts or configures the daemon.

TypeScript projects also need `@types/node`. See the
[guide](docs/guide.md#typescript-setup) for module resolution settings.

## Quick start

Use the names of a camp, provider and model from your Obey configuration.

```ts
import { ObeyClient } from "@obedience-corp/obey-sdk";

await using client = ObeyClient.fromPath({ camp: "my-camp" });

const result = await client.runPrompt("Summarize the README in this camp", {
  provider: "my-provider",
  model: "my-model",
});
console.log(result.text);
```

`runPrompt` creates a session, waits for the answer and stops the session.
`await using` closes the client when the block ends; closing never stops work
in the daemon.

To print the answer as it arrives, stream it:

```ts
import { ObeyClient } from "@obedience-corp/obey-sdk";

await using client = ObeyClient.fromPath({ camp: "my-camp" });

const stream = await client.streamPrompt("Explain how this project is built", {
  provider: "my-provider",
  model: "my-model",
});
for await (const event of stream) {
  if (event.kind === "message_delta") {
    process.stdout.write(event.delta?.text ?? "");
  }
}
const result = await stream.result();
console.log(`\n${result.usage.outputTokens} output tokens`);
```

Some providers only return the final answer. Then the stream has no
`message_delta` events, and `stream.fidelity` is `"final_only"`.

## What you can do

| Task                                           | Method                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| Run one prompt and get the answer              | `client.runPrompt`                                                              |
| Print an answer as it arrives                  | `client.streamPrompt`                                                           |
| Keep a conversation that outlives your process | `client.createSession`, `client.openSession`                                    |
| Send a turn safely more than once              | `session.send` with `idempotencyKey`                                            |
| Wait for a turn, now or after a restart        | `turn.wait`, `client.openTurn`                                                  |
| Approve or deny a tool call                    | `session.pendingApprovals`, `session.respondApproval`                           |
| Stop a turn or a session                       | `turn.cancel`, `session.stop`                                                   |
| List or cancel an agent's timers               | `session.timers`, `session.cancelTimer`                                         |
| Watch every session in a camp                  | `client.observe`                                                                |
| Fill a provider and model picker               | `client.providers`, `client.models`                                             |
| See pool slots, paired machines and usage      | `client.pools`, `client.machines`, `client.machineStatus`, `client.usageRollup` |

The [guide](docs/guide.md) covers each method, the lifecycle rules and how the
SDK checks what your Obey supports.

## Examples

| Example                                   | Shows                                                                |
| ----------------------------------------- | -------------------------------------------------------------------- |
| [durable-job.ts](examples/durable-job.ts) | A job that survives a restart: save the session and key, then resend |
| [approvals.ts](examples/approvals.ts)     | A supervised session that waits for your decision on each tool call  |
| [timers.ts](examples/timers.ts)           | Listing and cancelling the timers an agent set                       |
| [observe.ts](examples/observe.ts)         | Following activity across a camp                                     |
| [providers.ts](examples/providers.ts)     | Listing the providers and models Obey is configured with             |
| [pools.ts](examples/pools.ts)             | Running on a pool, reading its free slots and usage by machine       |

Each example reads `OBEY_CAMP`, `OBEY_PROVIDER` and `OBEY_MODEL` from the
environment. Run one with `node examples/<name>.ts`.

## Pools and paired machines

These calls need Obey 0.15.0 or later. On an older Obey each one rejects with
`unsupported_protocol` before running anything.

A pool is a group of models on one or more machines. Use the pool name as both
the provider and the model. `minContext` is the smallest context window, in
tokens, the session needs: a pool session is placed only on members whose
context holds it, and Obey refuses the session when no member can. `pools`
reads each member's free slots, `machines` and `machineStatus` read the paired
machines, and `usageRollup` adds up tokens and cost.
On a pool turn, `result.poolMember` and `result.node` name the member and machine
that served it, for example `laptop` and `local`. They need Obey 0.15.0 or later.
`turn.wait` sets them for any turn that ran on a pool. `runPrompt` and
`streamPrompt` set them only on a live run, which needs a camp on the call or the
client; without a camp the run is final-only and returns both as empty strings.

```ts
import { ObeyClient } from "@obedience-corp/obey-sdk";

await using client = ObeyClient.fromPath();

const result = await client.runPrompt("Summarize the README in this camp", {
  provider: "team-pool",
  model: "team-pool",
  minContext: 32_768,
});
console.log(result.text);

const { pools } = await client.pools("team-pool");
for (const member of pools[0]?.members ?? []) {
  console.log(`${member.id} ${member.health}: ${member.availableSlots}/${member.slots} slots free`);
}

const { rows } = await client.usageRollup({ by: ["machine"] });
for (const row of rows) {
  console.log(`${row.machine}: ${row.tokensInput} in, ${row.tokensOutput} out`);
}
```

`minContext` also works on `createSession`. Pass 0 or leave it out to set no
minimum. `usageRollup` takes `since`, `until`, `by` (`model`, `provider`,
`machine`, `member` or `agent`), `camp` and `fleet`. Token and cost counters
are `bigint`. The paired-machine fingerprint and credential ID are not typed
fields; they stay in `raw`.

## Errors

Every error the SDK throws is an `ObeyError` with a `code`. Check it with
`isObeyError`:

```ts
import { isObeyError, ObeyClient } from "@obedience-corp/obey-sdk";

await using client = ObeyClient.fromPath({ camp: "my-camp" });

try {
  const result = await client.runPrompt("Say hello", {
    provider: "my-provider",
    model: "my-model",
    signal: AbortSignal.timeout(60_000),
  });
  console.log(result.text);
} catch (error) {
  if (isObeyError(error) && error.code === "timeout") {
    console.error("No answer within a minute");
  } else {
    throw error;
  }
}
```

If your Obey is too old for a call, the call fails with
`unsupported_protocol` or `unsupported_capability` before anything is created.
A send that may or may not have reached the daemon fails with
`indeterminate_acceptance`; resend it with the same key. The
[guide](docs/guide.md#api-overview) lists every code.

## Platform support

| Platform | Status                                                                                                |
| -------- | ----------------------------------------------------------------------------------------------------- |
| Linux    | Tested against stable Obey 0.13.0 ([evidence](docs/integration-evidence.md))                          |
| macOS    | Tested on macOS 26.5 arm64, Node.js 24.12, Obey CLI 0.12.0 ([evidence](docs/integration-evidence.md)) |
| Windows  | Unverified; graceful shutdown is unsupported                                                          |

This is a 0.x release, so the API may change in a minor version. See the
[release notes](docs/release-notes.md) and
[compatibility](docs/compatibility.md). To work on the SDK itself, see
[development](docs/development.md).

## License

[Apache License 2.0](LICENSE). The license covers this SDK; the Obey daemon is
distributed separately under its own terms.
