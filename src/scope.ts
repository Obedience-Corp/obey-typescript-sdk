import { type ErrorPatch, isObeyError, ObeyError, withFields } from "./core/errors.ts";
import { ProtocolFailure } from "./core/failure.ts";
import { goTrimSpace } from "./core/text.ts";
import type { SessionRef, TurnRef } from "./core/types.ts";
import { compact } from "./core/values.ts";

/** Go TurnRef with every field optional past the session: the identity an operation targets. */
export interface Scope {
  readonly campId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly clientRef?: string | undefined;
}

function sessionOf(ref: Scope): SessionRef | undefined {
  return ref.campId === "" && ref.sessionId === ""
    ? undefined
    : { campId: ref.campId, sessionId: ref.sessionId };
}

const nonEmpty = (value: string | undefined) => (value === "" ? undefined : value);

export interface ScopeFields {
  readonly session: SessionRef | undefined;
  readonly turnId: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly clientRef: string | undefined;
}

/** The identity fields of an error for `ref`. Absent values clear the error's fields, as in Go. */
export function scopeFields(ref: Scope): ScopeFields {
  return {
    session: sessionOf(ref),
    turnId: nonEmpty(ref.turnId),
    idempotencyKey: nonEmpty(ref.idempotencyKey),
    clientRef: nonEmpty(ref.clientRef),
  };
}

/**
 * Go scopeError: the error with its identity replaced by `ref`. Anything that is not an
 * ObeyError becomes command_error, or the code a ProtocolFailure carries.
 */
export function scopeError(error: unknown, ref: Scope, operation = ""): ObeyError {
  if (isObeyError(error)) {
    return withFields(error, scopeFields(ref));
  }
  return new ObeyError(
    compact({
      code: error instanceof ProtocolFailure ? error.code : "command_error",
      operation,
      message: error instanceof Error ? error.message : undefined,
      cause: error,
      rawRecord: error instanceof ProtocolFailure ? error.rawRecord : undefined,
      ...scopeFields(ref),
    }),
  );
}

/** An error with `code` for `ref`, whose cause is `message` (Go `&Error{Cause: errors.New}`). */
export function scopedError(
  code: string,
  operation: string,
  ref: Scope,
  message: string,
  extra: Omit<ErrorPatch, "code" | "operation"> = {},
): ObeyError {
  return new ObeyError(
    compact({
      code,
      operation,
      message,
      cause: causeFor(code, message),
      ...extra,
      ...scopeFields(ref),
    }),
  );
}

/** Go joins context.DeadlineExceeded or context.Canceled into timeout and canceled errors. */
export function causeFor(code: string, message: string, inner?: unknown): Error {
  const options = inner === undefined ? {} : { cause: inner };
  if (code === "timeout") {
    return new DOMException(message, { name: "TimeoutError", ...options });
  }
  if (code === "canceled") {
    return new DOMException(message, { name: "AbortError", ...options });
  }
  return new Error(message, options);
}

/** Go validateSessionRef. */
export function sessionRefProblem(ref: SessionRef): string | undefined {
  if (
    typeof ref !== "object" ||
    ref === null ||
    typeof ref.campId !== "string" ||
    typeof ref.sessionId !== "string" ||
    goTrimSpace(ref.campId) === "" ||
    goTrimSpace(ref.sessionId) === ""
  ) {
    return "camp and exact session IDs are required";
  }
  return undefined;
}

/** Go validateTurnRef. */
export function turnRefProblem(ref: TurnRef): string | undefined {
  const session = sessionRefProblem(ref);
  if (session !== undefined) {
    return session;
  }
  if (typeof ref.turnId !== "string" || goTrimSpace(ref.turnId) === "") {
    return "exact turn ID is required";
  }
  for (const key of ["idempotencyKey", "clientRef"] as const) {
    if (ref[key] !== undefined && typeof ref[key] !== "string") {
      return `${key} must be a string`;
    }
  }
  return undefined;
}

/** A frozen copy of the identity fields of `ref`, dropping anything else a caller passed. */
export function copyTurnRef(ref: Scope & { readonly turnId: string }): TurnRef {
  return Object.freeze(
    compact({
      campId: ref.campId,
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      idempotencyKey: nonEmpty(ref.idempotencyKey),
      clientRef: nonEmpty(ref.clientRef),
    }),
  ) as TurnRef;
}

export function copySessionRef(ref: SessionRef): SessionRef {
  return Object.freeze({ campId: ref.campId, sessionId: ref.sessionId });
}

/** Go fullUUID. */
export function fullUUID(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
    value,
  );
}
