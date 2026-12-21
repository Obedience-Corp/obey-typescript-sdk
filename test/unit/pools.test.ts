import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSession, prepareRun, runArgs, validateSessionOptions } from "../../src/core/argv.ts";
import { decodeCapabilities, planRun, supports } from "../../src/core/doctor.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { decodeMachineList, decodeMachineStatus } from "../../src/core/machines.ts";
import { decodePoolStatus } from "../../src/core/pools.ts";
import { decodeUsageRollup, usageRollupArgs } from "../../src/core/usage.ts";
import {
  machineStatusDoc,
  machinesDoc,
  POOLS_DOCTOR,
  poolsDoc,
  usageDoc,
} from "../support/discovery.ts";

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure, String(error));
    return error.code;
  }
  return undefined;
}

const text = (doc: unknown) => `${JSON.stringify(doc)}\n`;

test("the capability decoder keeps unknown keys and ignores them", () => {
  const caps = decodeCapabilities(POOLS_DOCTOR);
  assert.ok(supports(caps, "pools_status", "obey.pools.status", 1));
  assert.ok(supports(caps, "future_contract", "obey.future.contract", 7));
  assert.equal(supports(caps, "pools_status", "obey.pools.status", 2), false);
});

test("pool status decodes members and ignores unknown fields", () => {
  const report = decodePoolStatus(text(poolsDoc()), "");
  const pool = report.pools[0];
  assert.equal(pool?.name, "team-pool");
  assert.equal(pool?.floorTokensPerSec, 12.5);
  assert.equal(pool?.totalSlots, 4);
  const member = pool?.members[0];
  assert.equal(member?.availableSlots, 1);
  assert.equal(member?.liveTokensPerSec, 40.2);
  assert.equal(member?.liveTtftMs, 350);
  assert.equal(member?.slotsSource, "runtime");
  assert.equal(member?.family, "");
  assert.equal("suggestions" in (member ?? {}), false);
  assert.equal(report.raw, text(poolsDoc()));
  assert.ok(Object.isFrozen(report.pools[0]?.members));
});

test("pool status treats absent fields as zero values and checks the scope", () => {
  const sparse = decodePoolStatus(
    text({
      schema: "obey.pools.status",
      version: 1,
      pools: [{ pool: "team-pool", members: [{ id: "a" }] }],
    }),
    "team-pool",
  );
  assert.equal(sparse.pools[0]?.members[0]?.context, 0);
  assert.equal(sparse.pools[0]?.members[0]?.enabled, false);
  assert.deepEqual(sparse.pools[0]?.warnings, []);
  assert.equal(
    code(() => decodePoolStatus(text(poolsDoc()), "other-pool")),
    "scope_mismatch",
  );
});

test("pool, machine and usage documents reject another schema or version", () => {
  for (const wrong of [{ schema: "obey.other" }, { version: 2 }, { schema: "" }]) {
    assert.equal(
      code(() => decodePoolStatus(text(poolsDoc(wrong)), "")),
      "protocol_error",
    );
    assert.equal(
      code(() => decodeMachineList(text(machinesDoc(wrong)))),
      "protocol_error",
    );
    assert.equal(
      code(() => decodeMachineStatus(text(machineStatusDoc(wrong)), "")),
      "protocol_error",
    );
    assert.equal(
      code(() => decodeUsageRollup(text(usageDoc(wrong)))),
      "protocol_error",
    );
  }
  assert.equal(
    code(() => decodePoolStatus("[1]", "")),
    "protocol_error",
  );
  assert.equal(
    code(() => decodePoolStatus(text(poolsDoc({ pools: [{ pool: "p", total_slots: "4" }] })), "")),
    "protocol_error",
  );
});

test("machines expose identity and times but not the fingerprint or credential", () => {
  const list = decodeMachineList(text(machinesDoc()));
  assert.deepEqual(list.machines[0], {
    machineId: "studio",
    daemonId: "d-1",
    displayName: "Studio",
    transport: "direct",
    address: "192.0.2.10:47443",
    pairedAt: "2026-12-01T00:00:00Z",
    expiresAt: "2027-01-01T00:00:00Z",
  });
  assert.ok(list.raw.includes("fingerprint_sha256"));
  assert.ok(!JSON.stringify(list.machines).includes("ab12"));
  assert.ok(!JSON.stringify(list.machines).includes('c-1"'));
  const sparse = decodeMachineList(text(machinesDoc({ machines: [{ machine_id: "a" }] })));
  assert.equal("pairedAt" in (sparse.machines[0] ?? {}), false);
});

