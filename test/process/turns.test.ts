import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ObeyEvent } from "../../src/index.ts";
import { timing } from "../../src/options.ts";
import { FAKE, fixtureLines, type Plan, type Step } from "./harness.ts";
import {
  CAMP,
  commands,
  fixture,
  obeyError,
  readyFile,
  SESSION,
  SESSION_REF,
  scoped,
  sessionClient,
  sessionPlan,
  TURN,
  TURN_REF,
  turnDoc,
  until,
} from "./session-fake.ts";

const original = { ...timing };
before(() => {
  timing.pollIntervalMs = 600_000;
});
after(() => {
  Object.assign(timing, original);
});

const INFO = {
  "session info": { lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })] },
};
const SCOPE = { campaign_id: CAMP, session_id: SESSION };
const ATTACH_SCOPE = { ...SCOPE, requested_session_id: SESSION, observed_session_id: SESSION };
const MUTATIONS = ["turn cancel", "session stop", "session approve", "session send"];

const completed = (attempt = "a2", served: Record<string, string> = {}) =>
  turnDoc({
    status: "completed",
    latest_attempt: {
      id: attempt,
      turn_id: TURN,
      attempt_number: 1,
      state: "completed",
      ...served,
    },
    usage: { tokens_input: 3 },
  });
const entry = (sequence: string, fields: Record<string, unknown> = {}) => ({
  id: `entry${sequence}`,
  ...SCOPE,
  sequence_number: sequence,
  actor: "assistant",
  kind: "completion",
  activity_type: "AGENT_COMPLETION",
  content: "Done",
  turn_id: TURN,
  attempt_id: "a2",
  ...fields,
});
const page = (entries: unknown[], next = "", more = false): Step => ({
  lines: [JSON.stringify({ entries, page: { next_cursor: next, has_more: more } })],
});
const retained = (attempt = "a2"): Plan => ({
  "session transcript --newest-first": page([entry("10", { attempt_id: attempt })]),
  "session transcript": page([
    entry("9", { kind: "user", activity_type: "USER_MESSAGE", content: "prompt" }),
    entry("10", { attempt_id: attempt }),
  ]),
});
const attachRecord = (payload: unknown) =>
  JSON.stringify({
    protocol: "obey.session.attach",
    version: 1,
    type: "event",
    payload_type: "local.v1.AttachSessionResponse",
    payload,
    ...ATTACH_SCOPE,
  });
const marker = attachRecord({
  marker: {
    type: "ATTACH_MARKER_TYPE_BACKFILL_COMPLETE",
    high_water_sequence: "10",
    current_turn_id: TURN,
    current_turn_status: "TURN_RUNNING",
    snapshot_version: "2",
  },
});
const detached = JSON.stringify({
  protocol: "obey.session.attach",
  version: 1,
  type: "terminal",
  status: "canceled",
  outcome: "detached",
  cleanup: "not_owned",
  ...ATTACH_SCOPE,
});
const liveAttach = (lines: string[] = [marker]): Step => ({
  lines,
  ready: true,
  termLines: [detached],
  termExit: 1,
});

/** Envelope scope for an attach record: the camp, plus the turn its backfill or live payload names. */
function attachScoped(name: string, extra: Record<string, unknown> = {}): string[] {
  return fixtureLines(name).map((line) => {
    const value = JSON.parse(line) as {
      payload?: { backfill?: { turn_id?: string }; live?: { turn_id?: string } };
    };
    const turn = value.payload?.backfill?.turn_id ?? value.payload?.live?.turn_id;
    return scoped(line, {
      campaign_id: CAMP,
      ...extra,
      ...(turn === undefined ? {} : { turn_id: turn }),
    });
  });
}

async function harness(plan: Plan) {
  const h = sessionClient(sessionPlan({ ...INFO, ...plan }));
  return h;
}

