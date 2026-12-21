import { arr, element, int64, readDocument, str, time } from "./document.ts";
import { ProtocolFailure } from "./failure.ts";
import { deepFreeze } from "./values.ts";

export const USAGE_ROLLUP = "obey.usage.rollup";

/** The dimensions a rollup can group by. */
export const USAGE_GROUPINGS = ["model", "provider", "machine", "member", "agent"] as const;
export type UsageGrouping = (typeof USAGE_GROUPINGS)[number];

export interface UsageRollupRequest {
  /** Start of the window, in whatever form `obey usage rollup --since` accepts. */
  readonly since?: string;
  readonly until?: string;
  /** Group rows by these dimensions. */
  readonly by?: readonly UsageGrouping[];
  /** Limit the rollup to one camp (`--campaign`). */
  readonly camp?: string;
  /** Include paired machines, not only this one. */
  readonly fleet?: boolean;
}

export interface UsageRollupRow {
  readonly model: string;
  readonly provider: string;
  readonly machine: string;
  readonly member: string;
  readonly agent: string;
  readonly attempts: bigint;
  readonly tokensInput: bigint;
  readonly tokensOutput: bigint;
  readonly cachedTokens: bigint;
  readonly costUsdTicks: bigint;
  readonly costPartialAttempts: bigint;
  readonly usageIncompleteAttempts: bigint;
}

export interface UsageUnavailable {
  readonly machine: string;
  readonly reason: string;
}

export interface UsageRollup {
  /** RFC 3339 text as received; undefined when absent. */
  readonly since?: string;
  readonly until?: string;
  readonly rows: readonly UsageRollupRow[];
  /** Machines the rollup could not read. */
  readonly unavailable: readonly UsageUnavailable[];
  readonly raw: string;
}

function invalid(message: string): ProtocolFailure {
  return new ProtocolFailure("invalid_options", message);
}

function optionalText(request: object, key: "since" | "until" | "camp"): string | undefined {
  const value: unknown = (request as Record<string, unknown>)[key];
  if (value !== undefined && typeof value !== "string") {
    throw invalid(`${key} must be a string`);
  }
  return value === undefined || value === "" ? undefined : value;
}

/** The arguments before `--json` for a rollup request; throws invalid_options. */
export function usageRollupArgs(request: UsageRollupRequest | undefined): string[] {
  const args = ["usage", "rollup"];
  if (request === undefined) {
    return args;
  }
  if (typeof request !== "object" || request === null) {
    throw invalid("request must be an object");
  }
  const flags: readonly (readonly [string, string | undefined])[] = [
    ["--since", optionalText(request, "since")],
    ["--until", optionalText(request, "until")],
  ];
  for (const [flag, value] of flags) {
    if (value !== undefined) {
      args.push(flag, value);
    }
  }
  const by: unknown = request.by;
  if (by !== undefined) {
    if (!Array.isArray(by)) {
      throw invalid("by must be an array");
    }
    for (const item of by) {
      if (!(USAGE_GROUPINGS as readonly unknown[]).includes(item)) {
        throw invalid(`by must be one of ${USAGE_GROUPINGS.join(", ")}`);
      }
    }
    if (by.length > 0) {
      args.push("--by", by.join(","));
    }
  }
  const camp = optionalText(request, "camp");
  if (camp !== undefined) {
    args.push("--campaign", camp);
  }
  const fleet: unknown = request.fleet;
  if (fleet !== undefined && typeof fleet !== "boolean") {
    throw invalid("fleet must be a boolean");
  }
  if (fleet === true) {
    args.push("--fleet");
  }
  return args;
}

/** Decodes `obey.usage.rollup` version 1. Counters are bigint, like the SDK's other int64s. */
export function decodeUsageRollup(text: string): UsageRollup {
  const r = readDocument(text, USAGE_ROLLUP);
  const since = time(r, "since");
  const until = time(r, "until");
  const rows = arr(r, "rows").map((item): UsageRollupRow => {
    const x = element(item);
    return {
      model: str(x, "model"),
      provider: str(x, "provider"),
      machine: str(x, "machine"),
      member: str(x, "member"),
      agent: str(x, "agent"),
      attempts: int64(x, "attempts"),
      tokensInput: int64(x, "tokens_input"),
      tokensOutput: int64(x, "tokens_output"),
      cachedTokens: int64(x, "cached_tokens"),
      costUsdTicks: int64(x, "cost_usd_ticks"),
      costPartialAttempts: int64(x, "cost_partial_attempts"),
      usageIncompleteAttempts: int64(x, "usage_incomplete_attempts"),
    };
  });
  const unavailable = arr(r, "unavailable").map((item): UsageUnavailable => {
    const x = element(item);
    return { machine: str(x, "machine"), reason: str(x, "reason") };
  });
  const out: UsageRollup = {
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    rows,
    unavailable,
    raw: text,
  };
  return deepFreeze(out);
}
