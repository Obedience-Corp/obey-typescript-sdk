import assert from "node:assert/strict";
import { test } from "node:test";
import { Decoder, DEFAULT_BYTES } from "../../src/core/decoder.ts";
import { decodeCapabilities, supports } from "../../src/core/doctor.ts";
import { decodeEnvelope } from "../../src/core/envelope.ts";
import { isObeyError, type ObeyError } from "../../src/core/errors.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { JsonNumber, parseJson, rawAt } from "../../src/core/json.ts";
import { NdjsonSplitter } from "../../src/core/ndjson.ts";
import { decodeReadError } from "../../src/core/readerror.ts";
import { ResultBuilder } from "../../src/core/result.ts";
import { decodeTurn, decodeTurnState, waitDisposition } from "../../src/core/turn.ts";
import type { ObeyEvent, Result } from "../../src/core/types.ts";
import { type Fixture, fixtureFiles, loadFixture, manifestFiles } from "../support/corpus.ts";

/**
 * Drives every fixture of the vendored obey-go-sdk corpus through the core and asserts its
 * `expected` label with the same meaning Go gives it (internal/protocol/codec_test.go
 * TestCorpus and pkg/obey/result_test.go TestResultCorpus):
 *
 * - success, success_with_cleanup_warning, accepted: the invocation validates.
 * - detached, detached_with_drop: the invocation ends with code canceled.
 * - any other label on a record stream: the failure code equals the label.
 * - doctor fixtures decode and advertise the capability Go checks.
 * - turn fixtures decode with the exact ordinal; read-error fixtures decode to their code.
 * - raw fixtures are preserved verbatim (Go only checks JSON validity for them).
 *
 * Run fixtures go through ResultBuilder (decoder plus payload projection), as Go's run path
 * does. Other record fixtures go through Decoder alone, as Go's TestCorpus does: Go's
 * send/create/control path validates without projection, and attach/observe add stream
 * scope checks that belong to the stream layer.
 */

const SKIPPED: Readonly<Record<string, string>> = {
  "legacy_read_failure.json":
    "No stdout records, only stderr from a CLI without --errors-json. Classifying it is the " +
    "process layer's job; Go v0.3.0 asserts nothing for it either.",
};

const SUCCESS = new Set(["success", "success_with_cleanup_warning", "accepted"]);
const DETACHED = new Set(["detached", "detached_with_drop"]);
const asserted = new Set<string>();

function codeOf(error: unknown): string {
  if (error instanceof ProtocolFailure) {
    return error.code;
  }
  if (isObeyError(error)) {
    return error.code;
  }
  throw error;
}

function assertLabel(f: Fixture, error: unknown): void {
  if (SUCCESS.has(f.expected)) {
    assert.equal(error, undefined, `${f.name}: ${String(error)}`);
  } else if (DETACHED.has(f.expected)) {
    assert.equal(codeOf(error), "canceled");
  } else {
    assert.notEqual(error, undefined, `${f.name}: expected ${f.expected}`);
    assert.equal(codeOf(error), f.expected);
  }
}

function runVersion(f: Fixture): 1 | 2 {
  return f.schema === "run-v1" ? 1 : 2;
}

function decodeOnly(f: Fixture): { decoder: Decoder; error: unknown } {
  const decoder = new Decoder({ protocol: f.operation, version: 1 });
  try {
    for (const record of f.records) {
      decoder.add(record);
    }
    decoder.finish(f.exitCode);
  } catch (error) {
    return { decoder, error };
  }
  return { decoder, error: undefined };
}

function build(f: Fixture): {
  result: Result | undefined;
  error: ObeyError | undefined;
  events: ObeyEvent[];
} {
  const builder = new ResultBuilder(f.operation, runVersion(f));
  const events: ObeyEvent[] = [];
  let parseError: unknown;
  for (const record of f.records) {
    try {
      builder.add(record);
      events.push(builder.event as ObeyEvent);
    } catch (error) {
      parseError = error;
      break;
    }
  }
  try {
    return { result: builder.finish({ exitCode: f.exitCode }, parseError), error: undefined, events };
  } catch (error) {
    assert.ok(isObeyError(error), String(error));
    return { result: undefined, error, events };
  }
}

