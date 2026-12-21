import { ProtocolFailure } from "./failure.ts";
import { numberInt, obj, optBool, optNumberInt, str } from "./fields.ts";
import { isObject, type JsonObject, own, parseJson } from "./json.ts";
import type { TurnRef, TurnState, TurnStatus, Usage } from "./types.ts";
import { compact, deepFreeze, nonEmpty } from "./values.ts";

export const MAX_DURATION_MS = (2n ** 63n - 1n) / 1_000_000n;

/** Maps handwritten lowercase and protojson TURN_* statuses to TURN_*; keeps unknowns. */
export function canonicalTurnStatus(raw: string): TurnStatus {
  switch (raw) {
    case "queued":
    case "TURN_QUEUED":
      return "TURN_QUEUED";
    case "running":
    case "TURN_RUNNING":
      return "TURN_RUNNING";
    case "completed":
    case "TURN_COMPLETED":
      return "TURN_COMPLETED";
    case "failed":
    case "TURN_FAILED":
      return "TURN_FAILED";
    case "cancelled":
    case "canceled":
    case "TURN_CANCELLED":
      return "TURN_CANCELLED";
    case "recovery_required":
    case "TURN_RECOVERY_REQUIRED":
      return "TURN_RECOVERY_REQUIRED";
    case "historical_unknown":
    case "TURN_HISTORICAL_UNKNOWN":
      return "TURN_HISTORICAL_UNKNOWN";
    default:
      return raw;
  }
}

export interface TurnAttemptView {
  readonly id: string;
  readonly turnId: string;
  readonly number: bigint;
  readonly state: string;
  readonly poolMember: string;
  readonly node: string;
}

/** The handwritten `obey.turn.v1` document (Go protocol.TurnDocument). */
export interface TurnDocument {
  readonly schema: string;
  readonly id: string;
  readonly sessionId: string;
  readonly campId: string;
  readonly ordinal: bigint;
  readonly version: bigint;
  readonly status: string;
  readonly queuePosition: number | undefined;
  readonly requestedProvider: string;
  readonly requestedModel: string;
  readonly requestedMode: string;
  readonly latestAttempt: TurnAttemptView | undefined;
  readonly recoveryReason: string | undefined;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly durationMs: bigint;
  readonly usage: JsonObject | undefined;
  readonly raw: string;
}

export function decodeTurn(text: string): TurnDocument {
  const value = parseJson(text);
  let doc: TurnDocument;
  try {
    const root = value === null ? {} : value;
    if (!isObject(root)) {
      throw new Error("turn document is not an object");
    }
    const turn = obj(root, "turn");
    const attempt = obj(turn, "latest_attempt");
    const recovery = obj(turn, "recovery");
    const usage = turn === undefined ? undefined : own(turn, "usage");
    if (usage !== undefined && usage !== null && !isObject(usage)) {
      throw new Error("usage is not an object");
    }
    const position = optNumberInt(turn, "queue_position", "uint32");
    doc = {
      schema: str(root, "schema_version"),
      id: str(turn, "id"),
      sessionId: str(turn, "session_id"),
      campId: str(turn, "campaign_id"),
      ordinal: numberInt(turn, "ordinal", "int64"),
      version: numberInt(turn, "version", "int64"),
      status: str(turn, "status"),
      queuePosition: position === undefined ? undefined : Number(position),
      requestedProvider: str(turn, "requested_provider"),
      requestedModel: str(turn, "requested_model"),
      requestedMode: str(turn, "requested_mode"),
      latestAttempt:
        attempt === undefined
          ? undefined
          : {
              id: str(attempt, "id"),
              turnId: str(attempt, "turn_id"),
              number: numberInt(attempt, "attempt_number", "int64"),
              state: str(attempt, "state"),
              poolMember: str(attempt, "pool_member"),
              node: str(attempt, "node"),
            },
      recoveryReason: recovery === undefined ? undefined : str(recovery, "reason"),
      errorCode: str(turn, "error_code"),
      errorMessage: str(turn, "error_message"),
      durationMs: numberInt(turn, "duration_ms", "int64"),
      usage: usage === null ? undefined : usage,
      raw: text,
    };
  } catch (cause) {
    throw new ProtocolFailure("protocol_error", "invalid turn document", { cause });
  }
  if (
    doc.schema !== "obey.turn.v1" ||
    doc.id === "" ||
    doc.sessionId === "" ||
    doc.campId === "" ||
    doc.status === ""
  ) {
    throw new ProtocolFailure("protocol_error", "invalid turn document");
  }
  return deepFreeze(doc);
}

