import type { Envelope } from "./envelope.ts";
import { ProtocolFailure } from "./failure.ts";
import { enumText, optBool, optFlexibleInt, optNumberInt, str } from "./fields.ts";
import { isObject, type JsonObject, type JsonValue, own, parseJson } from "./json.ts";
import { pendingApprovalProjection } from "./payload.ts";
import { goTrimSpace } from "./text.ts";
import { at, type Located, rawOf } from "./transcript.ts";
import { canonicalTurnStatus, MAX_DURATION_MS } from "./turn.ts";
import type { Approval, SessionRef, TurnRef, TurnState, TurnStatus } from "./types.ts";
import { compact, deepFreeze, nonEmpty } from "./values.ts";

const SEND = "obey.session.send";
const SEND_RESPONSE = "local.v1.SendMessageResponse";

function payloadError(message: string, cause?: unknown): ProtocolFailure {
  return new ProtocolFailure("protocol_error", message, { cause });
}

/** Go payloadObject: the value must be a JSON object, then decode with Go's type rules. */
function object<T>(value: JsonValue | undefined, read: (value: JsonObject) => T): T {
  if (!isObject(value)) {
    throw payloadError("known payload object is missing");
  }
  try {
    return read(value);
  } catch (cause) {
    throw payloadError("invalid known payload object", cause);
  }
}

/**
 * Go protocol.ReceiptIdentity: the turn a send receipt names, or "" when the record is not
 * an exact receipt for this camp, session, key and client reference.
 */
export function receiptIdentity(
  r: Envelope,
  camp: string,
  session: string,
  key: string,
  clientRef: string,
): string {
  if (
    r.protocol !== SEND ||
    r.version !== 1 ||
    r.type !== "event" ||
    r.payloadType !== SEND_RESPONSE ||
    r.campId !== camp ||
    r.sessionId !== session
  ) {
    return "";
  }
  if (
    (r.idempotencyKey !== "" && r.idempotencyKey !== key) ||
    (r.clientRef !== "" && r.clientRef !== clientRef)
  ) {
    return "";
  }
  const wrapper = r.payloadValue;
  if (!isObject(wrapper)) {
    return "";
  }
  const accepted = own(wrapper, "accepted");
  if (!isObject(accepted)) {
    return "";
  }
  const turnId = own(accepted, "turn_id");
  if (typeof turnId !== "string" && turnId !== undefined && turnId !== null) {
    return "";
  }
  const id = typeof turnId === "string" ? turnId : "";
  if (goTrimSpace(id) === "" || id.includes("\u0000")) {
    return "";
  }
  for (const variant of ["event", "queued", "undelivered_note"]) {
    if (own(wrapper, variant) !== undefined) {
      return "";
    }
  }
  if (r.turnId !== "" && r.turnId !== id) {
    return "";
  }
  return id;
}

/** The payload of the first `kind` event, located for exact raw slices (Go controlResponse). */
export function controlResponse(records: readonly Envelope[], kind: string): Located | undefined {
  for (const r of records) {
    if (r.type === "event" && r.payloadType === kind) {
      return { value: r.payloadValue, text: r.raw, path: ["payload"] };
    }
  }
  return undefined;
}

/** `obey session info --json`: the session's exact identity (Go OpenSession). */
export function sessionInfoIdentity(text: string): SessionRef {
  return object(parseJson(text), (root) => {
    const session = own(root, "session");
    const s = session === undefined || session === null ? {} : session;
    if (!isObject(s)) {
      throw payloadError("session is not an object");
    }
    return { campId: str(s, "campaign_id"), sessionId: str(s, "id") };
  });
}

/** A StopSessionResponse's session identity (Go Session.Stop). */
export function stopIdentity(payload: Located | undefined): SessionRef {
  return object(payload?.value, (root) => {
    const session = own(root, "session");
    const s = session === undefined || session === null ? {} : session;
    if (!isObject(s)) {
      throw payloadError("session is not an object");
    }
    return { campId: str(s, "campaign_id"), sessionId: str(s, "id") };
  });
}

/** Asserts the RespondApprovalResponse payload is an object (Go RespondApproval). */
export function approvalResponse(payload: Located | undefined): void {
  object(payload?.value, () => undefined);
}

/**
 * `obey session approvals --json` for one session (Go PendingApprovals): every approval must
 * belong to the session; duplicates by call ID keep the first.
 */
export function pendingApprovals(text: string, ref: SessionRef): Approval[] {
  const root: Located = { value: parseJson(text), text, path: [] };
  const list = object(root.value, (value) => {
    const approvals = own(value, "approvals");
    if (approvals !== undefined && approvals !== null && !Array.isArray(approvals)) {
      throw payloadError("approvals is not an array");
    }
    return approvals ?? [];
  });
  const out: Approval[] = [];
  const seen = new Set<string>();
  const approvals = at(root, "approvals");
  for (let i = 0; i < list.length; i++) {
    const node = at(approvals, i);
    const scope = object(node.value, (v) => ({
      session: str(v, "session_id"),
      camp: str(v, "campaign_id"),
    }));
    if (scope.session !== ref.sessionId || scope.camp !== ref.campId) {
      throw new ProtocolFailure(
        "scope_mismatch",
        "pending approval belongs to another camp/session",
        {
          rawRecord: rawOf(node),
        },
      );
    }
    const approval = pendingApprovalProjection(node, ref);
    if (!seen.has(approval.callId)) {
      out.push(approval);
      seen.add(approval.callId);
    }
  }
  return out;
}

