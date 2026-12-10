import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, CompletionFixture, FIXTURE_KEY } from "./fixture.ts";

// Pure coverage: no listeners, processes or filesystem fixtures.
test("the completion fixture validates requests and streams the fixed answer", () => {
  const fixture = new CompletionFixture();
  const post = (body: string, authorization: string | undefined) =>
    fixture.respond({ method: "POST", path: "/v1/chat/completions", authorization, body });
  for (const [body, auth, status] of [
    [
      '{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"test"}]}',
      undefined,
      401,
    ],
    ['{"model":"foreign","stream":true,"messages":[{}]}', `Bearer ${FIXTURE_KEY}`, 400],
    ["not json", `Bearer ${FIXTURE_KEY}`, 400],
  ] as const) {
    assert.equal(post(body, auth).status, status);
    assert.equal(fixture.count(), 0);
  }
  const reply = post(
    '{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"test"}]}',
    `Bearer ${FIXTURE_KEY}`,
  );
  assert.equal(reply.status, 200);
  assert.equal(reply.contentType, "text/event-stream");
  assert.equal(fixture.count(), 1);
  let text = "";
  let done = false;
  for (const line of reply.body.split("\n")) {
    if (!line.startsWith("data: ")) {
      continue;
    }
    const data = line.slice("data: ".length);
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const frame = JSON.parse(data) as { choices: { delta: { content?: string } }[] };
    for (const choice of frame.choices) {
      text += choice.delta.content ?? "";
    }
  }
  assert.equal(text, ANSWER);
  assert.ok(done);
  assert.equal(
    fixture.respond({ method: "GET", path: "/v1/models", authorization: undefined, body: "" })
      .status,
    200,
  );
  assert.equal(fixture.catalogCount(), 1);
  assert.equal(fixture.count(), 1);
});
