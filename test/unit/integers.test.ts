import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnvelope } from "../../src/core/envelope.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { flexibleInt, numberInt, optQuotedUint64 } from "../../src/core/fields.ts";
import { type JsonObject, parseJson, rawAt } from "../../src/core/json.ts";
import { projectRecord } from "../../src/core/payload.ts";
import { decodeTurnState } from "../../src/core/turn.ts";

function object(text: string): JsonObject {
  return parseJson(text) as JsonObject;
}

function isProtocolError(error: unknown): boolean {
  return error instanceof ProtocolFailure && error.code === "protocol_error";
}

function completion(extra: string): string {
  return `{"protocol":"obey.session.run","version":2,"type":"event","payload_type":"local.v1.SendMessageResponse","session_id":"s","campaign_id":"c","turn_id":"t","payload":{"event":{"session_id":"s","turn_id":"t","type":"AGENT_COMPLETION",${extra}}}}`;
}

test("2^53+1 as a number and as a string stays exact and the raw text is unchanged", () => {
  for (const lexeme of ["9007199254740993", '"9007199254740993"']) {
    const text = completion(
      `"durable_sequence":${lexeme},"completion":{"cached_tokens":${lexeme},"total_cost_usd_ticks":${lexeme}}`,
    );
    const event = projectRecord(parseEnvelope(text));
    assert.equal(event.durableSequence, 9007199254740993n);
    assert.equal(event.completion?.usage.cachedTokens, 9007199254740993n);
    assert.equal(event.completion?.usage.costUsdTicks, 9007199254740993n);
    assert.equal(event.rawRecord, text);
    assert.equal(rawAt(event.rawPayload ?? "", ["event", "durable_sequence"]), lexeme);
  }
});

test("float and exponent forms are protocol errors as numbers and as strings", () => {
  for (const lexeme of ["1e3", "1.0", "1E3", "-1.5", '"1e3"', '"1.0"', '" 5"', '""', '"0x10"']) {
    assert.throws(
      () => flexibleInt(object(`{"v":${lexeme}}`), "v", "int64"),
      isProtocolError,
      lexeme,
    );
    assert.throws(
      () => projectRecord(parseEnvelope(completion(`"completion":{"tokens_input":${lexeme}}`))),
      isProtocolError,
      lexeme,
    );
  }
});

test("64-bit bounds are exact; one past either bound is a protocol error", () => {
  const ok: [string, "int64" | "uint64", bigint][] = [
    ['"9223372036854775807"', "int64", 9223372036854775807n],
    ['"-9223372036854775808"', "int64", -9223372036854775808n],
    ["-9223372036854775808", "int64", -9223372036854775808n],
    ['"18446744073709551615"', "uint64", 18446744073709551615n],
    ["18446744073709551615", "uint64", 18446744073709551615n],
  ];
  for (const [lexeme, width, value] of ok) {
    assert.equal(flexibleInt(object(`{"v":${lexeme}}`), "v", width), value, lexeme);
  }
  for (const [lexeme, width] of [
    ['"9223372036854775808"', "int64"],
    ['"-9223372036854775809"', "int64"],
    ['"18446744073709551616"', "uint64"],
  ] as const) {
    assert.throws(() => flexibleInt(object(`{"v":${lexeme}}`), "v", width), isProtocolError);
  }
});

test("negative values for unsigned fields are protocol errors, including -0", () => {
  for (const lexeme of ["-1", '"-1"', "-0", '"-0"', '"+1"']) {
    assert.throws(() => flexibleInt(object(`{"v":${lexeme}}`), "v", "uint64"), isProtocolError);
    assert.throws(
      () =>
        projectRecord(parseEnvelope(completion(`"durable_sequence":${lexeme},"completion":{}`))),
      isProtocolError,
      lexeme,
    );
  }
});

test("signed decimal strings follow Go strconv.ParseInt: sign and leading zeros accepted", () => {
  assert.equal(flexibleInt(object('{"v":"+5"}'), "v", "int64"), 5n);
  assert.equal(flexibleInt(object('{"v":"007"}'), "v", "int64"), 7n);
  assert.equal(flexibleInt(object('{"v":"-0"}'), "v", "int64"), 0n);
  assert.throws(() => flexibleInt(object('{"v":null}'), "v", "int64"), isProtocolError);
});

test("plain wire integers accept JSON numbers only", () => {
  assert.equal(numberInt(object('{"v":-0}'), "v", "int64"), 0n);
  assert.throws(() => numberInt(object('{"v":"5"}'), "v", "int64"), isProtocolError);
  assert.throws(() => numberInt(object('{"v":4294967296}'), "v", "uint32"), isProtocolError);
  assert.throws(() => numberInt(object('{"v":-0}'), "v", "uint32"), isProtocolError);
  assert.throws(
    () =>
      parseEnvelope(
        '{"protocol":"obey.session.run","version":1,"type":"usage","input_tokens":"3"}',
      ),
    isProtocolError,
  );
  assert.throws(
    () => parseEnvelope('{"protocol":"obey.session.run","version":1.0,"type":"usage"}'),
    isProtocolError,
  );
});

test("high_water_sequence must be a quoted integer, as Go's ,string tag requires", () => {
  assert.equal(optQuotedUint64(object('{"v":"9007199254740993"}'), "v"), 9007199254740993n);
  assert.equal(optQuotedUint64(object('{"v":null}'), "v"), undefined);
  assert.throws(() => optQuotedUint64(object('{"v":5}'), "v"), isProtocolError);
  assert.throws(() => optQuotedUint64(object('{"v":"1e3"}'), "v"), isProtocolError);
});

test("number-typed counts outside their range are protocol errors, never rounded", () => {
  assert.throws(
    () =>
      projectRecord(
        parseEnvelope(
          '{"protocol":"obey.session.attach","version":1,"type":"event","payload_type":"local.v1.AttachSessionResponse","session_id":"s","campaign_id":"c","payload":{"live":{"session_id":"s","type":"AGENT_TIMER_FIRED","timer_fired":{"timer_id":"1","due_at":"2026-12-08T17:00:00Z","late_ms":"9007199254740993"}}}}',
        ),
      ),
    isProtocolError,
  );
  assert.throws(
    () =>
      projectRecord(
        parseEnvelope(
          '{"protocol":"obey.session.send","version":1,"type":"event","payload_type":"local.v1.SendMessageResponse","turn_id":"t","payload":{"accepted":{"turn_id":"t","status":"TURN_QUEUED","queue_position":4294967296}}}',
        ),
      ),
    isProtocolError,
  );
  const latency = completion(`"completion":{"latency_ms":"9223372036855"}`);
  assert.throws(() => projectRecord(parseEnvelope(latency)), isProtocolError);
});

test("turn documents keep 64-bit versions and usage exact", () => {
  const text =
    '{"schema_version":"obey.turn.v1","turn":{"id":"t","session_id":"s","campaign_id":"c","ordinal":9007199254740993,"version":9007199254740995,"status":"running","usage":{"tokens_input":9007199254740993,"cost_usd_ticks":-9223372036854775808,"usage_is_incomplete":true}}}';
  const state = decodeTurnState(text, { campId: "c", sessionId: "s", turnId: "t" });
  assert.equal(state.version, 9007199254740995n);
  assert.equal(state.usage.inputTokens, 9007199254740993n);
  assert.equal(state.usage.costUsdTicks, -9223372036854775808n);
  assert.equal(state.usage.complete, false);
  assert.equal(state.raw, text);
  assert.ok(Object.isFrozen(state) && Object.isFrozen(state.usage) && Object.isFrozen(state.ref));
});
