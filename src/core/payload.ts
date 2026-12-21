import type { Envelope } from "./envelope.ts";
import { ProtocolFailure } from "./failure.ts";
import {
  arr,
  bool,
  enumText,
  flexibleInt,
  numberInt,
  obj,
  optBool,
  optFlexibleInt,
  optNumberInt,
  str,
} from "./fields.ts";
import { isObject, type JsonObject, own, parseJson } from "./json.ts";
import { goTrimSpace } from "./text.ts";
import { at, type Located, rawOf, transcriptEntry } from "./transcript.ts";
import { canonicalTurnStatus } from "./turn.ts";
import type {
  Acceptance,
  ActivityHistoryEvent,
  Approval,
  AttachMarker,
  Diagnostic,
  EventKind,
  ObeyEvent,
  SessionRef,
  Timer,
  TimerFired,
  Usage,
} from "./types.ts";
import { compact, deepFreeze, nonEmpty, safeNumber, validTimestamp } from "./values.ts";

/** Go time.Duration's millisecond ceiling: (2^63-1)/1e6, below Number.MAX_SAFE_INTEGER. */
const MAX_DURATION_MS = (2n ** 63n - 1n) / 1_000_000n;

const ACCEPTANCE_STATUSES = new Set([
  "TURN_QUEUED",
  "TURN_RUNNING",
  "TURN_COMPLETED",
  "TURN_FAILED",
  "TURN_CANCELLED",
  "TURN_RECOVERY_REQUIRED",
  "TURN_HISTORICAL_UNKNOWN",
]);

const LIFECYCLE_ARMS: Readonly<Record<string, string>> = {
  AGENT_OPERATOR_PROMPT: "operator_prompt",
  AGENT_TURN_STARTED: "turn_started",
  AGENT_TURN_FINISHED: "turn_finished",
  AGENT_QUEUE_CHANGED: "queue_changed",
  AGENT_COMPACTION: "compaction",
  AGENT_PLAN_STATE: "plan_state",
  AGENT_EXIT_PLAN_MODE_NOTICE: "exit_plan_mode_notice",
  AGENT_ADMISSION_WAITING: "admission_waiting",
};

const ACTIVITY_ARMS = [
  "thinking",
  "completion",
  "message_delta",
  "tool_call",
  "tool_result",
  "approval_request",
  "error",
  "operator_prompt",
  "turn_started",
  "turn_finished",
  "queue_changed",
  "compaction",
  "plan_state",
  "exit_plan_mode_notice",
  "admission_waiting",
  "timer_fired",
];

function payloadError(message: string, cause?: unknown): ProtocolFailure {
  return new ProtocolFailure("protocol_error", message, { cause });
}

/**
 * Go payloadObject: the value must be a present JSON object, and every typed field read
 * from it must have the expected JSON type.
 */
function payloadObject<T>(node: Located, read: (value: JsonObject) => T): T {
  if (!isObject(node.value)) {
    throw payloadError("known payload object is missing");
  }
  try {
    return read(node.value);
  } catch (cause) {
    if (cause instanceof ProtocolFailure && cause.code !== "protocol_error") {
      throw cause;
    }
    throw payloadError("invalid known payload object", cause);
  }
}

function isPresent(node: Located): boolean {
  return node.value !== undefined && node.value !== null;
}

/** Mutable event under construction; frozen by the caller. */
interface Draft {
  kind: EventKind;
  session: { campId: string; sessionId: string };
  turnId: string;
  durableSequence?: bigint;
  completion?: ObeyEvent["completion"];
  delta?: ObeyEvent["delta"];
  toolCall?: ObeyEvent["toolCall"];
  toolResult?: ObeyEvent["toolResult"];
  approval?: Approval;
  receipt?: Acceptance;
  marker?: AttachMarker;
  backfill?: ObeyEvent["backfill"];
  history?: ObeyEvent["history"];
  droppedCount?: bigint;
  diagnostic?: Diagnostic;
  terminal?: ObeyEvent["terminal"];
  timerFired?: TimerFired;
}

