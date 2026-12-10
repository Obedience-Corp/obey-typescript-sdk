import { ProtocolFailure } from "./failure.ts";
import {
  isObject,
  type JsonArray,
  JsonNumber,
  type JsonObject,
  type JsonValue,
  own,
} from "./json.ts";

/**
 * Typed field readers that mirror Go encoding/json on the SDK's wire structs: an absent
 * field or JSON null is the zero value, a value of the wrong JSON type is a protocol_error,
 * and unknown fields are ignored. Integer readers validate the original lexeme and never
 * round.
 */

export type IntegerWidth = "int64" | "uint64" | "int32" | "uint32";

const RANGES: Record<IntegerWidth, readonly [bigint, bigint]> = {
  int64: [-(2n ** 63n), 2n ** 63n - 1n],
  uint64: [0n, 2n ** 64n - 1n],
  int32: [-(2n ** 31n), 2n ** 31n - 1n],
  uint32: [0n, 2n ** 32n - 1n],
};

function bad(key: string, why: string): ProtocolFailure {
  return new ProtocolFailure("protocol_error", `field ${key}: ${why}`);
}

function ranged(key: string, value: bigint, width: IntegerWidth): bigint {
  const [min, max] = RANGES[width];
  if (value < min || value > max) {
    throw bad(key, `${value} is outside ${width}`);
  }
  return value;
}

const SIGNED_DIGITS = /^[+-]?[0-9]+$/;
const UNSIGNED_DIGITS = /^[0-9]+$/;
const JSON_INTEGER = /^-?(0|[1-9][0-9]*)$/;

/**
 * Parses an integer the way Go's strconv.ParseInt/ParseUint(base 10) do: optional sign for
 * signed widths only, leading zeros allowed, no fraction, exponent, space or underscore.
 */
export function parseDecimal(key: string, text: string, width: IntegerWidth): bigint {
  const signed = width === "int64" || width === "int32";
  if (!(signed ? SIGNED_DIGITS : UNSIGNED_DIGITS).test(text)) {
    throw bad(key, `${JSON.stringify(text)} is not a base-10 integer`);
  }
  return ranged(key, BigInt(text), width);
}

function value(object: JsonObject | undefined, key: string): JsonValue | undefined {
  return object === undefined ? undefined : own(object, key);
}

/** Go string field: null or absent is "". */
export function str(object: JsonObject | undefined, key: string): string {
  const v = value(object, key);
  if (v === undefined || v === null) {
    return "";
  }
  if (typeof v !== "string") {
    throw bad(key, "expected a string");
  }
  return v;
}

/** Go *string field: null or absent is undefined. */
export function optStr(object: JsonObject | undefined, key: string): string | undefined {
  const v = value(object, key);
  return v === undefined || v === null ? undefined : str(object, key);
}

/** Go bool field: null or absent is false. */
export function bool(object: JsonObject | undefined, key: string): boolean {
  return optBool(object, key) ?? false;
}

/** Go *bool field. */
export function optBool(object: JsonObject | undefined, key: string): boolean | undefined {
  const v = value(object, key);
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v !== "boolean") {
    throw bad(key, "expected a boolean");
  }
  return v;
}

/** A nested object, or undefined when absent or null. */
export function obj(object: JsonObject | undefined, key: string): JsonObject | undefined {
  const v = value(object, key);
  if (v === undefined || v === null) {
    return undefined;
  }
  if (!isObject(v)) {
    throw bad(key, "expected an object");
  }
  return v;
}

/** A nested array, or an empty array when absent or null. */
export function arr(object: JsonObject | undefined, key: string): JsonArray {
  const v = value(object, key);
  if (v === undefined || v === null) {
    return [];
  }
  if (!Array.isArray(v)) {
    throw bad(key, "expected an array");
  }
  return v;
}

/** True when the field is present and not JSON null (Go's `present(raw)`). */
export function present(object: JsonObject | undefined, key: string): boolean {
  const v = value(object, key);
  return v !== undefined && v !== null;
}

/**
 * Go plain integer field (int, int32, int64, uint32, ...): JSON number only, integer
 * lexeme only. A quoted string, fraction or exponent is a protocol_error.
 */
export function optNumberInt(
  object: JsonObject | undefined,
  key: string,
  width: IntegerWidth,
): bigint | undefined {
  const v = value(object, key);
  if (v === undefined || v === null) {
    return undefined;
  }
  if (!(v instanceof JsonNumber)) {
    throw bad(key, "expected a JSON number");
  }
  if (!JSON_INTEGER.test(v.source)) {
    throw bad(key, `${v.source} is not an integer`);
  }
  return parseDecimal(key, v.source, width);
}

export function numberInt(
  object: JsonObject | undefined,
  key: string,
  width: IntegerWidth,
): bigint {
  return optNumberInt(object, key, width) ?? 0n;
}

/**
 * Go protocol.Integer / protocol.Unsigned: a JSON integer or a decimal string. JSON null on
 * a non-pointer field is an error in Go (UnmarshalJSON receives "null"); `nullable` mirrors
 * the pointer form, where null means absent.
 */
export function optFlexibleInt(
  object: JsonObject | undefined,
  key: string,
  width: IntegerWidth,
  nullable: boolean,
): bigint | undefined {
  const v = value(object, key);
  if (v === undefined) {
    return undefined;
  }
  if (v === null) {
    if (nullable) {
      return undefined;
    }
    throw bad(key, "null is not an integer");
  }
  if (typeof v === "string") {
    return parseDecimal(key, v, width);
  }
  if (v instanceof JsonNumber) {
    return parseDecimal(key, v.source, width);
  }
  throw bad(key, "expected an integer or decimal string");
}

export function flexibleInt(
  object: JsonObject | undefined,
  key: string,
  width: IntegerWidth,
): bigint {
  return optFlexibleInt(object, key, width, false) ?? 0n;
}

/**
 * Go `*uint64` with the `,string` tag: a quoted JSON number literal only. An unquoted
 * number is an error; null and the string "null" mean absent.
 */
export function optQuotedUint64(object: JsonObject | undefined, key: string): bigint | undefined {
  const v = value(object, key);
  if (v === undefined || v === null || v === "null") {
    return undefined;
  }
  if (typeof v !== "string") {
    throw bad(key, "expected a quoted integer");
  }
  if (!/^-?[0-9]+$/.test(v)) {
    throw bad(key, `${JSON.stringify(v)} is not an integer`);
  }
  return parseDecimal(key, v, "uint64");
}

/** Enum text as Go's enumText: a JSON string's value, otherwise the JSON lexeme. */
export function enumText(v: JsonValue | undefined): string {
  if (v === undefined) {
    return "";
  }
  if (typeof v === "string") {
    return v;
  }
  if (v instanceof JsonNumber) {
    return v.source;
  }
  return JSON.stringify(v);
}

/** Converts a bigint that the width guarantees is safe into a number. */
export function small(value: bigint): number {
  return Number(value);
}
