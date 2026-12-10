import { decodeEnvelope, type Envelope } from "./envelope.ts";
import { failure, ProtocolFailure } from "./failure.ts";
import { arr, bool, flexibleInt, numberInt, obj, optBool, str } from "./fields.ts";
import { isObject, type JsonObject, type JsonValue, own } from "./json.ts";
import { utf8Length } from "./text.ts";

export const DEFAULT_BYTES = 64 * 1024 * 1024;

const RUN = "obey.session.run";
const SEND = "obey.session.send";
const ATTACH = "obey.session.attach";
const OBSERVE = "obey.observe";

const ACCEPTANCE_STATUSES = new Set([
  "TURN_QUEUED",
  "TURN_RUNNING",
  "TURN_COMPLETED",
  "TURN_FAILED",
  "TURN_CANCELLED",
  "TURN_RECOVERY_REQUIRED",
  "TURN_HISTORICAL_UNKNOWN",
]);

const RPC_PAYLOADS = new Set([
  "local.v1.PingResponse",
  "local.v1.RespondApprovalResponse",
  "local.v1.StopSessionResponse",
  "local.v1.CancelTurnResponse",
  "local.v1.ListRecentActivityResponse",
]);

const RPC_EVIDENCE: Readonly<Record<string, string>> = {
  "obey.daemon.status": "local.v1.PingResponse",
  "obey.session.approve": "local.v1.RespondApprovalResponse",
  "obey.session.stop": "local.v1.StopSessionResponse",
  "obey.turn.cancel": "local.v1.CancelTurnResponse",
};

interface RetainedProof {
  attempt: string;
  completed: boolean;
  high: bigint;
  last: bigint;
  completion: boolean;
  boundary: boolean;
}

const NO_PROOF: RetainedProof = {
  attempt: "",
  completed: false,
  high: 0n,
  last: 0n,
  completion: false,
  boundary: false,
};

function proofValid(p: RetainedProof): boolean {
  return p.completed && p.attempt !== "" && p.high > 0n && p.completion && p.boundary;
}

interface State {
  sessionId: string;
  campId: string;
  turnId: string;
  idempotencyKey: string;
  clientRef: string;
  created: boolean;
  content: boolean;
  usage: boolean;
  completion: boolean;
  accepted: boolean;
  terminal: boolean;
  last: Envelope | undefined;
  errors: Envelope[];
  payloads: Set<string>;
  diagnosticBytes: number;
  runApproval: boolean;
  runUnsuccessful: boolean;
  runActivity: boolean;
  runStateCompleted: boolean;
  activityError: boolean;
  retained: RetainedProof;
}

function emptyState(): State {
  return {
    sessionId: "",
    campId: "",
    turnId: "",
    idempotencyKey: "",
    clientRef: "",
    created: false,
    content: false,
    usage: false,
    completion: false,
    accepted: false,
    terminal: false,
    last: undefined,
    errors: [],
    payloads: new Set(),
    diagnosticBytes: 0,
    runApproval: false,
    runUnsuccessful: false,
    runActivity: false,
    runStateCompleted: false,
    activityError: false,
    retained: NO_PROOF,
  };
}

function cloneState(s: State): State {
  return {
    ...s,
    errors: [...s.errors],
    payloads: new Set(s.payloads),
    retained: { ...s.retained },
  };
}

/** Runs `read` and reports any field-shape failure as one protocol_error with `message`. */
function shaped<T>(message: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    throw new ProtocolFailure("protocol_error", message, { cause });
  }
}

function isString(value: JsonValue | undefined, expected: string): boolean {
  return typeof value === "string" && value === expected;
}

export interface DecoderOptions {
  readonly protocol: string;
  readonly version: number;
  readonly requireAcceptance?: boolean;
  readonly maxDiagnosticBytes?: number;
  /** Expected scope (Go Decoder fields); empty values are learned from the first record. */
  readonly campId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly idempotencyKey?: string;
  readonly clientRef?: string;
}

/**
 * Stateful validator for one CLI invocation's records (Go protocol.Decoder). A record that
 * fails validation leaves the decoder state exactly as it was before the record.
 */
export class Decoder {
  readonly protocol: string;
  readonly version: number;
  requireAcceptance: boolean;
  maxDiagnosticBytes: number;
  #s: State = emptyState();

  constructor(options: DecoderOptions) {
    this.protocol = options.protocol;
    this.version = options.version;
    this.requireAcceptance = options.requireAcceptance ?? false;
    this.maxDiagnosticBytes = options.maxDiagnosticBytes ?? 0;
    this.#s.campId = options.campId ?? "";
    this.#s.sessionId = options.sessionId ?? "";
    this.#s.turnId = options.turnId ?? "";
    this.#s.idempotencyKey = options.idempotencyKey ?? "";
    this.#s.clientRef = options.clientRef ?? "";
  }

