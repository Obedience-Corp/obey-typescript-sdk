// Prints one fake-obey plan that answers every command the README samples and examples/ use.

import { fixtureLines } from "../../process/harness.ts";
import {
  ALL_PROTOCOLS,
  CAMP,
  fixture,
  SESSION,
  sessionPlan,
  TURN,
  turnDoc,
} from "../../process/session-fake.ts";
import {
  machinesDoc,
  modelsDoc,
  POOLS_DOCTOR,
  poolsDoc,
  providersDoc,
  usageDoc,
} from "../../support/discovery.ts";

const CALL = "call-1";
const scope = { campaign_id: CAMP, session_id: SESSION };
const control = (protocol: string, payloadType: string, payload: unknown, extra = {}) => ({
  lines: [
    JSON.stringify({
      protocol,
      version: 1,
      type: "event",
      ...scope,
      ...extra,
      payload_type: payloadType,
      payload,
    }),
    JSON.stringify({
      protocol,
      version: 1,
      type: "terminal",
      ...scope,
      ...extra,
      status: "completed",
      outcome: "rpc_completed",
      cleanup: "not_owned",
    }),
  ],
});
const entry = (sequence: string, fields: Record<string, unknown>) => ({
  id: `entry${sequence}`,
  ...scope,
  sequence_number: sequence,
  actor: "assistant",
  kind: "completion",
  activity_type: "AGENT_COMPLETION",
  content: "Done",
  turn_id: TURN,
  attempt_id: "a1",
  ...fields,
});
const page = (entries: unknown[]) => ({
  lines: [JSON.stringify({ entries, page: { next_cursor: "", has_more: false } })],
});
const approval = {
  ...scope,
  request: { call_id: CALL, tool_name: "list_files", arguments: '{"path":"."}' },
  requested_at: "2026-12-10T12:00:00Z",
};

const plan = sessionPlan(
  {
    run: { lines: fixtureLines("v1_success") },
    "session create": { lines: fixtureLines("create_success") },
    "session info": { lines: [JSON.stringify({ session: { id: SESSION, campaign_id: CAMP } })] },
    // The corpus record carries the key it was sent with; the examples generate their own.
    "session send": {
      lines: fixtureLines("send_deduped").map((line) => {
        const { idempotency_key: _key, client_ref: _ref, ...rest } = JSON.parse(line);
        return JSON.stringify(rest);
      }),
    },
    "turn show": {
      lines: [
        turnDoc({
          status: "completed",
          latest_attempt: { id: "a1", turn_id: TURN, attempt_number: 1, state: "completed" },
        }),
      ],
    },
    "session transcript --newest-first": page([entry("10", {})]),
    "session transcript": page([
      entry("9", { kind: "user", activity_type: "USER_MESSAGE", content: "prompt" }),
      entry("10", {}),
    ]),
    "session approvals": [
      { lines: [JSON.stringify({ approvals: [approval] })] },
      { lines: [JSON.stringify({ approvals: [] })] },
    ],
    "session approve": control(
      "obey.session.approve",
      "local.v1.RespondApprovalResponse",
      {},
      { call_id: CALL },
    ),
    "session stop": control("obey.session.stop", "local.v1.StopSessionResponse", {
      session: { id: SESSION, campaign_id: CAMP, status: "SESSION_STATUS_STOPPED" },
    }),
    "session timers": {
      lines: [
        JSON.stringify({
          timers: [
            {
              timer_id: "1",
              label: "stretch",
              due_at: "2026-12-10T12:10:00Z",
              length_ms: "600000",
            },
          ],
        }),
      ],
    },
    "session cancel-timer": {
      lines: [
        JSON.stringify({
          timer: { timer_id: "1", label: "stretch", due_at: "2026-12-10T12:10:00Z" },
        }),
      ],
    },
    observe: { lines: fixture("observe_finite", { campaign_id: CAMP }) },
    "doctor --capabilities-only": { lines: [POOLS_DOCTOR] },
    "pools status": { lines: [JSON.stringify(poolsDoc())] },
    "machines list": { lines: [JSON.stringify(machinesDoc())] },
    "usage rollup": { lines: [JSON.stringify(usageDoc())] },
    providers: { lines: [JSON.stringify(providersDoc())] },
    "providers models": { lines: [JSON.stringify(modelsDoc())] },
  },
  {
    protocols: {
      ...ALL_PROTOCOLS,
      session_run: ["obey.session.run", [1]],
      session_timers: ["obey.session.timers", [1, 2]],
      session_min_context: ["obey.session.min_context", [1]],
    },
  },
);
process.stdout.write(`${JSON.stringify(plan)}\n`);
