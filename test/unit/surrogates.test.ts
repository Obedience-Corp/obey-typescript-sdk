import assert from "node:assert/strict";
import { test } from "node:test";
import { isObject, parseJson, rawAt } from "../../src/core/json.ts";
import { decodeTimers } from "../../src/core/payload.ts";

// Go's encoding/json decodes an escaped lone surrogate to U+FFFD (checked against Go 1.27:
// "\ud800" -> U+FFFD, "a\ud800b" -> "aU+FFFDb", a lone low surrogate likewise, and an escaped
// pair still combines). Raw record text must keep the original escapes byte for byte.
const FFFD = "\ufffd";

test("lone surrogate escapes decode to U+FFFD in values and keys, pairs still combine", () => {
  const text =
    '{"a":"x\\ud800y","k\\udc00":"v","p":"\\ud83d\\ude00","l":["\\ud800\\ud800\\udc00"]}';
  const value = parseJson(text);
  assert.ok(isObject(value));
  assert.equal(value.a, `x${FFFD}y`);
  assert.equal(value[`k${FFFD}`], "v");
  assert.equal(value.p, "\ud83d\ude00");
  assert.deepEqual(value.l, [`${FFFD}\ud800\udc00`]);
  assert.equal(rawAt(text, ["a"]), '"x\\ud800y"');
  assert.equal(rawAt(text, [`k${FFFD}`]), '"v"');
});

test("a decoded timer label is well formed while its raw record keeps the escape", () => {
  const timer = '{"timer_id":"1","label":"s\\ud800","due_at":"2026-12-08T17:00:00Z"}';
  const [decoded] = decodeTimers(`{"timers":[${timer}]}`);
  assert.equal(decoded?.label, `s${FFFD}`);
  assert.equal(decoded?.raw, timer);
});
