import assert from "node:assert/strict";
import { test } from "node:test";
import { ObeyClient } from "../../src/index.ts";
import {
  DISCOVERY_DOCTOR,
  machineStatusDoc,
  machinesDoc,
  POOLS_DOCTOR,
  poolsDoc,
  usageDoc,
} from "../support/discovery.ts";
import { doctor, FAKE, fake, fixtureLines, type Plan, RUN_V1 } from "./harness.ts";
import { ALL_PROTOCOLS, CAMP, obeyError, sessionClient, sessionPlan } from "./session-fake.ts";

const line = (doc: unknown) => JSON.stringify(doc);

const READS: Plan = {
  "doctor --capabilities-only": { lines: [POOLS_DOCTOR] },
  "pools status": { lines: [line(poolsDoc())] },
  "machines list": { lines: [line(machinesDoc())] },
  "machines status": { lines: [line(machineStatusDoc())] },
  "usage rollup": { lines: [line(usageDoc())] },
};

function commands(f: ReturnType<typeof fake>, name: string): string[][] {
  return f
    .invocations()
    .filter((call) => call.args[0] === name)
    .map((call) => call.args);
}

test("the pool reads run the exact commands after the capabilities-only handshake", async () => {
  const f = fake(READS);
  const client = new ObeyClient(FAKE, { env: f.env });
  const all = await client.pools();
  assert.equal(all.pools[0]?.members[0]?.availableSlots, 1);
  await client.pools(" team-pool ");
  assert.equal((await client.machines()).machines[0]?.machineId, "studio");
  await client.machineStatus();
  const status = await client.machineStatus("studio");
  assert.equal(status.machines[0]?.reachable, true);
  const rollup = await client.usageRollup({
    since: "2026-12-20T10:00:00Z",
    by: ["machine"],
    camp: "camp",
    fleet: true,
  });
  assert.equal(rollup.rows[0]?.tokensInput, 1200n);
  await client.usageRollup();

  const heads = (name: string) => commands(f, name).map((args) => args.slice(0, -1));
  assert.deepEqual(heads("pools"), [
    ["pools", "status"],
    ["pools", "status", "team-pool"],
  ]);
  assert.deepEqual(heads("machines"), [
    ["machines", "list"],
    ["machines", "status"],
    ["machines", "status", "studio"],
  ]);
  assert.deepEqual(heads("usage"), [
    [
      "usage",
      "rollup",
      "--since",
      "2026-12-20T10:00:00Z",
      "--by",
      "machine",
      "--campaign",
      "camp",
      "--fleet",
    ],
    ["usage", "rollup"],
  ]);
  for (const args of [
    ...commands(f, "pools"),
    ...commands(f, "machines"),
    ...commands(f, "usage"),
  ]) {
    assert.equal(args.at(-1), "--json");
    assert.ok(!args.includes("--protocol-version") && !args.includes("--timeout"));
  }
  await client.close();
});

test("each pool read refuses without its capability and runs nothing", async () => {
  const calls: [string, (c: ObeyClient) => Promise<unknown>, string][] = [
    ["pools_status", (c) => c.pools(), "obey.pools.status"],
    ["machines_list", (c) => c.machines(), "obey.machines.list"],
    ["machines_status", (c) => c.machineStatus(), "obey.machines.status"],
    ["usage_rollup", (c) => c.usageRollup(), "obey.usage.rollup"],
  ];
  for (const [key, call, protocol] of calls) {
    const f = fake({ ...READS, "doctor --capabilities-only": { lines: [DISCOVERY_DOCTOR] } });
    const client = new ObeyClient(FAKE, { env: f.env });
    const error = await obeyError(call(client));
    assert.equal(error.code, "unsupported_protocol", key);
    assert.deepEqual(error.protocol, { name: protocol, version: 1 });
    assert.deepEqual(
      f.invocations().map((c) => c.command),
      ["doctor --capabilities-only"],
      key,
    );
    await client.close();
  }
});

