// The providers and models Obey is configured with, for a picker in your own UI.
// Reading the list does not contact any provider.
import { ObeyClient } from "@obedience-corp/obey-sdk";

await using client = ObeyClient.fromPath();

const { providers } = await client.providers();
for (const provider of providers) {
  if (!provider.enabled) {
    continue;
  }
  const { models } = await client.models(provider.id);
  console.log(`${provider.id} (${provider.type}): ${models.map((m) => m.id).join(", ")}`);
}