function positive(value: bigint): bigint | undefined {
  return value === 0n ? undefined : value;
}

function completionUsage(c: JsonObject): Usage {
  const latency = flexibleInt(c, "latency_ms", "int64");
  if (latency < 0n || latency > MAX_DURATION_MS) {
    throw payloadError("completion latency is outside duration range");
  }
  return compact({
    inputTokens: flexibleInt(c, "tokens_input", "int64"),
    outputTokens: flexibleInt(c, "tokens_output", "int64"),
    cachedTokens: flexibleInt(c, "cached_tokens", "int64"),
    latencyMs: Number(latency),
    costUsdTicks: optFlexibleInt(c, "total_cost_usd_ticks", "int64", true),
    costIsPartial: optBool(c, "cost_is_partial"),
  });
}

function activityProjection(e: Draft, node: Located): void {
  const a = payloadObject(node, (v) => ({
    session: str(v, "session_id"),
    turn: str(v, "turn_id"),
    sequence: flexibleInt(v, "durable_sequence", "uint64"),
    type: own(v, "type"),
  }));
  if (
    a.session === "" ||
    (e.session.sessionId !== "" && a.session !== e.session.sessionId) ||
    (e.turnId !== "" && a.turn !== e.turnId)
  ) {
    throw payloadError("activity scope differs from envelope");
  }
  e.session.sessionId = a.session;
  e.turnId = a.turn;
  const sequence = positive(a.sequence);
  if (sequence === undefined) {
    delete e.durableSequence;
  } else {
    e.durableSequence = sequence;
  }
  const arm = (name: string): Located => at(node, name);
  if (ACTIVITY_ARMS.filter((name) => isPresent(arm(name))).length > 1) {
    throw payloadError("activity contains multiple known oneof payloads");
  }
  const type = enumText(a.type);
  const lifecycle = LIFECYCLE_ARMS[type];
  if (lifecycle !== undefined) {
    payloadObject(arm(lifecycle), () => undefined);
  }
  switch (type) {
    case "AGENT_COMPLETION": {
      const c = payloadObject(arm("completion"), (v) => ({
        content: str(v, "content"),
        model: str(v, "model"),
        stopReason: str(v, "stop_reason"),
        usage: completionUsage(v),
        poolMember: str(v, "pool_member"),
        node: str(v, "node"),
      }));
      e.kind = "completion";
      e.completion = compact({
        text: c.content,
        model: nonEmpty(c.model),
        stopReason: nonEmpty(c.stopReason),
        usage: c.usage,
        poolMember: c.poolMember,
        node: c.node,
      });
      return;
    }
    case "AGENT_MESSAGE_DELTA": {
      const text = payloadObject(arm("message_delta"), (v) => str(v, "content"));
      e.kind = "message_delta";
      e.delta = { text, contentKind: "assistant" };
      return;
    }
    case "AGENT_TOOL_CALL": {
      const call = payloadObject(arm("tool_call"), (v) => ({
        callId: str(v, "call_id"),
        name: str(v, "tool_name"),
        arguments: str(v, "arguments"),
      }));
      e.kind = "tool_call";
      e.toolCall = call;
      return;
    }
    case "AGENT_TOOL_RESULT": {
      const result = payloadObject(arm("tool_result"), (v) => ({
        callId: str(v, "call_id"),
        content: str(v, "result"),
        error: nonEmpty(str(v, "error")),
        success: optBool(v, "success"),
      }));
      e.kind = "tool_result";
      e.toolResult = compact(result);
      return;
    }
    case "AGENT_APPROVAL_REQUEST":
      e.kind = "approval";
      e.approval = approvalProjection(arm("approval_request"), e.session);
      return;
    case "AGENT_ERROR": {
      const f = payloadObject(arm("error"), (v) => ({
        code: numberInt(v, "code", "int32"),
        message: str(v, "message"),
      }));
      e.kind = "error";
      e.diagnostic = {
        code: "daemon_error",
        message: f.message === "" ? "daemon reported an error" : f.message,
        severity: "error",
        daemonCode: Number(f.code),
        details: rawOf(node),
      };
      return;
    }
    case "AGENT_THINKING":
      payloadObject(arm("thinking"), (v) => [str(v, "content"), bool(v, "is_final")]);
      e.kind = "activity";
      return;
    case "AGENT_TIMER_FIRED":
      e.kind = "timer_fired";
      e.timerFired = timerFiredProjection(arm("timer_fired"));
      return;
    default:
      e.kind = lifecycle === undefined ? "unknown" : "activity";
  }
}

