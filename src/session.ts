import { randomBytes } from "node:crypto";
import {
  approvalResponse,
  cancelAcknowledgement,
  completedAttempt,
  controlResponse,
  decodeControlTurn,
  pendingApprovals,
  receiptIdentity,
  stopIdentity,
} from "./core/control.ts";
import { Decoder } from "./core/decoder.ts";
import { decodeEnvelope, type Envelope } from "./core/envelope.ts";
import { isValidated, ObeyError, type ObeyErrorInit, withFields } from "./core/errors.ts";
import { isObject, own } from "./core/json.ts";
import { decodeAcceptance, decodeCancelledTimer, decodeTimers } from "./core/payload.ts";
import { goTrimSpace, utf8Length } from "./core/text.ts";
import { decodeTranscriptPage, type Located, rawOf } from "./core/transcript.ts";
import { decodeTurn, decodeTurnState, waitDisposition } from "./core/turn.ts";
import type {
  Acceptance,
  Approval,
  ApprovalDecision,
  Diagnostic,
  Result,
  SessionRef,
  Timer,
  TranscriptPage,
  TurnRef,
  TurnState,
  TurnStatus,
  Usage,
} from "./core/types.ts";
import { compact, deepFreeze, nonEmpty } from "./core/values.ts";
import { type EventStream, startEventStream } from "./events.ts";
import type { Ops } from "./ops.ts";
import { type CallOptions, invalid, signalOf, timing } from "./options.ts";
import { AttachmentError, validateSendFiles } from "./process/attachments.ts";
import type { ChildHandle } from "./process/runner.ts";
import {
  copySessionRef,
  copyTurnRef,
  type Scope,
  scopedError,
  scopeError,
  sessionRefProblem,
  turnRefProblem,
} from "./scope.ts";

export interface SendOptions extends CallOptions {
  /** Persists on the session. `stop` is not a mode: use `session.stop()`. */
  readonly mode?: string;
  /** Applies only to this accepted turn. */
  readonly model?: string;
  readonly clientRef?: string;
  /** Generated (16 random bytes, hex) before spawning when absent. Persist your own to survive a crash. */
  readonly idempotencyKey?: string;
  readonly files?: readonly string[];
}

export interface TranscriptOptions extends CallOptions {
  readonly cursor?: string;
  readonly pageSize?: number;
}

export interface AttachOptions extends CallOptions {
  readonly fromSequence?: bigint;
  readonly backfillLimit?: number;
  readonly noBackfill?: boolean;
}

export interface CancelResult {
  /** The acknowledged disposition; the provider may still be exiting. */
  readonly status: TurnStatus;
  /** The scope-checked turn snapshot, when the daemon supplied one. */
  readonly state?: TurnState;
}

const SEND_MODES = new Set(["", "autonomous", "supervised", "plan", "discussion", "fest"]);
const DEFINITE_SEND = new Set([
  "invalid_input",
  "invalid_options",
  "unsupported_protocol",
  "unsupported_capability",
  "daemon_unavailable",
  "daemon_error",
  "not_found",
  "scope_mismatch",
  "undelivered_note",
]);
const KNOWN_SEND = new Set([
  ...DEFINITE_SEND,
  "protocol_error",
  "incomplete_stream",
  "timeout",
  "canceled",
  "command_error",
  "output_limit",
  "indeterminate_acceptance",
]);
const DEFINITE_APPROVAL = new Set([
  "approval_expired",
  "approval_resolved",
  "stale_call",
  "scope_mismatch",
  "not_found",
  "unsupported_capability",
  "invalid_input",
]);
const ZERO_USAGE: Usage = Object.freeze({
  inputTokens: 0n,
  outputTokens: 0n,
  cachedTokens: 0n,
  latencyMs: 0,
});
/** Go Wait never sets Result.Protocol; the zero value says the result is not a run record. */
const NO_PROTOCOL = Object.freeze({ name: "", version: 0 });

function utf8(text: string): number {
  return utf8Length(text);
}

function optionalString(options: object, key: string, operation: string): string {
  const value: unknown = (options as Record<string, unknown>)[key];
  if (value !== undefined && typeof value !== "string") {
    throw invalid(operation, `${key} must be a string`);
  }
  return value ?? "";
}

/** Go prepareSendOptions; returns the problem, if any, alongside the key that names the send. */
function prepareSend(options: SendOptions | undefined): {
  readonly key: string;
  readonly clientRef: string;
  readonly mode: string;
  readonly model: string;
  readonly files: readonly string[];
  readonly problem: string | undefined;
} {
  const o: SendOptions = options ?? {};
  const key =
    optionalString(o, "idempotencyKey", "session.send") || randomBytes(16).toString("hex");
  const clientRef = optionalString(o, "clientRef", "session.send");
  const mode = optionalString(o, "mode", "session.send");
  const model = optionalString(o, "model", "session.send");
  const files: unknown = o.files;
  if (files !== undefined && (!Array.isArray(files) || files.some((f) => typeof f !== "string"))) {
    throw invalid("session.send", "files must be an array of strings");
  }
  let problem: string | undefined;
  if (utf8(key) > 128 || goTrimSpace(key) !== key || key.includes("\u0000")) {
    problem = "invalid idempotency key: at most 128 bytes, no edge whitespace/NUL";
  } else if (utf8(clientRef) > 64 || clientRef.includes("\u0000")) {
    problem = "client reference must fit 64 bytes without NUL";
  } else if (model.includes("\u0000") || (model !== "" && goTrimSpace(model) === "")) {
    problem = "invalid model override";
  } else if (!SEND_MODES.has(mode)) {
    if (!mode.startsWith("vendor:")) {
      problem = "unsupported send mode; use the explicit control API for stop";
    } else {
      const parts = mode.slice("vendor:".length).split("/");
      const vendor = parts[0] ?? "";
      const name = parts.slice(1).join("/");
      if (parts.length < 2 || vendor === "" || name === "" || mode.includes("\u0000")) {
        problem = "invalid vendor mode";
      }
    }
  }
  return {
    key,
    clientRef,
    mode,
    model,
    files: [...((files as string[] | undefined) ?? [])],
    problem,
  };
}

