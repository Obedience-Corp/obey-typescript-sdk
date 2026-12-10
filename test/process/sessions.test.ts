import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureLines, type Plan } from "./harness.ts";
import {
  CAMP,
  commands,
  fixture,
  obeyError,
  readyFile,
  SESSION,
  SESSION_REF,
  sessionClient,
  sessionPlan,
  TURN,
  turnDoc,
  until,
} from "./session-fake.ts";

const KEYS = { idempotencyKey: "key1", clientRef: "job1" };
const SCOPE = {
  campaign_id: CAMP,
  session_id: SESSION,
  idempotency_key: "key1",
  client_ref: "job1",
};

function sendRecord(fields: Record<string, unknown>): string {
  return JSON.stringify({ protocol: "obey.session.send", version: 1, ...SCOPE, ...fields });
}
const receipt = (status: unknown, extra: Record<string, unknown> = {}) =>
  sendRecord({
    type: "event",
    turn_id: TURN,
    payload_type: "local.v1.SendMessageResponse",
    payload: { accepted: { turn_id: TURN, status, future: "retained" } },
    ...extra,
  });
const sendTerminal = (status: string, outcome: string, turn = TURN) =>
  sendRecord({
    type: "terminal",
    status,
    outcome,
    cleanup: "not_owned",
    ...(turn === "" ? {} : { turn_id: turn }),
  });
const sendError = (code: string, extra: Record<string, unknown> = {}) =>
  sendRecord({
    type: "error",
    code,
    message: "fixture refusal/uncertainty",
    severity: "error",
    ...extra,
  });

async function openSession(plan: Plan, options = {}) {
  const harness = sessionClient(
    sessionPlan({
      "session info": { lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })] },
      ...plan,
    }),
    options,
  );
  return { ...harness, session: await harness.client.openSession(SESSION_REF) };
}

test("createSession replays create_success with Go's argv and option precedence", async () => {
  const { client, fake } = sessionClient(
    sessionPlan({ "session create": { lines: fixtureLines("create_success") } }),
    {
      camp: CAMP,
      sessionDefaults: {
        provider: "p",
        model: "m",
        camp: "ignored",
        mode: "plan",
        config: { a: 1 },
      },
    },
  );
  const session = await client.createSession({ workingDirectory: "/work", taskId: "task" });
  assert.deepEqual(session.ref, { campId: "c1", sessionId: "s1" });
  const create = fake.invocations().find((call) => call.command === "session create");
  assert.deepEqual(create?.args, [
    "session",
    "create",
    "--campaign",
    "c1",
    "--provider",
    "p",
    "--model",
    "m",
    "--json",
    "--protocol-version",
    "1",
    "--workdir",
    "/work",
    "--mode",
    "plan",
    "--task",
    "task",
    "--config",
    '{"a":1}',
  ]);
  const explicit = await client.createSession({ camp: "c1" });
  assert.equal(explicit.ref.sessionId, "s1");
  const missing = sessionClient(sessionPlan({}), { sessionDefaults: {} });
  const error = await obeyError(missing.client.createSession({ camp: "c1" }));
  assert.equal(error.code, "invalid_input");
  assert.deepEqual(commands(missing.fake), []);
  await Promise.all([client.close(), missing.client.close()]);
});

test("createSession that fails after the ID was assigned rejects with that session", async () => {
  const { client } = sessionClient(
    sessionPlan({ "session create": { lines: fixtureLines("create_indeterminate"), exit: 1 } }),
    {
      camp: CAMP,
    },
  );
  const error = await obeyError(client.createSession());
  assert.deepEqual(error.session, { campId: "c1", sessionId: "s1" });
  assert.notEqual(error.code, "invalid_input");
  await client.close();
});