export function timerFiredProjection(node: Located): TimerFired {
  const w = payloadObject(node, (v) => ({
    id: str(v, "timer_id"),
    label: str(v, "label"),
    dueAt: str(v, "due_at"),
    lateMs: flexibleInt(v, "late_ms", "int64"),
    repeatsLeft: numberInt(v, "repeats_left", "int64"),
    prompt: str(v, "prompt"),
  }));
  if (w.id === "") {
    throw payloadError("timer_fired lacks its timer ID");
  }
  if (!validTimestamp(w.dueAt)) {
    throw payloadError("timer_fired due time is not RFC 3339");
  }
  return compact({
    timerId: w.id,
    label: w.label,
    dueAt: w.dueAt,
    lateMs: safeNumber("late_ms", w.lateMs),
    repeatsLeft: safeNumber("repeats_left", w.repeatsLeft),
    prompt: nonEmpty(w.prompt),
  });
}

/** Go decodeTimer: one localv1.SessionTimer in protojson; int64 fields may be strings. */
export function timerProjection(node: Located): Timer {
  const w = payloadObject(node, (v) => ({
    id: str(v, "timer_id"),
    label: str(v, "label"),
    dueAt: str(v, "due_at"),
    lengthMs: flexibleInt(v, "length_ms", "int64"),
    hasPrompt: bool(v, "has_prompt"),
    everyMs: flexibleInt(v, "every_ms", "int64"),
    repeatsLeft: numberInt(v, "repeats_left", "int64"),
  }));
  if (w.id === "") {
    throw payloadError("timer lacks its ID");
  }
  if (!validTimestamp(w.dueAt)) {
    throw payloadError("timer due time is not RFC 3339");
  }
  return deepFreeze({
    timerId: w.id,
    label: w.label,
    dueAt: w.dueAt,
    lengthMs: safeNumber("length_ms", w.lengthMs),
    hasPrompt: w.hasPrompt,
    everyMs: safeNumber("every_ms", w.everyMs),
    repeatsLeft: safeNumber("repeats_left", w.repeatsLeft),
    raw: rawOf(node),
  });
}

/** `obey session timers --json`: `{"timers": [...]}`, soonest first (Go Session.Timers). */
export function decodeTimers(text: string): Timer[] {
  const root: Located = { value: parseJson(text), text, path: [] };
  if (root.value === null) {
    return [];
  }
  const list = payloadObject(root, (v) => arr(v, "timers"));
  return list.map((_, i) => timerProjection(at(at(root, "timers"), i)));
}

/** `obey session cancel-timer --json`: `{"timer": {...}}` (Go Session.CancelTimer). */
export function decodeCancelledTimer(text: string): Timer {
  const root: Located = { value: parseJson(text), text, path: [] };
  return timerProjection(at(root, "timer"));
}

export function approvalProjection(node: Located, scope: SessionRef): Approval {
  const request = payloadObject(node, (v) => ({
    callId: str(v, "call_id"),
    toolName: str(v, "tool_name"),
    arguments: str(v, "arguments"),
  }));
  if (request.callId === "") {
    throw payloadError("approval request lacks exact call ID");
  }
  return { session: { ...scope }, ...request, raw: rawOf(node) };
}

