/**
 * Public value types. Every type has a Go counterpart in obey-go-sdk/pkg/obey (values.go).
 * Integer fields that are 64-bit on the wire are bigint; 32-bit fields are number.
 * Raw fields hold the exact source text received from the CLI.
 */

export interface ProtocolVersion {
  readonly name: string;
  readonly version: number;
}

export interface SessionRef {
  readonly campId: string;
  readonly sessionId: string;
}

export interface TurnRef extends SessionRef {
  readonly turnId: string;
  readonly idempotencyKey?: string;
  readonly clientRef?: string;
}

export type KnownTurnStatus =
  | "TURN_QUEUED"
  | "TURN_RUNNING"
  | "TURN_COMPLETED"
  | "TURN_FAILED"
  | "TURN_CANCELLED"
  | "TURN_RECOVERY_REQUIRED"
  | "TURN_HISTORICAL_UNKNOWN";

/** Canonical TURN_* status; unknown strings and numeric enum text are kept as received. */
export type TurnStatus = KnownTurnStatus | (string & {});

export type KnownCleanupDisposition = "not_owned" | "stopped" | "stop_failed" | "unknown";
export type CleanupDisposition = KnownCleanupDisposition | (string & {});

export interface Usage {
  readonly inputTokens: bigint;
  readonly outputTokens: bigint;
  readonly cachedTokens: bigint;
  readonly latencyMs: number;
  /** Undefined when the source cannot prove completeness. */
  readonly complete?: boolean;
  readonly costUsdTicks?: bigint;
  readonly costIsPartial?: boolean;
}

export interface Diagnostic {
  readonly code: string;
  readonly message: string;
  readonly severity: string;
  readonly daemonCode?: number;
  /** Exact source text of the record's details value. */
  readonly details?: string;
}

export interface Result {
  readonly text: string;
  readonly session: SessionRef;
  readonly turnId?: string;
  readonly usage: Usage;
  /**
   * Pool member that served the turn. Set only on a live run (run protocol 2), which needs a
   * camp on the call or the client; empty on a final-only run, from `turn.wait`, when the
   * provider is not a pool, or from an Obey older than 0.15.0.
   */
  readonly poolMember: string;
  /** Machine that served the turn: "local" or a paired machine ID; empty when `poolMember` would be. */
  readonly node: string;
  readonly protocol: ProtocolVersion;
  readonly cleanup: CleanupDisposition;
  readonly diagnostics: readonly Diagnostic[];
  readonly outputSource?: string;
  readonly outputFidelity?: string;
  readonly highWaterSequence?: bigint;
  readonly requestedSessionId?: string;
  readonly observedSessionId?: string;
}

export interface Acceptance {
  /** Exact source text of the accepted-turn payload. */
  readonly raw: string;
  readonly ref: TurnRef;
  readonly status: TurnStatus;
  /** Set only for a queued turn. */
  readonly queuePosition?: number;
  readonly deduplicated: boolean;
}

export interface TurnState {
  readonly ref: TurnRef;
  readonly status: TurnStatus;
  readonly version: bigint;
  readonly queuePosition?: number;
  readonly requestedProvider?: string;
  readonly requestedModel?: string;
  readonly requestedMode?: string;
  readonly latestAttemptId?: string;
  readonly recoveryRequired: boolean;
  readonly recoveryReason?: string;
  readonly usage: Usage;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly raw: string;
}

export type StreamFidelity = "live" | "final_only";

export type KnownEventKind =
  | "unknown"
  | "session_created"
  | "error"
  | "terminal"
  | "completion"
  | "message_delta"
  | "tool_call"
  | "tool_result"
  | "approval"
  | "receipt"
  | "marker"
  | "backfill"
  | "activity"
  | "drop"
  | "timer_fired";
export type EventKind = KnownEventKind | (string & {});

export interface Completion {
  readonly text: string;
  readonly model?: string;
  readonly stopReason?: string;
  readonly usage: Usage;
  /** Pool member that served the turn; empty when the provider is not a pool. */
  readonly poolMember: string;
  /** Machine that served the turn: "local" or a paired machine ID; empty when unknown. */
  readonly node: string;
}

export interface MessageDelta {
  readonly text: string;
  readonly contentKind: string;
}

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ToolResult {
  readonly callId: string;
  readonly content: string;
  readonly error?: string;
  readonly success?: boolean;
}

export interface Terminal {
  readonly status: string;
  readonly outcome: string;
  readonly cleanup: CleanupDisposition;
}

export interface Approval {
  readonly session: SessionRef;
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: string;
  /** RFC 3339 text as received; validated, not converted, so no precision is lost. */
  readonly requestedAt?: string;
  readonly expiresAt?: string;
  readonly raw: string;
}

export interface ApprovalDecision {
  readonly callId: string;
  readonly approve: boolean;
  readonly reason?: string;
}

export interface QueuedTurn {
  readonly turnId: string;
  readonly position: number;
  readonly status: TurnStatus;
  readonly version: bigint;
  readonly clientRef?: string;
  readonly preview?: string;
}

export interface AttachMarker {
  readonly type: string;
  readonly highWaterSequence: bigint;
  readonly currentTurnId?: string;
  readonly currentTurnStatus: TurnStatus;
  readonly currentAttemptId?: string;
  readonly queue: readonly QueuedTurn[];
  readonly recoveryRequired: boolean;
  readonly recoveryReason?: string;
  readonly snapshotVersion: bigint;
  readonly pendingApprovals: readonly Approval[];
}

