import assert from "node:assert/strict";
import { test } from "node:test";
import { isObeyError, type ObeyError } from "../../src/core/errors.ts";
import { type ProcessOutcome, ResultBuilder } from "../../src/core/result.ts";
import { loadFixture } from "../support/corpus.ts";

// Ports of obey-go-sdk pkg/obey/result_test.go, plus the abort and freezing rules.

function finishError(builder: ResultBuilder, outcome: ProcessOutcome, parse?: unknown): ObeyError {
  try {
    builder.finish(outcome, parse);
  } catch (error) {
    assert.ok(isObeyError(error), String(error));
    return error;
  }
  assert.fail("finish succeeded");
}

function addAll(builder: ResultBuilder, records: readonly string[]): unknown {
  for (const record of records) {
    try {
      builder.add(record);
    } catch (error) {
      return error;
    }
  }
  return undefined;
}

test("oversized result text is output_limit with the partial result and process details", () => {
  const builder = new ResultBuilder("obey.session.run", 1, 3);
  const parse = addAll(builder, [
    '{"protocol":"obey.session.run","version":1,"type":"session_created","session_id":"s","campaign_id":"c"}',
    '{"protocol":"obey.session.run","version":1,"type":"assistant_content","session_id":"s","content":"four","final":true}',
  ]);
  assert.notEqual(parse, undefined);
  const reason = new Error("caller canceled");
  const error = finishError(
    builder,
    { exitCode: 9, stderrTail: "tail", abort: "canceled", abortReason: reason },
    parse,
  );
  assert.equal(error.code, "output_limit");
  assert.equal(error.exitCode, 9);
  assert.equal(error.stderrTail, "tail");
  assert.equal(error.partial?.session.sessionId, "s");
});

test("a failed send keeps unknown codes, daemon details and retry identity", () => {
  const builder = new ResultBuilder("obey.session.send", 1);
  const errorRecord =
    '{"protocol":"obey.session.send","version":1,"type":"error","severity":"error","code":"future_code","message":"precise daemon reason","daemon_code":991,"grpc_code":"PermissionDenied","details":{"opaque":9007199254740993},"idempotency_key":"key","client_ref":"ref","acceptance_indeterminate":true}';
  assert.equal(
    addAll(builder, [
      errorRecord,
      '{"protocol":"obey.session.send","version":1,"type":"terminal","status":"failed","outcome":"indeterminate","cleanup":"not_owned"}',
    ]),
    undefined,
  );
  const error = finishError(builder, { exitCode: 17, abort: "canceled" });
  assert.equal(error.code, "future_code");
  assert.equal(error.daemonCode, 991);
  assert.equal(error.grpcCode, "PermissionDenied");
  assert.equal(error.idempotencyKey, "key");
  assert.equal(error.clientRef, "ref");
  assert.equal(error.acceptanceIndeterminate, true);
  assert.equal(error.details, '{"opaque":9007199254740993}');
  assert.equal(error.rawRecord, errorRecord);
});

test("a receipt without a terminal is indeterminate_acceptance and keeps the key", () => {
  const builder = new ResultBuilder("obey.session.send", 1);
  addAll(builder, [
    '{"protocol":"obey.session.send","version":1,"type":"event","session_id":"s","campaign_id":"c","turn_id":"t","idempotency_key":"original-key","client_ref":"job","payload_type":"local.v1.SendMessageResponse","payload":{"accepted":{"turn_id":"t","status":"TURN_RUNNING"}}}',
  ]);
  const error = finishError(builder, { exitCode: 5 });
  assert.equal(error.code, "indeterminate_acceptance");
  assert.equal(error.idempotencyKey, "original-key");
  assert.equal(error.clientRef, "job");
  assert.equal(error.acceptanceIndeterminate, true);
  assert.equal(error.partial?.turnId, "t");
});

test("a completed run is not masked by a transport failure joined to cancellation", () => {
  const records = loadFixture("v1_success.json").records;
  for (const outcome of [
    { exitCode: 0, abort: "canceled", outputLimit: true },
    { exitCode: 0, abort: "canceled", failure: new Error("distinct read failure") },
  ] satisfies ProcessOutcome[]) {
    const builder = new ResultBuilder("obey.session.run", 1);
    assert.equal(addAll(builder, records), undefined);
    const error = finishError(builder, outcome);
    if (outcome.outputLimit === true) {
      assert.equal(error.code, "output_limit");
    }
  }
  const builder = new ResultBuilder("obey.session.run", 1);
  addAll(builder, records);
  assert.equal(builder.finish({ exitCode: 0, abort: "canceled" }).text, "Done");
});

