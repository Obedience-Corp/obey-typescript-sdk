// Run a prompt on a pool, read its free slots, then read usage by machine.
// Needs Obey 0.15.0 or later; an older Obey rejects each call with unsupported_protocol.
import { ObeyClient } from "@obedience-corp/obey-sdk";

const pool = process.env.OBEY_POOL ?? "team-pool";

await using client = ObeyClient.fromPath();

// A pool is both the provider and the model. minContext is the smallest context window,
// in tokens, the session needs; only members that hold it are used.
const result = await client.runPrompt("Summarize the README in this camp", {
  provider: pool,
  model: pool,
  minContext: 32_768,
});
console.log(result.text);

const { pools } = await client.pools(pool);
for (const status of pools) {
  for (const member of status.members) {
    console.log(
      `${member.id} ${member.health}: ${member.availableSlots}/${member.slots} slots free`,
    );
  }
}

const { rows, unavailable } = await client.usageRollup({ by: ["machine"] });
for (const row of rows) {
  console.log(`${row.machine}: ${row.tokensInput} in, ${row.tokensOutput} out`);
}
for (const machine of unavailable) {
  console.log(`${machine.machine} unavailable: ${machine.reason}`);
}