  get sessionId(): string {
    return this.#s.sessionId;
  }
  get campId(): string {
    return this.#s.campId;
  }
  get turnId(): string {
    return this.#s.turnId;
  }
  get idempotencyKey(): string {
    return this.#s.idempotencyKey;
  }
  get clientRef(): string {
    return this.#s.clientRef;
  }
  get created(): boolean {
    return this.#s.created;
  }
  get completion(): boolean {
    return this.#s.completion;
  }
  get accepted(): boolean {
    return this.#s.accepted;
  }
  get terminal(): boolean {
    return this.#s.terminal;
  }
  get last(): Envelope | undefined {
    return this.#s.last;
  }
  get errors(): readonly Envelope[] {
    return [...this.#s.errors];
  }
  get diagnosticBytes(): number {
    return this.#s.diagnosticBytes;
  }

  add(text: string): Envelope {
    return this.addWithValidation(text);
  }

  /**
   * Commits protocol scope only after `validate` (the payload projection) also succeeds.
   * `validate` returns additional diagnostic bytes to charge against the retention limit.
   */
  addWithValidation(text: string, validate?: (record: Envelope) => number): Envelope {
    const candidate = cloneState(this.#s);
    const record = this.#add(candidate, text);
    if (validate !== undefined) {
      this.#retainDiagnostic(candidate, validate(record));
    }
    this.#s = candidate;
    return record;
  }

  #retainDiagnostic(s: State, bytes: number): void {
    const limit = this.maxDiagnosticBytes === 0 ? DEFAULT_BYTES : this.maxDiagnosticBytes;
    if (bytes < 0 || bytes > limit - s.diagnosticBytes) {
      throw failure("output_limit", "diagnostic retention limit exceeded");
    }
    s.diagnosticBytes += bytes;
  }

  #add(d: State, text: string): Envelope {
    const r = decodeEnvelope(text, this.protocol, this.version);
    if (d.terminal) {
      throw failure("protocol_error", "record after terminal");
    }
    const observation = this.protocol === ATTACH || this.protocol === OBSERVE;
    const scope = (
      key: "sessionId" | "campId" | "turnId" | "idempotencyKey" | "clientRef",
      value: string,
    ): boolean => {
      if (value === "") {
        return true;
      }
      if (d[key] !== "" && d[key] !== value) {
        return false;
      }
      d[key] = value;
      return true;
    };
    const forwardedAttach =
      this.protocol === SEND &&
      r.type === "event" &&
      r.payloadType === "local.v1.AttachSessionResponse";
    if (forwardedAttach) {
      if (
        !d.accepted ||
        r.campId !== d.campId ||
        r.requestedSessionId !== d.sessionId ||
        r.targetTurnId !== d.turnId ||
        r.sessionId === "" ||
        r.observedSessionId !== r.sessionId
      ) {
        throw failure("protocol_error", "forwarded attach target/observed scope mismatch");
      }
    }
    if (
      !observation &&
      !forwardedAttach &&
      !(
        scope("sessionId", r.sessionId) &&
        scope("campId", r.campId) &&
        scope("turnId", r.turnId) &&
        scope("idempotencyKey", r.idempotencyKey) &&
        scope("clientRef", r.clientRef)
      )
    ) {
      throw failure("protocol_error", "contradictory scope");
    }
    const legacy = this.protocol === RUN && this.version === 1;
    switch (r.type) {
      case "session_created": {
        if (d.created || r.sessionId === "" || r.campId === "") {
          throw failure("protocol_error", "invalid session creation");
        }
        d.created = true;
        if (!legacy) {
          const session = shaped("creation payload scope mismatch", () =>
            obj(r.payloadValue, "session"),
          );
          const matches = shaped(
            "creation payload scope mismatch",
            () =>
              r.payloadType === "local.v1.CreateSessionResponse" &&
              str(session, "id") === r.sessionId &&
              str(session, "campaign_id") === r.campId,
          );
          if (!matches) {
            throw failure("protocol_error", "creation payload scope mismatch");
          }
        }
        break;
      }
      case "assistant_content":
        if (!legacy) {
          throw failure("protocol_error", "legacy content in new envelope");
        }
        if (!d.created || d.content || r.content === undefined || r.final !== true) {
          throw failure("protocol_error", "invalid final content");
        }
        d.content = true;
        d.completion = true;
        break;
      case "usage":
        if (
          !legacy ||
          !d.content ||
          d.usage ||
          r.inputTokens === undefined ||
          r.outputTokens === undefined ||
          r.cachedTokens === undefined ||
          r.latencyMs === undefined
        ) {
          throw failure("protocol_error", "invalid usage ordering");
        }
        d.usage = true;
        break;
      case "error":
        this.#retainDiagnostic(d, utf8Length(r.raw));
        d.errors.push(r);
        break;
      case "terminal":
        if (
          d.retained.high !== 0n &&
          (r.highWaterSequence === undefined || r.highWaterSequence !== d.retained.high)
        ) {
          throw failure("protocol_error", "retained terminal high-water mismatch");
        }
        if (!legacy && !observation) {
          if (
            (d.sessionId !== "" && r.sessionId !== d.sessionId) ||
            (d.campId !== "" && r.campId !== d.campId) ||
            (d.accepted && r.turnId !== d.turnId)
          ) {
            throw failure("protocol_error", "terminal scope missing");
          }
        }
        d.terminal = true;
        d.last = r;
        break;
      case "event":
        if (legacy) {
          throw failure("protocol_error", "new event in legacy stream");
        }
        this.#event(d, r, observation, scope);
        break;
    }
    return r;
  }