const KNOWN_STATUSES = new Set([
  "TURN_QUEUED",
  "TURN_RUNNING",
  "TURN_COMPLETED",
  "TURN_FAILED",
  "TURN_CANCELLED",
  "TURN_RECOVERY_REQUIRED",
  "TURN_HISTORICAL_UNKNOWN",
]);

/** A CancelTurnResponse (Go Turn.Cancel): the acknowledged status and the optional snapshot. */
export function cancelAcknowledgement(payload: Located | undefined): {
  readonly status: TurnStatus;
  readonly turn: Located | undefined;
} {
  const parts = object(payload?.value, (v) => ({ status: own(v, "status"), turn: own(v, "turn") }));
  const status = canonicalTurnStatus(enumText(parts.status));
  if (!KNOWN_STATUSES.has(status)) {
    throw payloadError("unknown cancellation acknowledgement status");
  }
  const turn =
    payload === undefined || parts.turn === undefined || parts.turn === null
      ? undefined
      : at(payload, "turn");
  return { status, turn };
}

/**
 * Go decodeControlTurn: the protojson turn snapshot in a cancel acknowledgement, with quoted
 * int64 fields kept exact.
 */
export function decodeControlTurn(node: Located, ref: TurnRef): TurnState {
  const doc = object(node.value, (v) => {
    const attempt = own(v, "latest_attempt");
    const recovery = own(v, "recovery");
    const usage = own(v, "usage");
    const u = usage === undefined || usage === null ? {} : usage;
    if (!isObject(u)) {
      throw payloadError("usage is not an object");
    }
    const position = optNumberInt(v, "queue_position", "uint32");
    const incomplete = optBool(u, "usage_is_incomplete");
    return {
      id: str(v, "id"),
      session: str(v, "session_id"),
      camp: str(v, "campaign_id"),
      status: own(v, "status"),
      version: optFlexibleInt(v, "version", "int64", false) ?? 0n,
      duration: optFlexibleInt(v, "duration_ms", "int64", false) ?? 0n,
      position: position === undefined ? undefined : Number(position),
      provider: str(v, "requested_provider"),
      model: str(v, "requested_model"),
      mode: str(v, "requested_mode"),
      errorCode: str(v, "error_code"),
      errorMessage: str(v, "error_message"),
      attempt:
        attempt === undefined || attempt === null
          ? undefined
          : object(attempt, (a) => ({ id: str(a, "id"), turn: str(a, "turn_id") })),
      recovery:
        recovery === undefined || recovery === null
          ? undefined
          : object(recovery, (r) => str(r, "reason")),
      usage: compact({
        inputTokens: optFlexibleInt(u, "tokens_input", "int64", false) ?? 0n,
        outputTokens: optFlexibleInt(u, "tokens_output", "int64", false) ?? 0n,
        cachedTokens: optFlexibleInt(u, "cached_tokens", "int64", false) ?? 0n,
        costUsdTicks: optFlexibleInt(u, "cost_usd_ticks", "int64", true),
        costIsPartial: optBool(u, "cost_is_partial"),
        complete: incomplete === undefined ? undefined : !incomplete,
      }),
    };
  });
  if (
    doc.id !== ref.turnId ||
    doc.session !== ref.sessionId ||
    doc.camp !== ref.campId ||
    (doc.attempt !== undefined && doc.attempt.turn !== "" && doc.attempt.turn !== ref.turnId)
  ) {
    throw new ProtocolFailure("scope_mismatch", "cancellation snapshot belongs to another turn", {
      rawRecord: rawOf(node),
    });
  }
  if (doc.status === undefined || doc.duration < 0n || doc.duration > MAX_DURATION_MS) {
    throw payloadError("invalid turn snapshot status/duration");
  }
  const status = canonicalTurnStatus(enumText(doc.status));
  return deepFreeze(
    compact({
      ref,
      status,
      version: doc.version,
      queuePosition: doc.position,
      requestedProvider: nonEmpty(doc.provider),
      requestedModel: nonEmpty(doc.model),
      requestedMode: nonEmpty(doc.mode),
      latestAttemptId: doc.attempt === undefined ? undefined : nonEmpty(doc.attempt.id),
      recoveryRequired: status === "TURN_RECOVERY_REQUIRED",
      recoveryReason: doc.recovery === undefined ? undefined : nonEmpty(doc.recovery),
      usage: { ...doc.usage, latencyMs: Number(doc.duration) },
      errorCode: nonEmpty(doc.errorCode),
      errorMessage: nonEmpty(doc.errorMessage),
      raw: rawOf(node),
    }),
  );
}

/** Go completedAttempt: the latest attempt of a completed turn read, or a wait failure. */
export function completedAttempt(
  latestAttempt:
    | {
        readonly id: string;
        readonly turnId: string;
        readonly number: bigint;
        readonly state: string;
      }
    | undefined,
  turnId: string,
): { readonly attemptId: string } | { readonly code: string; readonly message: string } {
  if (latestAttempt === undefined || latestAttempt.id === "") {
    return {
      code: "result_unavailable",
      message: "completed target lacks latest attempt identity",
    };
  }
  if (
    latestAttempt.turnId !== turnId ||
    (latestAttempt.state !== "completed" && latestAttempt.state !== "TURN_ATTEMPT_COMPLETED") ||
    latestAttempt.number < 1n
  ) {
    return { code: "protocol_error", message: "completed target latest attempt is inconsistent" };
  }
  return { attemptId: latestAttempt.id };
}
