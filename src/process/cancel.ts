import type { ProcessOutcome } from "../core/result.ts";

/** Why a child was asked to stop. The first cause wins, as with Go's context cause. */
export type CancelCause =
  | { readonly kind: "abort"; readonly abort: "canceled" | "timeout"; readonly reason: unknown }
  | { readonly kind: "output_limit" }
  | { readonly kind: "failure"; readonly error: unknown };

/** next() was interrupted by cancellation before the child finished. */
export class CanceledRead extends Error {
  readonly reason: CancelCause;

  constructor(reason: CancelCause) {
    super("process canceled");
    this.name = "CanceledRead";
    this.reason = reason;
  }
}

export function abortCause(signal: AbortSignal): Extract<CancelCause, { kind: "abort" }> {
  const reason: unknown = signal.reason;
  const timeout =
    typeof reason === "object" &&
    reason !== null &&
    (reason as { name?: unknown }).name === "TimeoutError";
  return { kind: "abort", abort: timeout ? "timeout" : "canceled", reason };
}

/** The record side of one running child, as a stream consumes it. */
export interface RecordSource {
  next(): Promise<string | undefined>;
  drainNext(): Promise<string | undefined>;
  wait(): Promise<ProcessOutcome>;
  cancel(cause: CancelCause): void;
  close(): Promise<void>;
}
