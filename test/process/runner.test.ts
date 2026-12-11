import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Limits } from "../../src/core/types.ts";
import { normalizeLimits } from "../../src/process/limits.ts";
import { type ChildHandle, Runner, StartFailure } from "../../src/process/runner.ts";
import { alive, FAKE, fake, type Plan } from "./harness.ts";

async function startFake(
  plan: Plan,
  limits: Limits = {},
  options: { stdin?: Uint8Array; signal?: AbortSignal; platform?: string; args?: string[] } = {},
): Promise<{
  runner: Runner;
  child: ChildHandle;
  invocations: ReturnType<typeof fake>["invocations"];
}> {
  const f = fake(plan, { FAKE_OBEY_VALUE: "replaced" });
  const runner = new Runner(FAKE, normalizeLimits(limits), options.platform);
  const child = await runner.start({
    args: options.args ?? ["run"],
    env: f.env,
    stdin: options.stdin,
    signal: options.signal,
  });
  return { runner, child, invocations: f.invocations };
}

async function drainAll(child: ChildHandle): Promise<string[]> {
  const records: string[] = [];
  for (;;) {
    const record = await child.drainNext();
    if (record === undefined) {
      return records;
    }
    records.push(record);
  }
}

test("prompt bytes reach stdin unchanged, never argv; env overrides reach the child only", async () => {
  const prompt = "$(touch should-never-exist)\nquotes '\"; & | `id` \u{1f600} \u0000 end";
  const bytes = new TextEncoder().encode(prompt);
  const { child } = await startFake(
    { run: { echo: true } },
    {},
    {
      stdin: bytes,
      args: ["run", "$(echo bad)", ";*"],
    },
  );
  const record = await child.next();
  const echoed = JSON.parse(record as string) as {
    args: string[];
    stdinHex: string;
    value: string;
  };
  assert.equal(echoed.stdinHex, Buffer.from(bytes).toString("hex"));
  assert.deepEqual(echoed.args, ["run", "$(echo bad)", ";*"]);
  assert.ok(!echoed.args.some((arg) => arg.includes("touch")));
  assert.equal(echoed.value, "replaced");
  assert.equal(process.env.FAKE_OBEY_VALUE, undefined);
  const out = await child.wait();
  assert.equal(out.exitCode, 0);
  assert.equal(out.failure, undefined);
});

test("a multi-byte character split across writes and a final record without newline decode intact", async () => {
  const text = Buffer.from('{"t":"café \u{1f600}"}\n{"last":true}', "utf8");
  const cut1 = text.indexOf(0xc3) + 1;
  const cut2 = text.indexOf(0xf0) + 2;
  const { child } = await startFake({
    run: {
      chunksHex: [
        { hex: text.subarray(0, cut1).toString("hex"), delayMs: 30 },
        { hex: text.subarray(cut1, cut2).toString("hex"), delayMs: 30 },
        { hex: text.subarray(cut2).toString("hex") },
      ],
    },
  });
  assert.deepEqual(await drainAll(child), ['{"t":"café \u{1f600}"}', '{"last":true}']);
  assert.equal((await child.wait()).exitCode, 0);
});

test("stderr keeps only a bounded tail", async () => {
  const { child } = await startFake(
    { run: { stderrRepeat: 200_000, stderr: "distinctive-final-suffix", lines: ["{}"] } },
    { stderrTailBytes: 1024 },
  );
  await drainAll(child);
  const out = await child.wait();
  assert.equal(out.stderrTail?.length, 1024);
  assert.ok(out.stderrTail?.endsWith("distinctive-final-suffix"));
});

test("a record over maxRecordBytes is output_limit and the child is reaped", async () => {
  const { child } = await startFake(
    { run: { flood: true } },
    {
      maxRecordBytes: 64,
      shutdownGraceMs: 200,
    },
  );
  const out = await child.wait();
  assert.equal(out.outputLimit, true);
  assert.equal(await child.drainNext(), undefined);
  assert.equal(alive(child.pid as number), false);
});

test("the default 64 MiB record limit holds a 64 MiB + 1 byte line", async () => {
  const { child } = await startFake(
    { run: { hugeBytes: 64 * 1024 * 1024 + 32 * 1024 } },
    {
      shutdownGraceMs: 200,
    },
  );
  const out = await child.wait();
  assert.equal(out.outputLimit, true);
});

