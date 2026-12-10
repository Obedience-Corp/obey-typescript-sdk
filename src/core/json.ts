import { ProtocolFailure } from "./failure.ts";

/** A JSON number kept as its original lexeme so integer fields are never rounded. */
export class JsonNumber {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

export type JsonValue = null | boolean | string | JsonNumber | JsonArray | JsonObject;
export type JsonArray = readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

type Reviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

/**
 * Go's decoder turns an escaped lone surrogate such as "\ud800" into U+FFFD; JSON.parse keeps
 * it. Decoded strings and keys are made well formed the same way; raw record text is untouched.
 */
function wellFormedKeys(value: object): object {
  const keys = Object.keys(value);
  if (keys.every((key) => key.isWellFormed())) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    out[key.toWellFormed()] = (value as Record<string, unknown>)[key];
  }
  return out;
}

const keepNumberSource: Reviver = (_key, value, context) => {
  if (typeof value === "string") {
    return value.toWellFormed();
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value instanceof JsonNumber ? value : wellFormedKeys(value);
  }
  if (typeof value !== "number") {
    return value;
  }
  if (context?.source === undefined) {
    throw new ProtocolFailure("protocol_error", "JSON.parse source text access is unavailable");
  }
  return new JsonNumber(context.source);
};

/** Parses JSON text, replacing every number with its source lexeme. Throws ProtocolFailure. */
export function parseJson(text: string, code = "protocol_error"): JsonValue {
  try {
    return JSON.parse(text, keepNumberSource as (key: string, value: unknown) => unknown);
  } catch (cause) {
    if (cause instanceof ProtocolFailure) {
      throw cause;
    }
    throw new ProtocolFailure(code, "invalid JSON", { cause });
  }
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof JsonNumber)
  );
}

export function own(object: JsonObject, key: string): JsonValue | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

const WS = new Set([0x20, 0x0a, 0x0d, 0x09]);

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && WS.has(text.charCodeAt(i))) {
    i++;
  }
  return i;
}

function stringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) {
      i += 2;
    } else if (c === 0x22) {
      return i + 1;
    } else {
      i++;
    }
  }
  return i;
}

function valueEnd(text: string, start: number): number {
  const first = text.charCodeAt(start);
  if (first === 0x22) {
    return stringEnd(text, start);
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = start;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i = stringEnd(text, i);
        continue;
      }
      if (c === 0x7b || c === 0x5b) {
        depth++;
      } else if (c === 0x7d || c === 0x5d) {
        depth--;
        if (depth === 0) {
          return i + 1;
        }
      }
      i++;
    }
    return i;
  }
  let i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 0x2c || c === 0x7d || c === 0x5d || WS.has(c)) {
      break;
    }
    i++;
  }
  return i;
}

function locate(text: string, start: number, path: readonly (string | number)[]): number {
  const i = skipWhitespace(text, start);
  if (path.length === 0) {
    return i;
  }
  const [step, ...rest] = path;
  const open = text.charCodeAt(i);
  let found = -1;
  if (open === 0x7b && typeof step === "string") {
    let j = skipWhitespace(text, i + 1);
    while (j < text.length && text.charCodeAt(j) !== 0x7d) {
      const keyEnd = stringEnd(text, j);
      const key = (JSON.parse(text.slice(j, keyEnd)) as string).toWellFormed();
      j = skipWhitespace(text, skipWhitespace(text, keyEnd) + 1);
      if (key === step) {
        found = j;
      }
      j = skipWhitespace(text, valueEnd(text, j));
      if (text.charCodeAt(j) === 0x2c) {
        j = skipWhitespace(text, j + 1);
      }
    }
  } else if (open === 0x5b && typeof step === "number") {
    let j = skipWhitespace(text, i + 1);
    let index = 0;
    while (j < text.length && text.charCodeAt(j) !== 0x5d) {
      if (index === step) {
        found = j;
        break;
      }
      j = skipWhitespace(text, valueEnd(text, j));
      if (text.charCodeAt(j) === 0x2c) {
        j = skipWhitespace(text, j + 1);
      }
      index++;
    }
  }
  return found < 0 ? -1 : locate(text, found, rest);
}

/**
 * Returns the exact source substring of the value at `path` inside JSON text that
 * JSON.parse already accepted. Duplicate keys resolve to the last one, as JSON.parse does.
 */
export function rawAt(text: string, path: readonly (string | number)[]): string | undefined {
  const start = locate(text, 0, path);
  if (start < 0) {
    return undefined;
  }
  return text.slice(start, valueEnd(text, start));
}
