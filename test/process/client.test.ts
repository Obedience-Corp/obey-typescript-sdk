import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { timing } from "../../src/client.ts";
import { isObeyError, ObeyClient, type ObeyError } from "../../src/index.ts";
import {
  alive,
  doctor,
  FAKE,
  fake,
  fixtureLines,
  type Plan,
  RUN_V1,
  RUN_V2,
  record,
  scratch,
} from "./harness.ts";

const V1 = fixtureLines("v1_success");
const STATUS = fixtureLines("status_success");
const RUN = ["run", "--input", "-", "--json", "--provider", "p", "--model", "m"];

function client(plan: Plan, options: ConstructorParameters<typeof ObeyClient>[1] = {}) {
  const f = fake(plan);
  const c = new ObeyClient(FAKE, { ...options, env: { ...f.env, ...options.env } });
  return { client: c, fake: f };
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

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

test("the constructor checks the executable and options synchronously", () => {
  assert.throws(() => new ObeyClient("/does-not-exist/obey"), { code: "binary_not_found" });
  const dir = scratch();
  const plain = join(dir, "obey");
  writeFileSync(plain, "#!/bin/sh\n");
  chmodSync(plain, 0o644);
  assert.throws(() => new ObeyClient(plain), { code: "binary_not_found" });
  assert.throws(() => new ObeyClient(FAKE, { env: { "A=B": "x" } }), { code: "invalid_options" });
  assert.throws(() => new ObeyClient(FAKE, { env: { A: "x\0" } }), { code: "invalid_options" });
  assert.throws(() => new ObeyClient(FAKE, { limits: { eventQueueSize: -1 } }), {
    code: "invalid_options",
  });
  assert.throws(() => new ObeyClient(FAKE, { limits: { shutdownGraceMs: 2 ** 31 } }), {
    code: "invalid_options",
  });
  assert.throws(
    () =>
      new ObeyClient(FAKE, {
        sessionDefaults: { config: [] as unknown as Record<string, unknown> },
      }),
    { code: "invalid_options" },
  );
});

test("run v1 is flagless, gets the prompt on stdin only, and returns exact integers", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { lines: V1 },
  });
  const prompt = "line one\n$(rm -rf /) `id` \u{1f600}";
  const result = await c.runPrompt(prompt, { provider: "p", model: "m", runTimeoutMs: 90_000 });
  assert.equal(result.text, "Done");
  assert.equal(result.usage.cachedTokens, 9007199254740993n);
  assert.equal(result.session.sessionId, "s1");
  assert.ok(Object.isFrozen(result));
  const run = f.invocations().find((i) => i.command === "run");
  assert.deepEqual(run?.args, [...RUN, "--timeout", "1m30s"]);
  assert.ok(!run?.args.some((arg) => arg.includes("rm -rf")));
  await c.close();
});

test("run v2 streams live events when the CLI and daemon both support it", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor(RUN_V2)] },
    status: { lines: STATUS },
    run: { lines: fixtureLines("v2_completed") },
  });
  const stream = await c.streamPrompt("hi", { provider: "p", model: "m", camp: "c1" });
  assert.equal(stream.fidelity, "live");
  const kinds: string[] = [];
  for await (const event of stream) {
    kinds.push(event.kind);
  }
  assert.ok(kinds.length > 0);
  const result = await stream.result();
  assert.equal(result.usage.cachedTokens, 9007199254740993n);
  assert.deepEqual(
    f.invocations().map((i) => i.command),
    ["doctor", "status", "run"],
  );
  const run = f.invocations().at(-1);
  assert.deepEqual(run?.args.slice(-2), ["--protocol-version", "2"]);
  assert.deepEqual(f.invocations()[1]?.args, ["status", "--json", "--protocol-version", "1"]);
  await c.close();
});

