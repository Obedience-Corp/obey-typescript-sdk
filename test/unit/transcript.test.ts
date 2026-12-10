import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { decodeTranscriptPage } from "../../src/core/transcript.ts";

const ref = { campId: "c", sessionId: "s" };

function page(entry: string): string {
  return `{"entries":[${entry}],"page":{"next_cursor":"opaque","has_more":true}}`;
}

test("a transcript page keeps exact sequences, raw entries and metadata text, frozen", () => {
  const entry =
    '{"id":"e1","session_id":"s","campaign_id":"c","sequence_number":"9007199254740993","timestamp":"2026-10-27T20:00:00.123456789Z","actor":"assistant","kind":"completion","activity_type":"AGENT_COMPLETION","content":"Done","metadata_json":"{\\"n\\":9007199254740993}","turn_id":"t","attempt_id":"a"}';
  const decoded = decodeTranscriptPage(page(entry), ref);
  const first = decoded.entries[0];
  assert.equal(first?.sequence, 9007199254740993n);
  assert.equal(first?.raw, entry);
  assert.equal(first?.metadata, '{"n":9007199254740993}');
  assert.equal(first?.timestamp, "2026-10-27T20:00:00.123456789Z");
  assert.equal(decoded.nextCursor, "opaque");
  assert.equal(decoded.hasMore, true);
  assert.ok(Object.isFrozen(decoded) && Object.isFrozen(decoded.entries) && Object.isFrozen(first));
});

test("metadata that is not JSON is kept as a JSON string of the original text", () => {
  const decoded = decodeTranscriptPage(
    page(
      '{"id":"e","session_id":"s","campaign_id":"c","sequence_number":1,"metadata_json":"not json"}',
    ),
    ref,
  );
  assert.equal(decoded.entries[0]?.metadata, '"not json"');
});

test("entries from another session are scope_mismatch with the raw entry; missing identity is protocol_error", () => {
  const foreign = '{"id":"e","session_id":"other","campaign_id":"c","sequence_number":1}';
  assert.throws(
    () => decodeTranscriptPage(page(foreign), ref),
    (e) => e instanceof ProtocolFailure && e.code === "scope_mismatch" && e.rawRecord === foreign,
  );
  for (const entry of [
    '{"id":"","session_id":"s","campaign_id":"c","sequence_number":1}',
    '{"id":"e","session_id":"s","campaign_id":"c","sequence_number":0}',
    '{"id":"e","session_id":"s","campaign_id":"c","sequence_number":1,"timestamp":"yesterday"}',
    '{"id":"e","session_id":"s","campaign_id":"c","sequence_number":1.5}',
  ]) {
    assert.throws(
      () => decodeTranscriptPage(page(entry), ref),
      (e) => e instanceof ProtocolFailure && e.code === "protocol_error",
      entry,
    );
  }
});