  #event(
    d: State,
    r: Envelope,
    observation: boolean,
    scope: (key: "sessionId" | "turnId", value: string) => boolean,
  ): void {
    if (RPC_PAYLOADS.has(r.payloadType)) {
      d.payloads.add(r.payloadType);
    }
    if (
      this.protocol === RUN &&
      this.version === 2 &&
      r.payloadType === "local.v1.GetTurnResponse"
    ) {
      runState(d, r);
    }
    if (
      this.protocol === SEND &&
      d.accepted &&
      (r.payloadType === "local.v1.GetTurnResponse" ||
        r.payloadType === "local.v1.ListSessionTranscriptResponse")
    ) {
      retainedEvent(d, r);
    }
    if (
      observation ||
      r.payloadType !== "local.v1.SendMessageResponse" ||
      (this.protocol !== RUN && this.protocol !== SEND)
    ) {
      return;
    }
    const wrapper = shaped("invalid protobuf wrapper", () => {
      const p = r.payloadValue;
      const accepted = obj(p, "accepted");
      const event = obj(p, "event");
      return {
        accepted:
          accepted === undefined
            ? undefined
            : {
                turnId: str(accepted, "turn_id"),
                status: own(accepted, "status"),
                queuePosition: numberInt(accepted, "queue_position", "uint32"),
                deduplicated: bool(accepted, "deduplicated"),
              },
        event:
          event === undefined
            ? undefined
            : {
                sessionId: str(event, "session_id"),
                turnId: str(event, "turn_id"),
                type: own(event, "type"),
                completion: own(event, "completion"),
                finished: own(event, "turn_finished"),
              },
      };
    });
    const runV2 = this.protocol === RUN && this.version === 2;
    if (wrapper.accepted !== undefined) {
      const a = wrapper.accepted;
      const status = typeof a.status === "string" ? a.status : "";
      if (!ACCEPTANCE_STATUSES.has(status)) {
        throw failure("protocol_error", "unknown acceptance status");
      }
      if (runV2) {
        if (
          d.accepted ||
          d.runActivity ||
          a.deduplicated ||
          (status !== "TURN_QUEUED" && status !== "TURN_RUNNING")
        ) {
          throw failure("protocol_error", "invalid fresh owned acceptance");
        }
        if (a.queuePosition !== 0n) {
          throw failure("unexpected_queue", "owned receipt has queued predecessor");
        }
      }
      if (a.turnId === "" || !scope("turnId", a.turnId)) {
        throw failure("protocol_error", "receipt identity mismatch");
      }
      d.accepted = true;
    }
    const e = wrapper.event;
    if (e === undefined) {
      return;
    }
    if (runV2) {
      if (this.requireAcceptance && !d.accepted) {
        throw failure("protocol_error", "advertised owned receipt missing before activity");
      }
      d.runActivity = true;
      if (isString(e.type, "AGENT_APPROVAL_REQUEST")) {
        d.runApproval = true;
      } else if (isString(e.type, "AGENT_TURN_FINISHED")) {
        if (e.finished === undefined || e.finished === null || !isObject(e.finished)) {
          throw failure("protocol_error", "finished activity lacks valid payload");
        }
        if (!isString(own(e.finished, "status"), "TURN_COMPLETED")) {
          d.runUnsuccessful = true;
        }
      }
    }
    if (isString(e.type, "AGENT_ERROR")) {
      d.activityError = true;
    }
    if (!scope("sessionId", e.sessionId) || !scope("turnId", e.turnId)) {
      throw failure("protocol_error", "event identity mismatch");
    }
    if (
      isString(e.type, "AGENT_COMPLETION") &&
      e.completion !== undefined &&
      e.completion !== null
    ) {
      if (
        e.sessionId !== d.sessionId ||
        e.turnId === "" ||
        e.turnId !== d.turnId ||
        !isObject(e.completion)
      ) {
        throw failure("protocol_error", "completion payload scope/type mismatch");
      }
      if (d.completion) {
        throw failure("protocol_error", "duplicate completion");
      }
      d.completion = true;
    }
  }

  /** Validates end-of-stream evidence against the exit code (Go Decoder.Finish). */
  finish(exit: number): void {
    const d = this.#s;
    const p = this.protocol;
    const v = this.version;
    if (!d.terminal || d.last === undefined) {
      switch (p) {
        case ATTACH:
        case OBSERVE:
          throw failure("incomplete_stream", "open observation ended unexpectedly");
        case "obey.session.create":
          throw failure("indeterminate_creation", "creation terminal missing");
        case SEND:
          throw failure("indeterminate_acceptance", "send terminal/receipt missing");
      }
      throw failure("protocol_error", "terminal missing");
    }
    const last = d.last;
    if (last.status === "completed") {
      if (!(p === RUN && v === 1)) {
        if (p === RUN) {
          if (last.cleanup === "not_owned") {
            throw failure("protocol_error", "owned run cleanup missing");
          }
        } else if (last.cleanup !== "not_owned") {
          throw failure("protocol_error", "persistent/control cleanup ownership mismatch");
        }
      }
      if (exit !== 0) {
        throw failure("protocol_error", "completed terminal with nonzero exit");
      }
      for (const e of d.errors) {
        if (e.severity === "warning" || (p === RUN && v === 1 && e.code === "stop_session")) {
          continue;
        }
        throw failure("protocol_error", "completed terminal contradicts error");
      }
      switch (p) {
        case RUN:
          if (v === 2 && d.runApproval) {
            throw failure("approval_required", "owned run cannot answer approval requests");
          }
          if (v === 2 && d.runUnsuccessful) {
            throw failure("daemon_error", "owned turn finished without completion");
          }
          if (d.activityError) {
            throw failure("daemon_error", "run completion contradicts an error activity");
          }
          if (
            !d.created ||
            !d.completion ||
            (v === 1 && !d.usage) ||
            (v === 2 &&
              (d.turnId === "" ||
                last.outcome !== "turn_completed" ||
                !d.runStateCompleted ||
                (this.requireAcceptance && !d.accepted)))
          ) {
            throw failure("protocol_error", "run completion evidence missing");
          }
          return;
        case "obey.session.create":
          if (!d.created || last.outcome !== "session_created") {
            throw failure("protocol_error", "creation evidence missing");
          }
          return;
        case SEND:
          if (!d.accepted) {
            throw failure("indeterminate_acceptance", "typed receipt missing");
          }
          if (last.outcome === "turn_completed") {
            if (!d.completion && !proofValid(d.retained)) {
              throw failure(
                "protocol_error",
                "matching completion or retained latest-attempt proof missing",
              );
            }
          } else if (last.outcome !== "accepted") {
            throw failure("protocol_error", "invalid send outcome");
          }
          return;
        case OBSERVE:
          if (
            last.outcome !== "observed" ||
            !d.payloads.has("local.v1.ListRecentActivityResponse")
          ) {
            throw failure("protocol_error", "finite observation evidence missing");
          }
          return;
        default: {
          const expected = RPC_EVIDENCE[p];
          if (expected === undefined) {
            throw failure("protocol_error", "unexpected successful open stream terminal");
          }
          if (last.outcome !== "rpc_completed" || !d.payloads.has(expected)) {
            throw failure("protocol_error", "RPC evidence missing");
          }
          return;
        }
      }
    }
    if (exit === 0) {
      throw failure("protocol_error", "failed terminal with zero exit");
    }
    for (const e of d.errors) {
      if (e.severity !== "warning") {
        throw new ProtocolFailure(e.code, e.message, { record: e });
      }
    }
    if (last.status === "canceled") {
      throw failure("canceled", "observation detached");
    }
    throw failure("daemon_error", "failed invocation");
  }
}