/** Go Session.transcript; `newest` reads newest first, as Turn.wait does to find its boundary. */
async function readTranscript(
  ops: Ops,
  ref: SessionRef,
  cursor: string,
  pageSize: number,
  newest: boolean,
  signal: AbortSignal | undefined,
): Promise<TranscriptPage> {
  const scope: Scope = ref;
  const problem = sessionRefProblem(ref);
  if (problem !== undefined) {
    throw scopedError("invalid_input", "session.transcript", scope, problem);
  }
  if (cursor.includes("\u0000")) {
    throw scopedError("invalid_input", "session.transcript", scope, "cursor contains NUL");
  }
  const args = ["session", "transcript", `id:${ref.sessionId}`];
  if (pageSize !== 0) {
    args.push("--limit", String(pageSize));
  }
  if (cursor !== "") {
    args.push("--cursor", cursor);
  }
  if (newest) {
    args.push("--newest-first");
  }
  const text = await ops.readJSON(args, "session.transcript", scope, signal);
  try {
    return decodeTranscriptPage(text, ref);
  } catch (error) {
    throw scopeError(error, scope, "session.transcript");
  }
}

function uint32Option(value: unknown, name: string, operation: string): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw invalid(operation, `${name} must be an integer from 0 to 4294967295`);
  }
  return value;
}

/** Go controlPreflight: the protocol, then the daemon features, both scoped to `ref`. */
async function controlPreflight(
  ops: Ops,
  key: string,
  name: string,
  ref: Scope,
  features: readonly string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await ops.requireProtocol(key, name, 1, signal);
    await ops.requireFeatures(features, signal);
  } catch (error) {
    throw scopeError(error, ref);
  }
}

/**
 * A session in the daemon's ledger. It belongs to the daemon and outlives this client and
 * process; only `stop()` ends it. Obtain one from `createSession` or `openSession`.
 */
export class Session {
  readonly ref: SessionRef;
  readonly #ops: Ops;

  /** @internal Created by ObeyClient. */
  constructor(ops: Ops, ref: SessionRef) {
    this.#ops = ops;
    this.ref = copySessionRef(ref);
  }

  /**
   * Submits one prompt as a durable turn and resolves once the daemon accepts it; queued is
   * success, not completion. A failure after acceptance rejects with the turn ID, the key
   * and, when one validated, the receipt as `acceptance`; it is never retried.
   */
  async send(prompt: string, options?: SendOptions): Promise<Turn> {
    const ops = this.#ops;
    const signal = signalOf(options, "session.send");
    ops.checkOpen();
    if (typeof prompt !== "string") {
      throw invalid("session.send", "prompt must be a string");
    }
    const opts = prepareSend(options);
    const ref: Scope = {
      campId: this.ref.campId,
      sessionId: this.ref.sessionId,
      idempotencyKey: opts.key,
      clientRef: opts.clientRef,
    };
    let problem: unknown = opts.problem ?? sessionRefProblem(this.ref);
    if (problem === undefined && goTrimSpace(prompt) === "") {
      problem = "prompt is required";
    }
    if (problem === undefined) {
      try {
        await validateSendFiles(prompt, opts.files, ops.cwd, signal);
      } catch (error) {
        problem = error;
      }
    }
    if (problem !== undefined) {
      const aborted = signal?.aborted === true;
      const timeout = aborted && (signal?.reason as { name?: unknown })?.name === "TimeoutError";
      throw scopedError(
        aborted ? (timeout ? "timeout" : "canceled") : "invalid_input",
        "session.send",
        ref,
        problem instanceof Error ? problem.message : String(problem),
        aborted
          ? { cause: signal?.reason }
          : problem instanceof AttachmentError
            ? { cause: problem.cause ?? problem }
            : {},
      );
    }
    try {
      await ops.requireProtocol("session_send", "obey.session.send", 1, signal);
      const features = ["chat_surfaces", "durable_turns", "send_acceptance"];
      if (opts.model !== "") {
        features.push("per_turn_model");
      }
      await ops.requireFeatures(features, signal);
    } catch (error) {
      throw scopeError(error, ref);
    }
    const args = [
      "session",
      "send",
      this.ref.sessionId,
      "--campaign",
      this.ref.campId,
      "--input",
      "-",
      "--json",
      "--protocol-version",
      "1",
      "--idempotency-key",
      opts.key,
    ];
    for (const [flag, value] of [
      ["--client-ref", opts.clientRef],
      ["--mode", opts.mode],
      ["--model", opts.model],
    ] as const) {
      if (value !== "") {
        args.push(flag, value);
      }
    }
    for (const path of opts.files) {
      args.push("--file", path);
    }
    const call = await ops.machineCall(
      {
        args,
        stdin: new TextEncoder().encode(prompt),
        operation: "session.send",
        name: "obey.session.send",
        ref,
      },
      signal,
    );
    let callError = call.error;
    let turnRef: Scope = ref;
    let receipt: Acceptance | undefined;
    for (const record of call.records) {
      if (record.type !== "event" || record.payloadType !== "local.v1.SendMessageResponse") {
        continue;
      }
      const identity = receiptIdentity(
        record,
        this.ref.campId,
        this.ref.sessionId,
        opts.key,
        opts.clientRef,
      );
      if (identity === "") {
        continue;
      }
      turnRef = { ...ref, turnId: identity };
      let parsed: ReturnType<typeof decodeAcceptance>;
      try {
        parsed = decodeAcceptance({
          value: record.payloadValue,
          text: record.raw,
          path: ["payload"],
        });
        if (record.turnId !== identity) {
          throw new Error("receipt envelope turn scope missing");
        }
      } catch (cause) {
        callError ??= new ObeyError({
          code: "protocol_error",
          operation: "session.send",
          rawRecord: record.raw,
          cause,
        });
        continue;
      }
      receipt = deepFreeze(
        compact({
          ref: copyTurnRef({ ...turnRef, turnId: identity }),
          status: parsed.status,
          queuePosition: parsed.status === "TURN_QUEUED" ? (parsed.queuePosition ?? 0) : undefined,
          deduplicated: parsed.deduplicated,
          raw: parsed.raw,
        }),
      ) as Acceptance;
    }
    if (callError === undefined) {
      const last = call.records.at(-1);
      if (receipt === undefined || last === undefined || last.outcome !== "accepted") {
        callError = new ObeyError({
          code: "indeterminate_acceptance",
          operation: "session.send",
          message: "acceptance-only result missing",
        });
      }
    }
    if (callError !== undefined) {
      throw sendFailure(turnRef, receipt, callError);
    }
    return new Turn(ops, copyTurnRef({ ...turnRef, turnId: turnRef.turnId as string }), receipt);
  }

