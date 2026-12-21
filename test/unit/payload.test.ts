import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnvelope } from "../../src/core/envelope.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { projectRecord } from "../../src/core/payload.ts";
import type { ObeyEvent } from "../../src/core/types.ts";

// Ports of obey-go-sdk pkg/obey/payload_test.go.

function record(payloadType: string, payload: string, turnId = "t"): string {
  const turn = turnId === "" ? "" : `,"turn_id":"${turnId}"`;
  return `{"protocol":"obey.session.attach","version":1,"type":"event","payload_type":"${payloadType}","session_id":"s","campaign_id":"c"${turn},"payload":${payload}}`;
}

function project(payloadType: string, payload: string, turnId = "t"): ObeyEvent {
  return projectRecord(parseEnvelope(record(payloadType, payload, turnId)));
}

function rejects(payloadType: string, payload: string): void {
  assert.throws(
    () => project(payloadType, payload),
    (e) => e instanceof ProtocolFailure && e.code === "protocol_error",
    payload,
  );
}

const SEND = "local.v1.SendMessageResponse";
const ATTACH = "local.v1.AttachSessionResponse";

test("completion keeps exact 64-bit values and the raw payload text", () => {
  const payload =
    '{"event":{"session_id":"s","turn_id":"t","durable_sequence":"9007199254740993","type":"AGENT_COMPLETION","completion":{"content":"","tokens_input":3,"tokens_output":2,"cached_tokens":"9007199254740993","latency_ms":"12","total_cost_usd_ticks":"9223372036854775807","cost_is_partial":false}}}';
  const e = project(SEND, payload);
  assert.equal(e.kind, "completion");
  assert.equal(e.completion?.text, "");
  assert.equal(e.completion?.usage.cachedTokens, 9007199254740993n);
  assert.equal(e.completion?.usage.costUsdTicks, 9223372036854775807n);
  assert.equal(e.completion?.usage.costIsPartial, false);
  assert.equal(e.durableSequence, 9007199254740993n);
  assert.equal(e.rawPayload, payload);
  assert.ok(
    Object.isFrozen(e) && Object.isFrozen(e.completion?.usage) && Object.isFrozen(e.session),
  );
});

test("completion carries pool_member and node, empty when absent", () => {
  const withBoth = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{"content":"ok","pool_member":"laptop","node":"local"}}}',
  );
  assert.equal(withBoth.completion?.poolMember, "laptop");
  assert.equal(withBoth.completion?.node, "local");
  const without = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{"content":"ok"}}}',
  );
  assert.equal(without.completion?.poolMember, "");
  assert.equal(without.completion?.node, "");
});

test("delta, tool call, tool result and approval project to their kinds", () => {
  for (const [type, arm, kind] of [
    ["AGENT_MESSAGE_DELTA", '"message_delta":{"content":"chunk"}', "message_delta"],
    [
      "AGENT_TOOL_CALL",
      '"tool_call":{"call_id":"call","tool_name":"tool","arguments":"{}"}',
      "tool_call",
    ],
    [
      "AGENT_TOOL_RESULT",
      '"tool_result":{"call_id":"call","result":"value","success":false}',
      "tool_result",
    ],
    [
      "AGENT_APPROVAL_REQUEST",
      '"approval_request":{"call_id":"call","tool_name":"tool","arguments":"{}"}',
      "approval",
    ],
  ] as const) {
    const e = project(SEND, `{"event":{"session_id":"s","turn_id":"t","type":"${type}",${arm}}}`);
    assert.equal(e.kind, kind);
  }
  const approval = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_APPROVAL_REQUEST","approval_request":{"call_id":"call","tool_name":"tool","arguments":"{}"}}}',
  );
  assert.equal(approval.approval?.raw, '{"call_id":"call","tool_name":"tool","arguments":"{}"}');
});

test("an unknown activity type is never promoted to completion", () => {
  const e = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":999,"completion":{"content":"not evidence"}}}',
  );
  assert.equal(e.kind, "unknown");
  assert.equal(e.completion, undefined);
  assert.ok(e.rawPayload !== undefined && e.rawPayload.length > 0);
});

