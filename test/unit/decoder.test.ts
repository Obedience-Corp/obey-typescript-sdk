import assert from "node:assert/strict";
import { test } from "node:test";
import { Decoder } from "../../src/core/decoder.ts";
import { decodeCapabilities } from "../../src/core/doctor.ts";
import { decodeEnvelope } from "../../src/core/envelope.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { loadFixture } from "../support/corpus.ts";

// Ports of obey-go-sdk internal/protocol tests: codec_test.go, transaction_test.go,
// retained_test.go and run_state_test.go.

type Json = Record<string, unknown>;

function codeOf(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure, String(error));
    return error.code;
  }
  return undefined;
}

function drive(protocol: string, version: number, records: readonly string[], exit: number) {
  const decoder = new Decoder({ protocol, version });
  const code = codeOf(() => {
    for (const record of records) {
      decoder.add(record);
    }
    decoder.finish(exit);
  });
  return { decoder, code };
}

test("doctor rejects malformed projections as unsupported_protocol", () => {
  for (const doc of [
    "{}",
    '{"schema":"future","version":3,"capabilities":{}}',
    '{"schema":"obey.doctor","version":3,"capabilities":{"x":{"protocol":"p","versions":[1.5]}}}',
    '{"schema":"obey.doctor","version":3,"capabilities":{"x":{"protocol":"p","versions":["1"]}}}',
    '{"schema":"obey.doctor","version":3,"capabilities":{"x":{"protocol":"p","versions":[0]}}}',
    '{"schema":"obey.doctor","version":3,"capabilities":{"x":{"protocol":"","versions":[1]}}}',
    '{"schema":"obey.doctor","version":3,"capabilities":null}',
    "not json",
  ]) {
    assert.equal(
      codeOf(() => decodeCapabilities(doc)),
      "unsupported_protocol",
      doc,
    );
  }
});

test("run v1 requires completion evidence and usage ordering", () => {
  for (const record of [
    '{"protocol":"obey.session.run","version":1,"type":"terminal","status":"completed"}',
    '{"protocol":"obey.session.run","version":1,"type":"usage"}',
  ]) {
    assert.notEqual(drive("obey.session.run", 1, [record], 0).code, undefined, record);
  }
  const r = decodeEnvelope(
    '{"protocol":"obey.session.run","version":1,"type":"usage","cached_tokens":9007199254740993}',
    "obey.session.run",
    1,
  );
  assert.equal(r.cachedTokens, 9007199254740993n);
});

test("unknown record types keep their exact raw text", () => {
  const text = '{"protocol":"obey.session.run","version":2,"type":"future","opaque":991}';
  const r = decodeEnvelope(text, "obey.session.run", 2);
  assert.equal(r.raw, text);
  assert.equal(r.type, "future");
});

test("an unknown wrapper payload cannot complete a run", () => {
  const { code } = drive(
    "obey.session.run",
    2,
    [
      '{"protocol":"obey.session.run","version":2,"type":"session_created","session_id":"s","campaign_id":"c","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"s","campaign_id":"c"}}}',
      '{"protocol":"obey.session.run","version":2,"type":"event","session_id":"s","campaign_id":"c","turn_id":"t","payload_type":"future.Wrapper","payload":{"event":{"type":"AGENT_COMPLETION","session_id":"s","turn_id":"t","completion":{"content":"fake"}}}}',
      '{"protocol":"obey.session.run","version":2,"type":"terminal","status":"completed","outcome":"turn_completed","cleanup":"stopped","session_id":"s","campaign_id":"c","turn_id":"t"}',
    ],
    0,
  );
  assert.equal(code, "protocol_error");
});

test("observation streams accept records from several sessions and end canceled on detach", () => {
  for (const [protocol, payload] of [
    ["obey.session.attach", "local.v1.AttachSessionResponse"],
    ["obey.observe", "local.v1.WatchAllActivityResponse"],
  ] as const) {
    const decoder = new Decoder({ protocol, version: 1 });
    for (const i of [0, 1]) {
      const r = decoder.add(
        JSON.stringify({
          protocol,
          version: 1,
          type: "event",
          session_id: `s${i}`,
          campaign_id: "c",
          turn_id: `t${i}`,
          payload_type: payload,
          payload: { live: { session_id: `s${i}`, turn_id: `t${i}` } },
        }),
      );
      assert.equal(r.sessionId, `s${i}`);
    }
    decoder.add(
      JSON.stringify({
        protocol,
        version: 1,
        type: "terminal",
        status: "canceled",
        outcome: "detached",
        cleanup: "not_owned",
      }),
    );
    assert.equal(
      codeOf(() => decoder.finish(1)),
      "canceled",
    );
  }
});

