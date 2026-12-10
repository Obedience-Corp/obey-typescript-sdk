import {
  isObeyError,
  ObeyClient,
  type ObeyEvent,
  type ProviderCatalog,
  type Result,
  toJSONSafe,
} from "@obedience-corp/obey-sdk";

const [binary, plan] = process.argv.slice(2) as [string, string];
await using client = new ObeyClient(binary, { env: { FAKE_OBEY_PLAN: plan } });

const capabilities = await client.capabilities();
const result: Result = await client.runPrompt("Summarize the project", {
  provider: "p",
  model: "m",
  signal: AbortSignal.timeout(10_000),
});
const kinds: string[] = [];
const stream = await client.streamPrompt("Explain", { provider: "p", model: "m" });
for await (const event of stream) {
  const e: ObeyEvent = event;
  kinds.push(e.kind);
}
await stream.result();
const providers: ProviderCatalog = await client.providers();
let closedCode = "";
await client.close();
try {
  await client.capabilities();
} catch (error) {
  closedCode = isObeyError(error) ? error.code : "not an ObeyError";
}
const cachedTokens: bigint = result.usage.cachedTokens;
process.stdout.write(
  `${JSON.stringify(
    toJSONSafe({
      protocols: Object.keys(capabilities.protocols).sort(),
      text: result.text,
      cachedTokens,
      kinds,
      providers: providers.providers.map((p) => p.id),
      closedCode,
    }),
  )}\n`,
);