test("openSession confirms the exact identity and refuses another", async () => {
  const { client, session } = await openSession({});
  assert.deepEqual(session.ref, SESSION_REF);
  const foreign = sessionClient(
    sessionPlan({
      "session info": {
        lines: [JSON.stringify({ session: { id: "foreign", campaign_id: CAMP } })],
      },
    }),
  );
  const error = await obeyError(foreign.client.openSession(SESSION_REF));
  assert.equal(error.code, "scope_mismatch");
  assert.ok(error.rawRecord?.includes("foreign"));
  assert.equal(
    (await obeyError(client.openSession({ campId: " ", sessionId: SESSION }))).code,
    "invalid_input",
  );
  const info = foreign.fake.invocations().find((call) => call.command === "session info");
  assert.deepEqual(info?.args, [
    "session",
    "info",
    "id:s1",
    "--campaign",
    "c1",
    "--json",
    "--errors-json",
  ]);
  await Promise.all([client.close(), foreign.client.close()]);
});

test("send replays immediate, queued and deduplicated receipts and keeps the prompt off argv", async () => {
  const cases: [string, string, number | undefined, boolean][] = [
    ["send_immediate", "TURN_RUNNING", undefined, false],
    ["send_queued", "TURN_QUEUED", 0, false],
    ["send_deduped", "TURN_COMPLETED", undefined, true],
  ];
  for (const [name, status, position, deduplicated] of cases) {
    const { client, fake, session } = await openSession({
      "session send": { lines: fixtureLines(name), capture: true },
    });
    const prompt = "private prompt\nexact UTF8: λ";
    const turn = await session.send(prompt, { ...KEYS, mode: "plan", model: "per-turn-model" });
    assert.deepEqual(turn.ref, { campId: CAMP, sessionId: SESSION, turnId: TURN, ...KEYS }, name);
    assert.equal(turn.acceptance?.status, status, name);
    assert.equal(turn.acceptance?.queuePosition, position, name);
    assert.equal(turn.acceptance?.deduplicated, deduplicated, name);
    assert.ok(Object.isFrozen(turn.acceptance));
    const captured = JSON.parse(readFileSync(`${fake.log}.payload`, "utf8"));
    assert.equal(captured.input, prompt);
    assert.deepEqual(captured.args, [
      "session",
      "send",
      "s1",
      "--campaign",
      "c1",
      "--input",
      "-",
      "--json",
      "--protocol-version",
      "1",
      "--idempotency-key",
      "key1",
      "--client-ref",
      "job1",
      "--mode",
      "plan",
      "--model",
      "per-turn-model",
    ]);
    assert.equal(commands(fake).filter((c) => c === "session send").length, 1);
    await client.close();
  }
});

test("send generates the idempotency key before spawning and submits that key", async () => {
  const { client, fake, session } = await openSession({
    "session send": {
      lines: [
        JSON.stringify({
          protocol: "obey.session.send",
          version: 1,
          type: "event",
          payload_type: "local.v1.SendMessageResponse",
          payload: { accepted: { turn_id: TURN, status: "TURN_QUEUED" } },
          campaign_id: CAMP,
          session_id: SESSION,
          turn_id: TURN,
        }),
        JSON.stringify({
          protocol: "obey.session.send",
          version: 1,
          type: "terminal",
          status: "completed",
          outcome: "accepted",
          cleanup: "not_owned",
          campaign_id: CAMP,
          session_id: SESSION,
          turn_id: TURN,
        }),
      ],
      capture: true,
    },
  });
  const turn = await session.send("prompt");
  assert.match(turn.ref.idempotencyKey ?? "", /^[0-9a-f]{32}$/);
  const args: string[] = JSON.parse(readFileSync(`${fake.log}.payload`, "utf8")).args;
  assert.equal(args[args.indexOf("--idempotency-key") + 1], turn.ref.idempotencyKey);
  await client.close();
});

