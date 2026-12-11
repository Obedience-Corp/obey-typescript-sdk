// Timers an agent sets live in the daemon. Sessions created with the same timerOwner share them.
import { ObeyClient } from "@obedience-corp/obey-sdk";

const camp = process.env.OBEY_CAMP ?? "my-camp";
const provider = process.env.OBEY_PROVIDER ?? "my-provider";
const model = process.env.OBEY_MODEL ?? "my-model";

await using client = ObeyClient.fromPath({ camp });
const session = await client.createSession({ provider, model, timerOwner: "my-app:main" });

const turn = await session.send("Remind me to stretch in ten minutes");
await turn.wait();

const timers = await session.timers();
for (const timer of timers) {
  console.log(`${timer.timerId} ${timer.label} due ${timer.dueAt}`);
}
const [first] = timers;
if (first !== undefined) {
  const cancelled = await session.cancelTimer(first.timerId);
  console.log(`cancelled ${cancelled.label}`);
}
await session.stop();
