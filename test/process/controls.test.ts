import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan } from "./harness.ts";
import {
  ALL_FEATURES,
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

const CALL = "shared-call";
const INFO = {
  "session info": { lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })] },
  "turn show": { lines: [turnDoc({ status: "running" })] },
};

function record(name: string, type: string, extra: Record<string, unknown>): string {
  const base: Record<string, unknown> = {
    protocol: name,
    version: 1,
    type,
    campaign_id: CAMP,
    session_id: SESSION,
  };
  if (name === "obey.turn.cancel") {
    base.turn_id = TURN;
  }
  if (name === "obey.session.approve") {
    base.call_id = CALL;
  }
  return JSON.stringify({ ...base, ...extra });
}
const terminal = (name: string, extra: Record<string, unknown> = {}) =>
  record(name, "terminal", {
    status: "completed",
    outcome: "rpc_completed",
    cleanup: "not_owned",
    ...extra,
  });
const refusal = (name: string, code: string, extra: Record<string, unknown> = {}) => ({
  lines: [
    record(name, "error", {
      code,
      message: "original refusal",
      severity: "error",
      daemon_code: 5004,
      grpc_code: "InvalidArgument",
      details: { approval_state: "fixture", exact: "retained" },
      ...extra,
    }),
    record(name, "terminal", { status: "failed", outcome: "failed", cleanup: "not_owned" }),
  ],
  exit: 7,
});
const approveOk = (
  extra: Record<string, unknown> = {},
  terminalExtra: Record<string, unknown> = {},
) => ({
  lines: [
    record("obey.session.approve", "event", {
      payload_type: "local.v1.RespondApprovalResponse",
      payload: {},
      ...extra,
    }),
    terminal("obey.session.approve", terminalExtra),
  ],
});
const cancelOk = (status: unknown, session = SESSION) => ({
  lines: [
    record("obey.turn.cancel", "event", {
      payload_type: "local.v1.CancelTurnResponse",
      payload: {
        status,
        turn: {
          id: TURN,
          session_id: session,
          campaign_id: CAMP,
          status,
          version: "9007199254740993",
        },
      },
    }),
    terminal("obey.turn.cancel"),
  ],
});
const stopOk = (session = SESSION) => ({
  lines: [
    record("obey.session.stop", "event", {
      payload_type: "local.v1.StopSessionResponse",
      payload: { session: { id: session, campaign_id: CAMP, status: "SESSION_STATUS_STOPPED" } },
    }),
    terminal("obey.session.stop"),
  ],
});
const approval = (
  session = SESSION,
  request: unknown = { call_id: CALL, tool_name: "fixture", arguments: "{}" },
) => ({
  session_id: session,
  campaign_id: CAMP,
  request,
  requested_at: "2026-10-28T12:00:00.000000001Z",
  expires_at: "2026-10-28T12:01:00Z",
});
const pending = (item: unknown) => ({ lines: [JSON.stringify({ approvals: [item, item] })] });

type Operation = "pending" | "approve" | "deny" | "cancel" | "stop";
interface Case {
  readonly name: string;
  readonly operation: Operation;
  readonly plan: Plan;
  readonly code: string;
  readonly features?: Record<string, boolean>;
  readonly correlation?: boolean;
  readonly refusal?: boolean;
}

