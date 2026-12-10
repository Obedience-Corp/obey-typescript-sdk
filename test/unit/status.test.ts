import assert from "node:assert/strict";
import { test } from "node:test";
import { daemonStatusFromPing } from "../../src/core/doctor.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";

const ping = (fields: Record<string, unknown>) =>
  JSON.stringify({ hostname: "h", capabilities: { chat_surfaces: true }, ...fields });

test("status reads daemon_version, which current Obey sends", () => {
  const status = daemonStatusFromPing(ping({ daemon_version: "0.13.0" }));
  assert.equal(status.version, "0.13.0");
  assert.equal(status.hostname, "h");
  assert.equal(status.features.chat_surfaces, true);
});

test("status falls back to version when daemon_version is absent or empty", () => {
  assert.equal(daemonStatusFromPing(ping({ version: "0.4.0" })).version, "0.4.0");
  assert.equal(
    daemonStatusFromPing(ping({ daemon_version: "", version: "0.4.0" })).version,
    "0.4.0",
  );
  assert.equal(
    daemonStatusFromPing(ping({ daemon_version: "0.13.0", version: "old" })).version,
    "0.13.0",
  );
  assert.equal(daemonStatusFromPing(ping({})).version, "");
});

test("a non-string daemon_version is a protocol error", () => {
  assert.throws(
    () => daemonStatusFromPing(ping({ daemon_version: 13 })),
    (error) => error instanceof ProtocolFailure && error.code === "protocol_error",
  );
});
