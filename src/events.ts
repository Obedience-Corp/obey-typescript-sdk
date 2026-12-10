import { Decoder } from "./core/decoder.ts";
import type { Envelope } from "./core/envelope.ts";
import { ObeyError, withFields } from "./core/errors.ts";
import { ProtocolFailure } from "./core/failure.ts";
import { projectRecord } from "./core/payload.ts";
import type { ProcessOutcome } from "./core/result.ts";
import type { ObeyEvent } from "./core/types.ts";
import { compact, nonEmpty } from "./core/values.ts";
import type { Ops } from "./ops.ts";
import { timing } from "./options.ts";
import { CanceledRead } from "./process/cancel.ts";
import type { ChildHandle } from "./process/runner.ts";
import { causeFor, fullUUID, scopeError } from "./scope.ts";

export interface EventStreamRequest {
  readonly args: readonly string[];
  readonly name: string;
  readonly camp: string;
  /** The session attach asked for; "" for observe. */
  readonly requested: string;
  readonly filters: ReadonlySet<string> | undefined;
  readonly from: bigint;
  readonly signal: AbortSignal | undefined;
}

function misuse(operation: string): ObeyError {
  return new ObeyError({
    code: "stream_misuse",
    operation,
    message: "an event stream has one consumer: one iterator",
  });
}

/**
 * Starts the child and reads its first event before resolving (Go startEventStream), so a
 * refused or malformed attach rejects here. Until that event, a 30 s bound applies.
 */
export async function startEventStream(
  ops: Ops,
  request: EventStreamRequest,
): Promise<EventStream> {
  let child: ChildHandle;
  try {
    child = await ops.start(request.args, request.signal ?? new AbortController().signal);
  } catch (error) {
    throw scopeError(error, { campId: request.camp, sessionId: request.requested });
  }
  const stream = new EventStream(child, request);
  await stream.prefetch();
  return stream;
}

/**
 * Events from `session.attach` or `client.observe` (Go EventStream). One consumer; the
 * stream ends when the caller's signal aborts or `close()` is called, which detaches only.
 * An error is thrown from the iterator once and then the iteration ends.
 */
export class EventStream implements AsyncIterable<ObeyEvent>, AsyncDisposable {
  readonly #process: ChildHandle;
  readonly #decoder: Decoder;
  readonly #protocol: string;
  readonly #requested: string;
  readonly #expectedCamp: string;
  readonly #filters: ReadonlySet<string> | undefined;
  readonly #from: bigint;
  #camp = "";
  #observed = "";
  #timer: ReturnType<typeof setTimeout> | undefined;
  #prefetched: ObeyEvent | undefined;
  #exhausted = false;
  #iterated = false;
  #active = false;

