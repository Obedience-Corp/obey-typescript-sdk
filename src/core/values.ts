import { ProtocolFailure } from "./failure.ts";

type Defined<T> = Exclude<T, undefined>;
export type Compacted<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Defined<T[K]>;
};

/** Drops keys whose value is undefined, so optional properties are absent rather than undefined. */
export function compact<T extends object>(value: T): Compacted<T> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      out[key] = item;
    }
  }
  return out as Compacted<T>;
}

/** Empty string means "not set" on the wire; public types use undefined instead. */
export function nonEmpty(value: string): string | undefined {
  return value === "" ? undefined : value;
}

/** Deeply freezes plain objects and arrays so callers cannot mutate SDK state. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
  }
  return value;
}

const RFC3339 =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(Z|[+-]([0-9]{2}):([0-9]{2}))$/;

/** Validates RFC 3339 text the way Go's time.Parse(time.RFC3339Nano) accepts it. */
export function validTimestamp(text: string): boolean {
  const m = RFC3339.exec(text);
  if (m === null) {
    return false;
  }
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  if (day < 1 || day > days) {
    return false;
  }
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) {
    return false;
  }
  return true;
}

/** Converts an integer the SDK types as number; outside the safe range is a protocol_error. */
export function safeNumber(field: string, value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new ProtocolFailure(
      "protocol_error",
      `field ${field}: ${value} exceeds the safe integer range`,
    );
  }
  return Number(value);
}