test("machine status keeps the report as raw JSON and checks the scope", () => {
  const raw = text(machineStatusDoc()).replace("1234567890", "12345678901234567890");
  const report = decodeMachineStatus(raw, "studio");
  assert.equal(report.note, "optional text");
  const state = report.machines[0];
  assert.equal(state?.reachable, true);
  assert.equal(state?.observedAt, "2026-12-21T10:00:00Z");
  assert.equal(state?.stale, false);
  assert.deepEqual(JSON.parse(state?.report ?? "null").nodes, [{ id: "laptop", load: 1.5 }]);
  assert.ok(state?.report?.includes("12345678901234567890"));
  assert.equal(
    code(() => decodeMachineStatus(raw, "other")),
    "scope_mismatch",
  );
  const down = decodeMachineStatus(
    text(
      machineStatusDoc({
        machines: [{ machine_id: "studio", reachable: false, error: "down", report: null }],
      }),
    ),
    "",
  );
  assert.equal(down.machines[0]?.error, "down");
  assert.equal("report" in (down.machines[0] ?? {}), false);
  assert.equal("observedAt" in (down.machines[0] ?? {}), false);
});

test("usage rollup keeps int64 counters exact", () => {
  const rollup = decodeUsageRollup(
    text(usageDoc({ rows: [{ model: "m", attempts: 1, tokens_input: 5 }] })).replace(
      '"attempts":1',
      '"attempts":9007199254740993',
    ),
  );
  assert.equal(rollup.rows[0]?.attempts, 9007199254740993n);
  assert.equal(rollup.rows[0]?.tokensOutput, 0n);
  const full = decodeUsageRollup(text(usageDoc()));
  assert.equal(full.rows[0]?.tokensInput, 1200n);
  assert.equal(full.unavailable[0]?.reason, "not reachable");
  assert.equal(full.since, "2026-12-20T10:00:00Z");
});

test("usage rollup argv is exact and bad groupings fail before running", () => {
  assert.deepEqual(usageRollupArgs(undefined), ["usage", "rollup"]);
  assert.deepEqual(usageRollupArgs({}), ["usage", "rollup"]);
  assert.deepEqual(
    usageRollupArgs({
      since: "2026-12-20T10:00:00Z",
      until: "2026-12-21T10:00:00Z",
      by: ["machine", "model"],
      camp: "camp",
      fleet: true,
    }),
    [
      "usage",
      "rollup",
      "--since",
      "2026-12-20T10:00:00Z",
      "--until",
      "2026-12-21T10:00:00Z",
      "--by",
      "machine,model",
      "--campaign",
      "camp",
      "--fleet",
    ],
  );
  for (const bad of [
    { by: ["tenant"] },
    { by: ["model", ""] },
    { by: "model" },
    { since: 5 },
    { fleet: "yes" },
  ]) {
    assert.equal(
      code(() => usageRollupArgs(bad as never)),
      "invalid_options",
    );
  }
});

test("minContext reaches argv only when set and merges like other options", () => {
  const base = { provider: "team-pool", model: "team-pool" };
  assert.equal(runArgs(prepareRun(undefined, undefined, base), 1).includes("--min-context"), false);
  assert.equal(
    runArgs(prepareRun(undefined, undefined, { ...base, minContext: 0 }), 1).includes(
      "--min-context",
    ),
    false,
  );
  const args = runArgs(prepareRun(undefined, undefined, { ...base, minContext: 65536 }), 1);
  assert.deepEqual(args.slice(args.indexOf("--min-context")), ["--min-context", "65536"]);
  assert.equal(mergeSession({ minContext: 1000 }, { minContext: 0 }).minContext, 1000);
  assert.equal(mergeSession({ minContext: 1000 }, { minContext: 2000 }).minContext, 2000);
  assert.equal("minContext" in mergeSession({ minContext: 0 }, undefined), false);
  for (const bad of [-1, 1.5, Number.NaN, "8"]) {
    assert.equal(
      code(() => validateSessionOptions({ minContext: bad as never })),
      "invalid_options",
    );
  }
});

test("planRun refuses minContext without session_min_context", () => {
  const without = decodeCapabilities_(false);
  const withIt = decodeCapabilities_(true);
  assert.equal(
    code(() => planRun(without, { minContext: 4096 })),
    "unsupported_protocol",
  );
  assert.equal(planRun(without, { minContext: 0 }).version, 1);
  assert.equal(planRun(withIt, { minContext: 4096 }).version, 1);
});

function decodeCapabilities_(minContext: boolean) {
  return {
    healthStatus: "unknown",
    protocols: {
      session_run: { protocol: "obey.session.run", versions: [1] },
      ...(minContext
        ? { session_min_context: { protocol: "obey.session.min_context", versions: [1] } }
        : {}),
    },
  } as never;
}