const cases: Case[] = [
  {
    name: "ok",
    operation: "pending",
    plan: { "session approvals": pending(approval()) },
    code: "",
  },
  {
    name: "foreign-pending",
    operation: "pending",
    plan: { "session approvals": pending(approval("foreign")) },
    code: "scope_mismatch",
  },
  {
    name: "plan-notice",
    operation: "pending",
    plan: { "session approvals": pending(approval(SESSION, { reason: "notice" })) },
    code: "protocol_error",
  },
  { name: "ok", operation: "approve", plan: { "session approve": approveOk() }, code: "" },
  { name: "ok", operation: "deny", plan: { "session approve": approveOk() }, code: "" },
  {
    name: "foreign-call",
    operation: "approve",
    plan: { "session approve": approveOk({ call_id: "foreign" }, { call_id: "foreign" }) },
    code: "scope_mismatch",
    correlation: true,
  },
  {
    name: "missing-call",
    operation: "approve",
    plan: { "session approve": { lines: approveOk().lines.map(dropCall) } },
    code: "scope_mismatch",
    correlation: true,
  },
  {
    name: "foreign-refusal",
    operation: "approve",
    plan: {
      "session approve": refusal("obey.session.approve", "approval_resolved", {
        call_id: "foreign",
      }),
    },
    code: "scope_mismatch",
    correlation: true,
  },
  {
    name: "missing-refusal",
    operation: "approve",
    plan: {
      "session approve": {
        ...refusal("obey.session.approve", "approval_resolved"),
        lines: refusal("obey.session.approve", "approval_resolved").lines.map((l, i) =>
          i === 0 ? dropCall(l) : l,
        ),
      },
    },
    code: "scope_mismatch",
    correlation: true,
  },
  {
    name: "foreign-terminal",
    operation: "approve",
    plan: { "session approve": approveOk({}, { call_id: "foreign" }) },
    code: "scope_mismatch",
    correlation: true,
  },
  {
    name: "missing-terminal",
    operation: "approve",
    plan: {
      "session approve": { lines: approveOk().lines.map((l, i) => (i === 1 ? dropCall(l) : l)) },
    },
    code: "scope_mismatch",
    correlation: true,
  },
  ...[
    "approval_expired",
    "approval_resolved",
    "stale_call",
    "scope_mismatch",
    "unsupported_capability",
  ].map(
    (code): Case => ({
      name: `error:${code}`,
      operation: "approve",
      plan: { "session approve": refusal("obey.session.approve", code) },
      code,
      refusal: true,
    }),
  ),
  {
    name: "gate-off",
    operation: "approve",
    plan: { "session approve": approveOk() },
    code: "unsupported_capability",
    features: { ...ALL_FEATURES, chat_surfaces: false },
  },
  {
    name: "ok",
    operation: "cancel",
    plan: { "turn cancel": cancelOk("TURN_CANCELLED") },
    code: "",
  },
  {
    name: "already-completed",
    operation: "cancel",
    plan: { "turn cancel": cancelOk("TURN_COMPLETED") },
    code: "",
  },
  {
    name: "unknown-status",
    operation: "cancel",
    plan: { "turn cancel": cancelOk(999) },
    code: "protocol_error",
  },
  {
    name: "foreign-cancel",
    operation: "cancel",
    plan: { "turn cancel": cancelOk("TURN_CANCELLED", "foreign") },
    code: "scope_mismatch",
  },
  {
    name: "no-cancel",
    operation: "cancel",
    plan: { "turn cancel": cancelOk("TURN_CANCELLED") },
    code: "unsupported_capability",
    features: { ...ALL_FEATURES, cancel_turn: false },
  },
  { name: "ok", operation: "stop", plan: { "session stop": stopOk() }, code: "" },
  {
    name: "foreign-stop",
    operation: "stop",
    plan: { "session stop": stopOk("foreign") },
    code: "scope_mismatch",
  },
  {
    name: "error:timeout",
    operation: "stop",
    plan: { "session stop": refusal("obey.session.stop", "timeout") },
    code: "timeout",
    refusal: true,
  },
];

function dropCall(line: string): string {
  const value = JSON.parse(line) as Record<string, unknown>;
  delete value.call_id;
  return JSON.stringify(value);
}

async function run(operation: Operation, plan: Plan, features?: Record<string, boolean>) {
  const harness = sessionClient(
    sessionPlan({ ...INFO, ...plan }, features === undefined ? {} : { features }),
  );
  const session = await harness.client.openSession(SESSION_REF);
  const turn = await harness.client.openTurn({ ...SESSION_REF, turnId: TURN });
  const call = (): Promise<unknown> => {
    switch (operation) {
      case "pending":
        return session.pendingApprovals();
      case "approve":
      case "deny":
        return session.respondApproval({
          callId: CALL,
          approve: operation === "approve",
          reason: "exact reason",
        });
      case "cancel":
        return turn.cancel();
      case "stop":
        return session.stop();
    }
  };
  return { ...harness, call };
}

