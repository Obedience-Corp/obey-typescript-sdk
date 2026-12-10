import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatGoDuration,
  mergeSession,
  prepareRun,
  runArgs,
  validatePrompt,
} from "../../src/core/argv.ts";
import { decodeCapabilities, planRun, runNeedsDaemonStatus } from "../../src/core/doctor.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure, String(error));
    return error.code;
  }
  return undefined;
}

test("Go time.Duration.String() formats match for whole milliseconds", () => {
  // Expected strings were produced by Go: (time.Duration(ms) * time.Millisecond).String().
  const cases: [number, string][] = [
    [0, "0s"],
    [1, "1ms"],
    [500, "500ms"],
    [999, "999ms"],
    [1000, "1s"],
    [1500, "1.5s"],
    [59999, "59.999s"],
    [60000, "1m0s"],
    [90000, "1m30s"],
    [120000, "2m0s"],
    [3600000, "1h0m0s"],
    [3723456, "1h2m3.456s"],
    [86400000, "24h0m0s"],
  ];
  for (const [ms, expected] of cases) {
    assert.equal(formatGoDuration(ms), expected, String(ms));
  }
});

test("run v1 is flagless and v2 appends --protocol-version 2, in Go's flag order", () => {
  const settings = prepareRun(undefined, undefined, {
    provider: "p",
    model: "m",
    camp: "camp",
    workingDirectory: "/w",
    agent: "a",
    agentProfile: "ap",
    timerOwner: "owner",
    mode: "plan",
    reasoningEffort: "high",
    festivalId: "F1",
    taskId: "T1",
    config: { b: 1, a: [true] },
    timerPromptsToClient: true,
    files: ["x.txt", "y z.txt"],
    runTimeoutMs: 90000,
  });
  const v1 = [
    "run",
    "--input",
    "-",
    "--json",
    "--provider",
    "p",
    "--model",
    "m",
    "--campaign",
    "camp",
    "--workdir",
    "/w",
    "--agent",
    "a",
    "--agent-profile",
    "ap",
    "--timer-owner",
    "owner",
    "--mode",
    "plan",
    "--reasoning-effort",
    "high",
    "--festival",
    "F1",
    "--task",
    "T1",
    "--config",
    '{"b":1,"a":[true]}',
    "--timer-prompts-to-client",
    "--file",
    "x.txt",
    "--file",
    "y z.txt",
    "--timeout",
    "1m30s",
  ];
  assert.deepEqual(runArgs(settings, 1), v1);
  assert.deepEqual(runArgs(settings, 2), [...v1, "--protocol-version", "2"]);
  assert.deepEqual(runArgs(prepareRun(undefined, undefined, { provider: "p", model: "m" }), 1), [
    "run",
    "--input",
    "-",
    "--json",
    "--provider",
    "p",
    "--model",
    "m",
  ]);
  assert.deepEqual(
    runArgs(
      prepareRun(undefined, undefined, { provider: "p", model: "m", runTimeoutMs: 0 }),
      1,
    ).slice(-2),
    ["--timeout", "0s"],
  );
});

test("per-call options merge over defaults; empty selects the default", () => {
  const defaults = { provider: "dp", model: "dm", mode: "build", config: { x: 1 }, camp: "dc" };
  const merged = mergeSession(defaults, { model: "", mode: "plan", timerPromptsToClient: true });
  assert.deepEqual(merged, {
    provider: "dp",
    model: "dm",
    camp: "dc",
    mode: "plan",
    timerPromptsToClient: true,
    config: { x: 1 },
  });
  assert.notEqual(merged.config, defaults.config);
  assert.deepEqual(mergeSession(defaults, { config: { y: 2 } }).config, { y: 2 });
  assert.equal(
    mergeSession({ timerPromptsToClient: true }, { timerPromptsToClient: false })
      .timerPromptsToClient,
    true,
  );
});

test("the client camp wins over the session-default camp unless the call names one", () => {
  const defaults = { provider: "p", model: "m", camp: "default-camp" };
  assert.equal(prepareRun(defaults, "client-camp", {}).camp, "client-camp");
  assert.equal(prepareRun(defaults, "client-camp", { camp: "call-camp" }).camp, "call-camp");
  assert.equal(prepareRun(defaults, undefined, {}).camp, "default-camp");
});

test("invalid run options and prompts are rejected before anything is spawned", () => {
  const base = { provider: "p", model: "m" };
  assert.equal(
    code(() => prepareRun(undefined, undefined, { provider: " ", model: "m" })),
    "invalid_options",
  );
  assert.equal(
    code(() => prepareRun(undefined, undefined, { ...base, runTimeoutMs: -1 })),
    "invalid_options",
  );
  assert.equal(
    code(() => prepareRun(undefined, undefined, { ...base, runTimeoutMs: 1.5 })),
    "invalid_options",
  );
  assert.equal(
    code(() =>
      prepareRun(undefined, undefined, {
        ...base,
        config: [] as unknown as Record<string, unknown>,
      }),
    ),
    "invalid_options",
  );
  assert.equal(
    code(() => prepareRun(undefined, undefined, { ...base, config: { n: 1n } })),
    "invalid_options",
  );
  assert.equal(
    code(() => prepareRun(undefined, undefined, { ...base, model: 7 as unknown as string })),
    "invalid_options",
  );
  assert.equal(
    code(() => validatePrompt("  \n")),
    "invalid_input",
  );
  assert.equal(validatePrompt("$(rm -rf /)\n\u{1f600}"), "$(rm -rf /)\n\u{1f600}");
});

test("run planning picks v2 only with an explicit camp, advertised v2 and daemon features", () => {
  const caps = (versions: number[]) =>
    decodeCapabilities(
      JSON.stringify({
        schema: "obey.doctor",
        version: 3,
        capabilities: { session_run: { protocol: "obey.session.run", versions } },
      }),
    );
  const live = {
    chat_surfaces: true,
    durable_turns: true,
    turn_identity: true,
    send_acceptance: true,
  };
  const status = (features: Record<string, boolean>) => ({
    kind: "status" as const,
    status: { version: "", hostname: "", capabilitiesPresent: true, features, raw: "{}" },
  });
  assert.deepEqual(planRun(caps([1, 2]), { camp: "c" }, status(live)), {
    version: 2,
    requireAcceptance: true,
    fidelity: "live",
  });
  assert.equal(runNeedsDaemonStatus(caps([1, 2]), {}), false);
  assert.equal(runNeedsDaemonStatus(caps([1]), { camp: "c" }), false);
  assert.equal(runNeedsDaemonStatus(caps([1, 2]), { camp: "c" }), true);
  assert.equal(planRun(caps([1, 2]), {}, status(live)).version, 1);
  assert.equal(
    planRun(caps([1, 2]), { camp: "c" }, status({ ...live, turn_identity: false })).version,
    1,
  );
  assert.equal(planRun(caps([1, 2]), { camp: "c" }, { kind: "unsupported_protocol" }).version, 1);
  assert.equal(
    code(() => planRun(caps([1]), { camp: "c", requireLiveEvents: true }, status(live))),
    "unsupported_capability",
  );
  assert.equal(
    code(() => planRun(caps([2]), {}, status(live))),
    "unsupported_protocol",
  );
  assert.equal(
    code(() => planRun(caps([1]), { timerOwner: "o" }, status(live))),
    "unsupported_protocol",
  );
});