  /** One page of the retained transcript. */
  async transcript(options?: TranscriptOptions): Promise<TranscriptPage> {
    const signal = signalOf(options, "session.transcript");
    this.#ops.checkOpen();
    const cursor = optionalString(options ?? {}, "cursor", "session.transcript");
    const pageSize = uint32Option(options?.pageSize, "pageSize", "session.transcript");
    return readTranscript(this.#ops, this.ref, cursor, pageSize, false, signal);
  }

  /**
   * Follows the session's activity: backfill, an attach marker, then live events. The stream
   * ends when the signal aborts or `close()` is called; closing detaches only.
   */
  async attach(options?: AttachOptions): Promise<EventStream> {
    const ops = this.#ops;
    const signal = signalOf(options, "session.attach");
    ops.checkOpen();
    const scope: Scope = this.ref;
    const from = options?.fromSequence;
    if (
      from !== undefined &&
      (typeof from !== "bigint" || from < 0n || from > 0xffff_ffff_ffff_ffffn)
    ) {
      throw invalid("session.attach", "fromSequence must be a uint64 bigint");
    }
    const backfill = uint32Option(options?.backfillLimit, "backfillLimit", "session.attach");
    if (options?.noBackfill !== undefined && typeof options.noBackfill !== "boolean") {
      throw invalid("session.attach", "noBackfill must be a boolean");
    }
    const problem = sessionRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", "session.attach", scope, problem);
    }
    try {
      await ops.requireProtocol("session_attach", "obey.session.attach", 1, signal);
      await ops.requireFeatures(["chat_surfaces"], signal);
    } catch (error) {
      throw scopeError(error, scope);
    }
    const args = [
      "session",
      "attach",
      `id:${this.ref.sessionId}`,
      "--campaign",
      this.ref.campId,
      "--json",
      "--protocol-version",
      "1",
    ];
    if (from !== undefined && from !== 0n) {
      args.push("--from-seq", from.toString());
    }
    if (backfill !== 0) {
      args.push("--backfill-limit", String(backfill));
    }
    if (options?.noBackfill === true) {
      args.push("--no-backfill");
    }
    return startEventStream(ops, {
      args,
      name: "obey.session.attach",
      camp: this.ref.campId,
      requested: this.ref.sessionId,
      filters: undefined,
      from: from ?? 0n,
      signal,
    });
  }