const extraRunChecks: Readonly<
  Record<string, (r: ReturnType<typeof build>, f: Fixture) => void>
> = {
  "v1_success.json": ({ result, events }, f) => {
    assert.ok(result);
    assert.equal(result.text, "Done");
    assert.equal(result.usage.cachedTokens, 9007199254740993n);
    assert.equal(result.usage.inputTokens, 3n);
    assert.equal(result.usage.latencyMs, 12);
    assert.equal(result.usage.complete, undefined);
    assert.equal(result.cleanup, "stopped");
    assert.deepEqual(result.session, { campId: "c1", sessionId: "s1" });
    assert.deepEqual(result.protocol, { name: "obey.session.run", version: 1 });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.usage));
    assert.equal(events[2]?.rawRecord, f.records[2]);
    assert.match(events[2]?.rawRecord ?? "", /"cached_tokens": 9007199254740993/);
  },
  "v2_completed.json": ({ result, events }, f) => {
    assert.ok(result);
    assert.equal(result.text, "Done");
    assert.equal(result.turnId, "t1");
    assert.equal(result.cleanup, "stopped");
    assert.equal(result.usage.cachedTokens, 9007199254740993n);
    assert.equal(result.usage.costUsdTicks, 10000000000n);
    assert.equal(result.usage.latencyMs, 12);
    assert.equal(result.usage.complete, undefined);
    const completion = events[2];
    assert.equal(completion?.kind, "completion");
    assert.equal(completion?.durableSequence, 9007199254740993n);
    assert.equal(completion?.rawRecord, f.records[2]);
    assert.equal(completion?.rawPayload, rawAt(f.records[2] ?? "", ["payload"]));
    assert.equal(events[1]?.kind, "receipt");
    assert.equal(events[1]?.receipt?.status, "TURN_RUNNING");
  },
  "v1_cleanup_warning.json": ({ result }) => {
    assert.equal(result?.cleanup, "stop_failed");
    assert.ok(result?.diagnostics.some((d) => d.code === "stop_session" && d.severity === "warning"));
  },
  "v2_cleanup_warning.json": ({ result }) => {
    assert.equal(result?.cleanup, "stop_failed");
  },
  "unknown_raw_payload.json": ({ result, events }, f) => {
    assert.equal(result?.text, "Done");
    assert.equal(events[2]?.kind, "unknown");
    assert.equal(events[2]?.rawRecord, f.records[2]);
    assert.match(events[2]?.rawRecord ?? "", /"18446744073709551615"/);
    assert.equal(events[3]?.kind, "unknown");
    assert.equal(events[3]?.payloadType, "local.v1.FuturePayload");
  },
  "unknown_enum.json": ({ events }) => {
    assert.equal(events[2]?.kind, "unknown");
    assert.equal(events[2]?.completion, undefined);
  },
  "v1_approval.json": ({ error }) => {
    assert.equal(error?.exitCode, 1);
    assert.equal(error?.partial?.diagnostics[0]?.code, "approval_required");
  },
  "v2_daemon_failure.json": ({ error }) => {
    assert.equal(error?.operation, "obey.session.run");
    assert.ok(error?.partial);
  },
};

