import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { NdjsonSplitter } from "../../src/core/ndjson.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure);
    return error.code;
  }
  return undefined;
}

test("a multi-byte character split across chunks is decoded intact", () => {
  const line = bytes('{"text":"café \u{1f600}"}\n');
  for (let cut = 1; cut < line.length; cut++) {
    const splitter = new NdjsonSplitter(1024);
    const records = [...splitter.push(line.subarray(0, cut)), ...splitter.push(line.subarray(cut))];
    assert.deepEqual(records, ['{"text":"café \u{1f600}"}'], `cut at ${cut}`);
  }
});

test("invalid UTF-8 is a protocol error, not replacement characters", () => {
  const splitter = new NdjsonSplitter(1024);
  const line = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]);
  assert.equal(
    code(() => splitter.push(line)),
    "protocol_error",
  );
  assert.equal(
    code(() => splitter.push(bytes("{}\n"))),
    "protocol_error",
  );
});

test("a truncated multi-byte sequence at end of input is a protocol error", () => {
  const splitter = new NdjsonSplitter(1024);
  splitter.push(new Uint8Array([0x7b, 0xe2, 0x82]));
  assert.equal(
    code(() => splitter.end()),
    "protocol_error",
  );
});

test("a final record without a trailing newline is returned at end", () => {
  const splitter = new NdjsonSplitter(1024);
  assert.deepEqual(splitter.push(bytes('{"a":1}\n{"b":2}')), ['{"a":1}']);
  assert.deepEqual(splitter.end(), ['{"b":2}']);
  assert.deepEqual(new NdjsonSplitter(8).end(), []);
});

test("several records in one chunk and blank lines are preserved in order", () => {
  const splitter = new NdjsonSplitter(1024);
  assert.deepEqual(splitter.push(bytes("{}\n\n[]\r\n")), ["{}", "", "[]\r"]);
});

test("the record limit counts the newline, as Go's reader does", () => {
  assert.deepEqual(new NdjsonSplitter(3).push(bytes("ab\n")), ["ab"]);
  assert.equal(
    code(() => new NdjsonSplitter(3).push(bytes("abc\n"))),
    "output_limit",
  );
  const atEnd = new NdjsonSplitter(3);
  atEnd.push(bytes("abc"));
  assert.deepEqual(atEnd.end(), ["abc"]);
});

test("an oversized record fails as soon as it passes the limit, across chunks", () => {
  const splitter = new NdjsonSplitter(10);
  splitter.push(bytes("12345"));
  splitter.push(bytes("67890"));
  assert.equal(
    code(() => splitter.push(bytes("1"))),
    "output_limit",
  );
});

test("the splitter copies input, so a reused chunk buffer cannot corrupt a record", () => {
  const splitter = new NdjsonSplitter(64);
  const buffer = bytes('{"a"');
  splitter.push(buffer);
  buffer.fill(0x20);
  assert.deepEqual(splitter.push(bytes(":1}\n")), ['{"a":1}']);
});

test("a UTF-8 byte order mark is kept, so the decoder rejects it as Go does", () => {
  const splitter = new NdjsonSplitter(64);
  const [record] = splitter.push(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a]));
  assert.equal(record, "﻿{}");
});
