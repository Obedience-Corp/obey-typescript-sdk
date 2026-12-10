import { DEFAULT_BYTES } from "../core/decoder.ts";
import { ProtocolFailure } from "../core/failure.ts";
import type { Limits } from "../core/types.ts";

export interface ProcessLimits {
  readonly maxRecordBytes: number;
  readonly maxResultBytes: number;
  readonly maxShutdownBytes: number;
  readonly stderrTailBytes: number;
  readonly eventQueueSize: number;
  readonly shutdownGraceMs: number;
}

const DEFAULTS: ProcessLimits = {
  maxRecordBytes: DEFAULT_BYTES,
  maxResultBytes: DEFAULT_BYTES,
  maxShutdownBytes: DEFAULT_BYTES,
  stderrTailBytes: 64 * 1024,
  eventQueueSize: 16,
  shutdownGraceMs: 10_000,
};

/**
 * The largest delay setTimeout honors; a larger one fires after 1 ms. Go's time.Duration has
 * no comparable bound, so a grace period above it is rejected rather than clamped.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/** Go Limits.normalized: zero or undefined selects the default, negative is invalid. */
export function normalizeLimits(limits: Limits | undefined): ProcessLimits {
  if (limits === undefined) {
    return DEFAULTS;
  }
  if (typeof limits !== "object" || limits === null) {
    throw new ProtocolFailure("invalid_options", "limits must be an object");
  }
  const out: Record<string, number> = {};
  for (const key of Object.keys(DEFAULTS) as (keyof ProcessLimits)[]) {
    const value: unknown = limits[key];
    if (value === undefined || value === 0) {
      out[key] = DEFAULTS[key];
      continue;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new ProtocolFailure("invalid_options", `${key} must be a non-negative integer`);
    }
    if (key === "shutdownGraceMs" && value > MAX_TIMER_MS) {
      throw new ProtocolFailure("invalid_options", `${key} must be at most ${MAX_TIMER_MS} ms`);
    }
    out[key] = value;
  }
  return Object.freeze(out as unknown as ProcessLimits);
}