test("a caller deadline turns the CLI's canceled into timeout with the abort reason as cause", () => {
  const builder = new ResultBuilder("obey.session.run", 1);
  addAll(builder, [
    '{"protocol":"obey.session.run","version":1,"type":"session_created","session_id":"s","campaign_id":"c"}',
    '{"protocol":"obey.session.run","version":1,"type":"error","session_id":"s","code":"canceled","message":"CLI received SIGTERM"}',
    '{"protocol":"obey.session.run","version":1,"type":"terminal","session_id":"s","status":"canceled"}',
  ]);
  const reason = new DOMException("deadline", "TimeoutError");
  const error = finishError(builder, { exitCode: 1, abort: "timeout", abortReason: reason });
  assert.equal(error.code, "timeout");
  assert.equal(error.cause, reason);
  assert.equal(error.partial?.cleanup, "stopped");
  assert.equal(error.partial?.diagnostics[0]?.code, "canceled");
});

test("an abort before any terminal is canceled, never a protocol error", () => {
  const builder = new ResultBuilder("obey.session.run", 2);
  addAll(builder, loadFixture("v2_completed.json").records.slice(0, 2));
  const error = finishError(builder, { exitCode: 143, abort: "canceled" });
  assert.equal(error.code, "canceled");
  assert.equal(error.partial?.turnId, "t1");
});

test("nested and record diagnostics share one retention budget", () => {
  const builder = new ResultBuilder("obey.session.run", 2);
  const created =
    '{"protocol":"obey.session.run","version":2,"type":"session_created","campaign_id":"c","session_id":"s","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"s","campaign_id":"c"}}}';
  const nested =
    '{"protocol":"obey.session.run","version":2,"type":"event","campaign_id":"c","session_id":"s","turn_id":"t","payload_type":"local.v1.SendMessageResponse","payload":{"event":{"session_id":"s","turn_id":"t","type":"AGENT_ERROR","error":{"code":42,"message":"small nested diagnostic"}}}}';
  const outer =
    '{"protocol":"obey.session.run","version":2,"type":"error","campaign_id":"c","session_id":"s","turn_id":"t","code":"notice","severity":"warning","message":"small outer diagnostic"}';
  builder.decoder.maxDiagnosticBytes = nested.length * 2 + outer.length - 1;
  assert.equal(addAll(builder, [created, nested, outer]), undefined);
  const parse = addAll(builder, [nested]);
  assert.notEqual(parse, undefined);
  const error = finishError(builder, { exitCode: 1 }, parse);
  assert.equal(error.code, "output_limit");
  assert.equal(error.partial?.diagnostics.length, 2);
  assert.equal(error.partial?.diagnostics[0]?.daemonCode, 42);
});

test("results and errors are frozen", () => {
  const builder = new ResultBuilder("obey.session.run", 2);
  addAll(builder, loadFixture("v2_completed.json").records);
  const result = builder.finish({ exitCode: 0 });
  assert.throws(() => {
    (result as { text: string }).text = "changed";
  }, TypeError);
  assert.throws(() => {
    (result.diagnostics as unknown[]).push({});
  }, TypeError);
  assert.ok(Object.isFrozen(builder.event));
  const failing = new ResultBuilder("obey.session.run", 2);
  const error = finishError(failing, { exitCode: 1 });
  assert.throws(() => {
    (error as { code: string }).code = "x";
  }, TypeError);
});

test("a pool completion populates the result's poolMember and node", () => {
  const record = (completion: string) =>
    `{"protocol":"obey.session.run","version":2,"type":"event","session_id":"s-1","turn_id":"t-1","payload_type":"local.v1.SendMessageResponse","payload":{"event":{"type":"AGENT_COMPLETION","session_id":"s-1","turn_id":"t-1","completion":${completion}}}}`;
  const created =
    '{"protocol":"obey.session.run","version":2,"type":"session_created","session_id":"s-1","campaign_id":"c","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"s-1","campaign_id":"c"}}}';
  const served = new ResultBuilder("obey.session.run", 2);
  served.add(created);
  served.add(record('{"content":"ok","pool_member":"laptop","node":"laptop"}'));
  assert.equal(served.partial().poolMember, "laptop");
  assert.equal(served.partial().node, "laptop");
  const plain = new ResultBuilder("obey.session.run", 2);
  plain.add(created);
  plain.add(record('{"content":"ok"}'));
  assert.equal(plain.partial().poolMember, "");
  assert.equal(plain.partial().node, "");
  assert.equal(plain.partial().text, "ok");
});

test("run v1 usage populates the result's poolMember and node", () => {
  const cases = [
    { fields: ',"pool_member":"laptop","node":"studio"', member: "laptop", node: "studio" },
    { fields: ',"node":"local"', member: "", node: "local" },
    { fields: "", member: "", node: "" },
  ];
  for (const { fields, member, node } of cases) {
    const builder = new ResultBuilder("obey.session.run", 1);
    const records = loadFixture("v1_success.json").records.map((record) =>
      /"type":\s*"usage"/.test(record) ? record.replace(/\}\s*$/, `${fields}}`) : record,
    );
    assert.equal(addAll(builder, records), undefined);
    const result = builder.finish({ exitCode: 0 });
    assert.equal(result.poolMember, member);
    assert.equal(result.node, node);
  }
});