interface TurnSnapshot {
  id: string;
  session: string;
  camp: string;
  status: JsonValue | undefined;
  attempt: { id: string; turn: string; state: JsonValue | undefined; number: bigint } | undefined;
}

function turnSnapshot(payload: JsonObject | undefined, withNumber: boolean): TurnSnapshot {
  const turn = obj(payload, "turn");
  const attempt = obj(turn, "latest_attempt");
  return {
    id: str(turn, "id"),
    session: str(turn, "session_id"),
    camp: str(turn, "campaign_id"),
    status: turn === undefined ? undefined : own(turn, "status"),
    attempt:
      attempt === undefined
        ? undefined
        : {
            id: str(attempt, "id"),
            turn: str(attempt, "turn_id"),
            state: own(attempt, "state"),
            number: withNumber ? flexibleInt(attempt, "attempt_number", "int64") : 0n,
          },
  };
}

/**
 * Fresh owned run v2 never reconnects or replays a mutation. Its live event has no attempt
 * ID, so only the original single completed attempt can corroborate it.
 */
function runState(d: State, r: Envelope): void {
  const t = shaped("invalid run completed state", () => turnSnapshot(r.payloadValue, true));
  if (t.id === "" || t.id !== d.turnId || t.session !== d.sessionId || t.camp !== d.campId) {
    throw failure("protocol_error", "run state scope mismatch");
  }
  d.runStateCompleted =
    isString(t.status, "TURN_COMPLETED") &&
    t.attempt !== undefined &&
    t.attempt.id !== "" &&
    t.attempt.turn === t.id &&
    t.attempt.number === 1n &&
    isString(t.attempt.state, "TURN_ATTEMPT_COMPLETED");
}