export interface TranscriptEntry {
  readonly id: string;
  readonly session: SessionRef;
  readonly sequence: bigint;
  readonly timestamp?: string;
  readonly activityType?: string;
  readonly actor: string;
  readonly kind: string;
  readonly content: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly error?: string;
  readonly turnId?: string;
  readonly attemptId?: string;
  readonly success?: boolean;
  /** metadata_json as JSON text: the original when valid JSON, otherwise a JSON string of it. */
  readonly metadata?: string;
  readonly raw: string;
}

export interface TranscriptPage {
  readonly entries: readonly TranscriptEntry[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly raw: string;
}

export interface ActivityHistoryEvent {
  readonly id: string;
  readonly session: SessionRef;
  readonly groupId?: string;
  readonly sequence: bigint;
  readonly kind: string;
  readonly message: string;
  readonly activityType: string;
  readonly oldStatus?: string;
  readonly newStatus?: string;
  readonly metadata?: string;
  readonly timestamp?: string;
  readonly raw: string;
}

export interface ActivityHistoryPage {
  readonly entries: readonly ActivityHistoryEvent[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly raw: string;
}

/** A pending timer the session's model set (Go Timer). */
export interface Timer {
  readonly timerId: string;
  readonly label: string;
  /** RFC 3339 text as received. */
  readonly dueAt: string;
  /** The countdown it was set with; 0 for a clock time. */
  readonly lengthMs: number;
  /** True when it starts a turn instead of reminding. */
  readonly hasPrompt: boolean;
  /** The repeat interval; 0 when it does not repeat. */
  readonly everyMs: number;
  /** Counts the next firing too; 0 when it does not repeat. */
  readonly repeatsLeft: number;
  readonly raw: string;
}

export interface TimerFired {
  readonly timerId: string;
  readonly label: string;
  /** RFC 3339 text as received. */
  readonly dueAt: string;
  readonly lateMs: number;
  readonly repeatsLeft: number;
  readonly prompt?: string;
}

export interface ObeyEvent {
  readonly kind: EventKind;
  readonly protocol: ProtocolVersion;
  readonly payloadType?: string;
  readonly session: SessionRef;
  readonly turnId?: string;
  readonly requestedSessionId?: string;
  readonly observedSessionId?: string;
  readonly targetTurnId?: string;
  readonly callId?: string;
  readonly decisionIndeterminate: boolean;
  readonly outputSource?: string;
  readonly outputFidelity?: string;
  readonly highWaterSequence?: bigint;
  readonly durableSequence?: bigint;
  /** Exact source text of the whole record. */
  readonly rawRecord: string;
  /** Exact source text of the record's payload, when it has one. */
  readonly rawPayload?: string;
  readonly completion?: Completion;
  readonly delta?: MessageDelta;
  readonly toolCall?: ToolCall;
  readonly toolResult?: ToolResult;
  readonly approval?: Approval;
  readonly receipt?: Acceptance;
  readonly marker?: AttachMarker;
  readonly backfill?: TranscriptEntry;
  readonly history?: ActivityHistoryPage;
  readonly droppedCount?: bigint;
  readonly diagnostic?: Diagnostic;
  readonly terminal?: Terminal;
  readonly timerFired?: TimerFired;
}

export interface ProtocolSupport {
  readonly protocol: string;
  readonly versions: readonly number[];
}

export interface Capabilities {
  readonly schema: string;
  readonly reportVersion: number;
  readonly protocols: Readonly<Record<string, ProtocolSupport>>;
  readonly healthStatus: string;
  readonly raw: string;
}

export interface DaemonStatus {
  readonly version: string;
  readonly hostname: string;
  readonly capabilitiesPresent: boolean;
  readonly features: Readonly<Record<string, boolean>>;
  readonly raw: string;
}

export interface SessionOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly camp?: string;
  readonly workingDirectory?: string;
  readonly agent?: string;
  readonly agentProfile?: string;
  readonly mode?: string;
  readonly reasoningEffort?: string;
  readonly festivalId?: string;
  readonly taskId?: string;
  /**
   * The smallest context window, in tokens, the session needs. A pool session is placed only
   * on members whose context holds it, and Obey refuses the session when no member can.
   * 0 or undefined is unset; a value needs an Obey that advertises `session_min_context`
   * (Obey 0.15.0 or later) and is otherwise refused with `unsupported_protocol`.
   */
  readonly minContext?: number;
  /** Must be a JSON object. */
  readonly config?: Readonly<Record<string, unknown>>;
  readonly timerOwner?: string;
  readonly timerPromptsToClient?: boolean;
}

/** Run settings that reach the CLI argument list. */
export interface RunSettings extends SessionOptions {
  readonly files?: readonly string[];
  /** CLI-side run timeout. Undefined keeps the CLI default, 0 disables it. */
  readonly runTimeoutMs?: number;
  readonly requireLiveEvents?: boolean;
}

export interface Limits {
  readonly maxRecordBytes?: number;
  readonly maxResultBytes?: number;
  readonly maxShutdownBytes?: number;
  readonly stderrTailBytes?: number;
  readonly eventQueueSize?: number;
  readonly shutdownGraceMs?: number;
}
