import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, CompletionFixture, FIXTURE_KEY, Plan } from "./fixture.ts";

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

test("scripted plans answer with a tool call, then the fixed answer, and record tool results", async () => {
  const fixture = new CompletionFixture();
  const chat = (messages: unknown[]) =>
    fixture.respond({
      method: "POST",
      path: "/v1/chat/completions",
      authorization: `Bearer ${FIXTURE_KEY}`,
      body: JSON.stringify({ model: "fixture-model", stream: true, messages }),
    });
  const held = new Plan("", {}, true);
  fixture.script(new Plan("timer", { action: "set", in: "10m" }), held);
  assert.equal(fixture.unused(), 2);
  const frames = (body: string) =>
    body
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map(
        (line) =>
          JSON.parse(line.slice(6)) as {
            choices: {
              delta: {
                tool_calls?: { id: string; function: { name: string; arguments: string } }[];
              };
              finish_reason: string | null;
            }[];
          },
      );
  const call = frames(chat([{ role: "user", content: "set" }]).body);
  const tool = call[0]?.choices[0]?.delta.tool_calls?.[0];
  assert.equal(tool?.id, "call_fixture_1");
  assert.equal(tool?.function.name, "timer");
  assert.deepEqual(JSON.parse(tool?.function.arguments ?? ""), { action: "set", in: "10m" });
  assert.equal(call.at(-1)?.choices[0]?.finish_reason, "tool_calls");

  const reply = chat([{ role: "tool", content: '{"ok":true}' }]);
  assert.equal(fixture.lastToolResult(), '{"ok":true}');
  assert.ok(reply.hold !== undefined);
  await held.arrived;
  let released = false;
  const done = reply.hold?.then(() => {
    released = true;
  });
  await Promise.resolve();
  assert.equal(released, false);
  held.release();
  await done;
  assert.equal(released, true);
  assert.equal(fixture.unused(), 0);
  assert.equal(chat([{ role: "user", content: "again" }]).hold, undefined);
  assert.equal(fixture.count(), 3);
});