test("send failures report uncertainty, the key and any known turn, and never retry", async () => {
  const cases: [
    string,
    readonly string[],
    number,
    (e: Awaited<ReturnType<typeof obeyError>>) => void,
  ][] = [
    ["send_indeterminate (corpus)", fixtureLines("send_indeterminate"), 1, () => {}],
    ["send_rejected (corpus, unscoped error)", fixtureLines("send_rejected"), 1, () => {}],
    ["send_undelivered (corpus, unscoped error)", fixtureLines("send_undelivered"), 1, () => {}],
    ["send_empty_dedup_stream (corpus)", [], 0, () => {}],
    [
      "foreign key",
      [
        receipt("TURN_QUEUED", { idempotency_key: "foreign-key" }),
        sendTerminal("completed", "accepted"),
      ],
      0,
      (e) => assert.equal(e.turnId, undefined),
    ],
    [
      "foreign session",
      [receipt("TURN_QUEUED", { session_id: "foreign" }), sendTerminal("completed", "accepted")],
      0,
      (e) => assert.equal(e.turnId, undefined),
    ],
    [
      "valid then foreign",
      [
        receipt("TURN_QUEUED"),
        receipt("TURN_QUEUED", { idempotency_key: "foreign-key", turn_id: "foreign-turn" }),
      ],
      7,
      (e) => {
        assert.equal(e.turnId, TURN);
        assert.equal(e.acceptance?.status, "TURN_QUEUED");
      },
    ],
    [
      "receipt then crash (partial)",
      [receipt("TURN_QUEUED")],
      7,
      (e) => {
        assert.equal(e.turnId, TURN);
        assert.equal(e.acceptance?.ref.turnId, TURN);
      },
    ],
    [
      "missing receipt",
      [sendTerminal("completed", "accepted")],
      0,
      (e) => assert.equal(e.turnId, TURN),
    ],
    [
      "error naming the turn",
      [sendError("indeterminate_acceptance", { turn_id: TURN }), sendTerminal("failed", "failed")],
      7,
      (e) => assert.equal(e.turnId, TURN),
    ],
    [
      "unknown status keeps structural identity",
      [
        receipt("FUTURE_STATUS"),
        sendError("indeterminate_acceptance", { turn_id: TURN }),
        sendTerminal("failed", "failed"),
      ],
      7,
      (e) => {
        assert.equal(e.turnId, TURN);
        assert.equal(e.acceptance, undefined);
        assert.ok(e.rawRecord !== undefined);
      },
    ],
    ["wire version", [receipt("TURN_QUEUED", { version: 99 })], 0, () => {}],
    [
      "error with a foreign key",
      [
        sendError("invalid_input", { idempotency_key: "foreign-key" }),
        sendTerminal("failed", "failed", ""),
      ],
      7,
      () => {},
    ],
    [
      "explicit uncertainty",
      [
        sendError("invalid_input", { acceptance_indeterminate: true }),
        sendTerminal("failed", "failed", ""),
      ],
      7,
      () => {},
    ],
  ];
  for (const [name, lines, exit, check] of cases) {
    const { client, fake, session } = await openSession({ "session send": { lines, exit } });
    const error = await obeyError(session.send("prompt", KEYS));
    assert.equal(error.code, "indeterminate_acceptance", name);
    assert.equal(error.acceptanceIndeterminate, true, name);
    assert.equal(error.idempotencyKey, "key1", name);
    assert.equal(error.clientRef, "job1", name);
    check(error);
    assert.equal(commands(fake).filter((c) => c === "session send").length, 1, name);
    await client.close();
  }
});

test("send_rejected and send_undelivered, scoped to the send, replay as their corpus codes", async () => {
  for (const [name, code] of [
    ["send_rejected", "daemon_error"],
    ["send_undelivered", "undelivered_note"],
  ] as const) {
    const { client, fake, session } = await openSession({
      "session send": { lines: fixture(name, SCOPE), exit: 1 },
    });
    const error = await obeyError(session.send("prompt", KEYS));
    assert.equal(error.code, code, `${name}: ${error.message}`);
    assert.equal(error.acceptanceIndeterminate, false, name);
    assert.equal(error.idempotencyKey, "key1", name);
    assert.equal(commands(fake).filter((c) => c === "session send").length, 1, name);
    await client.close();
  }
});

