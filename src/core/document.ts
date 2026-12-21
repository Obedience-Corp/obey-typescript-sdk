import { bad, element, int, root, time } from "./discovery.ts";
import { ProtocolFailure } from "./failure.ts";
import { arr, bool, numberInt, str } from "./fields.ts";
import { JsonNumber, type JsonObject, own } from "./json.ts";

export { arr, bad, bool, element, int, str, time };

/**
 * Parses a versioned machine document and checks its `schema` and `version`. A document for
 * another protocol or version is a protocol_error here; the client's discovery handshake has
 * already turned such a header into unsupported_protocol.
 */
export function readDocument(text: string, schema: string, version = 1): JsonObject {
  const r = root(text);
  if (str(r, "schema") !== schema || int(r, "version") !== version) {
    throw bad(`document is not ${schema} version ${version}`);
  }
  return r;
}

/** Go int64 field as bigint, like the SDK's other int64 values. Absent or null is 0n. */
export function int64(object: JsonObject, key: string): bigint {
  return numberInt(object, key, "int64");
}

/** Go float64 field: a JSON number; absent or null is 0. */
export function float(object: JsonObject, key: string): number {
  const v = own(object, key);
  if (v === undefined || v === null) {
    return 0;
  }
  if (!(v instanceof JsonNumber)) {
    throw new ProtocolFailure("protocol_error", `field ${key}: expected a JSON number`);
  }
  const n = Number(v.source);
  if (!Number.isFinite(n)) {
    throw new ProtocolFailure("protocol_error", `field ${key}: number is out of range`);
  }
  return n;
}
