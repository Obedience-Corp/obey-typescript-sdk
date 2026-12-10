import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cancelAcknowledgement,
  completedAttempt,
  pendingApprovals,
  receiptIdentity,
  stopIdentity,
} from "../../src/core/control.ts";
import { Decoder } from "../../src/core/decoder.ts";
import { decodeEnvelope } from "../../src/core/envelope.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";

const SEND = "obey.session.send";
const SCOPE = { campaign_id: "c1", session_id: "s1" };

function send(fields: Record<string, unknown>): string {
  return JSON.stringify({ protocol: SEND, version: 1, ...SCOPE, ...fields });
}
const receipt = (
  fields: Record<string, unknown> = {},
  accepted: Record<string, unknown> = { turn_id: "t1", status: "TURN_QUEUED" },
) =>
  send({
    type: "event",
    payload_type: "local.v1.SendMessageResponse",
    payload: { accepted },
    ...fields,
  });

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure, String(error));
    return error.code;
  }
  return undefined;
}

test("decoder presets are the expected scope: a contradicting record is rejected and leaves state intact", () => {
  const preset = {
    protocol: SEND,
    version: 1,
    campId: "c1",
    sessionId: "s1",
    idempotencyKey: "key1",
    clientRef: "job1",
  };
  const decoder = new Decoder(preset);
  assert.equal(decoder.idempotencyKey, "key1");
  assert.equal(decoder.campId, "c1");
  for (const foreign of [
    { idempotency_key: "other" },
    { client_ref: "other" },
    { session_id: "other" },
    { campaign_id: "other" },
  ]) {
    assert.equal(
      codeOf(() => decoder.add(receipt(foreign))),
      "protocol_error",
      JSON.stringify(foreign),
    );
    assert.equal(decoder.accepted, false);
  }
  decoder.add(receipt({ idempotency_key: "key1", client_ref: "job1", turn_id: "t1" }));
  assert.equal(decoder.accepted, true);
  assert.equal(decoder.turnId, "t1");
  const learning = new Decoder({ protocol: SEND, version: 1 });
  learning.add(receipt({ idempotency_key: "learned" }));
  assert.equal(learning.idempotencyKey, "learned");
  assert.equal(learning.sessionId, "s1");
});

test("receiptIdentity names the turn only for an exact receipt in this scope", () => {
  const id = (text: string, key = "key1", ref = "job1") =>
    receiptIdentity(decodeEnvelope(text, SEND, 1), "c1", "s1", key, ref);
  assert.equal(id(receipt()), "t1");
  assert.equal(id(receipt({ idempotency_key: "key1", client_ref: "job1", turn_id: "t1" })), "t1");
  assert.equal(id(receipt({ idempotency_key: "foreign" })), "");
  assert.equal(id(receipt({ client_ref: "foreign" })), "");
  assert.equal(id(receipt({ session_id: "foreign" })), "");
  assert.equal(id(receipt({ turn_id: "t2" })), "");
  assert.equal(id(receipt({}, { turn_id: " ", status: "TURN_QUEUED" })), "");
  assert.equal(id(receipt({}, { status: "TURN_QUEUED" })), "");
  assert.equal(id(receipt({ payload_type: "local.v1.Other" })), "");
  assert.equal(
    id(
      send({
        type: "event",
        payload_type: "local.v1.SendMessageResponse",
        payload: { accepted: { turn_id: "t1" }, queued: {} },
      }),
    ),
    "",
  );
  assert.equal(id(send({ type: "error", code: "x", message: "m", severity: "error" })), "");
});

test("completedAttempt requires the latest attempt to be this turn's completed attempt", () => {
  const ok = { id: "a1", turnId: "t1", number: 1n, state: "TURN_ATTEMPT_COMPLETED" };
  assert.deepEqual(completedAttempt(ok, "t1"), { attemptId: "a1" });
  assert.deepEqual(completedAttempt({ ...ok, state: "completed" }, "t1"), { attemptId: "a1" });
  assert.equal((completedAttempt(undefined, "t1") as { code: string }).code, "result_unavailable");
  assert.equal(
    (completedAttempt({ ...ok, id: "" }, "t1") as { code: string }).code,
    "result_unavailable",
  );
  for (const bad of [{ turnId: "t2" }, { state: "TURN_ATTEMPT_FAILED" }, { number: 0n }]) {
    assert.equal(
      (completedAttempt({ ...ok, ...bad }, "t1") as { code: string }).code,
      "protocol_error",
      String(Object.keys(bad)),
    );
  }
});

test("control payload helpers follow Go's shapes", () => {
  const located = (value: unknown) => ({
    value: value as never,
    text: JSON.stringify({ payload: value }),
    path: ["payload"],
  });
  assert.deepEqual(stopIdentity(located({ session: { id: "s1", campaign_id: "c1" } })), {
    campId: "c1",
    sessionId: "s1",
  });
  assert.deepEqual(stopIdentity(located({})), { campId: "", sessionId: "" });
  assert.equal(
    cancelAcknowledgement(located({ status: "TURN_CANCELLED" })).status,
    "TURN_CANCELLED",
  );
  assert.equal(cancelAcknowledgement(located({ status: "TURN_CANCELLED" })).turn, undefined);
  assert.equal(
    codeOf(() => cancelAcknowledgement(located({ status: 999 }))),
    "protocol_error",
  );
  assert.equal(
    codeOf(() => cancelAcknowledgement(located({ status: "TURN_FUTURE" }))),
    "protocol_error",
  );
  const approval = (session: string) => ({
    ...SCOPE,
    session_id: session,
    request: { call_id: "call", tool_name: "x", arguments: "{}" },
  });
  const ref = { campId: "c1", sessionId: "s1" };
  assert.equal(
    pendingApprovals(JSON.stringify({ approvals: [approval("s1"), approval("s1")] }), ref).length,
    1,
  );
  assert.equal(pendingApprovals(JSON.stringify({ approvals: null }), ref).length, 0);
  assert.equal(
    codeOf(() => pendingApprovals(JSON.stringify({ approvals: [approval("other")] }), ref)),
    "scope_mismatch",
  );
});