test("a validated, scoped CLI refusal is definite; an unknown validated code stays as sent", async () => {
  const definite = await openSession({
    "session send": {
      lines: [sendError("undelivered_note"), sendTerminal("failed", "failed", "")],
      exit: 7,
    },
  });
  const note = await obeyError(definite.session.send("prompt", KEYS));
  assert.equal(note.code, "undelivered_note");
  assert.equal(note.acceptanceIndeterminate, false);
  const invalid = await openSession({
    "session send": {
      lines: [sendError("invalid_input"), sendTerminal("failed", "failed", "")],
      exit: 7,
    },
  });
  assert.equal(
    (await obeyError(invalid.session.send("prompt", KEYS))).acceptanceIndeterminate,
    false,
  );
  const future = await openSession({
    "session send": {
      lines: [sendError("future_policy_code"), sendTerminal("failed", "failed", "")],
      exit: 7,
    },
  });
  const unknown = await obeyError(future.session.send("prompt", KEYS));
  assert.equal(unknown.code, "future_policy_code");
  assert.equal(unknown.acceptanceIndeterminate, true);
  assert.ok(unknown.rawRecord?.includes("future_policy_code"));
  await Promise.all([definite.client.close(), invalid.client.close(), future.client.close()]);
});

test("send refuses before spawning when the CLI or daemon lacks what Go requires", async () => {
  const { ALL_PROTOCOLS, ALL_FEATURES } = await import("./session-fake.ts");
  const { session_send: _, ...noSend } = ALL_PROTOCOLS;
  const cases: [string, Parameters<typeof sessionPlan>[1], string, Record<string, unknown>][] = [
    ["old CLI", { protocols: noSend }, "unsupported_protocol", {}],
    [
      "no send_acceptance",
      { features: { ...ALL_FEATURES, send_acceptance: false } },
      "unsupported_capability",
      {},
    ],
    [
      "no per_turn_model",
      { features: { ...ALL_FEATURES, per_turn_model: false } },
      "unsupported_capability",
      { model: "m" },
    ],
  ];
  for (const [name, options, code, extra] of cases) {
    const harness = sessionClient(
      sessionPlan(
        {
          "session info": {
            lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })],
          },
          "session send": { lines: fixtureLines("send_queued") },
        },
        options,
      ),
    );
    const session = await harness.client.openSession(SESSION_REF);
    const error = await obeyError(session.send("prompt", { ...KEYS, ...extra }));
    assert.equal(error.code, code, name);
    assert.equal(error.idempotencyKey, "key1", name);
    assert.equal(error.acceptanceIndeterminate, false, name);
    assert.ok(!commands(harness.fake).includes("session send"), name);
    await harness.client.close();
  }
});