/**
 * CLI send --wait preserves typed authoritative state and raw transcript pages; it need not
 * fabricate a live AgentCompletion for an already-completed turn.
 */
function retainedEvent(d: State, r: Envelope): void {
  if (r.payloadType === "local.v1.GetTurnResponse") {
    const t = shaped("invalid retained turn state", () => turnSnapshot(r.payloadValue, false));
    if (t.id !== d.turnId || t.session !== d.sessionId || t.camp !== d.campId) {
      throw failure("protocol_error", "retained state identity mismatch");
    }
    d.retained = { ...NO_PROOF };
    if (
      isString(t.status, "TURN_COMPLETED") &&
      t.attempt !== undefined &&
      t.attempt.id !== "" &&
      t.attempt.turn === d.turnId &&
      isString(t.attempt.state, "TURN_ATTEMPT_COMPLETED")
    ) {
      d.retained = { ...NO_PROOF, completed: true, attempt: t.attempt.id };
    }
    return;
  }
  if (!d.retained.completed || r.highWaterSequence === undefined || r.highWaterSequence === 0n) {
    return;
  }
  const high = r.highWaterSequence;
  if (d.retained.high !== 0n && d.retained.high !== high) {
    throw failure("protocol_error", "retained high-water changed");
  }
  d.retained.high = high;
  const entries = shaped("invalid retained transcript page", () => {
    const page = obj(r.payloadValue, "page");
    str(page, "next_cursor");
    return arr(r.payloadValue, "entries");
  });
  for (const raw of entries) {
    const row = shaped("invalid retained transcript entry", () => {
      const entry = raw === null ? {} : raw;
      if (!isObject(entry)) {
        throw new Error("entry is not an object");
      }
      return {
        id: str(entry, "id"),
        camp: str(entry, "campaign_id"),
        session: str(entry, "session_id"),
        turn: str(entry, "turn_id"),
        attempt: str(entry, "attempt_id"),
        kind: str(entry, "kind"),
        activity: own(entry, "activity_type"),
        sequence: flexibleInt(entry, "sequence_number", "uint64"),
        rest: [
          str(entry, "timestamp"),
          str(entry, "actor"),
          str(entry, "content"),
          str(entry, "tool_name"),
          str(entry, "tool_call_id"),
          str(entry, "error"),
          str(entry, "metadata_json"),
          optBool(entry, "success"),
        ],
      };
    });
    if (
      row.id === "" ||
      row.camp !== d.campId ||
      row.session !== d.sessionId ||
      row.turn !== d.turnId ||
      row.attempt !== d.retained.attempt
    ) {
      throw failure("protocol_error", "retained entry scope/attempt mismatch");
    }
    const seq = row.sequence;
    if (seq === 0n || seq <= d.retained.last) {
      throw failure("protocol_error", "retained sequence did not advance");
    }
    d.retained.last = seq;
    if (seq > high) {
      continue;
    }
    if (seq === high) {
      d.retained.boundary = true;
    }
    if (row.kind === "completion" && isString(row.activity, "AGENT_COMPLETION")) {
      d.retained.completion = true;
    }
  }
}