export function pendingApprovalProjection(node: Located, scope: SessionRef): Approval {
  const pending = payloadObject(node, (v) => ({
    session: str(v, "session_id"),
    camp: str(v, "campaign_id"),
    requested: str(v, "requested_at"),
    expires: str(v, "expires_at"),
  }));
  if (pending.session !== scope.sessionId || pending.camp !== scope.campId) {
    throw payloadError("pending approval scope differs");
  }
  const approval = approvalProjection(at(node, "request"), scope);
  if (pending.requested !== "" && !validTimestamp(pending.requested)) {
    throw payloadError("invalid approval request timestamp");
  }
  if (pending.expires !== "" && !validTimestamp(pending.expires)) {
    throw payloadError("invalid approval expiry timestamp");
  }
  return compact({
    ...approval,
    requestedAt: nonEmpty(pending.requested),
    expiresAt: nonEmpty(pending.expires),
    raw: rawOf(node),
  });
}

export function markerProjection(node: Located, scope: SessionRef): AttachMarker {
  const m = payloadObject(node, (v) => ({
    type: enumText(own(v, "type")),
    high: flexibleInt(v, "high_water_sequence", "uint64"),
    turn: str(v, "current_turn_id"),
    status: enumText(own(v, "current_turn_status")),
    attempt: str(v, "current_attempt_id"),
    queue: arr(v, "queue").map((item) => {
      const q = item === null ? {} : item;
      if (!isObject(q)) {
        throw payloadError("queue entry is not an object");
      }
      return compact({
        turnId: str(q, "turn_id"),
        position: Number(numberInt(q, "position", "uint32")),
        status: canonicalTurnStatus(enumText(own(q, "status"))),
        version: flexibleInt(q, "turn_version", "int64"),
        clientRef: nonEmpty(str(q, "client_ref")),
        preview: nonEmpty(str(q, "preview")),
      });
    }),
    recovery: bool(v, "recovery_required"),
    reason: str(v, "recovery_reason"),
    version: flexibleInt(v, "snapshot_version", "int64"),
    requests: arr(v, "pending_approvals").length,
    records: arr(v, "pending_approval_records").length,
  }));
  const pendingApprovals: Approval[] = [];
  if (m.records > 0) {
    for (let i = 0; i < m.records; i++) {
      pendingApprovals.push(
        pendingApprovalProjection(at(at(node, "pending_approval_records"), i), scope),
      );
    }
  } else {
    for (let i = 0; i < m.requests; i++) {
      pendingApprovals.push(approvalProjection(at(at(node, "pending_approvals"), i), scope));
    }
  }
  return compact({
    type: m.type,
    highWaterSequence: m.high,
    currentTurnId: nonEmpty(m.turn),
    currentTurnStatus: canonicalTurnStatus(m.status),
    currentAttemptId: nonEmpty(m.attempt),
    queue: m.queue,
    recoveryRequired: m.recovery,
    recoveryReason: nonEmpty(m.reason),
    snapshotVersion: m.version,
    pendingApprovals,
  });
}

/** Go protocol.DecodeAcceptance: exactly one `accepted` variant with a known status. */
export function decodeAcceptance(payload: Located): {
  turnId: string;
  status: string;
  queuePosition: number | undefined;
  deduplicated: boolean;
  raw: string;
} {
  const wrapper = payload.value;
  if (!isObject(wrapper)) {
    throw payloadError("invalid send response");
  }
  const accepted = at(payload, "accepted");
  if (!isPresent(accepted)) {
    throw payloadError("typed acceptance receipt missing");
  }
  for (const variant of ["event", "queued", "undelivered_note"]) {
    if (own(wrapper, variant) !== undefined) {
      throw payloadError("multiple SendMessageResponse variants");
    }
  }
  const a = payloadObject(accepted, (v) => {
    const position = optNumberInt(v, "queue_position", "uint32");
    return {
      turnId: str(v, "turn_id"),
      status: str(v, "status"),
      queuePosition: position === undefined ? undefined : Number(position),
      deduplicated: bool(v, "deduplicated"),
    };
  });
  if (goTrimSpace(a.turnId) === "" || a.turnId.includes("\u0000")) {
    throw payloadError("receipt turn ID missing");
  }
  if (!ACCEPTANCE_STATUSES.has(a.status)) {
    throw payloadError("unsupported acceptance status");
  }
  return { ...a, raw: rawOf(accepted) };
}

