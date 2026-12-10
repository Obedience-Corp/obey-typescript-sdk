import { isObeyError, ObeyClient } from "../../src/index.ts";

if (process.env.OBEY_SDK_TEST_CONTAINER !== "1") {
  throw new Error("run through just test process");
}

const [binary, env, mode = "stream"] = process.argv.slice(2) as [string, string, string?];
const client = new ObeyClient(binary, {
  env: JSON.parse(env) as Record<string, string>,
  limits: { shutdownGraceMs: 200 },
});
const ref = { campId: "c1", sessionId: "s1", turnId: "t1" };
let code = "none";
const capture = async (work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    code = isObeyError(error) ? error.code : String(error);
  }
};
if (mode === "wait") {
  const turn = await client.openTurn(ref);
  await capture(() => turn.wait({ signal: AbortSignal.timeout(500) }));
} else if (mode === "attach") {
  const session = await client.openSession(ref);
  const stream = await session.attach();
  for await (const _ of stream) {
    break;
  }
  code = "attached";
} else {
  const stream = await client.streamPrompt("hi", { provider: "p", model: "m" });
  for await (const _ of stream) {
    break;
  }
  await capture(() => stream.result());
}
await client.close();
const atClose = process.getActiveResourcesInfo();
await new Promise((resolve) => setImmediate(resolve));
await new Promise((resolve) => setTimeout(resolve, 0));
const resources = process.getActiveResourcesInfo();
const ownStdio = new Set<unknown>([process.stdin, process.stdout, process.stderr]);
const foreign = (process as unknown as { _getActiveHandles(): object[] })
  ._getActiveHandles()
  .filter((handle) => !ownStdio.has(handle))
  .map((handle) => handle.constructor.name);
process.stdout.write(JSON.stringify({ code, atClose, resources, foreign }));
