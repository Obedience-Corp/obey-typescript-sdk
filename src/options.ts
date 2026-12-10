import { ObeyError } from "./core/errors.ts";
import { compact } from "./core/values.ts";
import { abortCause } from "./process/cancel.ts";

/**
 * Go unaryTimeout (finite commands and stream establishment) and turnPollInterval (turn.wait
 * rereads). Not exported from the package root; tests shorten or lengthen them.
 */
export const timing = { unaryTimeoutMs: 30_000, pollIntervalMs: 250 };

export interface CallOptions {
  readonly signal?: AbortSignal;
}

export function invalid(operation: string, message: string, cause?: unknown): ObeyError {
  return new ObeyError(compact({ code: "invalid_options", operation, message, cause }));
}

export function abortError(operation: string, signal: AbortSignal): ObeyError {
  const cause = abortCause(signal);
  return new ObeyError({ code: cause.abort, operation, cause: cause.reason });
}

export function signalOf(
  options: CallOptions | undefined,
  operation: string,
): AbortSignal | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (typeof options !== "object" || options === null) {
    throw invalid(operation, "options must be an object");
  }
  const signal: unknown = options.signal;
  if (signal === undefined) {
    return undefined;
  }
  if (!(signal instanceof AbortSignal)) {
    throw invalid(operation, "signal must be an AbortSignal");
  }
  if (signal.aborted) {
    throw abortError(operation, signal);
  }
  return signal;
}

export function withSignal(signal: AbortSignal | undefined): CallOptions {
  return signal === undefined ? {} : { signal };
}

export interface Bounded {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

/** The caller's signal plus the SDK's own bound for finite commands; dispose clears both. */
export function bounded(signal: AbortSignal | undefined, ms: number): Bounded {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException(`command exceeded ${ms} ms`, "TimeoutError")),
    ms,
  );
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}