  /** A snapshot of the session's pending approvals. Nothing is decided. */
  async pendingApprovals(options?: CallOptions): Promise<Approval[]> {
    const signal = signalOf(options, "session.approvals");
    this.#ops.checkOpen();
    const scope: Scope = this.ref;
    const problem = sessionRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", "session.approvals", scope, problem);
    }
    const text = await this.#ops.readJSON(
      ["session", "approvals", "--session", this.ref.sessionId],
      "session.approvals",
      scope,
      signal,
    );
    try {
      return pendingApprovals(text, this.ref);
    } catch (error) {
      throw scopeError(error, scope, "session.approvals");
    }
  }

  /**
   * Pending timers the session's model set, soonest first. Sessions created with the same
   * `timerOwner` share them. Needs an Obey that reports the session_timers protocol.
   */
  async timers(options?: CallOptions): Promise<Timer[]> {
    const text = await this.#timerRead(
      "session.timers",
      ["session", "timers", `id:${this.ref.sessionId}`],
      options,
    );
    try {
      return decodeTimers(text);
    } catch (error) {
      throw scopeError(error, this.ref, "session.timers");
    }
  }

  /** Cancels the pending timer numbered `timerId` and returns it; an unknown number is not_found. */
  async cancelTimer(timerId: string, options?: CallOptions): Promise<Timer> {
    const id = typeof timerId === "string" ? goTrimSpace(timerId) : "";
    if (id === "" || id.includes("\u0000") || id.includes("\n")) {
      signalOf(options, "session.cancel_timer");
      throw scopedError("invalid_input", "session.cancel_timer", this.ref, "timer ID is required");
    }
    const text = await this.#timerRead(
      "session.cancel_timer",
      ["session", "cancel-timer", `id:${this.ref.sessionId}`, id],
      options,
    );
    try {
      return decodeCancelledTimer(text);
    } catch (error) {
      throw scopeError(error, this.ref, "session.cancel_timer");
    }
  }

  /** Go Session.timerRead: open client, exact ref, session_timers v1, then a machine read. */
  async #timerRead(
    operation: string,
    args: string[],
    options: CallOptions | undefined,
  ): Promise<string> {
    const signal = signalOf(options, operation);
    this.#ops.checkOpen();
    const scope: Scope = this.ref;
    const problem = sessionRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", operation, scope, problem);
    }
    try {
      await this.#ops.requireProtocol("session_timers", "obey.session.timers", 1, signal);
    } catch (error) {
      throw scopeError(error, scope);
    }
    return this.#ops.readJSON(args, operation, scope, signal);
  }

  /**
   * Sends one explicit decision. A rejection with `decisionIndeterminate` means the decision
   * may have been applied: inspect pending approvals rather than retrying.
   */
  async respondApproval(decision: ApprovalDecision, options?: CallOptions): Promise<void> {
    const ops = this.#ops;
    const signal = signalOf(options, "session.approve");
    ops.checkOpen();
    const scope: Scope = this.ref;
    const problem = sessionRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", "session.approve", scope, problem);
    }
    if (
      typeof decision !== "object" ||
      decision === null ||
      typeof decision.callId !== "string" ||
      typeof decision.approve !== "boolean" ||
      (decision.reason !== undefined && typeof decision.reason !== "string")
    ) {
      throw invalid("session.approve", "decision needs callId, approve and an optional reason");
    }
    const reason = decision.reason ?? "";
    if (
      goTrimSpace(decision.callId) === "" ||
      decision.callId.includes("\u0000") ||
      reason.includes("\u0000")
    ) {
      throw scopedError(
        "invalid_input",
        "session.approve",
        scope,
        "exact call ID and NUL-free reason required",
      );
    }
    await controlPreflight(
      ops,
      "session_approve",
      "obey.session.approve",
      scope,
      ["chat_surfaces"],
      signal,
    );
    const args = [
      "session",
      "approve",
      decision.callId,
      "--session",
      this.ref.sessionId,
      "--campaign",
      this.ref.campId,
      "--json",
      "--protocol-version",
      "1",
    ];
    if (!decision.approve) {
      args.push("--deny");
    }
    if (reason !== "") {
      args.push("--reason", reason);
    }
    const call = await ops.machineCall(
      {
        args,
        operation: "session.approve",
        name: "obey.session.approve",
        ref: scope,
        expectedCall: decision.callId,
      },
      signal,
    );
    if (call.error !== undefined) {
      const typed = call.error;
      if (typed.callId !== undefined && typed.callId !== decision.callId) {
        throw withFields(typed, {
          code: "scope_mismatch",
          callId: decision.callId,
          decisionIndeterminate: true,
        });
      }
      const definite =
        isValidated(typed) && !typed.decisionIndeterminate && DEFINITE_APPROVAL.has(typed.code);
      throw withFields(typed, {
        callId: decision.callId,
        decisionIndeterminate:
          typed.decisionIndeterminate || (!definite && typed.exitCode !== undefined),
      });
    }
    for (const record of call.records) {
      if (record.callId !== "" && record.callId !== decision.callId) {
        throw scopedError(
          "scope_mismatch",
          "session.approve",
          scope,
          "approval response belongs to another call",
          {
            callId: decision.callId,
            decisionIndeterminate: true,
            rawRecord: record.raw,
          },
        );
      }
    }
    const response = controlResponse(call.records, "local.v1.RespondApprovalResponse");
    try {
      approvalResponse(response);
    } catch (cause) {
      throw scopedError("protocol_error", "session.approve", scope, "invalid approval response", {
        cause,
        callId: decision.callId,
        decisionIndeterminate: true,
        rawRecord: response === undefined ? undefined : responseText(response),
      });
    }
  }

  /**
   * Sends exactly one StopSession request for this session. The daemon cleans up the
   * provider processes it owns; no other session is touched.
   */
  async stop(options?: CallOptions): Promise<void> {
    const ops = this.#ops;
    const signal = signalOf(options, "session.stop");
    ops.checkOpen();
    const scope: Scope = this.ref;
    const problem = sessionRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", "session.stop", scope, problem);
    }
    await controlPreflight(
      ops,
      "session_stop",
      "obey.session.stop",
      scope,
      ["chat_surfaces"],
      signal,
    );
    const call = await ops.machineCall(
      {
        args: [
          "session",
          "stop",
          this.ref.sessionId,
          "--campaign",
          this.ref.campId,
          "--json",
          "--protocol-version",
          "1",
        ],
        operation: "session.stop",
        name: "obey.session.stop",
        ref: scope,
      },
      signal,
    );
    if (call.error !== undefined) {
      throw call.error;
    }
    const response = controlResponse(call.records, "local.v1.StopSessionResponse");
    let identity: SessionRef;
    try {
      identity = stopIdentity(response);
    } catch (cause) {
      throw scopedError("protocol_error", "session.stop", scope, "invalid stop response", {
        cause,
        rawRecord: response === undefined ? undefined : responseText(response),
      });
    }
    if (identity.sessionId !== this.ref.sessionId || identity.campId !== this.ref.campId) {
      throw scopedError(
        "scope_mismatch",
        "session.stop",
        scope,
        "stop response differs from exact target",
        {
          rawRecord: response === undefined ? undefined : responseText(response),
        },
      );
    }
  }
}

