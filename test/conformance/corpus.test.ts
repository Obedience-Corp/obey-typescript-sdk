import assert from "node:assert/strict";
import { test } from "node:test";
import { Decoder, DEFAULT_BYTES } from "../../src/core/decoder.ts";
import { decodeCapabilities, supports } from "../../src/core/doctor.ts";
import { decodeEnvelope, parseEnvelope } from "../../src/core/envelope.ts";
import { isObeyError, type ObeyError } from "../../src/core/errors.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { JsonNumber, parseJson, rawAt } from "../../src/core/json.ts";
import { NdjsonSplitter } from "../../src/core/ndjson.ts";
import { projectRecord } from "../../src/core/payload.ts";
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

/**
 * Where each failing record stream fails and why, so a generic label like protocol_error
 * cannot pass for an unrelated reason. Messages are Go's (internal/protocol/stream.go,
 * record.go). "finish" means every record was accepted and end-of-stream validation failed.
 */
const FAILURE_POINTS: Readonly<Record<string, readonly [number | "finish", string]>> = {
  "contradictory_identity.json": [2, "event identity mismatch"],
  "duplicate_terminal.json": [4, "record after terminal"],
  "trailing_record.json": [4, "record after terminal"],
  "missing_terminal.json": ["finish", "terminal missing"],
  "nonzero_completed.json": ["finish", "completed terminal with nonzero exit"],
  "unknown_protocol_version.json": [2, "unexpected protocol or version"],
  "unknown_terminal_status.json": [3, "unknown terminal status"],
  "send_wait_wrong_attempt.json": [2, "retained entry scope/attempt mismatch"],
  "attach_unexpected_eof.json": ["finish", "open observation ended unexpectedly"],
  "create_indeterminate.json": ["finish", "creation terminal missing"],
};

/**
 * Payload projection (Go projectRecord) of each record of the non-run record fixtures.
 * Go's send, create and control paths do not project; attach and observe do, after their
 * own stream scope checks. A "throws" entry is the projection's own verdict, recorded so a
 * change in it is visible: the attach fixtures omit campaign_id on the backfill and marker
 * envelopes, so the session scope is incomplete and the scoped transcript and pending
 * approval checks reject them; send_wait_completed's first receipt has no envelope turn_id.
 */
const PROJECTIONS: Readonly<Record<string, readonly string[]>> = {
  "approval_expired.json": ["error", "terminal"],
  "approval_resolved.json": ["error", "terminal"],
  "approve_success.json": ["unknown", "terminal"],
  "attach_backfill_marker_live_detach.json": [
    "throws scope_mismatch",
    "throws protocol_error",
    "message_delta",
    "terminal",
  ],
  "attach_successor.json": [
    "throws scope_mismatch",
    "throws protocol_error",
    "message_delta",
    "terminal",
  ],
  "attach_unexpected_eof.json": ["throws scope_mismatch", "throws protocol_error", "message_delta"],
  "cancel_completed_idempotent.json": ["unknown", "terminal"],
  "cancel_success.json": ["unknown", "terminal"],
  "create_indeterminate.json": ["session_created"],
  "create_success.json": ["session_created", "terminal"],
  "observe_drop.json": ["drop", "terminal"],
  "observe_finite.json": ["activity", "terminal"],
  "scope_mismatch.json": ["error", "terminal"],
  "send_deduped.json": ["receipt", "terminal"],
  "send_empty_dedup_stream.json": [],
  "send_immediate.json": ["receipt", "terminal"],
  "send_indeterminate.json": ["error", "terminal"],
  "send_queued.json": ["receipt", "terminal"],
  "send_rejected.json": ["error", "terminal"],
  "send_undelivered.json": ["unknown", "error", "terminal"],
  "send_wait_completed.json": ["throws protocol_error", "completion", "terminal"],
  "send_wait_persisted_result.json": ["receipt", "unknown", "unknown", "terminal"],
  "send_wait_wrong_attempt.json": ["receipt", "unknown", "unknown", "terminal"],
  "stale_call.json": ["error", "terminal"],
  "status_success.json": ["unknown", "terminal"],
  "stop_success.json": ["unknown", "terminal"],
};

function projections(f: Fixture): string[] {
  return f.records.map((record) => {
    try {
      return projectRecord(parseEnvelope(record)).kind;
    } catch (error) {
      return `throws ${codeOf(error)}`;
    }
  });
}

function failurePoint(f: Fixture, version: number): readonly [number | "finish", string] {
  const decoder = new Decoder({ protocol: f.operation, version });
  for (const [i, record] of f.records.entries()) {
    try {
      decoder.add(record);
    } catch (error) {
      return [i, (error as Error).message];
    }
  }
  try {
    decoder.finish(f.exitCode);
  } catch (error) {
    return ["finish", (error as Error).message];
  }
  return ["finish", "no failure"];
}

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
          assert.deepEqual(projections(f), PROJECTIONS[file], "projection table");
        }
        const point = FAILURE_POINTS[file];
        if (point !== undefined) {
          assert.deepEqual(failurePoint(f, runVersion(f) === 2 && f.operation === "obey.session.run" ? 2 : 1), point);
        }
        break;
      }
      default:
        assert.fail(`unhandled schema ${f.schema}`);
    }
    asserted.add(file);
  });
}

test("the projection and failure tables name only corpus fixtures", () => {
  const files = new Set(manifestFiles());
  for (const name of [...Object.keys(PROJECTIONS), ...Object.keys(FAILURE_POINTS)]) {
    assert.ok(files.has(name), name);
  }
});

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