  /** @internal Created by startEventStream. */
  constructor(process: ChildHandle, request: EventStreamRequest) {
    this.#process = process;
    this.#decoder = new Decoder({ protocol: request.name, version: 1 });
    this.#protocol = request.name;
    this.#requested = request.requested;
    this.#expectedCamp = request.camp;
    this.#filters = request.filters;
    this.#from = request.from;
    this.#timer = setTimeout(
      () =>
        process.cancel({
          kind: "abort",
          abort: "timeout",
          reason: new DOMException(
            `no event within ${timing.unaryTimeoutMs} ms of starting`,
            "TimeoutError",
          ),
        }),
      timing.unaryTimeoutMs,
    );
  }

  /** @internal */
  async prefetch(): Promise<void> {
    try {
      this.#prefetched = await this.#next();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ObeyEvent> {
    const done = (): IteratorResult<ObeyEvent> => ({ done: true, value: undefined });
    if (this.#iterated) {
      return {
        next: () => Promise.reject(misuse(this.#protocol)),
        return: () => Promise.resolve(done()),
      };
    }
    this.#iterated = true;
    return {
      next: async () => {
        if (this.#active) {
          throw misuse(this.#protocol);
        }
        this.#active = true;
        try {
          const prefetched = this.#prefetched;
          if (prefetched !== undefined) {
            this.#prefetched = undefined;
            return { done: false, value: prefetched };
          }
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

  /** Stops the CLI child and waits for it to be reaped. Never signals the daemon. */
  async close(): Promise<void> {
    clearTimeout(this.#timer);
    this.#exhausted = true;
    await this.#process.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #next(): Promise<ObeyEvent | undefined> {
    if (this.#exhausted) {
      return undefined;
    }
    let raw: string | undefined;
    try {
      raw = await this.#process.next();
    } catch (error) {
      throw await this.#fail(error, undefined);
    }
    if (raw === undefined) {
      clearTimeout(this.#timer);
      const out = await this.#process.wait();
      let decoded: unknown;
      try {
        this.#decoder.finish(out.exitCode);
      } catch (error) {
        decoded = error;
      }
      const transport = out.outputLimit === true || out.failure !== undefined;
      const contextOnly = out.abort !== undefined && !transport;
      if (decoded === undefined && out.exitCode === 0 && (!transport || contextOnly)) {
        this.#exhausted = true;
        return undefined;
      }
      throw await this.#fail(decoded ?? outcomeError(out), undefined);
    }
    let event: ObeyEvent | undefined;
    try {
      this.#decoder.addWithValidation(raw, (record) => {
        event = projectRecord(record);
        this.#validateScope(record, event);
        return 0;
      });
    } catch (error) {
      this.#process.cancel({ kind: "failure", error });
      throw await this.#fail(error, raw);
    }
    clearTimeout(this.#timer);
    const accepted = event as ObeyEvent;
    this.#camp = accepted.session.campId;
    if (accepted.observedSessionId !== undefined) {
      this.#observed = accepted.observedSessionId;
    }
    return accepted;
  }

  /** Go EventStream.validateScope. */
  #validateScope(r: Envelope, event: ObeyEvent): void {
    let camp = this.#camp;
    if (camp === "" && fullUUID(this.#expectedCamp)) {
      camp = this.#expectedCamp;
    }
    if (r.campId === "" || (camp !== "" && r.campId !== camp)) {
      throw new ProtocolFailure("scope_mismatch", "observation camp differs from requested scope");
    }
    const requested = this.#requested;
    if (requested !== "") {
      if (r.requestedSessionId !== requested) {
        throw new ProtocolFailure("scope_mismatch", "attach requested session differs");
      }
      if (
        r.type === "event" &&
        (r.observedSessionId === "" || r.sessionId !== r.observedSessionId)
      ) {
        throw new ProtocolFailure(
          "scope_mismatch",
          "attach observed identity metadata is missing or inconsistent",
        );
      }
      if (this.#from > 0n && r.observedSessionId !== "" && r.observedSessionId !== requested) {
        throw new ObeyError({
          code: "scope_mismatch",
          operation: this.#protocol,
          message: "durable cursor belongs to original session; reset explicitly after redirect",
          requestedSessionId: requested,
          observedSessionId: r.observedSessionId,
        });
      }
    }
    const filters = this.#filters;
    if (filters !== undefined && filters.size > 0) {
      if (event.session.sessionId !== "" && !filters.has(event.session.sessionId)) {
        throw new ProtocolFailure("scope_mismatch", "observed session is outside explicit filters");
      }
      for (const row of event.history?.entries ?? []) {
        if (!filters.has(row.session.sessionId)) {
          throw new ProtocolFailure(
            "scope_mismatch",
            "history session is outside explicit filters",
          );
        }
      }
    }
  }

  /** Ends the stream with Go's public error, enriched with the reaped child's outcome. */
  async #fail(error: unknown, raw: string | undefined): Promise<ObeyError> {
    clearTimeout(this.#timer);
    this.#exhausted = true;
    const failure = this.#publicError(error, raw);
    while ((await this.#process.drainNext()) !== undefined) {
      // the stream is the sole consumer; drain so the child can be reaped
    }
    const out = await this.#process.wait();
    const limited =
      out.outputLimit === true && (failure.code === "canceled" || failure.code === "timeout");
    return withFields(failure, {
      code: limited ? "output_limit" : failure.code,
      exitCode: out.exitCode,
      stderrTail: out.stderrTail === "" ? undefined : out.stderrTail,
    });
  }

  /** Go EventStream.publicError. */
  #publicError(error: unknown, raw: string | undefined): ObeyError {
    let code = "protocol_error";
    let cause = error;
    let known: ObeyError | undefined;
    let failure: ProtocolFailure | undefined;
    if (error instanceof ObeyError) {
      known = error;
      code = error.code;
    } else if (error instanceof ProtocolFailure) {
      failure = error;
      code = error.code;
    } else if (error instanceof CanceledRead) {
      const reason = error.reason;
      if (reason.kind === "abort") {
        code = reason.abort;
        cause = reason.reason;
      } else if (reason.kind === "output_limit") {
        code = "output_limit";
      } else {
        cause = reason.error;
        if (reason.error instanceof ProtocolFailure) {
          failure = reason.error;
          code = reason.error.code;
        } else if (reason.error instanceof ObeyError) {
          known = reason.error;
          code = reason.error.code;
        }
      }
    }
    const record = failure?.record;
    let sessionId = this.#requested;
    if (this.#requested === "" && record !== undefined && record.sessionId !== "") {
      sessionId = record.sessionId;
    }
    let requested = this.#requested;
    let observed = this.#observed;
    if (known !== undefined) {
      requested = known.requestedSessionId ?? this.#requested;
      observed = known.observedSessionId ?? observed;
    }
    if (record !== undefined) {
      requested = record.requestedSessionId || requested;
      observed = record.observedSessionId || observed;
    }
    return new ObeyError(
      compact({
        code,
        operation: this.#protocol,
        message: cause instanceof Error ? cause.message : undefined,
        cause: code === "timeout" || code === "canceled" ? (cause ?? causeFor(code, code)) : cause,
        protocol: { name: this.#protocol, version: 1 },
        session: { campId: this.#camp || this.#expectedCamp, sessionId },
        turnId: record === undefined ? undefined : nonEmpty(record.turnId),
        requestedSessionId: nonEmpty(requested),
        observedSessionId: nonEmpty(observed),
        rawRecord: record?.raw ?? raw,
        daemonCode: record?.daemonCode,
        grpcCode: record === undefined ? undefined : nonEmpty(record.grpcCode),
        details: record?.details,
        targetTurnId: record === undefined ? undefined : nonEmpty(record.targetTurnId),
        callId: record === undefined ? undefined : nonEmpty(record.callId),
        decisionIndeterminate: record?.decisionIndeterminate,
        diagnostics:
          record === undefined
            ? undefined
            : [
                compact({
                  code: record.code,
                  message: record.message,
                  severity: record.severity,
                  daemonCode: record.daemonCode,
                  details: record.details,
                }),
              ],
      }),
    );
  }
}

function outcomeError(out: ProcessOutcome): unknown {
  if (out.outputLimit === true) {
    return new CanceledRead({ kind: "output_limit" });
  }
  if (out.abort !== undefined) {
    return new CanceledRead({ kind: "abort", abort: out.abort, reason: out.abortReason });
  }
  return out.failure ?? new ProtocolFailure("command_error", `exit status ${out.exitCode}`);
}

export interface ObserveOptions {
  readonly signal?: AbortSignal;
  /** Defaults to the client's camp, then the session defaults' camp. */
  readonly camp?: string;
  /** Exact session IDs; events for any other session fail the stream with scope_mismatch. */
  readonly sessionIds?: readonly string[];
  /** Keep following live activity after the history. */
  readonly follow?: boolean;
  /** History rows to read first; 0 means 20 without `follow`. */
  readonly tail?: number;
  readonly cursor?: string;
}
