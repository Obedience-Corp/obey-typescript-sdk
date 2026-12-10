import assert from "node:assert/strict";
import { test } from "node:test";
import { ObeyClient } from "../../src/index.ts";
import { doctor, FAKE, fake, fixtureLines, RUN_V1 } from "./harness.ts";
import {
  ALL_PROTOCOLS,
  CAMP,
  obeyError,
  SESSION,
  SESSION_REF,
  sessionClient,
  sessionPlan,
} from "./session-fake.ts";

// Port of obey-go-sdk TestProcessSessionTimersListCancelAndOwner (handles_process_test.go).

const TIMERS = (versions: readonly number[]) => ({
  ...ALL_PROTOCOLS,
  session_timers: ["obey.session.timers", versions] as const,
});

const listed = {
  lines: [
    JSON.stringify({
      timers: [
        { timer_id: "1", label: "stretch", due_at: "2026-12-08T17:00:00Z", length_ms: "600000" },
        {
          timer_id: "2",
          due_at: "2026-12-08T18:00:00.5Z",
          has_prompt: true,
          every_ms: "3600000",
          repeats_left: 3,
        },
      ],
    }),
  ],
};
const cancelled = {
  lines: [
    JSON.stringify({
      timer: { timer_id: "1", label: "stretch", due_at: "2026-12-08T17:00:00Z" },
    }),
  ],
};
const notFound = {
  lines: [
    JSON.stringify({
      schema: "obey.machine.error",
      version: 1,
      operation: "session.cancel_timer",
      campaign_id: CAMP,
      session_id: SESSION,
      code: "not_found",
      message: "no timer 9",
    }),
  ],
  exit: 1,
};
const created = { lines: fixtureLines("create_success") };
const info = {
  "session info": { lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })] },
};