test("marker, backfill, history and drop stay distinct with exact sequences", () => {
  const marker = project(
    ATTACH,
    '{"marker":{"type":"ATTACH_MARKER_TYPE_BACKFILL_COMPLETE","high_water_sequence":"0","snapshot_version":"9007199254740993","queue":[{"turn_id":"queued","position":0,"status":"TURN_QUEUED","turn_version":"9007199254740993"}],"pending_approval_records":[{"session_id":"s","campaign_id":"c","request":{"call_id":"call","tool_name":"tool"},"requested_at":"2026-10-27T20:00:00Z","expires_at":"2026-10-27T20:01:00Z"}]}}',
  );
  assert.equal(marker.kind, "marker");
  assert.equal(marker.marker?.highWaterSequence, 0n);
  assert.equal(marker.marker?.snapshotVersion, 9007199254740993n);
  assert.equal(marker.marker?.queue[0]?.version, 9007199254740993n);
  assert.equal(marker.marker?.queue[0]?.position, 0);
  assert.equal(marker.marker?.pendingApprovals[0]?.expiresAt, "2026-10-27T20:01:00Z");

  const backfill = project(
    ATTACH,
    '{"backfill":{"id":"entry","session_id":"s","campaign_id":"c","sequence_number":"12","turn_id":"t","attempt_id":"a","kind":"completion","activity_type":"AGENT_COMPLETION","content":"old"}}',
  );
  assert.equal(backfill.kind, "backfill");
  assert.equal(backfill.completion, undefined);
  assert.equal(backfill.backfill?.sequence, 12n);
  assert.equal(backfill.durableSequence, 12n);

  const drop = project(
    "local.v1.WatchAllActivityResponse",
    '{"event":{"session_id":"s","sequence_number":"999","durable_sequence":"0","dropped_count":"9007199254740993","meta_event":"META_EVENT_KEEPALIVE"}}',
  );
  assert.equal(drop.kind, "drop");
  assert.equal(drop.durableSequence, undefined);
  assert.equal(drop.droppedCount, 9007199254740993n);

  const history = project(
    "local.v1.ListRecentActivityResponse",
    '{"events":[{"id":"history","session_id":"other","campaign_id":"c","sequence_number":"9007199254740993","activity_type":999,"kind":"future","message":"raw"}],"page":{"has_more":true,"next_cursor":"opaque"}}',
  );
  assert.equal(history.history?.hasMore, true);
  assert.equal(history.history?.nextCursor, "opaque");
  assert.equal(history.history?.entries[0]?.sequence, 9007199254740993n);
  assert.equal(history.history?.entries[0]?.activityType, "999");
});

test("malformed known payloads fail and unknown arms survive", () => {
  for (const payload of [
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION"}}',
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_ERROR"}}',
    '{"event":{"session_id":"foreign","turn_id":"t","type":"AGENT_COMPLETION","completion":{}}}',
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{},"message_delta":{}}}',
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{"tokens_input":1e3}}}',
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{"tokens_input":"1.0"}}}',
  ]) {
    rejects(SEND, payload);
  }
  const unknown = project(ATTACH, '{"future":{"completion":{"content":"not inference"}}}');
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.completion, undefined);
  const emptyError = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_ERROR","error":{"code":42}}}',
  );
  assert.notEqual(emptyError.diagnostic?.message, "");
  assert.equal(emptyError.diagnostic?.daemonCode, 42);
});

test("lifecycle activity needs its arm, and only one known arm may be present", () => {
  for (const type of [
    "AGENT_TURN_STARTED",
    "AGENT_TURN_FINISHED",
    "AGENT_QUEUE_CHANGED",
    "AGENT_PLAN_STATE",
    "AGENT_EXIT_PLAN_MODE_NOTICE",
    "AGENT_ADMISSION_WAITING",
    "AGENT_COMPACTION",
    "AGENT_OPERATOR_PROMPT",
  ]) {
    rejects(SEND, `{"event":{"session_id":"s","turn_id":"t","type":"${type}"}}`);
  }
  rejects(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION","completion":{},"turn_finished":{"status":"TURN_COMPLETED"}}}',
  );
  const receipt = project(
    SEND,
    '{"accepted":{"turn_id":"t","status":"TURN_COMPLETED","queue_position":3}}',
  );
  assert.equal(receipt.receipt?.queuePosition, undefined);
  const queued = project(SEND, '{"accepted":{"turn_id":"t","status":"TURN_QUEUED"}}');
  assert.equal(queued.receipt?.queuePosition, 0);
  const failed = project(
    SEND,
    '{"event":{"session_id":"s","turn_id":"t","type":"AGENT_TURN_FINISHED","turn_finished":{"status":"TURN_FAILED"}}}',
  );
  assert.equal(failed.kind, "activity");
});

test("a fired timer is its own kind and validates its id and due time", () => {
  const e = project(
    ATTACH,
    '{"live":{"session_id":"s","type":"AGENT_TIMER_FIRED","durable_sequence":"4","timer_fired":{"timer_id":"3","label":"stretch","due_at":"2026-12-08T17:00:00.5Z","late_ms":"90000","repeats_left":2}}}',
    "",
  );
  assert.equal(e.kind, "timer_fired");
  assert.deepEqual(e.timerFired, {
    timerId: "3",
    label: "stretch",
    dueAt: "2026-12-08T17:00:00.5Z",
    lateMs: 90000,
    repeatsLeft: 2,
  });
  for (const bad of [
    '"timer_fired":{"label":"no id","due_at":"2026-12-08T17:00:00Z"}',
    '"timer_fired":{"timer_id":"3","due_at":"later"}',
    '"timer_fired":{"timer_id":"3","due_at":"2026-02-30T17:00:00Z"}',
  ]) {
    assert.throws(() =>
      project(ATTACH, `{"live":{"session_id":"s","type":"AGENT_TIMER_FIRED",${bad}}}`, ""),
    );
  }
});