test("diagnostic retention is bounded and a rejected record does not change history", () => {
  const record =
    '{"protocol":"obey.session.run","version":2,"type":"error","severity":"warning","code":"future","message":"detail"}';
  const bounded = new Decoder({
    protocol: "obey.session.run",
    version: 2,
    maxDiagnosticBytes: 200,
  });
  bounded.add(record);
  assert.equal(
    codeOf(() => bounded.add(record)),
    "output_limit",
  );

  const raw =
    '{"protocol":"obey.session.create","version":1,"type":"error","campaign_id":"camp","code":"notice","message":"warning","severity":"warning"}';
  const exact = new Decoder({
    protocol: "obey.session.create",
    version: 1,
    maxDiagnosticBytes: Buffer.byteLength(raw),
  });
  exact.add(raw);
  assert.notEqual(
    codeOf(() => exact.add(raw)),
    undefined,
  );
  assert.equal(exact.errors.length, 1);
  assert.equal(exact.diagnosticBytes, Buffer.byteLength(raw));
});

test("a failed record does not commit identity", () => {
  const good =
    '{"protocol":"obey.session.create","version":1,"type":"session_created","session_id":"known","campaign_id":"camp","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"known","campaign_id":"camp"}}}';
  const terminal =
    '{"protocol":"obey.session.create","version":1,"type":"terminal","session_id":"known","campaign_id":"camp","status":"completed","outcome":"session_created","cleanup":"not_owned"}';
  for (const bad of [
    '{"protocol":"obey.session.create","version":1,"type":"error","session_id":"foreign","campaign_id":"camp","code":"indeterminate_creation","message":"unknown","severity":"error"}',
    '{"protocol":"obey.session.create","version":1,"type":"error","session_id":"known","campaign_id":"foreign","code":"indeterminate_creation","message":"unknown","severity":"error"}',
    '{"protocol":"obey.session.create","version":1,"type":"session_created","session_id":"foreign","campaign_id":"camp","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"other","campaign_id":"camp"}}}',
  ]) {
    const decoder = new Decoder({ protocol: "obey.session.create", version: 1 });
    decoder.add(good);
    assert.notEqual(
      codeOf(() => decoder.add(bad)),
      undefined,
    );
    assert.equal(decoder.sessionId, "known");
    assert.equal(decoder.campId, "camp");
    assert.equal(decoder.created, true);
    assert.equal(decoder.terminal, false);
    decoder.add(terminal);
    decoder.finish(0);
  }
  const fresh = new Decoder({ protocol: "obey.session.create", version: 1 });
  assert.notEqual(
    codeOf(() =>
      fresh.add(
        '{"protocol":"obey.session.create","version":1,"type":"session_created","session_id":"untrusted","campaign_id":"camp","payload_type":"local.v1.CreateSessionResponse","payload":{"session":{"id":"other","campaign_id":"camp"}}}',
      ),
    ),
    undefined,
  );
  assert.equal(fresh.sessionId, "");
  assert.equal(fresh.created, false);
});

test("send --wait retained proof needs the matching attempt, boundary and scope", () => {
  const fixture = loadFixture("send_wait_persisted_result.json");
  for (const mode of [
    "valid-empty",
    "wrong-attempt",
    "missing-boundary",
    "terminal-cut",
    "foreign-state",
    "unknown-state",
  ]) {
    const [receipt, stateText, pageText, terminalText] = fixture.records as [
      string,
      string,
      string,
      string,
    ];
    const state = JSON.parse(stateText) as Json;
    const page = JSON.parse(pageText) as Json;
    const terminal = JSON.parse(terminalText) as Json;
    const turn = (state.payload as Json).turn as Json;
    const entry = ((page.payload as Json).entries as Json[])[0] as Json;
    switch (mode) {
      case "wrong-attempt":
        entry.attempt_id = "old";
        break;
      case "missing-boundary":
        entry.sequence_number = "9007199254740992";
        break;
      case "terminal-cut":
        terminal.high_water_sequence = "9007199254740994";
        break;
      case "foreign-state":
        turn.session_id = "foreign";
        break;
      case "unknown-state":
        turn.status = 999;
        break;
    }
    const records = [
      receipt,
      JSON.stringify(state),
      JSON.stringify(page),
      JSON.stringify(terminal),
    ];
    const { code } = drive(fixture.operation, 1, records, 0);
    assert.equal(code === undefined, mode === "valid-empty", `${mode}: ${code}`);
  }
});