function responseText(node: Located): string | undefined {
  return nonEmpty(rawOf(node));
}

/** Go sendFailure: decides whether a failed send is definitely not accepted. */
function sendFailure(ref: Scope, receipt: Acceptance | undefined, cause: ObeyError): ObeyError {
  let turnId = ref.turnId ?? "";
  if (turnId === "") {
    turnId = cause.turnId ?? "";
  }
  let failure = scopeError(cause, { ...ref, turnId });
  let record: Envelope | undefined;
  if (failure.rawRecord !== undefined) {
    try {
      record = decodeEnvelope(failure.rawRecord, "obey.session.send", 1);
    } catch {
      record = undefined;
    }
  }
  if (turnId === "" && record !== undefined) {
    turnId = receiptIdentity(
      record,
      ref.campId,
      ref.sessionId,
      ref.idempotencyKey ?? "",
      ref.clientRef ?? "",
    );
  }
  let trusted = isValidated(failure);
  if (trusted) {
    trusted =
      record !== undefined &&
      record.type === "error" &&
      record.code === failure.code &&
      record.campId === ref.campId &&
      record.sessionId === ref.sessionId &&
      (record.idempotencyKey === "" || record.idempotencyKey === (ref.idempotencyKey ?? "")) &&
      (record.clientRef === "" || record.clientRef === (ref.clientRef ?? ""));
  }
  let definite =
    failure.exitCode === undefined &&
    (failure.operation === "start" || failure.code === "closed_client");
  if (trusted && DEFINITE_SEND.has(failure.code)) {
    definite = true;
  }
  if (turnId !== "" || failure.acceptanceIndeterminate) {
    definite = false;
  }
  const patch: { -readonly [K in keyof ObeyErrorInit]?: ObeyErrorInit[K] | undefined } = {
    turnId: nonEmpty(turnId),
    acceptance: receipt,
  };
  if (!definite) {
    const original = failure.code;
    const code = !trusted || KNOWN_SEND.has(original) ? "indeterminate_acceptance" : original;
    patch.acceptanceIndeterminate = true;
    patch.code = code;
    if (code !== original) {
      const diagnostic: Diagnostic = compact({
        code: original,
        message: cause.message,
        severity: "error",
        details: failure.rawRecord,
      });
      patch.diagnostics = [...failure.diagnostics, diagnostic];
    }
  }
  failure = withFields(failure, patch);
  return failure;
}

/**
 * One accepted durable turn. Obtain one from `session.send` or `client.openTurn`. Waiting
 * observes; it never cancels or retries the turn.
 */
export class Turn {
  readonly ref: TurnRef;
  readonly #ops: Ops;
  readonly #acceptance: Acceptance | undefined;

  /** @internal Created by Session.send and ObeyClient.openTurn. */
  constructor(ops: Ops, ref: TurnRef, acceptance: Acceptance | undefined) {
    this.#ops = ops;
    this.ref = copyTurnRef(ref);
    this.#acceptance = acceptance;
  }

  /** The send receipt, when this handle came from `send`. */
  get acceptance(): Acceptance | undefined {
    return this.#acceptance;
  }

  /** Reads the turn's authoritative state. */
  async state(options?: CallOptions): Promise<TurnState> {
    const signal = signalOf(options, "turn.show");
    this.#ops.checkOpen();
    return this.#state(signal);
  }