test("state replays the corpus turn documents, read refusals and legacy_read_failure", async () => {
  const states: [string, string][] = [
    ["turn_completed", "TURN_COMPLETED"],
    ["turn_queued", "TURN_QUEUED"],
    ["turn_recovery_required", "TURN_RECOVERY_REQUIRED"],
    ["turn_historical_unknown", "TURN_HISTORICAL_UNKNOWN"],
  ];
  for (const [name, status] of states) {
    const { client, fake } = await harness({ "turn show": { lines: fixtureLines(name) } });
    const turn = await client.openTurn(TURN_REF);
    const state = await turn.state();
    assert.equal(state.status, status, name);
    assert.equal(state.version, 2n);
    assert.deepEqual(fake.invocations().find((c) => c.command === "turn show")?.args, [
      "turn",
      "show",
      TURN,
      "--campaign",
      CAMP,
      "--json",
      "--errors-json",
    ]);
    await client.close();
  }
  const legacy = await harness({
    "turn show": { lines: [], stderr: "Synthetic legacy failure", exit: 1 },
  });
  const unclassified = await obeyError(legacy.client.openTurn(TURN_REF));
  assert.equal(unclassified.code, "protocol_error");
  assert.equal(unclassified.exitCode, 1);
  assert.match(unclassified.stderrTail ?? "", /Synthetic legacy failure/);
  await legacy.client.close();
  for (const name of ["read_not_found", "read_scope_mismatch", "read_daemon_unavailable"]) {
    const { client } = await harness({ "turn show": { lines: fixtureLines(name), exit: 1 } });
    const error = await obeyError(client.openTurn(TURN_REF));
    assert.equal(error.code, name.slice("read_".length), name);
    assert.equal(error.turnId, TURN);
    await client.close();
  }
  const foreign = await harness({ "turn show": { lines: [turnDoc({ session_id: "foreign" })] } });
  assert.equal((await obeyError(foreign.client.openTurn(TURN_REF))).code, "scope_mismatch");
  await foreign.client.close();
});

test("an old CLI without machine read errors is refused before any read", async () => {
  const f = sessionClient({ doctor: { lines: fixtureLines("old_binary_persistent_read") } });
  const error = await obeyError(f.client.openTurn(TURN_REF));
  assert.equal(error.code, "unsupported_protocol");
  assert.ok(!commands(f.fake).includes("turn show"));
  await f.client.close();
});