test("send validates options and attachments locally, before any child, without blocking on a FIFO", async () => {
  const { client, fake, session } = await openSession({
    "session send": { lines: fixtureLines("send_queued") },
  });
  const root = fake.dir;
  const invalidFile = join(root, "invalid");
  writeFileSync(invalidFile, "unsupported file");
  const fifo = join(root, "pipe");
  execFileSync("mkfifo", [fifo]);
  const png = join(root, "small.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const before = fake.invocations().length;
  const started = Date.now();
  const fifoError = await obeyError(session.send("prompt", { files: [fifo] }));
  assert.ok(Date.now() - started < 2000);
  assert.equal(fifoError.code, "invalid_input");
  assert.match(fifoError.idempotencyKey ?? "", /^[0-9a-f]{32}$/);
  for (const options of [
    { files: [invalidFile] },
    { files: [root] },
    { files: Array.from({ length: 9 }, () => png) },
    { mode: "stop" },
    { mode: "vendor:x" },
    { idempotencyKey: " padded" },
    { clientRef: "x".repeat(65) },
    { model: " " },
  ]) {
    const error = await obeyError(session.send("prompt", options));
    assert.equal(error.code, "invalid_input", JSON.stringify(options));
    assert.equal(error.acceptanceIndeterminate, false);
  }
  assert.equal((await obeyError(session.send(" "))).code, "invalid_input");
  assert.equal(
    (await obeyError(session.send("x".repeat(6 * 1024 * 1024), { files: [png] }))).code,
    "invalid_input",
  );
  const big = join(root, "large.png");
  writeFileSync(big, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  truncateSync(big, 10 * 1024 * 1024 + 1);
  assert.equal((await obeyError(session.send("prompt", { files: [big] }))).code, "invalid_input");
  assert.equal(fake.invocations().length, before);
  await client.close();
});

test("aborting after the receipt keeps the key and receipt and reports uncertainty", async () => {
  const cases: [string, Plan["session send"], string][] = [
    [
      "cancel after receipt",
      {
        lines: [receipt("TURN_QUEUED")],
        ready: true,
        termLines: [sendError("canceled", { turn_id: TURN }), sendTerminal("canceled", "canceled")],
        termExit: 7,
      },
      "canceled",
    ],
    [
      "terminal then over-limit output during shutdown",
      {
        lines: [receipt("TURN_QUEUED"), sendTerminal("completed", "accepted")],
        ready: true,
        termLines: ["x".repeat(2048)],
      },
      "output_limit",
    ],
  ];
  for (const [name, step, original] of cases) {
    const { client, fake, session } = await openSession(
      { "session send": step },
      { limits: { maxRecordBytes: 1024 } },
    );
    const controller = new AbortController();
    const pending = obeyError(session.send("prompt", { ...KEYS, signal: controller.signal }));
    await until(readyFile(fake));
    controller.abort();
    const error = await pending;
    assert.equal(error.code, "indeterminate_acceptance", name);
    assert.equal(error.acceptanceIndeterminate, true, name);
    assert.equal(error.turnId, TURN, name);
    assert.equal(error.acceptance?.status, "TURN_QUEUED", name);
    assert.equal(error.idempotencyKey, "key1", name);
    if (original !== "") {
      assert.ok(
        error.diagnostics.some((d) => d.code === original),
        `${name}: ${JSON.stringify(error.diagnostics)}`,
      );
    }
    await client.close();
  }
});

test("a send whose acceptance was lost is resent with the same key and deduplicated", async () => {
  const { client, fake, session } = await openSession({
    "session send": [{ lines: [], exit: 7 }, { lines: fixtureLines("send_deduped") }],
  });
  const lost = await obeyError(session.send("prompt", KEYS));
  assert.equal(lost.code, "indeterminate_acceptance");
  assert.equal(lost.turnId, undefined);
  const turn = await session.send("prompt", {
    idempotencyKey: lost.idempotencyKey as string,
    clientRef: "job1",
  });
  assert.equal(turn.acceptance?.deduplicated, true);
  assert.equal(turn.ref.turnId, TURN);
  const keys = fake
    .invocations()
    .filter((call) => call.command === "session send")
    .map((call) => call.args[call.args.indexOf("--idempotency-key") + 1]);
  assert.deepEqual(keys, ["key1", "key1"]);
  await client.close();
});

test("openTurn reads state; a partial-identity failure can still be inspected", async () => {
  const { client, session } = await openSession({
    "session send": {
      lines: [
        receipt("FUTURE_STATUS"),
        sendError("indeterminate_acceptance", { turn_id: TURN }),
        sendTerminal("failed", "failed"),
      ],
      exit: 7,
    },
    "turn show": { lines: [turnDoc({ status: "queued" })] },
  });
  const error = await obeyError(session.send("prompt", KEYS));
  const turn = await client.openTurn({
    campId: CAMP,
    sessionId: SESSION,
    turnId: error.turnId as string,
  });
  assert.equal((await turn.state()).status, "TURN_QUEUED");
  assert.equal(turn.acceptance, undefined);
  await client.close();
});

test("send to a closed client is closed_client and spawns nothing", async () => {
  const { client, fake, session } = await openSession({
    "session send": { lines: fixture("send_queued") },
  });
  await client.close();
  const before = fake.invocations().length;
  assert.equal((await obeyError(session.send("prompt"))).code, "closed_client");
  assert.equal(fake.invocations().length, before);
});
