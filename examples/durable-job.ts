// A job that survives a restart. The job's state is saved before each step that the daemon
// records, so running this again after a crash picks up the same session and the same turn.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ObeyClient, type SessionRef } from "@obedience-corp/obey-sdk";

const camp = process.env.OBEY_CAMP ?? "my-camp";
const provider = process.env.OBEY_PROVIDER ?? "my-provider";
const model = process.env.OBEY_MODEL ?? "my-model";
const statePath = process.env.JOB_STATE ?? "job.json";

interface Job {
  prompt: string;
  key: string;
  session?: SessionRef;
}

const save = (job: Job) => writeFileSync(statePath, JSON.stringify(job));
const job: Job = existsSync(statePath)
  ? (JSON.parse(readFileSync(statePath, "utf8")) as Job)
  : { prompt: "Write release notes for the latest commit", key: randomUUID() };
save(job);

await using client = ObeyClient.fromPath({ camp });

let session = job.session ? await client.openSession(job.session) : undefined;
if (session === undefined) {
  session = await client.createSession({ provider, model });
  job.session = session.ref;
  save(job);
}

// The same key on the same session returns the turn the daemon already accepted.
const turn = await session.send(job.prompt, { idempotencyKey: job.key });
const result = await turn.wait();
console.log(result.text);

await session.stop();
rmSync(statePath);
