import { DEFAULT_BYTES, Decoder } from "./decoder.ts";
import { decodeEnvelope, type Envelope } from "./envelope.ts";
import { ObeyError } from "./errors.ts";
import { ProtocolFailure } from "./failure.ts";
import { projectRecord } from "./payload.ts";
import { utf8Length } from "./text.ts";
import type {
  CleanupDisposition,
  Diagnostic,
  ObeyEvent,
  ProtocolVersion,
  Result,
  Usage,
} from "./types.ts";
import { compact, deepFreeze, nonEmpty } from "./values.ts";

/**
 * How the CLI child ended, as reported by the process layer. `abort` is set when the caller's
 * signal ended the child; `outputLimit` when a byte limit stopped reading; `failure` for any
 * other transport error (spawn, read, pipe).
 */
export interface ProcessOutcome {
  readonly exitCode: number;
  readonly stderrTail?: string;
  readonly abort?: "canceled" | "timeout";
  readonly abortReason?: unknown;
  readonly outputLimit?: boolean;
  readonly failure?: unknown;
}

const ZERO_USAGE: Usage = { inputTokens: 0n, outputTokens: 0n, cachedTokens: 0n, latencyMs: 0 };

interface Draft {
  text: string;
  usage: Usage;
  poolMember: string;
  node: string;
  cleanup: CleanupDisposition;
  diagnostics: Diagnostic[];
}

/**
 * Assembles a Result from one invocation's records and validates it at exit
 * (Go resultBuilder). Every record passes through the Decoder and the payload projection;
 * a record that fails either leaves the builder unchanged.
 */
