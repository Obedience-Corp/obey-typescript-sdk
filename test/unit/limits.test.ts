import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { MAX_TIMER_MS, normalizeLimits } from "../../src/process/limits.ts";

const invalidOptions = (error: unknown) =>
  error instanceof ProtocolFailure && error.code === "invalid_options";

test("a shutdown grace above the setTimeout ceiling is invalid_options, not a 1 ms grace", () => {
  assert.equal(normalizeLimits({ shutdownGraceMs: MAX_TIMER_MS }).shutdownGraceMs, MAX_TIMER_MS);
  for (const shutdownGraceMs of [MAX_TIMER_MS + 1, 2 ** 40, Number.MAX_SAFE_INTEGER]) {
    assert.throws(
      () => normalizeLimits({ shutdownGraceMs }),
      invalidOptions,
      String(shutdownGraceMs),
    );
  }
});

test("zero or absent limits select the defaults and negatives are invalid", () => {
  assert.equal(normalizeLimits({ shutdownGraceMs: 0 }).shutdownGraceMs, 10_000);
  assert.equal(normalizeLimits({}).eventQueueSize, 16);
  assert.throws(() => normalizeLimits({ shutdownGraceMs: -1 }), invalidOptions);
  assert.throws(() => normalizeLimits({ shutdownGraceMs: 1.5 }), invalidOptions);
});
