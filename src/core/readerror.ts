import { ProtocolFailure } from "./failure.ts";
import { numberInt, optNumberInt, str } from "./fields.ts";
import { isObject, parseJson, rawAt } from "./json.ts";
import { compact, deepFreeze, nonEmpty } from "./values.ts";

/** A versioned machine read error (`obey.machine.error` v1) from `--errors-json` reads. */
export interface ReadError {
  readonly operation: string;
  readonly code: string;
  readonly message: string;
  readonly campId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly daemonCode?: number;
  readonly grpcCode?: string;
  readonly details?: string;
  readonly raw: string;
}

/** Decodes a machine read error for the expected operation (Go DecodeReadError). */
export function decodeReadError(text: string, operation: string): ReadError {
  let r: ReadError & { schema: string; version: bigint };
  try {
    const value = parseJson(text);
    const root = value === null ? {} : value;
    if (!isObject(root)) {
      throw new Error("read error is not an object");
    }
    const daemonCode = optNumberInt(root, "daemon_code", "int32");
    r = compact({
      schema: str(root, "schema"),
      version: numberInt(root, "version", "int64"),
      operation: str(root, "operation"),
      code: str(root, "code"),
      message: str(root, "message"),
      campId: nonEmpty(str(root, "campaign_id")),
      sessionId: nonEmpty(str(root, "session_id")),
      turnId: nonEmpty(str(root, "turn_id")),
      daemonCode: daemonCode === undefined ? undefined : Number(daemonCode),
      grpcCode: nonEmpty(str(root, "grpc_code")),
      details: rawAt(text, ["details"]),
      raw: text,
    });
  } catch (cause) {
    throw new ProtocolFailure("protocol_error", "invalid machine read error", { cause });
  }
  if (
    r.schema !== "obey.machine.error" ||
    r.version !== 1n ||
    r.operation !== operation ||
    r.code === "" ||
    r.message === ""
  ) {
    throw new ProtocolFailure("protocol_error", "invalid machine read error");
  }
  const { schema: _schema, version: _version, ...error } = r;
  return deepFreeze(error);
}