test("a stalled consumer pauses stdout with bounded memory, then reads every record in order", async () => {
  const { child } = await startFake(
    { run: { count: 2000, padBytes: 4096 } },
    {
      eventQueueSize: 4,
    },
  );
  await sleep(300);
  assert.equal(child.stdoutPaused, true);
  const buffered = child.bufferedRecords;
  assert.ok(buffered < 100, `buffered ${buffered}`);
  await sleep(300);
  assert.equal(child.bufferedRecords, buffered);
  assert.equal(child.finished, false);
  let expected = 0;
  for (;;) {
    const record = await child.next();
    if (record === undefined) {
      break;
    }
    assert.ok(record.startsWith(`${expected}:`), `record ${expected}`);
    expected++;
  }
  assert.equal(expected, 2000);
  assert.equal((await child.wait()).exitCode, 0);
});

test("a SIGTERM-ignoring shell whose descendant holds stdout closes within the grace bound", {
  skip: process.platform === "win32",
}, async () => {
  const runner = new Runner("/bin/sh", normalizeLimits({ shutdownGraceMs: 500 }));
  const child = await runner.start({ args: ["-c", 'trap "" TERM; echo ready; sleep 5; true'] });
  assert.equal(await child.next(), "ready");
  const shell = child.pid as number;
  const descendant = Number(
    execFileSync("pgrep", ["-P", String(shell)], { encoding: "utf8" }).trim(),
  );
  assert.ok(descendant > 0);
  const started = performance.now();
  await child.close();
  const elapsed = performance.now() - started;
  console.log(`close() with a stdout-holding descendant: ${elapsed.toFixed(0)} ms`);
  assert.ok(elapsed >= 450 && elapsed < 1500, `close took ${elapsed} ms`);
  const out = await child.wait();
  assert.equal(out.exitCode, -1);
  assert.equal(out.abort, "canceled");
  assert.equal(alive(shell), false);
  assert.equal(alive(descendant), true);
  await runner.close();
});

test("a child that ignores SIGTERM is killed after the grace period", async () => {
  const { child } = await startFake(
    { run: { ignoreTerm: true, lines: ["ready"], hang: true } },
    {
      shutdownGraceMs: 200,
    },
  );
  assert.equal(await child.next(), "ready");
  const started = Date.now();
  await Promise.all(Array.from({ length: 10 }, () => child.close()));
  assert.ok(Date.now() - started < 3000);
  const out = await child.wait();
  assert.equal(out.abort, "canceled");
  assert.equal(out.exitCode, -1);
  assert.equal(alive(child.pid as number), false);
});

test("after SIGTERM the cleanup record is drained during the grace period", async () => {
  const { child } = await startFake(
    { run: { lines: ["ready"], termLines: ["terminal"] } },
    {
      shutdownGraceMs: 2000,
    },
  );
  assert.equal(await child.next(), "ready");
  child.cancel({ kind: "abort", abort: "canceled", reason: undefined });
  await assert.rejects(child.next(), { name: "CanceledRead" });
  assert.equal(await child.drainNext(), "terminal");
  const out = await child.wait();
  assert.equal(out.exitCode, 0);
  assert.equal(out.abort, "canceled");
});

for (const budget of [0, 512]) {
  test(`unread shutdown records keep order; budget ${budget === 0 ? "default" : budget}`, async () => {
    const { child } = await startFake(
      {
        run: {
          count: 257,
          padBytes: 4096,
          termLines: ["terminal"],
          termStderr: "shutdown-cleanup-ack",
        },
      },
      { eventQueueSize: 1, maxRecordBytes: 8192, maxShutdownBytes: budget, shutdownGraceMs: 3000 },
    );
    const deadline = Date.now() + 3000;
    while (child.bufferedRecords < 1 && Date.now() < deadline) {
      await sleep(5);
    }
    await child.close();
    const out = await child.wait();
    assert.equal(out.exitCode, 0);
    assert.ok(out.stderrTail?.includes("shutdown-cleanup-ack"));
    assert.equal(out.abort, "canceled");
    assert.equal(out.outputLimit === true, budget !== 0);
    const records = await drainAll(child);
    if (budget === 0) {
      assert.equal(records.length, 258);
      records.slice(0, 257).forEach((r, i) => {
        assert.ok(r.startsWith(`${i}:`), `order ${i}`);
      });
      assert.equal(records.at(-1), "terminal");
    } else {
      assert.ok(records.length <= 1 + budget / 64);
    }
  });
}

const BURST = Array.from({ length: 20 }, (_, i) => `${i}:${"y".repeat(100)}\n`).join("");

