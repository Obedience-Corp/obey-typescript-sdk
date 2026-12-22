import { ProtocolFailure } from "./failure.ts";
import { bool, numberInt, optBool, optNumberInt, optQuotedUint64, optStr, str } from "./fields.ts";
import { isObject, type JsonObject, own, parseJson, rawAt } from "./json.ts";

/** One decoded machine record (Go protocol.Envelope). Raw values are exact source text. */
export interface Envelope {
  readonly raw: string;
  readonly protocol: string;
  readonly version: number;
  readonly type: string;
  readonly payloadType: string;
  /** Exact source text of `payload`, or undefined when the field is absent. */
  readonly payload: string | undefined;
  readonly payloadValue: JsonObject | undefined;
  readonly sessionId: string;
  readonly campId: string;
  readonly turnId: string;
  readonly idempotencyKey: string;
  readonly clientRef: string;
  readonly requestedSessionId: string;
  readonly observedSessionId: string;
  readonly targetTurnId: string;
  readonly callId: string;
  readonly decisionIndeterminate: boolean;
  readonly acceptanceIndeterminate: boolean;
  readonly outputSource: string;
  readonly outputFidelity: string;
  readonly highWaterSequence: bigint | undefined;
  readonly content: string | undefined;
  readonly final: boolean | undefined;
  readonly inputTokens: bigint | undefined;
  readonly outputTokens: bigint | undefined;
  readonly cachedTokens: bigint | undefined;
  readonly latencyMs: bigint | undefined;
  readonly poolMember: string;
  readonly node: string;
  readonly code: string;
  readonly message: string;
  readonly severity: string;
  readonly daemonCode: number | undefined;
  readonly grpcCode: string;
  /** Exact source text of `details`, or undefined when absent. */
  readonly details: string | undefined;
  readonly status: string;
  readonly outcome: string;
  readonly cleanup: string;
}

const RUN = "obey.session.run";

function project(text: string, value: JsonObject): Envelope {
  const daemonCode = optNumberInt(value, "daemon_code", "int32");
  const payloadValue = own(value, "payload");
  return {
    raw: text,
    protocol: str(value, "protocol"),
    version: Number(numberInt(value, "version", "int64")),
    type: str(value, "type"),
    payloadType: str(value, "payload_type"),
    payload: rawAt(text, ["payload"]),
    payloadValue: isObject(payloadValue) ? payloadValue : undefined,
    sessionId: str(value, "session_id"),
    campId: str(value, "campaign_id"),
    turnId: str(value, "turn_id"),
    idempotencyKey: str(value, "idempotency_key"),
    clientRef: str(value, "client_ref"),
    requestedSessionId: str(value, "requested_session_id"),
    observedSessionId: str(value, "observed_session_id"),
    targetTurnId: str(value, "target_turn_id"),
    callId: str(value, "call_id"),
    decisionIndeterminate: bool(value, "decision_indeterminate"),
    acceptanceIndeterminate: bool(value, "acceptance_indeterminate"),
    outputSource: str(value, "output_source"),
    outputFidelity: str(value, "output_fidelity"),
    highWaterSequence: optQuotedUint64(value, "high_water_sequence"),
    content: optStr(value, "content"),
    final: optBool(value, "final"),
    inputTokens: optNumberInt(value, "input_tokens", "int64"),
    outputTokens: optNumberInt(value, "output_tokens", "int64"),
    cachedTokens: optNumberInt(value, "cached_tokens", "int64"),
    latencyMs: optNumberInt(value, "latency_ms", "int64"),
    poolMember: str(value, "pool_member"),
    node: str(value, "node"),
    code: str(value, "code"),
    message: str(value, "message"),
    severity: str(value, "severity"),
    daemonCode: daemonCode === undefined ? undefined : Number(daemonCode),
    grpcCode: str(value, "grpc_code"),
    details: rawAt(text, ["details"]),
    status: str(value, "status"),
    outcome: str(value, "outcome"),
    cleanup: str(value, "cleanup"),
  };
}

/** Parses one record without protocol checks. Throws ProtocolFailure("protocol_error"). */
export function parseEnvelope(text: string): Envelope {
  const value = parseJson(text);
  if (value === null) {
    return project(text, {});
  }
  if (!isObject(value)) {
    throw new ProtocolFailure("protocol_error", "record is not a JSON object");
  }
  try {
    return project(text, value);
  } catch (cause) {
    if (cause instanceof ProtocolFailure) {
      throw cause;
    }
    throw new ProtocolFailure("protocol_error", "invalid record", { cause });
  }
}

/**
 * Decodes and validates one record for an expected protocol and version (Go protocol.Decode).
 * Throws ProtocolFailure.
 */
export function decodeEnvelope(text: string, protocol: string, version: number): Envelope {
  const r = parseEnvelope(text);
  const check = (code: string, message: string): never => {
    throw new ProtocolFailure(code, message);
  };
  if (r.protocol !== protocol || r.version !== version) {
    check("unsupported_protocol", "unexpected protocol or version");
  }
  if (r.type === "") {
    check("protocol_error", "missing record type");
  }
  if (version !== 1 && !(protocol === RUN && version === 2)) {
    check("unsupported_protocol", "unsupported version");
  }
  if (r.type === "terminal" && !["completed", "failed", "canceled"].includes(r.status)) {
    check("unsupported_protocol", "unknown terminal status");
  }
  if (!(protocol === RUN && version === 1)) {
    switch (r.type) {
      case "event":
      case "session_created":
        if (r.payloadType === "" || r.payload === undefined || !r.payload.startsWith("{")) {
          check("protocol_error", "missing typed payload object");
        }
        break;
      case "error":
        if (
          r.code === "" ||
          r.message === "" ||
          (r.severity !== "error" && r.severity !== "warning")
        ) {
          check("protocol_error", "invalid error record");
        }
        break;
      case "terminal":
        if (
          r.outcome === "" ||
          !["stopped", "stop_failed", "unknown", "not_owned"].includes(r.cleanup)
        ) {
          check("protocol_error", "invalid terminal outcome/cleanup");
        }
        break;
    }
  }
  return r;
}
