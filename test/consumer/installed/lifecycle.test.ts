import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { OwnedDaemon } from "./daemon.ts";

function guard(): void {
  assert.equal(process.env.OBEY_SDK_TEST_CONTAINER, "1", "container fixture guard required");
  assert.ok(existsSync("/.dockerenv"), "Docker marker required");
}

const CHILD = `
if (process.env.LIFECYCLE_CHILD === "exit") process.exit(0);
process.on("SIGTERM", () => process.exit(0));
process.stdout.write("ready\\n");
setInterval(() => {}, 1000);
`;

async function launch(mode: "exit" | "signal"): Promise<OwnedDaemon> {
  guard();
  const child = spawn(process.execPath, ["-e", CHILD], {
    env: { ...process.env, LIFECYCLE_CHILD: mode },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const daemon = new OwnedDaemon(child);
  if (mode === "signal") {
    const [chunk] = (await once(child.stdout, "data")) as [Buffer];
    assert.equal(chunk.toString(), "ready\n");
  }
  return daemon;
}

test("an owned child that exited on its own is not accepted as an intentional shutdown", async () => {
  const daemon = await launch("exit");
  await daemon.done;
  await assert.rejects(daemon.stop(), /exited before intended shutdown/);
});

test("graceful SIGTERM stops and reaps the child; repeating stop is a no-op", async () => {
  const daemon = await launch("signal");
  await daemon.stop();
  assert.ok(daemon.exited);
  await daemon.stop();
});