function historyRow(node: Located, campId: string): ActivityHistoryEvent {
  const row = payloadObject(node, (v) => ({
    id: str(v, "id"),
    kind: str(v, "kind"),
    message: str(v, "message"),
    session: str(v, "session_id"),
    camp: str(v, "campaign_id"),
    group: str(v, "group_id"),
    sequence: flexibleInt(v, "sequence_number", "uint64"),
    type: enumText(own(v, "activity_type")),
    old: str(v, "old_status"),
    next: str(v, "new_status"),
    metadata: str(v, "metadata_json"),
    timestamp: str(v, "timestamp"),
  }));
  if (campId !== "" && row.camp !== campId) {
    throw payloadError("history camp differs from envelope");
  }
  return compact({
    id: row.id,
    session: { campId: row.camp, sessionId: row.session },
    groupId: nonEmpty(row.group),
    sequence: row.sequence,
    kind: row.kind,
    message: row.message,
    activityType: row.type,
    oldStatus: nonEmpty(row.old),
    newStatus: nonEmpty(row.next),
    metadata: nonEmpty(row.metadata),
    timestamp: nonEmpty(row.timestamp),
    raw: rawOf(node),
  });
}

function sendMessage(e: Draft, r: Envelope, payload: Located): void {
  const accepted = at(payload, "accepted");
  const event = at(payload, "event");
  if (!isObject(payload.value)) {
    throw payloadError("known payload object is missing");
  }
  if (isPresent(accepted) && isPresent(event)) {
    throw payloadError("send response contains multiple known oneofs");
  }
  if (isPresent(accepted)) {
    const a = decodeAcceptance(payload);
    if (a.turnId !== r.turnId || a.turnId === "") {
      throw payloadError("receipt scope differs from envelope");
    }
    e.kind = "receipt";
    e.receipt = compact({
      ref: compact({
        ...e.session,
        turnId: a.turnId,
        idempotencyKey: nonEmpty(r.idempotencyKey),
        clientRef: nonEmpty(r.clientRef),
      }),
      status: a.status,
      queuePosition: a.status === "TURN_QUEUED" ? (a.queuePosition ?? 0) : undefined,
      deduplicated: a.deduplicated,
      raw: a.raw,
    });
  }
  if (isPresent(event)) {
    activityProjection(e, event);
  }
}

function attachSession(e: Draft, turnId: string, payload: Located): void {
  const backfill = at(payload, "backfill");
  const marker = at(payload, "marker");
  const live = at(payload, "live");
  if (!isObject(payload.value)) {
    throw payloadError("known payload object is missing");
  }
  if ([backfill, marker, live].filter(isPresent).length > 1) {
    throw payloadError("attach response contains multiple known oneofs");
  }
  if (isPresent(marker)) {
    e.kind = "marker";
    e.marker = markerProjection(marker, e.session);
  }
  if (isPresent(backfill)) {
    const entry = transcriptEntry(backfill, { ...e.session });
    if ((entry.turnId ?? "") !== turnId) {
      throw payloadError("backfill scope differs from envelope");
    }
    e.kind = "backfill";
    e.backfill = entry;
    if (entry.sequence > 0n) {
      e.durableSequence = entry.sequence;
    }
  }
  if (isPresent(live)) {
    activityProjection(e, live);
  }
}

function watchActivity(e: Draft, payload: Located): void {
  const event = at(payload, "event");
  const m = payloadObject(payload, () => {
    if (!isPresent(event)) {
      return undefined;
    }
    const v = event.value;
    if (!isObject(v)) {
      throw payloadError("watch event is not an object");
    }
    return {
      session: str(v, "session_id"),
      durable: flexibleInt(v, "durable_sequence", "uint64"),
      dropped: flexibleInt(v, "dropped_count", "int64"),
    };
  });
  if (m === undefined) {
    throw payloadError("watch response lacks event");
  }
  if (e.session.sessionId !== "" && m.session !== e.session.sessionId) {
    throw payloadError("watch session differs from envelope");
  }
  e.session.sessionId = m.session;
  e.kind = "activity";
  const activity = at(event, "activity");
  if (isPresent(activity)) {
    activityProjection(e, activity);
  }
  if (m.durable > 0n) {
    if (e.durableSequence !== undefined && e.durableSequence !== m.durable) {
      throw payloadError("watch durable sequence disagrees");
    }
    e.durableSequence = m.durable;
  }
  if (m.dropped < 0n) {
    throw payloadError("negative drop counter");
  }
  if (m.dropped > 0n) {
    e.droppedCount = m.dropped;
    if (e.kind === "activity" || e.kind === "unknown") {
      e.kind = "drop";
    }
  }
}

