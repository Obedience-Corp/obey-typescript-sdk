import { arr, bool, element, float, int, readDocument, str } from "./document.ts";
import { ProtocolFailure } from "./failure.ts";
import { deepFreeze } from "./values.ts";

export const POOLS_STATUS = "obey.pools.status";

export interface PoolMember {
  readonly id: string;
  readonly node: string;
  readonly runtime: string;
  readonly model: string;
  readonly endpoint: string;
  readonly transport: string;
  /** Context window in tokens. */
  readonly context: number;
  readonly enabled: boolean;
  readonly slots: number;
  readonly slotsSource: string;
  /** Health as reported; unknown future values are kept as strings. */
  readonly health: string;
  readonly healthReason: string;
  readonly inFlight: number;
  readonly queued: number;
  readonly boundSessions: number;
  /** Slots free to take a new session now. */
  readonly availableSlots: number;
  readonly reservedSlots: number;
  readonly loadedContext: number;
  readonly family: string;
  readonly quantization: string;
  readonly parameterSize: string;
  /** Measured tokens per second; 0 when there are no samples. */
  readonly liveTokensPerSec: number;
  readonly liveTtftMs: number;
  readonly liveSamples: number;
}

export interface PoolStatus {
  /** The pool name; the document key is `pool`. */
  readonly name: string;
  readonly floorTokensPerSec: number;
  readonly totalSlots: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly members: readonly PoolMember[];
  readonly warnings: readonly string[];
}

export interface PoolStatusReport {
  readonly pools: readonly PoolStatus[];
  /** The document exactly as the CLI wrote it. */
  readonly raw: string;
}

/**
 * Decodes `obey.pools.status` version 1. Absent fields are zero values and unknown fields are
 * ignored. When `name` is set, a pool with another name is scope_mismatch.
 */
export function decodePoolStatus(text: string, name: string): PoolStatusReport {
  const r = readDocument(text, POOLS_STATUS);
  const pools = arr(r, "pools").map((item): PoolStatus => {
    const p = element(item);
    return {
      name: str(p, "pool"),
      floorTokensPerSec: float(p, "floor_tokens_per_sec"),
      totalSlots: int(p, "total_slots"),
      inFlight: int(p, "in_flight"),
      queued: int(p, "queued"),
      members: arr(p, "members").map((m): PoolMember => {
        const x = element(m);
        return {
          id: str(x, "id"),
          node: str(x, "node"),
          runtime: str(x, "runtime"),
          model: str(x, "model"),
          endpoint: str(x, "endpoint"),
          transport: str(x, "transport"),
          context: int(x, "context"),
          enabled: bool(x, "enabled"),
          slots: int(x, "slots"),
          slotsSource: str(x, "slots_source"),
          health: str(x, "health"),
          healthReason: str(x, "health_reason"),
          inFlight: int(x, "in_flight"),
          queued: int(x, "queued"),
          boundSessions: int(x, "bound_sessions"),
          availableSlots: int(x, "available_slots"),
          reservedSlots: int(x, "reserved_slots"),
          loadedContext: int(x, "loaded_context"),
          family: str(x, "family"),
          quantization: str(x, "quantization"),
          parameterSize: str(x, "parameter_size"),
          liveTokensPerSec: float(x, "live_tps"),
          liveTtftMs: int(x, "live_ttft_ms"),
          liveSamples: int(x, "live_samples"),
        };
      }),
      warnings: arr(p, "warnings").map((w) => {
        if (typeof w !== "string") {
          throw new ProtocolFailure("protocol_error", "pool warning is not a string");
        }
        return w;
      }),
    };
  });
  if (name !== "" && pools.some((p) => p.name !== name)) {
    throw new ProtocolFailure("scope_mismatch", "pool status is for another pool");
  }
  return deepFreeze({ pools, raw: text });
}