const MUTATIONS = ["session approve", "turn cancel", "session stop"];

test("controls match Go's scope, acknowledgement and refusal table", async () => {
  for (const tc of cases) {
    const label = `${tc.name}/${tc.operation}`;
    const { client, fake, call } = await run(tc.operation, tc.plan, tc.features);
    if (tc.code === "") {
      const value = await call();
      if (tc.operation === "pending") {
        const list = value as { callId: string; requestedAt?: string; expiresAt?: string }[];
        assert.equal(list.length, 1, label);
        assert.equal(list[0]?.callId, CALL);
        assert.equal(list[0]?.requestedAt, "2026-10-28T12:00:00.000000001Z");
        assert.equal(list[0]?.expiresAt, "2026-10-28T12:01:00Z");
      }
      if (tc.operation === "cancel") {
        const result = value as { status: string; state?: { status: string; version: bigint } };
        assert.equal(result.state?.version, 9007199254740993n, label);
        assert.equal(result.status, result.state?.status, label);
        assert.equal(
          result.status,
          tc.name === "already-completed" ? "TURN_COMPLETED" : "TURN_CANCELLED",
        );
      }
    } else {
      const error = await obeyError(call());
      assert.equal(error.code, tc.code, `${label}: ${error.message}`);
      if (tc.correlation === true) {
        assert.equal(error.decisionIndeterminate, true, label);
        assert.equal(error.callId, CALL, label);
        assert.ok(error.rawRecord !== undefined && error.rawRecord !== "", label);
      }
      if (tc.refusal === true) {
        assert.equal(error.daemonCode, 5004, label);
        assert.equal(error.grpcCode, "InvalidArgument", label);
        assert.ok(error.details?.includes("retained"), label);
      }
      if (tc.name === "error:timeout") {
        assert.equal((error.cause as Error | undefined)?.name, "TimeoutError", label);
      }
    }
    const invocations = fake.invocations();
    const mutations = invocations.filter((c) => MUTATIONS.includes(c.command));
    for (const mutation of mutations) {
      assert.ok(mutation.args.join(" ").includes(`--campaign ${CAMP}`), label);
      if (tc.operation === "deny") {
        assert.ok(mutation.args.includes("--deny"), label);
      }
    }
    const want = tc.operation === "pending" || tc.features !== undefined ? 0 : 1;
    assert.equal(mutations.length, want, label);
    await client.close();
  }
});

test("control argv matches Go", async () => {
  const { client, fake } = await run("deny", { "session approve": approveOk() });
  const session = await client.openSession(SESSION_REF);
  await session.respondApproval({ callId: CALL, approve: false, reason: "exact reason" });
  await session.respondApproval({ callId: CALL, approve: true });
  const approvals = fake.invocations().filter((c) => c.command === "session approve");
  assert.deepEqual(approvals[0]?.args, [
    "session",
    "approve",
    CALL,
    "--session",
    SESSION,
    "--campaign",
    CAMP,
    "--json",
    "--protocol-version",
    "1",
    "--deny",
    "--reason",
    "exact reason",
  ]);
  assert.deepEqual(approvals[1]?.args.slice(-2), ["--protocol-version", "1"]);
  await client.close();
  const listed = await run("pending", { "session approvals": pending(approval()) });
  await listed.call();
  assert.deepEqual(listed.fake.invocations().find((c) => c.command === "session approvals")?.args, [
    "session",
    "approvals",
    "--session",
    SESSION,
    "--campaign",
    CAMP,
    "--json",
    "--errors-json",
  ]);
  await listed.client.close();
  const cancel = await run("cancel", { "turn cancel": cancelOk("TURN_CANCELLED") });
  await cancel.call();
  assert.deepEqual(cancel.fake.invocations().find((c) => c.command === "turn cancel")?.args, [
    "turn",
    "cancel",
    TURN,
    "--session",
    SESSION,
    "--campaign",
    CAMP,
    "--json",
    "--protocol-version",
    "1",
  ]);
  await cancel.client.close();
});

