import type { Envelope } from "./envelope.ts";

/**
 * Internal decoding failure, the counterpart of Go's protocol.Error. `record` is set when a
 * validated failed CLI invocation reported its own error record.
 */
export class ProtocolFailure extends Error {
  readonly code: string;
  readonly record: Envelope | undefined;
  /** Exact text of the value that failed a scope check, when there is one. */
  readonly rawRecord: string | undefined;

  constructor(
    code: string,
    message: string,
    options?: { cause?: unknown; record?: Envelope; rawRecord?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProtocolFailure";
    this.code = code;
    this.record = options?.record;
    this.rawRecord = options?.rawRecord;
  }
}

export function failure(code: string, message: string): ProtocolFailure {
  return new ProtocolFailure(code, message);
}