test("wait on a deduplicated completed turn returns the retained result without attaching", async () => {
  const { client, fake } = await harness({
    "session send": { lines: fixtureLines("send_deduped") },
    "turn show": { lines: [completed()] },
    ...retained(),
  });
  const session = await client.openSession(SESSION_REF);
  const turn = await session.send("prompt", { idempotencyKey: "key1", clientRef: "job1" });
  assert.equal(turn.acceptance?.deduplicated, true);
  const result = await turn.wait();
  assert.equal(result.text, "Done");
  assert.equal(result.highWaterSequence, 10n);
  assert.equal(result.outputSource, "retained_transcript");
  assert.equal(result.outputFidelity, "final_only");
  assert.deepEqual(result.protocol, { name: "", version: 0 });
  assert.equal(result.usage.inputTokens, 3n);
  assert.ok(!commands(fake).includes("session attach"));
  const reads = fake.invocations().filter((c) => c.command.startsWith("session transcript"));
  assert.deepEqual(reads[0]?.args, [
    "session",
    "transcript",
    `id:${SESSION}`,
    "--limit",
    "1",
    "--newest-first",
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  assert.deepEqual(reads[1]?.args, [
    "session",
    "transcript",
    `id:${SESSION}`,
    "--limit",
    "500",
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  await client.close();
});

test("a queued acceptance and a turn finishing between the state read and the marker are both seen by the marker reread", async () => {
  for (const start of ["queued", "running"]) {
    const { client, fake } = await harness({
      "session send": { lines: fixtureLines("send_queued") },
      "turn show": [{ lines: [turnDoc({ status: start })] }, { lines: [completed()] }],
      "session attach": liveAttach(),
      ...retained(),
    });
    const session = await client.openSession(SESSION_REF);
    const turn = await session.send("prompt", { idempotencyKey: "key1", clientRef: "job1" });
    assert.equal(turn.acceptance?.status, "TURN_QUEUED");
    const result = await turn.wait({ signal: AbortSignal.timeout(15_000) });
    assert.equal(result.text, "Done", start);
    assert.deepEqual(fake.invocations().find((c) => c.command === "session attach")?.args, [
      "session",
      "attach",
      `id:${SESSION}`,
      "--campaign",
      CAMP,
      "--json",
      "--protocol-version",
      "1",
      "--backfill-limit",
      "500",
    ]);
    assert.ok(!commands(fake).some((c) => MUTATIONS.slice(0, 3).includes(c)), start);
    await client.close();
  }
});

test("a terminal attach record after the marker triggers its own reread", async () => {
  const running = { lines: [turnDoc({ status: "running" })] };
  const { client } = await harness({
    "turn show": [running, running, running, { lines: [completed()] }],
    "session attach": { lines: [marker, detached], hang: true },
    ...retained(),
  });
  const turn = await client.openTurn(TURN_REF);
  assert.equal((await turn.wait({ signal: AbortSignal.timeout(15_000) })).text, "Done");
  await client.close();
});

test("canceling a wait ends only the wait: no control child, and the session stays usable", async () => {
  const { client, fake } = await harness({
    "turn show": { lines: [turnDoc({ status: "running" })] },
    "session attach": liveAttach(),
  });
  const turn = await client.openTurn(TURN_REF);
  const controller = new AbortController();
  const pending = obeyError(turn.wait({ signal: controller.signal }));
  await until(readyFile(fake));
  controller.abort();
  const error = await pending;
  assert.equal(error.code, "canceled");
  assert.equal(error.partial?.turnId, TURN);
  assert.equal(error.partial?.text, "");
  assert.ok(!commands(fake).some((c) => MUTATIONS.includes(c)));
  assert.equal((await turn.state()).status, "TURN_RUNNING");
  await client.close();
});

test("wait names the pool member and machine of the latest attempt, also when the turn failed", async () => {
  const served = { pool_member: "laptop", node: "studio" };
  for (const [fields, member, node] of [
    [served, "laptop", "studio"],
    [{}, "", ""],
  ] as const) {
    const { client } = await harness({
      "turn show": { lines: [completed("a2", fields)] },
      ...retained(),
    });
    const result = await (await client.openTurn(TURN_REF)).wait();
    assert.equal(result.poolMember, member);
    assert.equal(result.node, node);
    await client.close();
  }
  const { client } = await harness({
    "turn show": {
      lines: [
        turnDoc({
          status: "failed",
          latest_attempt: {
            id: "a2",
            turn_id: TURN,
            attempt_number: 1,
            state: "failed",
            ...served,
          },
        }),
      ],
    },
  });
  const error = await obeyError((await client.openTurn(TURN_REF)).wait());
  assert.equal(error.partial?.poolMember, "laptop");
  assert.equal(error.partial?.node, "studio");
  await client.close();
});

test("wait rejects failed, canceled, recovery-required and unretained turns with partial results", async () => {
  const cases: [string, string, Plan][] = [
    [
      "turn_recovery_required",
      "recovery_required",
      { "turn show": { lines: fixtureLines("turn_recovery_required") } },
    ],
    [
      "turn_historical_unknown",
      "result_unavailable",
      { "turn show": { lines: fixtureLines("turn_historical_unknown") } },
    ],
    [
      "completed_result_unavailable",
      "result_unavailable",
      { "turn show": { lines: fixtureLines("completed_result_unavailable") } },
    ],
    [
      "failed",
      "daemon_error",
      {
        "turn show": {
          lines: [
            turnDoc({
              status: "failed",
              error_code: "provider_broke",
              error_message: "fixture failure",
            }),
          ],
        },
      },
    ],
    ["canceled", "canceled", { "turn show": { lines: [turnDoc({ status: "cancelled" })] } }],
    [
      "wrong attempt",
      "result_unavailable",
      { "turn show": { lines: [completed()] }, ...retained("a1") },
    ],
    [
      "attempt changed while reading",
      "result_unavailable",
      {
        "turn show": [
          { lines: [completed()] },
          { lines: [completed()] },
          { lines: [completed("a3")] },
        ],
        ...retained(),
      },
    ],
    [
      "boundary lost",
      "result_unavailable",
      { "turn show": { lines: [completed()] }, "session transcript --newest-first": page([]) },
    ],
  ];
  for (const [name, code, plan] of cases) {
    const { client, fake } = await harness(plan);
    const turn = await client.openTurn(TURN_REF);
    const error = await obeyError(turn.wait());
    assert.equal(error.code, code, `${name}: ${error.message}`);
    assert.equal(error.operation, "turn.wait", name);
    assert.equal(error.partial?.turnId, TURN, name);
    assert.ok(error.rawRecord !== undefined, name);
    if (name === "failed") {
      assert.ok(
        error.diagnostics.some(
          (d) => d.code === "provider_broke" && d.message === "fixture failure",
        ),
      );
    }
    assert.ok(!commands(fake).includes("session attach"), name);
    await client.close();
  }
});

test("transcript pages are scope-checked and argv follows Go", async () => {
  const { client, fake } = await harness({
    "session transcript": page([entry("9007199254740993")], "opaque", true),
  });
  const session = await client.openSession(SESSION_REF);
  const result = await session.transcript({ cursor: "c", pageSize: 7 });
  assert.equal(result.entries[0]?.sequence, 9007199254740993n);
  assert.equal(result.nextCursor, "opaque");
  assert.equal(result.hasMore, true);
  assert.deepEqual(fake.invocations().find((c) => c.command === "session transcript")?.args, [
    "session",
    "transcript",
    `id:${SESSION}`,
    "--limit",
    "7",
    "--cursor",
    "c",
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  await client.close();
  const corpus = await harness({
    "session transcript": { lines: fixtureLines("read_transcript_page") },
  });
  const unscoped = await obeyError((await corpus.client.openSession(SESSION_REF)).transcript());
  assert.equal(unscoped.code, "scope_mismatch");
  await corpus.client.close();
});

async function collect(stream: AsyncIterable<ObeyEvent>, count: number): Promise<ObeyEvent[]> {
  const events: ObeyEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (events.length === count) {
      break;
    }
  }
  return events;
}

test("attach replays backfill, marker and live events and detaches on close", async () => {
  const lines = attachScoped("attach_backfill_marker_live_detach", ATTACH_SCOPE);
  const { client, fake } = await harness({
    "session attach": {
      lines: lines.slice(0, 3),
      ready: true,
      termLines: lines.slice(3),
      termExit: 1,
    },
  });
  const session = await client.openSession(SESSION_REF);
  const stream = await session.attach({ fromSequence: 12n, backfillLimit: 3 });
  const events = await collect(stream, 3);
  assert.equal(events[1]?.marker?.highWaterSequence, 9007199254740993n);
  assert.equal(events[1]?.marker?.pendingApprovals[0]?.callId, "call1");
  assert.equal(events[2]?.delta?.text, "Hi");
  await stream.close();
  assert.deepEqual(fake.invocations().find((c) => c.command === "session attach")?.args, [
    "session",
    "attach",
    `id:${SESSION}`,
    "--campaign",
    CAMP,
    "--json",
    "--protocol-version",
    "1",
    "--from-seq",
    "12",
    "--backfill-limit",
    "3",
  ]);
  await client.close();
});

// The record Obey 0.13.0 sent for a 2s timer with a prompt in a session created with
// timerPromptsToClient, rescoped to the test identities. It belongs to no turn.
const fired = attachRecord({
  live: {
    type: "AGENT_TIMER_FIRED",
    session_id: SESSION,
    timestamp: "2026-12-10T02:43:24.405776267Z",
    durable_sequence: "12",
    timer_fired: {
      timer_id: "1",
      label: "soon",
      due_at: "2026-12-10T02:43:24.403789849Z",
      late_ms: "1",
      prompt: "draw a cat",
    },
  },
});

test("attach projects a fired timer with no turn", async () => {
  const { client } = await harness({ "session attach": liveAttach([marker, fired]) });
  const session = await client.openSession(SESSION_REF);
  const stream = await session.attach();
  const [first, event] = await collect(stream, 2);
  await stream.close();
  assert.equal(first?.kind, "marker");
  assert.equal(event?.kind, "timer_fired");
  assert.equal(event?.turnId ?? "", "");
  assert.equal(event?.durableSequence, 12n);
  assert.equal(event?.completion, undefined);
  assert.deepEqual(event?.timerFired, {
    timerId: "1",
    label: "soon",
    dueAt: "2026-12-10T02:43:24.403789849Z",
    lateMs: 1,
    repeatsLeft: 0,
    prompt: "draw a cat",
  });
  await client.close();
});

test("a fired timer during wait is not the turn result", async (t) => {
  // As in Go, only the poll, the marker, a terminal or an error rereads the turn; a fired
  // timer belongs to no turn, so the poll finds the completion.
  timing.pollIntervalMs = 50;
  t.after(() => {
    timing.pollIntervalMs = 600_000;
  });
  const running = { lines: [turnDoc({ status: "running" })] };
  const { client, fake } = await harness({
    "turn show": [running, running, running, { lines: [completed()] }],
    "session attach": { lines: [marker, fired], hang: true },
    ...retained(),
  });
  const turn = await client.openTurn(TURN_REF);
  const result = await turn.wait({ signal: AbortSignal.timeout(15_000) });
  assert.equal(result.text, "Done");
  assert.equal(result.turnId, TURN);
  assert.equal(commands(fake).filter((c) => c === "session attach").length, 1);
  await client.close();
});

test("attach that ends without its terminal is incomplete_stream", async () => {
  const { client } = await harness({
    "session attach": {
      lines: attachScoped("attach_unexpected_eof", ATTACH_SCOPE),
      exit: 1,
    },
  });
  const stream = await (await client.openSession(SESSION_REF)).attach();
  const seen: ObeyEvent[] = [];
  const error = await obeyError(
    (async () => {
      for await (const event of stream) {
        seen.push(event);
      }
    })(),
  );
  assert.equal(seen.length, 3);
  assert.equal(error.code, "incomplete_stream");
  await client.close();
});

test("attach follows a successor session, but a durable cursor from the old session is refused", async () => {
  const old = { campId: CAMP, sessionId: "old" };
  const successor = {
    requested_session_id: "old",
    observed_session_id: SESSION,
    session_id: SESSION,
  };
  const lines = attachScoped("attach_successor", successor);
  const plan = sessionPlan({
    "session info": { lines: [JSON.stringify({ session: { id: "old", campaign_id: CAMP } })] },
    "session attach": {
      lines: lines.slice(0, 3),
      ready: true,
      termLines: lines.slice(3),
      termExit: 1,
    },
  });
  const follow = sessionClient(plan);
  const stream = await (await follow.client.openSession(old)).attach();
  const events = await collect(stream, 3);
  assert.deepEqual(
    events.map((event) => [
      event.session.sessionId,
      event.requestedSessionId,
      event.observedSessionId,
    ]),
    Array.from({ length: 3 }, () => [SESSION, "old", SESSION]),
  );
  await stream.close();
  await follow.client.close();
  const cursor = sessionClient(plan);
  const error = await obeyError(
    (await cursor.client.openSession(old)).attach({ fromSequence: 12n }),
  );
  assert.equal(error.code, "scope_mismatch");
  assert.equal(error.requestedSessionId, "old");
  assert.equal(error.observedSessionId, SESSION);
  await cursor.client.close();
});

test("observe replays finite history and a live drop notice", async () => {
  const finite = sessionClient(
    sessionPlan({ observe: { lines: fixture("observe_finite", { campaign_id: CAMP }) } }),
    { camp: CAMP },
  );
  const history = await collect(await finite.client.observe(), 10);
  assert.deepEqual(
    history.map((event) => event.kind),
    ["activity", "terminal"],
  );
  assert.equal(history[0]?.history?.entries[0]?.sequence, 9007199254740993n);
  assert.deepEqual(finite.fake.invocations().find((c) => c.command === "observe")?.args, [
    "observe",
    "--campaign",
    CAMP,
    "--json",
    "--protocol-version",
    "1",
    "--tail",
    "20",
  ]);
  await finite.client.close();
  const lines = fixture("observe_drop", { campaign_id: CAMP });
  const live = sessionClient(
    sessionPlan({
      observe: { lines: lines.slice(0, 1), ready: true, termLines: lines.slice(1), termExit: 1 },
    }),
    { camp: CAMP },
  );
  const stream = await live.client.observe({ follow: true, sessionIds: [SESSION] });
  const [drop] = await collect(stream, 1);
  assert.equal(drop?.droppedCount, 3n);
  await stream.close();
  const args = live.fake.invocations().find((c) => c.command === "observe")?.args ?? [];
  assert.ok(args.includes("--follow"));
  assert.deepEqual(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2), [
    "--session",
    SESSION,
  ]);
  await live.client.close();
});

test("after a canceled wait or an abandoned attach, close() leaves no active handles", () => {
  for (const [mode, expected] of [
    ["wait", "timeout"],
    ["attach", "attached"],
  ] as const) {
    const { fake } = sessionClient(
      sessionPlan({
        ...INFO,
        "turn show": { lines: [turnDoc({ status: "running" })] },
        "session attach": { lines: [marker], ignoreTerm: true, hang: true },
      }),
    );
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "handles-probe.ts"), FAKE, JSON.stringify(fake.env), mode],
      {
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(child.stdout) as {
      code: string;
      resources: string[];
      foreign: string[];
    };
    assert.equal(report.code, expected, mode);
    assert.deepEqual(
      report.resources.filter((kind) => kind !== "PipeWrap" && kind !== "TTYWrap"),
      [],
      mode,
    );
    assert.deepEqual(report.foreign, [], mode);
  }
});
