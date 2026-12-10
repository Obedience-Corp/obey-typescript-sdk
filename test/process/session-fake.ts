import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isObeyError, ObeyClient, type ObeyError } from "../../src/index.ts";
import { doctor, FAKE, type Fake, fake, fixtureLines, type Plan, type Step } from "./harness.ts";

export const CAMP = "c1";
export const SESSION = "s1";
export const TURN = "t1";
export const SESSION_REF = Object.freeze({ campId: CAMP, sessionId: SESSION });
export const TURN_REF = Object.freeze({ campId: CAMP, sessionId: SESSION, turnId: TURN });

export const ALL_PROTOCOLS = {
  daemon_status: ["obey.daemon.status", [1]],
  machine_read_errors: ["obey.machine.error", [1]],
  session_create: ["obey.session.create", [1]],
  session_send: ["obey.session.send", [1]],
  session_attach: ["obey.session.attach", [1]],
  session_approve: ["obey.session.approve", [1]],
  session_stop: ["obey.session.stop", [1]],
  turn_cancel: ["obey.turn.cancel", [1]],
  observe: ["obey.observe", [1]],
} as const;

export const ALL_FEATURES = {
  chat_surfaces: true,
  durable_turns: true,
  send_acceptance: true,
  per_turn_model: true,
  cancel_turn: true,
};

export function statusStep(features: Record<string, boolean> = ALL_FEATURES): Step {
  const ping = {
    protocol: "obey.daemon.status",
    version: 1,
    type: "event",
    payload_type: "local.v1.PingResponse",
    payload: { version: "fake", hostname: "fixture", capabilities: features },
  };
  const terminal = {
    protocol: "obey.daemon.status",
    version: 1,
    type: "terminal",
    status: "completed",
    outcome: "rpc_completed",
    cleanup: "not_owned",
  };
  return { lines: [JSON.stringify(ping), JSON.stringify(terminal)] };
}

/** The doctor and status steps every session operation's preflight needs, plus `steps`. */
export function sessionPlan(
  steps: Plan,
  options: {
    protocols?: Record<string, readonly [string, readonly number[]]>;
    features?: Record<string, boolean>;
  } = {},
): Plan {
  return {
    doctor: { lines: [doctor(options.protocols ?? ALL_PROTOCOLS)] },
    status: statusStep(options.features),
    ...steps,
  };
}

export function sessionClient(
  plan: Plan,
  options: ConstructorParameters<typeof ObeyClient>[1] = {},
): { client: ObeyClient; fake: Fake } {
  const f = fake(plan);
  return {
    client: new ObeyClient(FAKE, {
      sessionDefaults: { provider: "provider", model: "model" },
      ...options,
      env: f.env,
    }),
    fake: f,
  };
}

export async function obeyError(promise: Promise<unknown>): Promise<ObeyError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isObeyError(error), `not an ObeyError: ${String(error)}`);
    return error;
  }
  assert.fail("expected a rejection");
}

/**
 * A corpus record with top-level envelope fields added where the record has none. The text
 * is extended, never re-serialized, so integer lexemes stay exact; payloads are untouched.
 */
export function scoped(line: string, fields: Record<string, unknown>): string {
  const present = new Set(Object.keys(JSON.parse(line) as object));
  const extra = Object.entries(fields).filter(([key]) => !present.has(key));
  if (extra.length === 0) {
    return line;
  }
  return `${line.slice(0, -1)},${JSON.stringify(Object.fromEntries(extra)).slice(1)}`;
}

export function fixture(name: string, fields?: Record<string, unknown>): string[] {
  const lines = fixtureLines(name);
  return fields === undefined ? lines : lines.map((line) => scoped(line, fields));
}

export function commands(f: Fake): string[] {
  return f.invocations().map((call) => call.command);
}

export async function until(predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) {
      assert.fail("condition not reached");
    }
    await sleep(10);
  }
}

export const readyFile = (f: Fake) => () => existsSync(`${f.log}.ready`);

export function turnDoc(fields: Record<string, unknown>): string {
  return JSON.stringify({
    schema_version: "obey.turn.v1",
    turn: { id: TURN, session_id: SESSION, campaign_id: CAMP, status: "running", ...fields },
  });
}
