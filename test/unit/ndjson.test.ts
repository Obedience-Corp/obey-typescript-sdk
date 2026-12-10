import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { parseJson } from "../../src/core/json.ts";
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

test("invalid UTF-8 becomes one U+FFFD per byte, as Go encoding/json does", () => {
  const cases: [number[], string][] = [
    [[0xff], "\uFFFD"],
    [[0xe2, 0x82], "\uFFFD\uFFFD"],
    [[0xf0, 0x9f, 0x98], "\uFFFD\uFFFD\uFFFD"],
    [[0xed, 0xa0, 0x80], "\uFFFD\uFFFD\uFFFD"],
    [[0xc0, 0xaf], "\uFFFD\uFFFD"],
    [[0xe2, 0x82, 0xac], "\u20AC"],
  ];
  for (const [invalid, expected] of cases) {
    const splitter = new NdjsonSplitter(1024);
    const line = new Uint8Array([...bytes('{"t":"a'), ...invalid, ...bytes('b"}\n')]);
    const [record] = splitter.push(line);
    assert.equal(record, `{"t":"a${expected}b"}`, invalid.join(","));
    assert.deepEqual(splitter.push(bytes("{}\n")), ["{}"]);
  }
});

test("an invalid byte outside a JSON string still fails to parse, as in Go", () => {
  const splitter = new NdjsonSplitter(1024);
  const [record] = splitter.push(new Uint8Array([...bytes('{"t":"a"}'), 0xff, 0x0a]));
  assert.equal(
    code(() => parseJson(record as string)),
    "protocol_error",
  );
});

test("a truncated multi-byte sequence at end of input is replaced per byte", () => {
  const splitter = new NdjsonSplitter(1024);
  splitter.push(new Uint8Array([0x7b, 0xe2, 0x82]));
  assert.deepEqual(splitter.end(), ["{\uFFFD\uFFFD"]);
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
