import assert from "node:assert/strict";
import { test } from "node:test";
import { timing } from "../../src/client.ts";
import { isObeyError, ObeyClient, type ObeyError } from "../../src/index.ts";
import {
  BASE_CHECKS,
  DISCOVERY_DOCTOR,
  modelsDoc,
  providersDoc,
  readinessDoc,
} from "../support/discovery.ts";
import { FAKE, fake, type Plan } from "./harness.ts";

function client(plan: Plan, options: ConstructorParameters<typeof ObeyClient>[1] = {}) {
  const f = fake(plan);
  return { client: new ObeyClient(FAKE, { ...options, env: f.env }), fake: f };
}

async function obeyError(promise: Promise<unknown>): Promise<ObeyError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isObeyError(error), `not an ObeyError: ${String(error)}`);
    return error;
  }
  assert.fail("expected a rejection");
}

const line = (doc: unknown) => JSON.stringify(doc);
const NORMAL: Plan = {
  "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] },
  "providers models": {
    lines: [line(modelsDoc({ models: [{ id: "model-{call}", display_name: "Fixture model" }] }))],
  },
  providers: { lines: [line(providersDoc())] },
};

test("discovery uses the capabilities-only handshake, routes the socket and never caches catalogs", async () => {
  const { client: c, fake: f } = client(NORMAL, { socket: "/selected-daemon.sock" });
  const providers = await c.providers();
  assert.equal(providers.defaultProvider, "profile-a");
  assert.equal(providers.providers[0]?.modelDiscovery, undefined);
  assert.ok(Object.isFrozen(providers));
  const first = await c.models("profile-a");
  const second = await c.models(" profile-a ");
  assert.notEqual(first.models[0]?.id, second.models[0]?.id);
  await c.refreshModels("profile-a");
  const calls = f.invocations();
  assert.equal(calls.length, 8);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 2), ["--socket", "/selected-daemon.sock"]);
    if (call.args[2] === "doctor") {
      assert.deepEqual(call.args.slice(2), ["doctor", "--json", "--capabilities-only"]);
    }
  }
  const commands = calls
    .filter((call) => call.args[2] === "providers")
    .map((call) => call.args.slice(2));
  for (const args of commands) {
    assert.deepEqual(args.slice(-5, -1), ["--json", "--protocol-version", "1", "--timeout"]);
    assert.match(args.at(-1) as string, /^(\d+(\.\d+)?s|\d+ms)$/);
  }
  assert.deepEqual(commands[0]?.slice(0, 1), ["providers"]);
  assert.deepEqual(commands[1]?.slice(0, 3), ["providers", "models", "profile-a"]);
  assert.deepEqual(commands[3]?.slice(0, 4), ["providers", "models", "profile-a", "--refresh"]);
  assert.ok(!calls.some((call) => call.args.includes("run")));
  await c.close();
});

test("an old CLI or a broad health report refuses before any provider command", async () => {
  const legacy: Plan = {
    "doctor --capabilities-only": { stderr: "unknown flag: --capabilities-only", exit: 2 },
    providers: { lines: [line(providersDoc())] },
  };
  const health: Plan = {
    "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR.replace('"unknown"', '"pass"')] },
    providers: { lines: [line(providersDoc())] },
  };
  for (const plan of [legacy, health]) {
    const { client: c, fake: f } = client(plan);
    const error = await obeyError(c.providers());
    assert.equal(error.code, "unsupported_protocol");
    assert.deepEqual(error.protocol, { name: "obey.providers.list", version: 1 });
    assert.deepEqual(
      f.invocations().map((call) => call.command),
      ["doctor --capabilities-only"],
    );
    await c.close();
  }
});

