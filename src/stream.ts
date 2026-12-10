import { ObeyError } from "./core/errors.ts";
import { ProtocolFailure } from "./core/failure.ts";
import type { ResultBuilder } from "./core/result.ts";
import type { ObeyEvent, Result, StreamFidelity } from "./core/types.ts";
import { compact, nonEmpty } from "./core/values.ts";
import { type CancelCause, CanceledRead, type RecordSource } from "./process/cancel.ts";

function misuse(): ObeyError {
  return new ObeyError({
    code: "stream_misuse",
    operation: "run",
    message: "a run stream has one consumer: one iterator, and result() not while iterating",
  });
}

/**
 * Live or final-only events of one `obey run` child (Go RunStream). One consumer: a second
 * iterator, or iterating while result() is pending, rejects with stream_misuse. Errors are
 * held until a consumer asks, so the stream never produces an unhandled rejection.
 */
export class RunStream implements AsyncIterable<ObeyEvent>, AsyncDisposable {
  readonly fidelity: StreamFidelity;
  readonly #process: RecordSource;
  readonly #builder: ResultBuilder;
  #iterated = false;
  #active = false;
  #exhausted = false;
  #parseError: unknown;
  #settled: { readonly result?: Result; readonly error?: ObeyError } | undefined;

  /** @internal Created by ObeyClient.streamPrompt. */
  constructor(process: RecordSource, builder: ResultBuilder, fidelity: StreamFidelity) {
    this.#process = process;
    this.#builder = builder;
    this.fidelity = fidelity;
  }

  [Symbol.asyncIterator](): AsyncIterator<ObeyEvent> {
    if (this.#iterated) {
      return {
        next: () => Promise.reject(misuse()),
        return: () => Promise.resolve({ done: true, value: undefined }),
      };
    }
    this.#iterated = true;
    const done = (): IteratorResult<ObeyEvent> => ({ done: true, value: undefined });
    return {
      next: async () => {
        if (this.#active) {
          throw misuse();
        }
        this.#active = true;
        try {
          const event = await this.#next();
          return event === undefined ? done() : { done: false, value: event };
        } finally {
          this.#active = false;
        }
      },
      return: async () => {
        await this.close();
        return done();
      },
      throw: async () => {
        await this.close();
        return done();
      },
    };
  }

  /**
   * Drains unread records, waits for the child to exit and resolves with the validated
   * Result, or rejects with ObeyError carrying the partial result. Repeated calls settle the
   * same way.
   */
  async result(): Promise<Result> {
    if (this.#active) {
      throw misuse();
    }
    this.#active = true;
    try {
      const settled = await this.#settle();
      if (settled.error !== undefined) {
        throw settled.error;
      }
      return settled.result as Result;
    } finally {
      this.#active = false;
    }
  }

  /**
   * Stops the child (SIGTERM, grace period, SIGKILL) and waits for it to be reaped. Detaches
   * only; it never signals the daemon. Resolves even when the stream failed.
   */
  async close(): Promise<void> {
    await this.#process.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #next(): Promise<ObeyEvent | undefined> {
    if (this.#exhausted) {
      return undefined;
    }
    let record: string | undefined;
    try {
      record = await this.#process.next();
    } catch (error) {
      this.#exhausted = true;
      throw this.#publicError(error);
    }
    if (record === undefined) {
      this.#exhausted = true;
      const settled = await this.#settle();
      if (settled.error !== undefined) {
        throw settled.error;
      }
      return undefined;
    }
    try {
      this.#builder.add(record);
    } catch (error) {
      this.#parseError = error;
      this.#exhausted = true;
      this.#process.cancel({ kind: "failure", error });
      throw this.#publicError(error);
    }
    return this.#builder.event;
  }

  async #settle(): Promise<{ readonly result?: Result; readonly error?: ObeyError }> {
    if (this.#settled !== undefined) {
      return this.#settled;
    }
    for (;;) {
      const record = await this.#process.drainNext();
      if (record === undefined) {
        break;
      }
      if (this.#parseError !== undefined) {
        this.#builder.confirmCleanup(record);
        continue;
      }
      try {
        this.#builder.add(record);
      } catch (error) {
        this.#parseError = error;
        this.#process.cancel({ kind: "failure", error });
      }
    }
    const outcome = await this.#process.wait();
    this.#exhausted = true;
    try {
      this.#settled = { result: this.#builder.finish(outcome, this.#parseError) };
    } catch (error) {
      this.#settled = {
        error:
          error instanceof ObeyError
            ? error
            : new ObeyError({ code: "protocol_error", operation: "run", cause: error }),
      };
    }
    return this.#settled;
  }

  /** Go RunStream.publicError: a mid-stream failure with the identity known so far. */
  #publicError(error: unknown): ObeyError {
    let code = "protocol_error";
    let cause = error;
    if (error instanceof ObeyError) {
      code = error.code;
    } else if (error instanceof ProtocolFailure) {
      code = error.code;
    } else if (error instanceof CanceledRead) {
      const reason: CancelCause = error.reason;
      if (reason.kind === "abort") {
        code = reason.abort;
        cause = reason.reason;
      } else if (reason.kind === "output_limit") {
        code = "output_limit";
      } else {
        cause = reason.error;
        code =
          reason.error instanceof ProtocolFailure || reason.error instanceof ObeyError
            ? reason.error.code
            : "protocol_error";
      }
    }
    const partial = this.#builder.partial();
    const event = this.#builder.event;
    return new ObeyError(
      compact({
        code,
        operation: this.#builder.decoder.protocol,
        message: cause instanceof Error ? cause.message : undefined,
        cause,
        protocol: partial.protocol,
        session: partial.session,
        turnId: partial.turnId,
        idempotencyKey: nonEmpty(this.#builder.decoder.idempotencyKey),
        clientRef: nonEmpty(this.#builder.decoder.clientRef),
        requestedSessionId: event?.requestedSessionId,
        observedSessionId: event?.observedSessionId,
        targetTurnId: event?.targetTurnId,
        callId: event?.callId,
        decisionIndeterminate: event?.decisionIndeterminate,
        rawRecord: this.#builder.failedRaw,
        partial,
      }),
    );
  }
}
