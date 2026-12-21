import assert from "node:assert/strict";
import { test } from "node:test";
import { isObeyError, ObeyError, toJSONSafe } from "../../src/index.ts";

test("isObeyError recognizes errors from another copy of the class", () => {
  const brand = Symbol.for("@obedience-corp/obey-sdk/ObeyError");
  const foreign = Object.defineProperty(new Error("other copy"), brand, { value: true });
  assert.equal(isObeyError(foreign), true);
  assert.equal(isObeyError(new Error("plain")), false);
  assert.equal(isObeyError({ code: "timeout" }), false);
  assert.equal(isObeyError(null), false);
  const own = new ObeyError({ code: "timeout", operation: "run" });
  assert.equal(isObeyError(own), true);
  assert.ok(own instanceof Error);
});

test("ObeyError keeps every field, defaults the required ones and is frozen", () => {
  const cause = new Error("abort reason");
  const error = new ObeyError({
    code: "future_daemon_code",
    operation: "obey.session.send",
    cause,
    requestedSessionId: "old",
    observedSessionId: "new",
    targetTurnId: "t",
    callId: "call",
    decisionIndeterminate: true,
    details: '{"n":1}',
  });
  assert.equal(error.code, "future_daemon_code");
  assert.equal(error.cause, cause);
  assert.equal(error.requestedSessionId, "old");
  assert.equal(error.observedSessionId, "new");
  assert.equal(error.targetTurnId, "t");
  assert.equal(error.callId, "call");
  assert.equal(error.decisionIndeterminate, true);
  assert.equal(error.acceptanceIndeterminate, false);
  assert.equal(error.stderrTail, "");
  assert.deepEqual(error.diagnostics, []);
  assert.equal(Object.hasOwn(error, "turnId"), false);
  assert.ok(Object.isFrozen(error));
  assert.throws(() => {
    (error as { code: string }).code = "x";
  }, TypeError);
});

test("JSON.stringify rejects bigint values and toJSONSafe renders them as decimal strings", () => {
  const value = {
    sequence: 9007199254740993n,
    nested: [{ cost: -9223372036854775808n }],
    text: "a",
  };
  assert.throws(() => JSON.stringify(value), TypeError);
  assert.equal(
    JSON.stringify(toJSONSafe(value)),
    '{"sequence":"9007199254740993","nested":[{"cost":"-9223372036854775808"}],"text":"a"}',
  );
  const error = new ObeyError({
    code: "timeout",
    operation: "run",
    partial: {
      text: "",
      session: { campId: "c", sessionId: "s" },
      usage: { inputTokens: 1n, outputTokens: 2n, cachedTokens: 3n, latencyMs: 4 },
      poolMember: "",
      node: "",
      protocol: { name: "obey.session.run", version: 2 },
      cleanup: "unknown",
      diagnostics: [],
      highWaterSequence: 18446744073709551615n,
    },
  });
  const safe = JSON.parse(JSON.stringify(toJSONSafe(error))) as {
    code: string;
    name: string;
    partial: { highWaterSequence: string; usage: { inputTokens: string } };
  };
  assert.equal(safe.code, "timeout");
  assert.equal(safe.name, "ObeyError");
  assert.equal(safe.partial.highWaterSequence, "18446744073709551615");
  assert.equal(safe.partial.usage.inputTokens, "1");
});