test("negotiation falls back to v1 without a camp, and requireLiveEvents refuses before run", async () => {
  const noCamp = client({ doctor: { lines: [doctor(RUN_V2)] }, run: { lines: V1 } });
  const stream = await noCamp.client.streamPrompt("hi", { provider: "p", model: "m" });
  assert.equal(stream.fidelity, "final_only");
  await stream.result();
  assert.deepEqual(
    noCamp.fake.invocations().map((i) => i.command),
    ["doctor", "run"],
  );
  await noCamp.client.close();

  const missingFeature = STATUS.map((line) =>
    line.replace('"turn_identity":true', '"turn_identity":false'),
  );
  const gated = client({
    doctor: { lines: [doctor(RUN_V2)] },
    status: { lines: missingFeature },
    run: { lines: V1 },
  });
  const error = await obeyError(
    gated.client.runPrompt("hi", {
      provider: "p",
      model: "m",
      camp: "c1",
      requireLiveEvents: true,
    }),
  );
  assert.equal(error.code, "unsupported_capability");
  assert.deepEqual(
    gated.fake.invocations().map((i) => i.command),
    ["doctor", "status"],
  );
  await gated.client.close();
});

test("a CLI without daemon_status falls back to v1 after one discovery refresh", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor({ session_run: ["obey.session.run", [1, 2]] })] },
    run: { lines: V1 },
  });
  const stream = await c.streamPrompt("hi", { provider: "p", model: "m", camp: "c1" });
  assert.equal(stream.fidelity, "final_only");
  await stream.result();
  assert.deepEqual(
    f.invocations().map((i) => i.command),
    ["doctor", "doctor", "run"],
  );
  await c.close();
});

test("concurrent first calls share one capability probe; a changed executable is probed again", async () => {
  const dir = scratch();
  const binary = join(dir, "obey");
  copyFileSync(FAKE, binary);
  chmodSync(binary, 0o755);
  const f = fake({ doctor: { lines: [doctor(RUN_V1)], delayMs: 200 } });
  const c = new ObeyClient(binary, { env: f.env });
  const all = await Promise.all(Array.from({ length: 5 }, () => c.capabilities()));
  assert.ok(all.every((caps) => caps === all[0]));
  assert.equal(f.invocations().length, 1);
  assert.deepEqual(f.invocations()[0]?.args, ["doctor", "--json"]);
  await c.capabilities();
  assert.equal(f.invocations().length, 1);
  utimesSync(binary, new Date(), new Date(Date.now() + 5000));
  await c.capabilities();
  assert.equal(f.invocations().length, 2);
  await c.refreshCapabilities();
  assert.equal(f.invocations().length, 3);
  await c.close();
});

test("an already-aborted signal rejects before anything is spawned", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { lines: V1 },
  });
  const reason = new Error("stop");
  const error = await obeyError(
    c.runPrompt("hi", { provider: "p", model: "m", signal: AbortSignal.abort(reason) }),
  );
  assert.equal(error.code, "canceled");
  assert.equal(error.cause, reason);
  assert.deepEqual(f.invocations(), []);
  await c.close();
});

test("AbortSignal.timeout mid-run is timeout with the TimeoutError and the partial identity", async () => {
  const { client: c, fake: f } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: { lines: [V1[0] as string], termLines: [], termExit: 130 },
    },
    { limits: { shutdownGraceMs: 2000 } },
  );
  const error = await obeyError(
    c.runPrompt("hi", { provider: "p", model: "m", signal: AbortSignal.timeout(300) }),
  );
  assert.equal(error.code, "timeout");
  assert.equal((error.cause as Error).name, "TimeoutError");
  assert.equal(error.session?.sessionId, "s1");
  assert.equal(error.partial?.session.sessionId, "s1");
  const pid = f.invocations().find((i) => i.command === "run")?.pid as number;
  assert.equal(alive(pid), false);
  await c.close();
});