test("records arriving in one stdout chunk past a full queue are held, then delivered in order", async () => {
  const { child } = await startFake(
    { run: { chunksHex: [{ hex: Buffer.from(BURST).toString("hex") }] } },
    { eventQueueSize: 1 },
  );
  const deadline = Date.now() + 3000;
  while (child.bufferedRecords < 20 && Date.now() < deadline) {
    await sleep(5);
  }
  assert.equal(child.bufferedRecords, 20);
  assert.equal(child.stdoutPaused, true);
  for (let i = 0; i < 20; i++) {
    assert.ok((await child.next())?.startsWith(`${i}:`), `order ${i}`);
  }
  assert.equal(await child.next(), undefined);
  assert.equal((await child.wait()).exitCode, 0);
});

test("records held past a full queue count against the shutdown budget on cancel", async () => {
  const budget = 512;
  const { child } = await startFake(
    {
      run: {
        chunksHex: [{ hex: Buffer.from(BURST).toString("hex") }],
        termLines: ["terminal"],
      },
    },
    { eventQueueSize: 1, maxShutdownBytes: budget, shutdownGraceMs: 3000 },
  );
  const deadline = Date.now() + 3000;
  while (child.bufferedRecords < 20 && Date.now() < deadline) {
    await sleep(5);
  }
  assert.equal(child.bufferedRecords, 20);
  await child.close();
  const out = await child.wait();
  assert.equal(out.outputLimit, true);
  const records = await drainAll(child);
  assert.ok(records[0]?.startsWith("0:"));
  assert.ok(records.length <= 1 + budget / 64, `drained ${records.length}`);
});

test("a child that exits before reading stdin is not an uncaught EPIPE", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    const { child } = await startFake(
      { run: { skipStdin: true, exit: 3 } },
      {},
      {
        stdin: new Uint8Array(4 * 1024 * 1024).fill(0x61),
      },
    );
    const out = await child.wait();
    assert.equal(out.exitCode, 3);
    assert.equal(out.failure, undefined);
    await sleep(50);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

test("a missing binary and an already-aborted signal fail at start; nothing is spawned", async () => {
  const missing = new Runner("/does-not-exist/obey", normalizeLimits({}));
  await assert.rejects(missing.start({ args: [] }), (error: unknown) => {
    assert.ok(error instanceof StartFailure);
    assert.equal(error.code, "binary_not_found");
    return true;
  });
  const f = fake({ run: { lines: ["{}"] } });
  const runner = new Runner(FAKE, normalizeLimits({}));
  const reason = new Error("stop");
  await assert.rejects(
    runner.start({ args: ["run"], env: f.env, signal: AbortSignal.abort(reason) }),
    (error: unknown) => {
      assert.ok(error instanceof StartFailure);
      assert.equal(error.code, "canceled");
      assert.equal(error.cause, reason);
      return true;
    },
  );
  assert.deepEqual(f.invocations(), []);
});

test("an abort signal mid-run starts shutdown with the abort reason", async () => {
  const controller = new AbortController();
  const { child } = await startFake(
    { run: { lines: ["ready"], termLines: [], termExit: 0 } },
    {
      shutdownGraceMs: 2000,
    },
    { signal: controller.signal },
  );
  assert.equal(await child.next(), "ready");
  const reason = new DOMException("deadline", "TimeoutError");
  controller.abort(reason);
  await assert.rejects(child.next(), { name: "CanceledRead" });
  const out = await child.wait();
  assert.equal(out.abort, "timeout");
  assert.equal(out.abortReason, reason);
  assert.equal(out.exitCode, 0);
});

test("on Windows there is no graceful step: the child is killed after the grace period", async () => {
  const { child } = await startFake(
    { run: { lines: ["ready"], termLines: ["terminal"] } },
    { shutdownGraceMs: 300 },
    { platform: "win32" },
  );
  assert.equal(await child.next(), "ready");
  await child.close();
  const out = await child.wait();
  assert.equal(out.exitCode, -1);
  assert.equal(out.abort, "canceled");
  assert.deepEqual(await drainAll(child), []);
});

test("a closed runner refuses to start and clean EOF stays EOF", async () => {
  const { runner, child } = await startFake({ run: { lines: ["{}"] } });
  assert.equal(await child.next(), "{}");
  await child.wait();
  for (let i = 0; i < 100; i++) {
    assert.equal(await child.next(), undefined);
  }
  await runner.close();
  await assert.rejects(runner.start({ args: [] }), { code: "closed_client" });
});