  async #state(signal: AbortSignal | undefined): Promise<TurnState> {
    const text = await this.#ops.readJSON(
      ["turn", "show", this.ref.turnId],
      "turn.show",
      this.ref,
      signal,
    );
    try {
      return decodeTurnState(text, this.ref);
    } catch (error) {
      throw scopeError(error, this.ref, "turn.show");
    }
  }

  /**
   * Waits for the turn's result (Go Turn.Wait): reads the turn, returns a retained result if
   * it completed, otherwise attaches and rereads after the attach marker, end of stream, or
   * a terminal record. Failed, canceled, recovery-required and historical turns reject with
   * `partial` holding what was read. Aborting the signal ends the wait only.
   */
  async wait(options?: CallOptions): Promise<Result> {
    const signal = signalOf(options, "turn.wait");
    this.#ops.checkOpen();
    const result: WaitResult = {
      text: "",
      session: { campId: this.ref.campId, sessionId: this.ref.sessionId },
      turnId: this.ref.turnId,
      usage: ZERO_USAGE,
      protocol: NO_PROTOCOL,
      poolMember: "",
      node: "",
      cleanup: "not_owned",
      diagnostics: [],
      requestedSessionId: this.ref.sessionId,
      observedSessionId: this.ref.sessionId,
    };
    try {
      const problem = turnRefProblem(this.ref);
      if (problem !== undefined) {
        throw scopedError("invalid_input", "turn.wait", this.ref, problem);
      }
      if (!(await this.#resolveWait(signal, result))) {
        await this.#watchWait(signal, result);
      }
    } catch (error) {
      throw withFields(scopeError(error, this.ref, "turn.wait"), { partial: finishResult(result) });
    }
    return finishResult(result);
  }

  #waitError(code: string, message: string): ObeyError {
    return scopedError(code, "turn.wait", this.ref, message);
  }

  /** Go resolveWait: true when the turn reached a state wait can report. */
  async #resolveWait(signal: AbortSignal | undefined, result: WaitResult): Promise<boolean> {
    const state = await this.#state(signal);
    result.usage = state.usage;
    const served = decodeTurn(state.raw).latestAttempt;
    result.poolMember = served?.poolMember ?? "";
    result.node = served?.node ?? "";
    const disposition = waitDisposition(state.raw, this.ref);
    if (disposition.action === "observe") {
      return false;
    }
    try {
      if (disposition.action === "fail") {
        throw this.#waitError(disposition.code, disposition.message);
      }
      await this.#retainedResult(signal, state, disposition.attemptId, result);
    } catch (error) {
      throw withWaitState(scopeError(error, this.ref, "turn.wait"), state);
    }
    return true;
  }

  #completedAttempt(state: TurnState): string {
    let attempt: ReturnType<typeof decodeTurn>["latestAttempt"];
    try {
      attempt = decodeTurn(state.raw).latestAttempt;
    } catch {
      throw this.#waitError("protocol_error", "invalid completed state");
    }
    const checked = completedAttempt(attempt, this.ref.turnId);
    if ("code" in checked) {
      throw this.#waitError(checked.code, checked.message);
    }
    return checked.attemptId;
  }

  /** Go retainedResult: the completed attempt's final content from the retained transcript. */
  async #retainedResult(
    signal: AbortSignal | undefined,
    state: TurnState,
    attempt: string,
    result: WaitResult,
  ): Promise<void> {
    const ops = this.#ops;
    const session = { campId: this.ref.campId, sessionId: this.ref.sessionId };
    const cut = await readTranscript(ops, session, "", 1, true, signal);
    const newest = cut.entries[0];
    if (cut.entries.length !== 1 || newest === undefined || newest.sequence === 0n) {
      throw this.#waitError("result_unavailable", "completed target transcript is not retained");
    }
    const high = newest.sequence;
    result.highWaterSequence = high;
    result.outputSource = "retained_transcript";
    result.outputFidelity = "final_only";
    let previous = 0n;
    let cursor = "";
    let reached = false;
    let found = false;
    for (;;) {
      const page = await readTranscript(ops, session, cursor, 500, false, signal);
      for (const entry of page.entries) {
        if (entry.sequence === 0n || entry.sequence <= previous) {
          throw this.#waitError("protocol_error", "retained transcript sequence did not advance");
        }
        previous = entry.sequence;
        if (entry.sequence > high) {
          break;
        }
        if (entry.sequence === high) {
          reached = true;
        }
        if (
          entry.turnId === this.ref.turnId &&
          entry.attemptId === attempt &&
          entry.kind === "completion" &&
          entry.activityType === "AGENT_COMPLETION"
        ) {
          if (utf8(entry.content) > ops.limits.maxResultBytes) {
            throw this.#waitError(
              "output_limit",
              "retained final content exceeds configured limit",
            );
          }
          result.text = entry.content;
          found = true;
        }
      }
      if (reached || previous > high || !page.hasMore) {
        break;
      }
      const next = page.nextCursor ?? "";
      if (page.entries.length === 0 || next === "" || next === cursor) {
        throw this.#waitError("protocol_error", "retained transcript cursor did not advance");
      }
      cursor = next;
    }
    if (!reached) {
      throw this.#waitError("result_unavailable", "captured transcript boundary disappeared");
    }
    if (!found) {
      throw this.#waitError(
        "result_unavailable",
        "latest successful attempt completion is not retained",
      );
    }
    const latest = await this.#state(signal);
    const latestAttempt = this.#completedAttempt(latest);
    if (latest.status !== "TURN_COMPLETED" || latestAttempt !== attempt) {
      throw this.#waitError(
        "result_unavailable",
        "target latest attempt changed while reading retained result",
      );
    }
    void state;
    result.usage = latest.usage;
  }

  /**
   * Go watchWait: attach and reread the turn on a poll, after the attach marker, and after a
   * terminal or error record. The attach child is the only record consumer and is always
   * drained and reaped before returning.
   */
  async #watchWait(signal: AbortSignal | undefined, result: WaitResult): Promise<void> {
    const ops = this.#ops;
    await ops.requireProtocol("session_attach", "obey.session.attach", 1, signal);
    const watch = new AbortController();
    const onAbort = () => watch.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let establishment: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () =>
        watch.abort(
          new DOMException(
            `attach exceeded ${timing.unaryTimeoutMs} ms before its marker`,
            "TimeoutError",
          ),
        ),
      timing.unaryTimeoutMs,
    );
    const stopEstablishment = () => {
      clearTimeout(establishment);
      establishment = undefined;
    };
    let child: ChildHandle;
    try {
      child = await ops.start(
        [
          "session",
          "attach",
          `id:${this.ref.sessionId}`,
          "--campaign",
          this.ref.campId,
          "--json",
          "--protocol-version",
          "1",
          "--backfill-limit",
          "500",
        ],
        watch.signal,
      );
    } catch (error) {
      stopEstablishment();
      signal?.removeEventListener("abort", onAbort);
      throw error;
    }
    let pending: Promise<string | undefined> | undefined;
    let pendingWin: Promise<{ kind: "record"; raw: string | undefined }> | undefined;
    let tickWin: Promise<{ kind: "tick"; raw: undefined }> | undefined;
    let primary: unknown;
    let failed = false;
    const poll = new Poller(timing.pollIntervalMs);
    const abortWin = new Promise<{ kind: "abort"; raw: undefined }>((resolve) => {
      const fire = () => resolve({ kind: "abort", raw: undefined });
      if (watch.signal.aborted) {
        fire();
      } else {
        watch.signal.addEventListener("abort", fire, { once: true });
      }
    });
    try {
      const decoder = new Decoder({ protocol: "obey.session.attach", version: 1 });
      for (;;) {
        if (pending === undefined) {
          pending = child.drainNext();
          pendingWin = pending.then((raw) => ({ kind: "record", raw }));
        }
        tickWin ??= poll.next().then(() => {
          tickWin = undefined;
          return { kind: "tick", raw: undefined };
        });
        const winner = await Promise.race([
          pendingWin as Promise<{ kind: "record"; raw: string | undefined }>,
          tickWin,
          abortWin,
        ]);
        if (winner.kind === "abort") {
          await drain(child, pending);
          pending = undefined;
          throw ops.invocationError("turn.wait", await child.wait());
        }
        if (winner.kind === "tick") {
          if (await this.#resolveWait(signal, result)) {
            return;
          }
          continue;
        }
        pending = undefined;
        pendingWin = undefined;
        const raw = winner.raw;
        if (raw === undefined) {
          if (await this.#resolveWait(signal, result)) {
            return;
          }
          const out = await child.wait();
          if (out.abort === undefined && out.outputLimit !== true && out.failure === undefined) {
            throw this.#waitError("incomplete_stream", "attach ended before target completed");
          }
          throw ops.invocationError("turn.wait", out);
        }
        let record: Envelope;
        try {
          record = decoder.add(raw);
        } catch (cause) {
          throw new ObeyError({
            code: "protocol_error",
            operation: "turn.wait",
            rawRecord: raw,
            cause,
          });
        }
        if (record.type === "terminal" || record.type === "error") {
          if (await this.#resolveWait(signal, result)) {
            return;
          }
        }
        if (this.#observation(record, result)) {
          stopEstablishment();
          if (await this.#resolveWait(signal, result)) {
            return;
          }
        }
      }
    } catch (error) {
      failed = true;
      primary = error;
      throw error;
    } finally {
      poll.stop();
      stopEstablishment();
      signal?.removeEventListener("abort", onAbort);
      if (!watch.signal.aborted) {
        watch.abort(new DOMException("wait finished", "AbortError"));
      }
      await drain(child, pending);
      const out = await child.wait();
      if (out.outputLimit === true) {
        // Go: the attach output limit is never masked by a result read on the side.
        if (!failed) {
          // biome-ignore lint/correctness/noUnsafeFinally: Go returns the limit error in place of success.
          throw ops.invocationError("turn.wait", out);
        }
        if (primary instanceof ObeyError) {
          // biome-ignore lint/correctness/noUnsafeFinally: Go enriches the primary error with the outcome.
          throw withFields(primary, { exitCode: out.exitCode, stderrTail: out.stderrTail });
        }
      }
    }
  }

  /** Go waitObservation: scope checks; true when the record is the backfill-complete marker. */
  #observation(r: Envelope, result: WaitResult): boolean {
    if (
      r.campId !== this.ref.campId ||
      r.requestedSessionId !== this.ref.sessionId ||
      r.sessionId === ""
    ) {
      throw this.#waitError(
        "scope_mismatch",
        "attach differs from requested original camp/session",
      );
    }
    const observed = r.observedSessionId === "" ? r.sessionId : r.observedSessionId;
    if (r.sessionId !== observed) {
      throw this.#waitError(
        "scope_mismatch",
        "attach outer session differs from resolved observation",
      );
    }
    result.observedSessionId = observed;
    if (r.type === "error") {
      throw new ObeyError(
        compact({
          code: r.code,
          operation: "turn.wait",
          message: r.message,
          rawRecord: r.raw,
          daemonCode: r.daemonCode,
          grpcCode: nonEmpty(r.grpcCode),
        }),
      );
    }
    if (r.type === "terminal") {
      throw this.#waitError("incomplete_stream", "attach ended before target completed");
    }
    if (r.type !== "event" || r.payloadType !== "local.v1.AttachSessionResponse") {
      return false;
    }
    const wrapper = r.payloadValue;
    if (wrapper === undefined && r.payload !== undefined && r.payload !== "null") {
      throw this.#waitError("protocol_error", "invalid attach wrapper");
    }
    const field = (name: string, keys: readonly string[]): Record<string, string> | undefined => {
      const v = wrapper === undefined ? undefined : own(wrapper, name);
      if (v === undefined || v === null) {
        return undefined;
      }
      if (!isObject(v)) {
        throw this.#waitError("protocol_error", "invalid attach wrapper");
      }
      const out: Record<string, string> = {};
      for (const key of keys) {
        const s = own(v, key);
        if (s !== undefined && s !== null && typeof s !== "string") {
          throw this.#waitError("protocol_error", "invalid attach wrapper");
        }
        out[key] = typeof s === "string" ? s : "";
      }
      return out;
    };
    const backfill = field("backfill", ["session_id", "campaign_id", "turn_id"]);
    const live = field("live", ["session_id", "turn_id"]);
    if (
      backfill !== undefined &&
      (backfill.session_id !== observed ||
        backfill.campaign_id !== this.ref.campId ||
        backfill.turn_id !== r.turnId)
    ) {
      throw this.#waitError("scope_mismatch", "attach backfill identity differs");
    }
    if (live !== undefined && (live.session_id !== observed || live.turn_id !== r.turnId)) {
      throw this.#waitError("scope_mismatch", "attach activity identity differs");
    }
    const marker = wrapper === undefined ? undefined : own(wrapper, "marker");
    if (marker === undefined || marker === null) {
      return false;
    }
    if (!isObject(marker)) {
      throw this.#waitError("protocol_error", "invalid attach marker");
    }
    return own(marker, "type") === "ATTACH_MARKER_TYPE_BACKFILL_COMPLETE";
  }

  /**
   * Explicitly cancels this turn. The acknowledgement may precede the provider's exit; an
   * ambiguous dispatch can still end as recovery_required.
   */
  async cancel(options?: CallOptions): Promise<CancelResult> {
    const ops = this.#ops;
    const signal = signalOf(options, "turn.cancel");
    ops.checkOpen();
    const problem = turnRefProblem(this.ref);
    if (problem !== undefined) {
      throw scopedError("invalid_input", "turn.cancel", this.ref, problem);
    }
    await controlPreflight(
      ops,
      "turn_cancel",
      "obey.turn.cancel",
      this.ref,
      ["chat_surfaces", "cancel_turn"],
      signal,
    );
    const call = await ops.machineCall(
      {
        args: [
          "turn",
          "cancel",
          this.ref.turnId,
          "--session",
          this.ref.sessionId,
          "--campaign",
          this.ref.campId,
          "--json",
          "--protocol-version",
          "1",
        ],
        operation: "turn.cancel",
        name: "obey.turn.cancel",
        ref: this.ref,
      },
      signal,
    );
    if (call.error !== undefined) {
      throw call.error;
    }
    const response = controlResponse(call.records, "local.v1.CancelTurnResponse");
    let ack: ReturnType<typeof cancelAcknowledgement>;
    try {
      ack = cancelAcknowledgement(response);
    } catch (cause) {
      throw scopedError(
        "protocol_error",
        "turn.cancel",
        this.ref,
        "invalid cancellation acknowledgement",
        {
          cause,
          rawRecord: response === undefined ? undefined : responseText(response),
        },
      );
    }
    if (ack.turn === undefined) {
      return Object.freeze({ status: ack.status });
    }
    try {
      return Object.freeze({ status: ack.status, state: decodeControlTurn(ack.turn, this.ref) });
    } catch (error) {
      throw scopeError(error, this.ref, "turn.cancel");
    }
  }
}

