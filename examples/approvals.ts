// A supervised session: each tool call waits until you approve or deny it.
import { setTimeout as sleep } from "node:timers/promises";
import { ObeyClient } from "@obedience-corp/obey-sdk";

const camp = process.env.OBEY_CAMP ?? "my-camp";
const provider = process.env.OBEY_PROVIDER ?? "my-provider";
const model = process.env.OBEY_MODEL ?? "my-model";

// Your own policy goes here; a real app might ask a person instead.
const allowed = new Set(["read_file", "list_files"]);

await using client = ObeyClient.fromPath({ camp });
const session = await client.createSession({ provider, model, mode: "supervised" });
const turn = await session.send("List the files in this camp and summarize them");

let finished = false;
const result = turn.wait().finally(() => {
  finished = true;
});
while (!finished) {
  for (const approval of await session.pendingApprovals()) {
    const approve = allowed.has(approval.toolName);
    console.log(`${approve ? "approve" : "deny"} ${approval.toolName} ${approval.arguments}`);
    await session.respondApproval({
      callId: approval.callId,
      approve,
      ...(approve ? {} : { reason: "not on the allow list" }),
    });
  }
  await Promise.race([result.catch(() => {}), sleep(1000)]);
}
console.log((await result).text);
await session.stop();