test("abort mid-stream sends SIGTERM and keeps the CLI's cleanup confirmation", async () => {
  const { client: c } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: {
        lines: [V1[0] as string],
        termLines: [
          record({ type: "error", session_id: "s1", code: "canceled", message: "interrupted" }),
          record({ type: "terminal", session_id: "s1", status: "canceled", cleanup: "stopped" }),
        ],
        termExit: 1,
      },
    },
    { limits: { shutdownGraceMs: 2000 } },
  );
  const controller = new AbortController();
  const stream = await c.streamPrompt("hi", {
    provider: "p",
    model: "m",
    signal: controller.signal,
  });
  const iterator = stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.kind, "session_created");
  const reason = new Error("user stopped");
  controller.abort(reason);
  const midStream = await obeyError(iterator.next());
  assert.equal(midStream.code, "canceled");
  assert.equal(midStream.cause, reason);
  const final = await obeyError(stream.result());
  assert.equal(final.code, "canceled");
  assert.equal(final.cause, reason);
  assert.equal(final.partial?.cleanup, "stopped");
  await c.close();
});

test("a child that ignores SIGTERM is killed after grace and cleanup stays unknown", async () => {
  const { client: c, fake: f } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: { lines: [V1[0] as string], ignoreTerm: true, hang: true },
    },
    { limits: { shutdownGraceMs: 300 } },
  );
  const controller = new AbortController();
  const stream = await c.streamPrompt("hi", {
    provider: "p",
    model: "m",
    signal: controller.signal,
  });
  for await (const event of stream) {
    assert.equal(event.kind, "session_created");
    break;
  }
  const started = Date.now();
  const error = await obeyError(stream.result());
  assert.ok(Date.now() - started < 3000);
  assert.equal(error.code, "canceled");
  assert.equal(error.partial?.cleanup, "unknown");
  const pid = f.invocations().find((i) => i.command === "run")?.pid as number;
  assert.equal(alive(pid), false);
  await c.close();
});

test("break out of for await closes the stream and reaps the child", async () => {
  const { client: c, fake: f } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: { lines: [V1[0] as string], termLines: [], termExit: 0 },
    },
    { limits: { shutdownGraceMs: 2000 } },
  );
  const stream = await c.streamPrompt("hi", { provider: "p", model: "m" });
  for await (const _ of stream) {
    break;
  }
  const pid = f.invocations().find((i) => i.command === "run")?.pid as number;
  assert.equal(alive(pid), false);
  await assert.rejects(stream.result(), { code: "canceled" });
  await c.close();
});

test("a stream error with no consumer is held, never an unhandled rejection", async () => {
  const before = unhandled.length;
  const { client: c } = client({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { lines: ["{not json"], exit: 0 },
  });
  const stream = await c.streamPrompt("hi", { provider: "p", model: "m" });
  await sleep(300);
  await stream.close();
  const error = await obeyError(stream.result());
  assert.equal(error.code, "protocol_error");
  assert.equal(error.rawRecord, "{not json");
  await sleep(50);
  assert.equal(unhandled.length, before);
  await c.close();
});

test("one consumer per stream: a second iterator and result() during iteration are stream_misuse", async () => {
  const { client: c } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: { lines: [V1[0] as string], delayMs: 0, termLines: [], termExit: 0 },
    },
    { limits: { shutdownGraceMs: 2000 } },
  );
  const stream = await c.streamPrompt("hi", { provider: "p", model: "m" });
  const first = stream[Symbol.asyncIterator]();
  await first.next();
  const pending = assert.rejects(first.next(), { code: "canceled" });
  await assert.rejects(stream.result(), { code: "stream_misuse" });
  await assert.rejects(stream[Symbol.asyncIterator]().next(), { code: "stream_misuse" });
  await stream.close();
  await pending;
  await c.close();
});

test("a record over maxRecordBytes is output_limit", async () => {
  const { client: c } = client(
    {
      doctor: { lines: [doctor(RUN_V1)] },
      run: { lines: [V1[0] as string, `{"pad":"${"x".repeat(5000)}"}`] },
    },
    { limits: { maxRecordBytes: 4096, shutdownGraceMs: 300 } },
  );
  const error = await obeyError(c.runPrompt("hi", { provider: "p", model: "m" }));
  assert.equal(error.code, "output_limit");
  assert.equal(error.session?.sessionId, "s1");
  await c.close();
});