function recentActivity(e: Draft, payload: Located): void {
  const w = payloadObject(payload, (v) => {
    const page = obj(v, "page");
    return {
      count: arr(v, "events").length,
      next: str(page, "next_cursor"),
      more: bool(page, "has_more"),
    };
  });
  const entries: ActivityHistoryEvent[] = [];
  for (let i = 0; i < w.count; i++) {
    entries.push(historyRow(at(at(payload, "events"), i), e.session.campId));
  }
  e.kind = "activity";
  e.history = compact({
    entries,
    nextCursor: nonEmpty(w.next),
    hasMore: w.more,
    raw: rawOf(payload),
  });
}

function recordDiagnostic(r: Envelope): Diagnostic {
  let severity = r.severity;
  if (severity === "") {
    severity =
      r.protocol === "obey.session.run" && r.version === 1 && r.code === "stop_session"
        ? "warning"
        : "error";
  }
  return compact({
    code: r.code,
    message: r.message,
    severity,
    daemonCode: r.daemonCode,
    details: r.details,
  });
}

/** Projects a validated record into the public event shape (Go projectRecord). */
export function projectRecord(r: Envelope): ObeyEvent {
  const e: Draft = {
    kind: "unknown",
    session: { campId: r.campId, sessionId: r.sessionId },
    turnId: r.turnId,
  };
  const payload: Located = { value: r.payloadValue, text: r.raw, path: ["payload"] };
  switch (r.type) {
    case "session_created":
      e.kind = "session_created";
      break;
    case "assistant_content":
      e.kind = "completion";
      if (r.content !== undefined) {
        e.completion = {
          text: r.content,
          usage: { inputTokens: 0n, outputTokens: 0n, cachedTokens: 0n, latencyMs: 0 },
          poolMember: "",
          node: "",
        };
      }
      break;
    case "usage":
      e.kind = "activity";
      break;
    case "error":
      e.kind = "error";
      e.diagnostic = recordDiagnostic(r);
      break;
    case "terminal":
      e.kind = "terminal";
      e.terminal = { status: r.status, outcome: r.outcome, cleanup: r.cleanup };
      break;
    case "event":
      switch (r.payloadType) {
        case "local.v1.SendMessageResponse":
          sendMessage(e, r, payload);
          break;
        case "local.v1.AttachSessionResponse":
          attachSession(e, r.turnId, payload);
          break;
        case "local.v1.WatchAllActivityResponse":
          watchActivity(e, payload);
          break;
        case "local.v1.ListRecentActivityResponse":
          recentActivity(e, payload);
          break;
      }
      break;
  }
  return deepFreeze(
    compact({
      ...e,
      session: { ...e.session },
      turnId: nonEmpty(e.turnId),
      protocol: { name: r.protocol, version: r.version },
      payloadType: nonEmpty(r.payloadType),
      requestedSessionId: nonEmpty(r.requestedSessionId),
      observedSessionId: nonEmpty(r.observedSessionId),
      targetTurnId: nonEmpty(r.targetTurnId),
      callId: nonEmpty(r.callId),
      decisionIndeterminate: r.decisionIndeterminate,
      outputSource: nonEmpty(r.outputSource),
      outputFidelity: nonEmpty(r.outputFidelity),
      highWaterSequence: r.highWaterSequence,
      rawRecord: r.raw,
      rawPayload: r.payload,
    }),
  );
}
