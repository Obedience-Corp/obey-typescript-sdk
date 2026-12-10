import { isObeyError, ObeyClient } from "../../src/index.ts";

if (process.env.OBEY_SDK_TEST_CONTAINER !== "1") {
  throw new Error("run through just test process");
}

const [binary, env] = process.argv.slice(2) as [string, string];
const client = new ObeyClient(binary, {
  env: JSON.parse(env) as Record<string, string>,
  limits: { shutdownGraceMs: 200 },
});
const stream = await client.streamPrompt("hi", { provider: "p", model: "m" });
for await (const _ of stream) {
  break;
}
let code = "none";
try {
  await stream.result();
} catch (error) {
  code = isObeyError(error) ? error.code : String(error);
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