test("a child that exits before reading stdin is a typed error, not an uncaught EPIPE", async () => {
  const { client: c } = client({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { skipStdin: true, exit: 2 },
  });
  const error = await obeyError(
    c.runPrompt("x".repeat(4 * 1024 * 1024), { provider: "p", model: "m" }),
  );
  assert.ok(
    ["protocol_error", "command_error", "incomplete_stream"].includes(error.code),
    error.code,
  );
  assert.equal(error.exitCode, 2);
  await c.close();
});

test("options mutated after the call do not affect the running operation", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { lines: V1 },
  });
  const options = { provider: "p", model: "m", files: ["a.png"] as string[] };
  const running = c.runPrompt("hi", options);
  options.model = "changed";
  options.files.push("b.png");
  await running;
  const run = f.invocations().find((i) => i.command === "run");
  assert.deepEqual(run?.args, [...RUN, "--file", "a.png"]);
  await c.close();
});

test("a closed client rejects with closed_client and close is idempotent", async () => {
  const { client: c, fake: f } = client({ doctor: { lines: [doctor(RUN_V1)] } });
  await c.close();
  await c.close();
  await assert.rejects(c.runPrompt("hi", { provider: "p", model: "m" }), { code: "closed_client" });
  await assert.rejects(c.capabilities(), { code: "closed_client" });
  assert.deepEqual(f.invocations(), []);
});

test("after close the Node.js process has no active handles left and exits on its own", () => {
  const f = fake({
    doctor: { lines: [doctor(RUN_V1)] },
    run: { lines: [V1[0] as string], ignoreTerm: true, hang: true },
  });
  const script = join(import.meta.dirname, "handles-probe.ts");
  const child = spawnSync(process.execPath, [script, FAKE, JSON.stringify(f.env)], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout) as {
    code: string;
    atClose: string[];
    resources: string[];
    foreign: string[];
  };
  console.log(
    `active resources: at close() ${JSON.stringify(report.atClose)}, next turn ${JSON.stringify(report.resources)}`,
  );
  assert.equal(report.code, "canceled");
  assert.deepEqual(
    report.resources.filter((kind) => kind !== "PipeWrap" && kind !== "TTYWrap"),
    [],
  );
  assert.deepEqual(report.foreign, []);
});

test("an abort while negotiating with the daemon is canceled with the reason; run is never spawned", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [doctor(RUN_V2)] },
    status: { hang: true },
    run: { lines: V1 },
  });
  const controller = new AbortController();
  const reason = new Error("user stopped");
  setTimeout(() => controller.abort(reason), 300);
  const error = await obeyError(
    c.runPrompt("hi", { provider: "p", model: "m", camp: "c1", signal: controller.signal }),
  );
  assert.equal(error.code, "canceled");
  assert.equal(error.cause, reason);
  assert.deepEqual(
    f.invocations().map((i) => i.command),
    ["doctor", "status"],
  );
  await c.close();
});

test("the SDK's own bound on finite commands is timeout with a TimeoutError", async () => {
  const saved = timing.unaryTimeoutMs;
  timing.unaryTimeoutMs = 300;
  try {
    const { client: c } = client({ doctor: { lines: [doctor(RUN_V2)] }, status: { hang: true } });
    await c.capabilities();
    const error = await obeyError(c.status());
    assert.equal(error.code, "timeout");
    assert.equal((error.cause as Error).name, "TimeoutError");
    await c.close();
  } finally {
    timing.unaryTimeoutMs = saved;
  }
});

test("a doctor document without capabilities is unsupported_protocol before any run", async () => {
  const { client: c, fake: f } = client({
    doctor: { lines: [JSON.stringify({ schema: "obey.doctor", version: 1, status: "pass" })] },
    run: { lines: V1 },
  });
  const error = await obeyError(c.runPrompt("hi", { provider: "p", model: "m" }));
  assert.equal(error.code, "unsupported_protocol");
  assert.deepEqual(
    f.invocations().map((i) => i.command),
    ["doctor"],
  );
  await c.close();
});