test("discovery failures are typed", async () => {
  const machine = (code: string) =>
    line({
      schema: "obey.machine.error",
      version: 1,
      operation: "obey.providers.models",
      code,
      message: "Fixture failure",
    });
  const cases: [string, Plan["providers models"], string][] = [
    ["malformed", { lines: ["{bad"] }, "protocol_error"],
    ["version", { lines: [line(modelsDoc({ version: 99 }))] }, "unsupported_protocol"],
    [
      "wrong provider",
      { lines: [line(modelsDoc({ provider_id: "other-profile" }))] },
      "scope_mismatch",
    ],
    ["nonzero", { lines: [line(modelsDoc())], exit: 9 }, "command_error"],
    ["timeout", { lines: [machine("timeout")], exit: 2 }, "timeout"],
    ["canceled", { lines: [machine("canceled")], exit: 2 }, "canceled"],
    ["oversize", { lines: ["x".repeat(8192)] }, "output_limit"],
  ];
  for (const [name, step, expected] of cases) {
    const { client: c } = client(
      { "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] }, "providers models": step },
      { limits: { maxRecordBytes: 1024, shutdownGraceMs: 100 } },
    );
    const error = await obeyError(c.models("profile-a"));
    assert.equal(error.code, expected, name);
    if (name === "timeout") {
      assert.equal((error.cause as Error).name, "TimeoutError");
    }
    if (name === "canceled") {
      assert.equal((error.cause as Error).name, "AbortError");
    }
    if (expected === "scope_mismatch" || expected === "protocol_error") {
      assert.ok(error.rawRecord !== undefined, name);
    }
    await c.close();
  }
});

test("preflight forwards requirements and keeps their verdicts", async () => {
  const daemonTools = { stage: "requirements", code: "daemon_managed_tools", state: "ready" };
  const toolsOff = { stage: "requirements", code: "tools_off_unsupported", state: "unsupported" };
  const live = { stage: "requirements", code: "live_events_unsupported", state: "unsupported" };
  const ok = client({
    "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] },
    "providers check": { lines: [line(readinessDoc([...BASE_CHECKS, daemonTools]))] },
  });
  const ready = await ok.client.preflight({ provider: "profile-a", model: "model-a" });
  assert.equal(ready.ready, true);
  assert.equal(ready.hasFailures, false);
  const check = ok.fake.invocations().find((call) => call.command === "providers check");
  assert.deepEqual(check?.args.slice(0, 7), [
    "providers",
    "check",
    "profile-a",
    "--tools",
    "daemon",
    "--model",
    "model-a",
  ]);
  await ok.client.close();

  const off = client({
    "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] },
    "providers check": { lines: [line(readinessDoc([...BASE_CHECKS, toolsOff, live]))] },
  });
  const failing = await off.client.preflight({
    provider: "profile-a",
    toolPolicy: "off",
    requireLiveEvents: true,
  });
  assert.equal(failing.hasFailures, true);
  assert.equal(failing.ready, false);
  const offArgs =
    off.fake.invocations().find((call) => call.command === "providers check")?.args ?? [];
  assert.deepEqual(offArgs.slice(0, 6), [
    "providers",
    "check",
    "profile-a",
    "--tools",
    "off",
    "--require-live-events",
  ]);
  await off.client.close();

  const missing = client({
    "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] },
    "providers check": { lines: [line(readinessDoc(BASE_CHECKS))] },
  });
  assert.equal(
    (await obeyError(missing.client.preflight({ provider: "profile-a" }))).code,
    "protocol_error",
  );
  await missing.client.close();
});

test("unsupported scope, bad options and a closed client do not invoke the CLI", async () => {
  const { client: c, fake: f } = client(NORMAL);
  assert.equal(
    (await obeyError(c.preflight({ provider: "profile-a", camp: "camp-a" }))).code,
    "unsupported_capability",
  );
  assert.equal((await obeyError(c.preflight({ provider: " " }))).code, "invalid_options");
  assert.equal(
    (await obeyError(c.preflight({ provider: "p", toolPolicy: "maybe" as "off" }))).code,
    "invalid_options",
  );
  assert.equal((await obeyError(c.models(""))).code, "invalid_options");
  assert.deepEqual(f.invocations(), []);
  await c.close();
  assert.equal((await obeyError(c.providers())).code, "closed_client");
  assert.deepEqual(f.invocations(), []);
});

test("cancellation ends a blocked discovery command; the SDK's own bound is timeout", async () => {
  const plan: Plan = {
    "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] },
    "providers models": { hang: true },
  };
  const { client: c } = client(plan, { limits: { shutdownGraceMs: 100 } });
  const deadline = await obeyError(c.models("profile-a", { signal: AbortSignal.timeout(300) }));
  assert.equal(deadline.code, "timeout");
  assert.equal((deadline.cause as Error).name, "TimeoutError");
  const controller = new AbortController();
  const reason = new Error("stop");
  setTimeout(() => controller.abort(reason), 200);
  const canceled = await obeyError(c.models("profile-a", { signal: controller.signal }));
  assert.equal(canceled.code, "canceled");
  assert.equal(canceled.cause, reason);
  const saved = timing.unaryTimeoutMs;
  timing.unaryTimeoutMs = 400;
  try {
    const bound = await obeyError(c.models("profile-a"));
    assert.equal(bound.code, "timeout");
  } finally {
    timing.unaryTimeoutMs = saved;
  }
  await c.close();
});

test("a failure during the handshake keeps its own code and never reaches the provider command", async () => {
  const { client: c, fake: f } = client(
    { "doctor --capabilities-only": { hang: true }, providers: { lines: [line(providersDoc())] } },
    { limits: { shutdownGraceMs: 100 } },
  );
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  assert.equal((await obeyError(c.providers({ signal: controller.signal }))).code, "canceled");
  assert.deepEqual(
    f.invocations().map((call) => call.command),
    ["doctor --capabilities-only"],
  );
  await c.close();
});