test("timers list soonest first and cancel by number with exact argv", async () => {
  const { client, fake } = sessionClient(
    sessionPlan(
      {
        ...info,
        "session timers": listed,
        "session cancel-timer": [cancelled, notFound],
      },
      { protocols: TIMERS([1, 2]) },
    ),
  );
  const session = await client.openSession(SESSION_REF);
  const timers = await session.timers();
  assert.equal(timers.length, 2);
  assert.equal(timers[0]?.timerId, "1");
  assert.equal(timers[0]?.label, "stretch");
  assert.equal(timers[0]?.lengthMs, 600_000);
  assert.equal(timers[0]?.hasPrompt, false);
  assert.equal(timers[1]?.hasPrompt, true);
  assert.equal(timers[1]?.everyMs, 3_600_000);
  assert.equal(timers[1]?.repeatsLeft, 3);
  assert.equal(timers[1]?.dueAt, "2026-12-08T18:00:00.5Z");

  const timer = await session.cancelTimer(" 1 ");
  assert.equal(timer.label, "stretch");

  const unknown = await obeyError(session.cancelTimer("9"));
  assert.equal(unknown.code, "not_found");
  assert.equal(unknown.operation, "session.cancel_timer");
  assert.equal(unknown.session?.sessionId, SESSION);

  for (const bad of [" ", "", "1\n2", "1\u00002"]) {
    assert.equal((await obeyError(session.cancelTimer(bad))).code, "invalid_input");
  }

  const calls = fake.invocations();
  assert.deepEqual(calls.find((c) => c.command === "session timers")?.args.slice(0, 7), [
    "session",
    "timers",
    `id:${SESSION}`,
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  assert.deepEqual(calls.find((c) => c.command === "session cancel-timer")?.args.slice(0, 8), [
    "session",
    "cancel-timer",
    `id:${SESSION}`,
    "1",
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  assert.equal(calls.filter((c) => c.command === "session cancel-timer").length, 2);
  await client.close();
});

test("timer owner and client-run prompts reach session create", async () => {
  const { client, fake } = sessionClient(
    sessionPlan({ "session create": created }, { protocols: TIMERS([1, 2]) }),
    { camp: CAMP },
  );
  await client.createSession({ timerOwner: "nora:main" });
  await client.createSession({ timerOwner: "nora:main", timerPromptsToClient: true });
  const creates = fake.invocations().filter((c) => c.command === "session create");
  assert.ok(creates[0]?.args.join(" ").includes("--timer-owner nora:main"));
  assert.ok(!creates[0]?.args.includes("--timer-prompts-to-client"));
  assert.ok(creates[1]?.args.includes("--timer-prompts-to-client"));
  await client.close();
});

test("timers v1 accepts an owner but not client-run prompts", async () => {
  const { client, fake } = sessionClient(
    sessionPlan({ "session create": created }, { protocols: TIMERS([1]) }),
    { camp: CAMP },
  );
  const refused = await obeyError(
    client.createSession({ timerOwner: "nora:main", timerPromptsToClient: true }),
  );
  assert.equal(refused.code, "unsupported_protocol");
  assert.equal(fake.invocations().filter((c) => c.command === "session create").length, 0);
  await client.createSession({ timerOwner: "nora:main" });
  assert.equal(fake.invocations().filter((c) => c.command === "session create").length, 1);
  await client.close();
});

test("an Obey without session_timers refuses timers before running them", async () => {
  const { client, fake } = sessionClient(
    sessionPlan({ ...info, "session timers": listed, "session create": created }),
    { camp: CAMP },
  );
  const session = await client.openSession(SESSION_REF);
  const listing = await obeyError(session.timers());
  assert.equal(listing.code, "unsupported_protocol");
  assert.equal(listing.session?.sessionId, SESSION);
  assert.equal((await obeyError(session.cancelTimer("1"))).code, "unsupported_protocol");
  assert.equal(
    (await obeyError(client.createSession({ timerOwner: "nora:main" }))).code,
    "unsupported_protocol",
  );
  const ran = fake.invocations().map((c) => c.command);
  assert.ok(!ran.includes("session timers"));
  assert.ok(!ran.includes("session cancel-timer"));
  assert.ok(!ran.includes("session create"));
  await client.close();
});

test("a malformed timer list is a scoped protocol error", async () => {
  const { client } = sessionClient(
    sessionPlan(
      {
        ...info,
        "session timers": { lines: ['{"timers":[{"timer_id":"","due_at":"x"}]}'] },
      },
      { protocols: TIMERS([1, 2]) },
    ),
  );
  const session = await client.openSession(SESSION_REF);
  const error = await obeyError(session.timers());
  assert.equal(error.code, "protocol_error");
  assert.equal(error.operation, "session.timers");
  assert.equal(error.session?.campId, CAMP);
  await client.close();
});

test("timers on a closed client fail closed", async () => {
  const { client, fake } = sessionClient(sessionPlan(info, { protocols: TIMERS([1, 2]) }));
  const session = await client.openSession(SESSION_REF);
  const before = fake.invocations().length;
  await client.close();
  assert.equal((await obeyError(session.timers())).code, "closed_client");
  assert.equal((await obeyError(session.cancelTimer("1"))).code, "closed_client");
  assert.equal(fake.invocations().length, before);
});

test("a one-shot run passes timer options when session_timers v2 is advertised, and refuses without it", async () => {
  const run = { lines: fixtureLines("v1_success") };
  const advertised = fake({
    doctor: { lines: [doctor({ ...RUN_V1, session_timers: ["obey.session.timers", [1, 2]] })] },
    run,
  });
  const client = new ObeyClient(FAKE, { env: advertised.env });
  const options = {
    provider: "p",
    model: "m",
    timerOwner: "nora:main",
    timerPromptsToClient: true,
  };
  assert.equal((await client.runPrompt("hi", options)).text, "Done");
  const args =
    advertised
      .invocations()
      .find((c) => c.command === "run")
      ?.args.join(" ") ?? "";
  assert.ok(args.includes("--timer-owner nora:main"), args);
  assert.ok(args.includes("--timer-prompts-to-client"), args);
  await client.close();

  const v1 = fake({
    doctor: { lines: [doctor({ ...RUN_V1, session_timers: ["obey.session.timers", [1]] })] },
    run,
  });
  const older = new ObeyClient(FAKE, { env: v1.env });
  assert.equal((await obeyError(older.runPrompt("hi", options))).code, "unsupported_protocol");
  assert.ok(!v1.invocations().some((c) => c.command === "run"));
  assert.equal(
    (await older.runPrompt("hi", { ...options, timerPromptsToClient: false })).text,
    "Done",
  );
  await older.close();
});