export class ResultBuilder {
  readonly decoder: Decoder;
  readonly #protocol: ProtocolVersion;
  readonly #maxBytes: number;
  #draft: Draft = {
    text: "",
    usage: ZERO_USAGE,
    poolMember: "",
    node: "",
    cleanup: "unknown",
    diagnostics: [],
  };
  #failedRaw: string | undefined;
  #event: ObeyEvent | undefined;

  constructor(protocol: string, version: number, maxResultBytes = 0) {
    this.decoder = new Decoder({ protocol, version });
    this.#protocol = Object.freeze({ name: protocol, version });
    this.#maxBytes = maxResultBytes === 0 ? DEFAULT_BYTES : maxResultBytes;
  }

  /** Exact text of the record that failed add, if one did. */
  get failedRaw(): string | undefined {
    return this.#failedRaw;
  }

  /**
   * After a protocol failure, keeps only a matching cleanup confirmation from the remaining
   * records (Go RunStream.drain): no later content or terminal can turn the failure into
   * success.
   */
  confirmCleanup(text: string): void {
    let r: Envelope;
    try {
      r = decodeEnvelope(text, this.decoder.protocol, this.decoder.version);
    } catch {
      return;
    }
    const d = this.decoder;
    if (
      r.type === "terminal" &&
      d.sessionId !== "" &&
      r.sessionId === d.sessionId &&
      (d.campId === "" || r.campId === d.campId) &&
      (d.turnId === "" || r.turnId === d.turnId) &&
      r.cleanup !== ""
    ) {
      this.#draft.cleanup = r.cleanup;
    }
  }

  /** The projected event for the most recent accepted record. */
  get event(): ObeyEvent | undefined {
    return this.#event;
  }

  /** Adds one record. Throws ProtocolFailure; the failed record is kept for the error. */
  add(text: string): Envelope {
    let event: ObeyEvent | undefined;
    let r: Envelope;
    try {
      r = this.decoder.addWithValidation(text, (record) => {
        if (record.type === "usage" && record.latencyMs !== undefined) {
          latencyNumber(record.latencyMs);
        }
        event = projectRecord(record);
        return record.type === "event" && event.diagnostic !== undefined
          ? utf8Length(record.raw)
          : 0;
      });
    } catch (cause) {
      this.#failedRaw = text;
      throw cause;
    }
    const projected = event as ObeyEvent;
    this.#event = deepFreeze(projected);
    const d = this.#draft;
    switch (r.type) {
      case "assistant_content":
        if (r.content !== undefined) {
          if (utf8Length(r.content) > this.#maxBytes) {
            throw new ProtocolFailure("output_limit", "result text exceeds the result limit");
          }
          d.text = r.content;
        }
        break;
      case "usage":
        d.usage = {
          ...d.usage,
          ...(r.inputTokens === undefined ? {} : { inputTokens: r.inputTokens }),
          ...(r.outputTokens === undefined ? {} : { outputTokens: r.outputTokens }),
          ...(r.cachedTokens === undefined ? {} : { cachedTokens: r.cachedTokens }),
          ...(r.latencyMs === undefined ? {} : { latencyMs: latencyNumber(r.latencyMs) }),
        };
        d.poolMember = r.poolMember;
        d.node = r.node;
        break;
      case "event":
        if (projected.completion !== undefined) {
          if (utf8Length(projected.completion.text) > this.#maxBytes) {
            throw new ProtocolFailure("output_limit", "result text exceeds the result limit");
          }
          d.text = projected.completion.text;
          d.usage = projected.completion.usage;
          d.poolMember = projected.completion.poolMember;
          d.node = projected.completion.node;
        }
        if (projected.diagnostic !== undefined) {
          d.diagnostics.push(projected.diagnostic);
        }
        break;
      case "error":
        if (projected.diagnostic !== undefined) {
          d.diagnostics.push(projected.diagnostic);
        }
        break;
      case "terminal":
        if (r.cleanup !== "") {
          d.cleanup = r.cleanup;
        } else if (this.decoder.created && r.sessionId === this.decoder.sessionId) {
          d.cleanup = d.diagnostics.some((x) => x.code === "stop_session")
            ? "stop_failed"
            : "stopped";
        }
        break;
    }
    return r;
  }

  /** The result assembled so far, frozen. */
  partial(): Result {
    const d = this.#draft;
    return deepFreeze(
      compact({
        text: d.text,
        session: { campId: this.decoder.campId, sessionId: this.decoder.sessionId },
        turnId: nonEmpty(this.decoder.turnId),
        usage: { ...d.usage },
        poolMember: d.poolMember,
        node: d.node,
        protocol: this.#protocol,
        cleanup: d.cleanup,
        diagnostics: [...d.diagnostics],
      }),
    );
  }

  /**
   * Validates end-of-stream evidence and returns the frozen Result, or throws ObeyError with
   * the partial result attached (Go resultBuilder.finish). `parseError` is the failure that
   * stopped record intake, if any.
   */
  finish(outcome: ProcessOutcome, parseError?: unknown): Result {
    let err: unknown = parseError;
    if (err === undefined) {
      try {
        this.decoder.finish(outcome.exitCode);
      } catch (cause) {
        err = cause;
      }
    }
    const transportFailed =
      outcome.abort !== undefined || outcome.outputLimit === true || outcome.failure !== undefined;
    const contextOnly =
      outcome.abort !== undefined && outcome.outputLimit !== true && outcome.failure === undefined;
    const result = this.partial();
    if (err === undefined && (!transportFailed || (outcome.exitCode === 0 && contextOnly))) {
      return result;
    }
    const pf = err instanceof ProtocolFailure ? err : undefined;
    let code = pf?.code ?? (err instanceof ObeyError ? err.code : "protocol_error");
    if (code === "canceled" && outcome.abort === "timeout") {
      code = "timeout";
    }
    if (parseError === undefined && !this.decoder.terminal && outcome.abort !== undefined) {
      code = outcome.abort;
    }
    if (outcome.outputLimit === true) {
      code = "output_limit";
    }
    const record = pf?.record;
    const cause =
      (code === "canceled" || code === "timeout") && outcome.abortReason !== undefined
        ? outcome.abortReason
        : (err ?? outcome.failure);
    throw new ObeyError(
      compact({
        code,
        operation: this.decoder.protocol,
        message: err instanceof Error ? err.message : undefined,
        cause,
        protocol: this.#protocol,
        session: result.session,
        turnId: result.turnId,
        idempotencyKey: nonEmpty(record?.idempotencyKey || this.decoder.idempotencyKey),
        clientRef: nonEmpty(record?.clientRef || this.decoder.clientRef),
        exitCode: outcome.exitCode,
        stderrTail: outcome.stderrTail,
        diagnostics: result.diagnostics,
        requestedSessionId: record === undefined ? undefined : nonEmpty(record.requestedSessionId),
        observedSessionId: record === undefined ? undefined : nonEmpty(record.observedSessionId),
        targetTurnId: record === undefined ? undefined : nonEmpty(record.targetTurnId),
        callId: record === undefined ? undefined : nonEmpty(record.callId),
        decisionIndeterminate: record?.decisionIndeterminate,
        acceptanceIndeterminate:
          code === "indeterminate_acceptance" || record?.acceptanceIndeterminate === true,
        daemonCode: record?.daemonCode,
        grpcCode: record === undefined ? undefined : nonEmpty(record.grpcCode),
        details: record?.details,
        rawRecord: this.#failedRaw ?? record?.raw,
        partial: result,
      }),
    );
  }
}

function latencyNumber(value: bigint): number {
  if (value < 0n || value > (2n ** 63n - 1n) / 1_000_000n) {
    throw new ProtocolFailure("protocol_error", "usage latency is outside duration range");
  }
  return Number(value);
}
