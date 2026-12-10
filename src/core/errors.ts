import type { Acceptance, Diagnostic, ProtocolVersion, Result, SessionRef } from "./types.ts";

/**
 * Stable SDK error codes shared with obey-go-sdk. The last five are emitted by the Go SDK's
 * decoder and wait logic though not listed in the shared design. Daemon and CLI codes pass
 * through unchanged.
 */
export type KnownObeyErrorCode =
  | "binary_not_found"
  | "canceled"
  | "closed_client"
  | "command_error"
  | "daemon_error"
  | "indeterminate_acceptance"
  | "indeterminate_creation"
  | "invalid_input"
  | "invalid_options"
  | "output_limit"
  | "protocol_error"
  | "scope_mismatch"
  | "stream_misuse"
  | "timeout"
  | "unsupported_capability"
  | "unsupported_protocol"
  | "incomplete_stream"
  | "approval_required"
  | "unexpected_queue"
  | "recovery_required"
  | "result_unavailable";

export type ObeyErrorCode = KnownObeyErrorCode | (string & {});

export interface ObeyErrorInit {
  readonly code: ObeyErrorCode;
  readonly operation: string;
  readonly message?: string;
  readonly cause?: unknown;
  readonly protocol?: ProtocolVersion;
  readonly session?: SessionRef;
  readonly turnId?: string;
  readonly idempotencyKey?: string;
  readonly clientRef?: string;
  readonly exitCode?: number;
  readonly daemonCode?: number;
  readonly grpcCode?: string;
  readonly stderrTail?: string;
  readonly diagnostics?: readonly Diagnostic[];
  readonly requestedSessionId?: string;
  readonly observedSessionId?: string;
  readonly targetTurnId?: string;
  readonly callId?: string;
  readonly decisionIndeterminate?: boolean;
  readonly acceptanceIndeterminate?: boolean;
  /** Exact source text of the record's details value. */
  readonly details?: string;
  readonly partial?: Result;
  /** The validated receipt of a send that failed after acceptance (Go returns it with the turn). */
  readonly acceptance?: Acceptance;
  readonly rawRecord?: string;
}

const BRAND = Symbol.for("@obedience-corp/obey-sdk/ObeyError");
const INITS = new WeakMap<object, ObeyErrorInit>();
const VALIDATED = new WeakSet<object>();

/** The one error class the SDK rejects with, discriminated by `code`. */
export class ObeyError extends Error {
  readonly code: ObeyErrorCode;
  readonly operation: string;
  declare readonly protocol?: ProtocolVersion;
  declare readonly session?: SessionRef;
  declare readonly turnId?: string;
  declare readonly idempotencyKey?: string;
  declare readonly clientRef?: string;
  declare readonly exitCode?: number;
  declare readonly daemonCode?: number;
  declare readonly grpcCode?: string;
  readonly stderrTail: string;
  readonly diagnostics: readonly Diagnostic[];
  declare readonly requestedSessionId?: string;
  declare readonly observedSessionId?: string;
  declare readonly targetTurnId?: string;
  declare readonly callId?: string;
  readonly decisionIndeterminate: boolean;
  readonly acceptanceIndeterminate: boolean;
  declare readonly details?: string;
  declare readonly partial?: Result;
  declare readonly acceptance?: Acceptance;
  declare readonly rawRecord?: string;

  constructor(init: ObeyErrorInit) {
    super(
      init.message === undefined
        ? `${init.operation}: ${init.code}`
        : `${init.operation}: ${init.code}: ${init.message}`,
      init.cause === undefined ? undefined : { cause: init.cause },
    );
    this.name = "ObeyError";
    this.code = init.code;
    this.operation = init.operation;
    this.stderrTail = init.stderrTail ?? "";
    this.diagnostics = Object.freeze([...(init.diagnostics ?? [])]);
    this.decisionIndeterminate = init.decisionIndeterminate ?? false;
    this.acceptanceIndeterminate = init.acceptanceIndeterminate ?? false;
    const optional = {
      protocol: init.protocol,
      session: init.session,
      turnId: init.turnId,
      idempotencyKey: init.idempotencyKey,
      clientRef: init.clientRef,
      exitCode: init.exitCode,
      daemonCode: init.daemonCode,
      grpcCode: init.grpcCode,
      requestedSessionId: init.requestedSessionId,
      observedSessionId: init.observedSessionId,
      targetTurnId: init.targetTurnId,
      callId: init.callId,
      details: init.details,
      partial: init.partial,
      acceptance: init.acceptance,
      rawRecord: init.rawRecord,
    };
    for (const [key, value] of Object.entries(optional)) {
      if (value !== undefined && value !== "") {
        Object.defineProperty(this, key, { value, enumerable: true });
      }
    }
    Object.defineProperty(this, BRAND, { value: true });
    INITS.set(this, { ...init });
    Object.freeze(this);
  }
}

/**
 * A copy of `error` with `patch` applied; a key present with `undefined` clears the field. Keeps
 * the mark of a validated CLI error record. Errors are frozen, so this is how Go's
 * copy-and-modify becomes TypeScript.
 */
export type ErrorPatch = { readonly [K in keyof ObeyErrorInit]?: ObeyErrorInit[K] | undefined };

export function withFields(error: ObeyError, patch: ErrorPatch): ObeyError {
  const next = new ObeyError({ ...(INITS.get(error) as ObeyErrorInit), ...patch } as ObeyErrorInit);
  if (VALIDATED.has(error)) {
    VALIDATED.add(next);
  }
  return next;
}

/** The init an error was built from, for copying fields Go reads off an *Error. */
export function initOf(error: ObeyError): ObeyErrorInit {
  return INITS.get(error) as ObeyErrorInit;
}

/** Go Error.validatedCLIRecord: the error was decoded from a validated CLI error record. */
export function markValidated(error: ObeyError): ObeyError {
  VALIDATED.add(error);
  return error;
}

export function isValidated(error: ObeyError): boolean {
  return VALIDATED.has(error);
}

/** Recognizes ObeyError instances from any loaded copy of this package. */
export function isObeyError(value: unknown): value is ObeyError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[BRAND] === true
  );
}

/**
 * Returns a structure JSON.stringify can serialize: every bigint becomes its decimal string.
 * Errors keep name, message, code and their own enumerable fields.
 */
export function toJSONSafe(value: unknown): unknown {
  return safe(value, new WeakSet());
}

function safe(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    throw new TypeError("toJSONSafe: cyclic structure");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => safe(item, seen));
    }
    const out: Record<string, unknown> = {};
    if (value instanceof Error) {
      out.name = value.name;
      out.message = value.message;
    }
    for (const [key, item] of Object.entries(value)) {
      out[key] = safe(item, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
