import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareRun, validatePrompt } from "../../src/core/argv.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { goTrimSpace } from "../../src/core/text.ts";
import { sessionRefProblem, turnRefProblem } from "../../src/scope.ts";

// Go strings.TrimSpace strips U+0085 (NEL) and keeps U+FEFF; String.prototype.trim does the reverse.
const NEL = "\u0085";
const BOM = "\ufeff";

const failsWith = (code: string) => (error: unknown) =>
  error instanceof ProtocolFailure && error.code === code;
const invalidInput = failsWith("invalid_input");

test("goTrimSpace matches Go strings.TrimSpace on NEL and BOM", () => {
  assert.equal(goTrimSpace(`${NEL}x${NEL}`), "x");
  assert.equal(goTrimSpace(`${BOM}x${BOM}`), `${BOM}x${BOM}`);
  assert.notEqual(`${NEL}x`.trim(), "x");
  assert.equal(`${BOM}x`.trim(), "x");
});

test("a prompt of only NEL is blank and a prompt of only BOM is not, as in Go", () => {
  assert.throws(() => validatePrompt(NEL), invalidInput);
  assert.throws(() => validatePrompt(` ${NEL}\u00a0\u3000`), invalidInput);
  assert.equal(validatePrompt(BOM), BOM);
});

test("run route and session scope checks use Go whitespace", () => {
  assert.throws(
    () => prepareRun(undefined, undefined, { provider: NEL, model: "m" }),
    failsWith("invalid_options"),
  );
  assert.doesNotThrow(() => prepareRun(undefined, undefined, { provider: BOM, model: "m" }));
  assert.notEqual(sessionRefProblem({ campId: NEL, sessionId: "s" }), undefined);
  assert.equal(sessionRefProblem({ campId: BOM, sessionId: "s" }), undefined);
  assert.notEqual(turnRefProblem({ campId: "c", sessionId: "s", turnId: NEL }), undefined);
});