interface WaitResult {
  text: string;
  session: SessionRef;
  turnId: string;
  usage: Usage;
  poolMember: string;
  node: string;
  protocol: { readonly name: string; readonly version: number };
  cleanup: "not_owned";
  diagnostics: Diagnostic[];
  outputSource?: string;
  outputFidelity?: string;
  highWaterSequence?: bigint;
  requestedSessionId: string;
  observedSessionId: string;
}

function finishResult(result: WaitResult): Result {
  return deepFreeze(compact({ ...result, diagnostics: [...result.diagnostics] })) as Result;
}

/** Go withWaitState: keep the turn read and its own error text on the wait error. */
function withWaitState(error: ObeyError, state: TurnState): ObeyError {
  const patch: { rawRecord?: string; diagnostics?: Diagnostic[] } = {};
  if (error.rawRecord === undefined) {
    patch.rawRecord = state.raw;
  }
  if (state.errorCode !== undefined || state.errorMessage !== undefined) {
    patch.diagnostics = [
      ...error.diagnostics,
      { code: state.errorCode ?? "", message: state.errorMessage ?? "", severity: "error" },
    ];
  }
  return withFields(error, patch);
}

/** Drains a child to EOF so it can exit and be reaped; it is the sole consumer. */
async function drain(
  child: ChildHandle,
  pending: Promise<string | undefined> | undefined,
): Promise<void> {
  if (pending !== undefined && (await pending) === undefined) {
    return;
  }
  while ((await child.drainNext()) !== undefined) {
    // discard
  }
}

/** A fixed-rate tick like Go's time.Ticker: records arriving do not postpone it. */
class Poller {
  readonly #interval: number;
  #due: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #waiting: Promise<void> | undefined;

  constructor(interval: number) {
    this.#interval = interval;
    this.#due = Date.now() + interval;
  }

  next(): Promise<void> {
    this.#waiting ??= new Promise<void>((resolve) => {
      this.#timer = setTimeout(
        () => {
          this.#waiting = undefined;
          this.#timer = undefined;
          this.#due = Math.max(this.#due + this.#interval, Date.now());
          resolve();
        },
        Math.max(0, this.#due - Date.now()),
      );
    });
    return this.#waiting;
  }

  stop(): void {
    clearTimeout(this.#timer);
  }
}
