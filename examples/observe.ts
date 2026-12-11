// Recent activity across every session in a camp, including sessions this program did not start.
import { ObeyClient } from "@obedience-corp/obey-sdk";

const camp = process.env.OBEY_CAMP ?? "my-camp";

await using client = ObeyClient.fromPath({ camp });

// Add `follow: true` to keep printing new activity until you stop the program.
const stream = await client.observe({ tail: 20 });
for await (const event of stream) {
  for (const entry of event.history?.entries ?? []) {
    console.log(`${entry.session.sessionId} ${entry.activityType} ${entry.message}`);
  }
}