test("a forwarded attach keeps the original target and never promotes a sibling", () => {
  const fixture = loadFixture("send_wait_persisted_result.json");
  const decoder = new Decoder({ protocol: fixture.operation, version: 1 });
  decoder.add(fixture.records[0] ?? "");
  const record: Json = {
    protocol: fixture.operation,
    version: 1,
    type: "event",
    payload_type: "local.v1.AttachSessionResponse",
    campaign_id: "c1",
    session_id: "successor",
    requested_session_id: "s1",
    observed_session_id: "successor",
    target_turn_id: "t1",
    turn_id: "sibling",
    payload: {
      live: {
        session_id: "successor",
        turn_id: "sibling",
        type: "AGENT_COMPLETION",
        completion: { content: "wrong" },
      },
    },
  };
  decoder.add(JSON.stringify(record));
  assert.equal(decoder.sessionId, "s1");
  assert.equal(decoder.turnId, "t1");
  assert.equal(decoder.completion, false);
  record.target_turn_id = "foreign";
  assert.notEqual(
    codeOf(() => decoder.add(JSON.stringify(record))),
    undefined,
  );
  assert.equal(decoder.turnId, "t1");
});

test("run v2 completion needs the original single completed attempt", () => {
  const fixture = loadFixture("v2_completed.json");
  const extra = (payload: Json): string =>
    JSON.stringify({
      protocol: fixture.operation,
      version: 2,
      type: "event",
      session_id: "s1",
      campaign_id: "c1",
      turn_id: "t1",
      payload_type: "local.v1.SendMessageResponse",
      payload,
    });
  for (const mode of [
    "valid",
    "missing-state",
    "wrong-session",
    "second-attempt",
    "missing-attempt-id",
    "running",
    "late-error",
    "failed-finished",
    "approval",
  ]) {
    const records: string[] = [];
    for (const original of fixture.records) {
      const r = JSON.parse(original) as Json;
      if (r.payload_type === "local.v1.GetTurnResponse") {
        if (mode === "missing-state") {
          continue;
        }
        const turn = (r.payload as Json).turn as Json;
        const attempt = turn.latest_attempt as Json;
        if (mode === "wrong-session") turn.session_id = "foreign";
        if (mode === "second-attempt") attempt.attempt_number = "2";
        if (mode === "missing-attempt-id") attempt.id = "";
        if (mode === "running") turn.status = "TURN_RUNNING";
      }
      if (r.type === "terminal") {
        if (mode === "failed-finished") {
          records.push(
            extra({
              event: {
                type: "AGENT_TURN_FINISHED",
                session_id: "s1",
                turn_id: "t1",
                turn_finished: { status: "TURN_FAILED" },
              },
            }),
          );
        }
        if (mode === "approval") {
          records.push(
            extra({
              event: {
                type: "AGENT_APPROVAL_REQUEST",
                session_id: "s1",
                turn_id: "t1",
                approval_request: { call_id: "call" },
              },
            }),
          );
        }
        if (mode === "late-error") {
          records.push(
            extra({
              event: {
                type: "AGENT_ERROR",
                session_id: "s1",
                turn_id: "t1",
                error: { code: 42, message: "late" },
              },
            }),
          );
        }
      }
      records.push(JSON.stringify(r));
    }
    const { code } = drive(fixture.operation, 2, records, 0);
    assert.equal(code === undefined, mode === "valid", `${mode}: ${code}`);
  }
});

test("run v2 with an advertised receipt requires it before activity", () => {
  const fixture = loadFixture("v2_completed.json");
  const withoutReceipt = fixture.records.filter((_, i) => i !== 1);
  const decoder = new Decoder({
    protocol: "obey.session.run",
    version: 2,
    requireAcceptance: true,
  });
  decoder.add(withoutReceipt[0] ?? "");
  assert.equal(
    codeOf(() => decoder.add(withoutReceipt[1] ?? "")),
    "protocol_error",
  );
});

test("an owned run receipt with a queued predecessor is unexpected_queue", () => {
  const fixture = loadFixture("v2_completed.json");
  const receipt = JSON.parse(fixture.records[1] ?? "") as Json;
  ((receipt.payload as Json).accepted as Json).queue_position = 2;
  const decoder = new Decoder({ protocol: "obey.session.run", version: 2 });
  decoder.add(fixture.records[0] ?? "");
  assert.equal(
    codeOf(() => decoder.add(JSON.stringify(receipt))),
    "unexpected_queue",
  );
});

test("a completed terminal with a nonzero exit is a protocol error, whatever else is valid", () => {
  for (const [file, version] of [
    ["v1_success.json", 1],
    ["v2_completed.json", 2],
  ] as const) {
    const fixture = loadFixture(file);
    assert.equal(drive(fixture.operation, version, fixture.records, 0).code, undefined);
    assert.equal(drive(fixture.operation, version, fixture.records, 7).code, "protocol_error");
  }
});

test("a failed terminal with a zero exit is a protocol error", () => {
  const fixture = loadFixture("send_rejected.json");
  assert.equal(drive(fixture.operation, 1, fixture.records, 1).code, "daemon_error");
  assert.equal(drive(fixture.operation, 1, fixture.records, 0).code, "protocol_error");
});