for (const file of manifestFiles()) {
  test(file, () => {
    if (Object.hasOwn(SKIPPED, file)) {
      return;
    }
    const f = loadFixture(file);
    switch (f.schema) {
      case "doctor": {
        const caps = decodeCapabilities(f.records[0] ?? "");
        if (f.name === "old_binary_persistent_read") {
          assert.equal(f.expected, "unsupported_capability");
          assert.equal(supports(caps, "machine_read_errors", "obey.machine.error", 1), false);
          assert.equal(supports(caps, "session_run", "obey.session.run", 1), true);
        } else if (f.name === "doctor_reads_supported") {
          assert.equal(supports(caps, "machine_read_errors", "obey.machine.error", 1), true);
        } else {
          assert.equal(f.expected, "capabilities");
          assert.equal(supports(caps, "session_run", "obey.session.run", 1), true);
        }
        assert.equal(caps.raw, f.records[0]);
        break;
      }
      case "turn": {
        const doc = decodeTurn(f.records[0] ?? "");
        assert.equal(doc.ordinal, 9007199254740993n);
        assert.equal(doc.id, "t1");
        const ref = { campId: "c1", sessionId: "s1", turnId: "t1" };
        const state = decodeTurnState(f.records[0] ?? "", ref);
        assert.equal(state.raw, f.records[0]);
        if (f.expected === "result_unavailable") {
          const plan = waitDisposition(f.records[0] ?? "", ref);
          assert.equal(plan.action, "fail");
          assert.equal(plan.action === "fail" ? plan.code : "", "result_unavailable");
        } else {
          assert.equal(f.expected, "open_turn");
        }
        break;
      }
      case "read-error":
        assert.equal(decodeReadError(f.records[0] ?? "", f.operation).code, f.expected);
        break;
      case "raw":
        assert.equal(f.expected, "success");
        for (const record of f.records) {
          assert.doesNotThrow(() => parseJson(record));
        }
        break;
      case "record":
      case "run-v1": {
        if (f.name === "record_limit") {
          assert.equal(f.expected, "output_limit");
          assert.ok(f.generatedCase);
          assert.equal(f.generatedCase.size, DEFAULT_BYTES + 1);
          const splitter = new NdjsonSplitter(DEFAULT_BYTES);
          const chunk = new Uint8Array(1 << 20).fill(f.generatedCase.repeatByte.charCodeAt(0));
          let fed = 0;
          let caught: unknown;
          try {
            while (fed < f.generatedCase.size) {
              const piece = chunk.subarray(0, Math.min(chunk.length, f.generatedCase.size - fed));
              splitter.push(piece);
              fed += piece.length;
            }
          } catch (error) {
            caught = error;
          }
          assert.equal(codeOf(caught), "output_limit");
          assert.equal(fed, DEFAULT_BYTES);
          break;
        }
        if (f.name === "malformed_json") {
          assert.throws(
            () => decodeEnvelope(f.rawStdout ?? "", f.operation, 2),
            (e) => codeOf(e) === "protocol_error",
          );
          const builder = new ResultBuilder(f.operation, 2);
          assert.throws(() => builder.add(f.rawStdout ?? ""));
          assert.throws(
            () => builder.finish({ exitCode: f.exitCode }, new ProtocolFailure("protocol_error", "x")),
            (e) => codeOf(e) === "protocol_error" && (e as ObeyError).rawRecord === f.rawStdout,
          );
          break;
        }
        if (f.operation === "obey.session.run") {
          const built = build(f);
          assertLabel(f, built.error);
          extraRunChecks[file]?.(built, f);
        } else {
          assertLabel(f, decodeOnly(f).error);
        }
        break;
      }
      default:
        assert.fail(`unhandled schema ${f.schema}`);
    }
    asserted.add(file);
  });
}

test("every fixture is asserted or explicitly skipped", () => {
  const files = fixtureFiles();
  assert.deepEqual(files, manifestFiles());
  const missing = files.filter((file) => !asserted.has(file) && !Object.hasOwn(SKIPPED, file));
  assert.deepEqual(missing, []);
  assert.equal(asserted.size + Object.keys(SKIPPED).length, files.length);
});

test("raw fixtures keep integers beyond 2^53 as their exact lexeme", () => {
  const record = loadFixture("read_transcript_page.json").records[0] ?? "";
  const parsed = parseJson(record) as { entries: { sequence_number: JsonNumber }[] };
  assert.equal(parsed.entries[0]?.sequence_number.source, "9007199254740993");
});
