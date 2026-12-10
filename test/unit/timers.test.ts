import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { decodeCancelledTimer, decodeTimers } from "../../src/core/payload.ts";
import { goTrimSpace } from "../../src/core/text.ts";

// The timer documents of obey-go-sdk pkg/obey/handles_process_test.go.
const LISTED =
  '{"timers":[{"timer_id":"1","label":"stretch","due_at":"2026-12-08T17:00:00Z","length_ms":"600000"},{"timer_id":"2","due_at":"2026-12-08T18:00:00.5Z","has_prompt":true,"every_ms":"3600000","repeats_left":3}]}';

const protocolError = (error: unknown) =>
  error instanceof ProtocolFailure && error.code === "protocol_error";

test("timers decode in order with int64 durations given as strings", () => {
  const [first, second] = decodeTimers(LISTED);
  assert.deepEqual(
    { ...first, raw: undefined },
    {
      timerId: "1",
      label: "stretch",
      dueAt: "2026-12-08T17:00:00Z",
      lengthMs: 600000,
      hasPrompt: false,
      everyMs: 0,
      repeatsLeft: 0,
      raw: undefined,
    },
  );
  assert.equal(
    first?.raw,
    '{"timer_id":"1","label":"stretch","due_at":"2026-12-08T17:00:00Z","length_ms":"600000"}',
  );
  assert.equal(second?.hasPrompt, true);
  assert.equal(second?.everyMs, 3_600_000);
  assert.equal(second?.repeatsLeft, 3);
  assert.equal(second?.dueAt, "2026-12-08T18:00:00.5Z");
  assert.ok(Object.isFrozen(second));
});

test("an empty or absent timer list is no timers", () => {
  assert.deepEqual(decodeTimers("{}"), []);
  assert.deepEqual(decodeTimers('{"timers":[]}'), []);
  assert.deepEqual(decodeTimers('{"timers":null}'), []);
});

test("a cancelled timer decodes from its timer field", () => {
  const timer = decodeCancelledTimer(
    '{"timer":{"timer_id":"1","label":"stretch","due_at":"2026-12-08T17:00:00Z"}}',
  );
  assert.equal(timer.timerId, "1");
  assert.equal(timer.label, "stretch");
  assert.equal(timer.lengthMs, 0);
});

test("malformed timers are protocol errors", () => {
  for (const text of [
    '{"timers":{}}',
    '{"timers":[1]}',
    '{"timers":[{"label":"no id","due_at":"2026-12-08T17:00:00Z"}]}',
    '{"timers":[{"timer_id":"1","due_at":"later"}]}',
    '{"timers":[{"timer_id":"1","due_at":"2026-12-08T17:00:00Z","has_prompt":"yes"}]}',
    '{"timers":[{"timer_id":"1","due_at":"2026-12-08T17:00:00Z","length_ms":1.5}]}',
    "[]",
  ]) {
    assert.throws(() => decodeTimers(text), protocolError, text);
  }
  for (const text of ["{}", '{"timer":null}', '{"timer":{"due_at":"2026-12-08T17:00:00Z"}}']) {
    assert.throws(() => decodeCancelledTimer(text), protocolError, text);
  }
});

test("timer IDs trim as Go strings.TrimSpace does", () => {
  assert.equal(goTrimSpace(" \t1\u00a0\u0085\u3000"), "1");
  assert.equal(goTrimSpace("\ufeff1\ufeff"), "\ufeff1\ufeff");
  assert.equal(goTrimSpace("1 2"), "1 2");
  assert.equal(goTrimSpace(" \u2028 "), "");
});