test("corpus control fixtures replay through the public methods once scoped to the target", async () => {
  const scope = { campaign_id: CAMP, session_id: SESSION };
  const approve = { ...scope, call_id: CALL };
  const rows: [string, Operation, Record<string, unknown>, string][] = [
    ["approve_success", "approve", approve, ""],
    ["approval_expired", "approve", approve, "approval_expired"],
    ["approval_resolved", "approve", approve, "approval_resolved"],
    ["stale_call", "approve", approve, "stale_call"],
    ["scope_mismatch", "approve", approve, "scope_mismatch"],
    ["cancel_success", "cancel", { ...scope, turn_id: TURN }, ""],
    ["cancel_completed_idempotent", "cancel", { ...scope, turn_id: TURN }, ""],
    ["stop_success", "stop", scope, "scope_mismatch"],
  ];
  const keys: Record<Operation, string> = {
    pending: "session approvals",
    approve: "session approve",
    deny: "session approve",
    cancel: "turn cancel",
    stop: "session stop",
  };
  for (const [name, operation, fields, code] of rows) {
    const exit = code === "" || name === "stop_success" ? 0 : 1;
    const { client, call } = await run(operation, {
      [keys[operation]]: { lines: fixture(name, fields), exit },
    });
    if (code === "") {
      const value = await call();
      if (operation === "cancel") {
        const result = value as { status: string; state?: unknown };
        assert.equal(
          result.status,
          name === "cancel_success" ? "TURN_CANCELLED" : "TURN_COMPLETED",
        );
        assert.equal(result.state, undefined);
      }
    } else {
      const error = await obeyError(call());
      assert.equal(error.code, code, `${name}: ${error.message}`);
      if (operation === "approve") {
        assert.equal(error.decisionIndeterminate, false, name);
        assert.equal(error.grpcCode, "FailedPrecondition", name);
      }
    }
    await client.close();
  }
});

test("canceling a decision or stop after the RPC may have happened is uncertain and never retried", async () => {
  for (const operation of ["approve", "stop"] as const) {
    const name = operation === "approve" ? "obey.session.approve" : "obey.session.stop";
    const key = operation === "approve" ? "session approve" : "session stop";
    const { client, fake } = await run(operation, {
      [key]: {
        lines: [],
        ready: true,
        termLines: [
          record(name, "error", {
            code: "canceled",
            message: "caller canceled after possible RPC",
            severity: "error",
            call_id: CALL,
            decision_indeterminate: true,
          }),
          record(name, "terminal", {
            status: "canceled",
            outcome: "canceled",
            cleanup: "not_owned",
            decision_indeterminate: true,
          }),
        ],
        termExit: 9,
      },
    });
    const session = await client.openSession(SESSION_REF);
    const controller = new AbortController();
    const pendingCall =
      operation === "approve"
        ? obeyError(
            session.respondApproval({ callId: CALL, approve: true }, { signal: controller.signal }),
          )
        : obeyError(session.stop({ signal: controller.signal }));
    await until(readyFile(fake));
    controller.abort();
    const error = await pendingCall;
    assert.equal(error.code, "canceled", operation);
    assert.equal((error.cause as Error | undefined)?.name, "AbortError", operation);
    if (operation === "approve") {
      assert.equal(error.decisionIndeterminate, true);
      assert.equal(error.callId, CALL);
    }
    await client.close();
    assert.equal(commands(fake).filter((c) => c === key).length, 1, operation);
  }
});

test("controls validate locally before any control child", async () => {
  const { client, fake } = await run("approve", { "session approve": approveOk() });
  const session = await client.openSession(SESSION_REF);
  const before = fake.invocations().length;
  for (const decision of [
    { callId: " ", approve: true },
    { callId: "a\u0000b", approve: true },
    { callId: CALL, approve: true, reason: "nul\u0000" },
  ]) {
    assert.equal((await obeyError(session.respondApproval(decision))).code, "invalid_input");
  }
  assert.equal(fake.invocations().length, before);
  await client.close();
});