function numericUsage(usage: JsonObject | undefined, durationMs: bigint): Usage {
  if (durationMs < 0n || durationMs > MAX_DURATION_MS) {
    throw new ProtocolFailure("protocol_error", "invalid turn duration");
  }
  if (usage === undefined) {
    return { inputTokens: 0n, outputTokens: 0n, cachedTokens: 0n, latencyMs: Number(durationMs) };
  }
  try {
    const incomplete = optBool(usage, "usage_is_incomplete");
    return compact({
      inputTokens: numberInt(usage, "tokens_input", "int64"),
      outputTokens: numberInt(usage, "tokens_output", "int64"),
      cachedTokens: numberInt(usage, "cached_tokens", "int64"),
      latencyMs: Number(durationMs),
      complete: incomplete === undefined ? undefined : !incomplete,
      costUsdTicks: optNumberInt(usage, "cost_usd_ticks", "int64"),
      costIsPartial: optBool(usage, "cost_is_partial"),
    });
  } catch (cause) {
    throw new ProtocolFailure("protocol_error", "invalid turn usage", { cause });
  }
}

/** Decodes `obey turn show --json` for an exact turn reference (Go decodeTurnState). */
export function decodeTurnState(text: string, ref: TurnRef): TurnState {
  const doc = decodeTurn(text);
  if (doc.id !== ref.turnId || doc.sessionId !== ref.sessionId || doc.campId !== ref.campId) {
    throw new ProtocolFailure(
      "scope_mismatch",
      "returned turn scope differs from requested camp/session/turn",
      { rawRecord: text },
    );
  }
  const attempt = doc.latestAttempt;
  if (attempt !== undefined && attempt.turnId !== "" && attempt.turnId !== ref.turnId) {
    throw new ProtocolFailure("scope_mismatch", "latest attempt belongs to another turn");
  }
  const status = canonicalTurnStatus(doc.status);
  return deepFreeze(
    compact({
      ref,
      status,
      version: doc.version,
      queuePosition: doc.queuePosition,
      requestedProvider: nonEmpty(doc.requestedProvider),
      requestedModel: nonEmpty(doc.requestedModel),
      requestedMode: nonEmpty(doc.requestedMode),
      latestAttemptId: attempt === undefined ? undefined : nonEmpty(attempt.id),
      recoveryRequired: status === "TURN_RECOVERY_REQUIRED",
      recoveryReason: doc.recoveryReason === undefined ? undefined : nonEmpty(doc.recoveryReason),
      usage: numericUsage(doc.usage, doc.durationMs),
      errorCode: nonEmpty(doc.errorCode),
      errorMessage: nonEmpty(doc.errorMessage),
      raw: text,
    }),
  );
}

export type WaitDisposition =
  | { readonly action: "observe" }
  | { readonly action: "read_retained"; readonly attemptId: string }
  | { readonly action: "fail"; readonly code: string; readonly message: string };

/**
 * What Turn.wait does with an authoritative turn read (Go resolveWait and completedAttempt):
 * keep observing, read the retained result of a completed attempt, or fail with a code.
 */
export function waitDisposition(text: string, ref: TurnRef): WaitDisposition {
  const state = decodeTurnState(text, ref);
  switch (state.status) {
    case "TURN_QUEUED":
    case "TURN_RUNNING":
      return { action: "observe" };
    case "TURN_COMPLETED": {
      const attempt = decodeTurn(text).latestAttempt;
      if (attempt === undefined || attempt.id === "") {
        return {
          action: "fail",
          code: "result_unavailable",
          message: "completed target lacks latest attempt identity",
        };
      }
      if (
        attempt.turnId !== ref.turnId ||
        (attempt.state !== "completed" && attempt.state !== "TURN_ATTEMPT_COMPLETED") ||
        attempt.number < 1n
      ) {
        return {
          action: "fail",
          code: "protocol_error",
          message: "completed target latest attempt is inconsistent",
        };
      }
      return { action: "read_retained", attemptId: attempt.id };
    }
    case "TURN_FAILED":
      return { action: "fail", code: "daemon_error", message: "accepted target turn failed" };
    case "TURN_CANCELLED":
      return { action: "fail", code: "canceled", message: "accepted target turn was canceled" };
    case "TURN_RECOVERY_REQUIRED":
      return {
        action: "fail",
        code: "recovery_required",
        message: "accepted target turn requires explicit recovery",
      };
    case "TURN_HISTORICAL_UNKNOWN":
      return {
        action: "fail",
        code: "result_unavailable",
        message: "historical turn result is unknown",
      };
    default:
      return { action: "fail", code: "protocol_error", message: "unknown target turn status" };
  }
}