test("pool reads reject a wrong document, another pool or machine, and bad requests", async () => {
  const wrong = (doc: unknown): Plan => ({
    ...READS,
    "pools status": { lines: [line(doc)] },
    "machines list": { lines: [line(doc)] },
    "machines status": { lines: [line(doc)] },
    "usage rollup": { lines: [line(doc)] },
  });
  const f = fake(wrong({ schema: "obey.pools.status", version: 2 }));
  const client = new ObeyClient(FAKE, { env: f.env });
  assert.equal((await obeyError(client.pools())).code, "protocol_error");
  const other = fake(wrong({ schema: "obey.other", version: 1 }));
  const c1 = new ObeyClient(FAKE, { env: other.env });
  assert.equal((await obeyError(c1.machines())).code, "protocol_error");
  assert.equal((await obeyError(c1.usageRollup())).code, "protocol_error");
  await c1.close();
  await client.close();

  const malformed = fake({ ...READS, "pools status": { lines: ["{bad"] } });
  const c2 = new ObeyClient(FAKE, { env: malformed.env });
  assert.equal((await obeyError(c2.pools())).code, "protocol_error");
  await c2.close();

  const g = fake(READS);
  const c3 = new ObeyClient(FAKE, { env: g.env });
  assert.equal((await obeyError(c3.pools("other-pool"))).code, "scope_mismatch");
  assert.equal((await obeyError(c3.machineStatus("laptop"))).code, "scope_mismatch");
  const before = g.invocations().length;
  const bad = await obeyError(c3.usageRollup({ by: ["tenant" as never] }));
  assert.equal(bad.code, "invalid_options");
  assert.equal(g.invocations().length, before);
  await c3.close();
});

const MIN = { ...ALL_PROTOCOLS, session_min_context: ["obey.session.min_context", [1]] } as const;
const created = { lines: fixtureLines("create_success") };

test("minContext reaches session create only when set and advertised", async () => {
  const withIt = sessionClient(sessionPlan({ "session create": created }, { protocols: MIN }), {
    camp: CAMP,
  });
  await withIt.client.createSession({ minContext: 65536 });
  await withIt.client.createSession({});
  const creates = withIt.fake.invocations().filter((c) => c.command === "session create");
  const at = creates[0]?.args.indexOf("--min-context") ?? -1;
  assert.ok(at > 0);
  assert.equal(creates[0]?.args[at + 1], "65536");
  assert.ok(!creates[1]?.args.includes("--min-context"));
  await withIt.client.close();

  const without = sessionClient(sessionPlan({ "session create": created }), { camp: CAMP });
  const refused = await obeyError(without.client.createSession({ minContext: 65536 }));
  assert.equal(refused.code, "unsupported_protocol");
  assert.deepEqual(refused.protocol, { name: "obey.session.min_context", version: 1 });
  assert.ok(!without.fake.invocations().some((c) => c.command === "session create"));
  const negative = await obeyError(without.client.createSession({ minContext: -1 }));
  assert.equal(negative.code, "invalid_options");
  assert.ok(!without.fake.invocations().some((c) => c.command === "session create"));
  await without.client.close();
});

test("a one-shot run passes --min-context when advertised and refuses without it", async () => {
  const run = { lines: fixtureLines("v1_success") };
  const options = { provider: "team-pool", model: "team-pool", minContext: 32768 };
  const advertised = fake({
    doctor: {
      lines: [doctor({ ...RUN_V1, session_min_context: ["obey.session.min_context", [1]] })],
    },
    run,
  });
  const client = new ObeyClient(FAKE, { env: advertised.env });
  assert.equal((await client.runPrompt("hi", options)).text, "Done");
  const args = advertised.invocations().find((c) => c.command === "run")?.args ?? [];
  assert.deepEqual(args.slice(args.indexOf("--min-context")), ["--min-context", "32768"]);
  await client.close();

  const plain = fake({ doctor: { lines: [doctor(RUN_V1)] }, run });
  const older = new ObeyClient(FAKE, { env: plain.env });
  assert.equal((await obeyError(older.runPrompt("hi", options))).code, "unsupported_protocol");
  assert.ok(!plain.invocations().some((c) => c.command === "run"));
  assert.equal(
    (await obeyError(older.runPrompt("hi", { ...options, minContext: -5 }))).code,
    "invalid_options",
  );
  assert.equal((await older.runPrompt("hi", { ...options, minContext: 0 })).text, "Done");
  const unset =
    plain
      .invocations()
      .filter((c) => c.command === "run")
      .at(-1)?.args ?? [];
  assert.ok(!unset.includes("--min-context"));
  await older.close();
});
