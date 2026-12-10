import { ProtocolFailure } from "./failure.ts";
import { arr, flexibleInt, obj, optBool, str } from "./fields.ts";
import { isObject, type JsonValue, own, parseJson, rawAt } from "./json.ts";
import type { SessionRef, TranscriptEntry, TranscriptPage } from "./types.ts";
import { compact, deepFreeze, nonEmpty, validTimestamp } from "./values.ts";

export type Path = readonly (string | number)[];

/** A JSON value together with where it sits in its source text, for exact raw slices. */
export interface Located {
  readonly value: JsonValue | undefined;
  readonly text: string;
  readonly path: Path;
}

export function rawOf(node: Located): string {
  return rawAt(node.text, node.path) ?? "";
}

export function at(node: Located, key: string | number): Located {
  let value: JsonValue | undefined;
  if (typeof key === "string") {
    value = isObject(node.value) ? own(node.value, key) : undefined;
  } else {
    value = Array.isArray(node.value) ? node.value[key] : undefined;
  }
  return { value, text: node.text, path: [...node.path, key] };
}

function protocolError(message: string, cause?: unknown): ProtocolFailure {
  return new ProtocolFailure("protocol_error", message, { cause });
}

/** Decodes one transcript row (Go TranscriptRow plus decodeTranscriptPage's checks). */
export function transcriptEntry(node: Located, ref: SessionRef): TranscriptEntry {
  const value = node.value === null ? {} : node.value;
  if (!isObject(value)) {
    throw protocolError("transcript entry is not an object");
  }
  let row: {
    id: string;
    session: string;
    camp: string;
    sequence: bigint;
    timestamp: string;
    actor: string;
    kind: string;
    activity: JsonValue | undefined;
    content: string;
    toolName: string;
    toolCallId: string;
    success: boolean | undefined;
    error: string;
    metadata: string;
    turnId: string;
    attemptId: string;
  };
  try {
    row = {
      id: str(value, "id"),
      session: str(value, "session_id"),
      camp: str(value, "campaign_id"),
      sequence: flexibleInt(value, "sequence_number", "uint64"),
      timestamp: str(value, "timestamp"),
      actor: str(value, "actor"),
      kind: str(value, "kind"),
      activity: own(value, "activity_type"),
      content: str(value, "content"),
      toolName: str(value, "tool_name"),
      toolCallId: str(value, "tool_call_id"),
      success: optBool(value, "success"),
      error: str(value, "error"),
      metadata: str(value, "metadata_json"),
      turnId: str(value, "turn_id"),
      attemptId: str(value, "attempt_id"),
    };
  } catch (cause) {
    throw protocolError("invalid transcript entry", cause);
  }
  const raw = rawOf(node);
  if (row.session !== ref.sessionId || row.camp !== ref.campId) {
    throw new ProtocolFailure(
      "scope_mismatch",
      "transcript entry differs from requested camp/session",
      {
        rawRecord: raw,
      },
    );
  }
  if (row.id === "" || row.sequence === 0n) {
    throw protocolError("transcript entry lacks durable identity/sequence");
  }
  if (row.timestamp !== "" && !validTimestamp(row.timestamp)) {
    throw protocolError("invalid transcript timestamp");
  }
  let activityType: string | undefined;
  if (row.activity !== undefined) {
    activityType =
      typeof row.activity === "string" ? row.activity : rawOf(at(node, "activity_type"));
  }
  let metadata: string | undefined;
  if (row.metadata !== "") {
    let valid = true;
    try {
      parseJson(row.metadata);
    } catch {
      valid = false;
    }
    metadata = valid ? row.metadata : JSON.stringify(row.metadata);
  }
  return compact({
    id: row.id,
    session: ref,
    sequence: row.sequence,
    timestamp: nonEmpty(row.timestamp),
    activityType,
    actor: row.actor,
    kind: row.kind,
    content: row.content,
    toolName: nonEmpty(row.toolName),
    toolCallId: nonEmpty(row.toolCallId),
    error: nonEmpty(row.error),
    turnId: nonEmpty(row.turnId),
    attemptId: nonEmpty(row.attemptId),
    success: row.success,
    metadata,
    raw,
  });
}

/** Decodes a transcript page document (Go decodeTranscriptPage). */
export function transcriptPage(node: Located, ref: SessionRef): TranscriptPage {
  const value = node.value === null ? {} : node.value;
  if (!isObject(value)) {
    throw protocolError("transcript page is not an object");
  }
  let entries: readonly JsonValue[];
  let nextCursor: string;
  let hasMore: boolean | undefined;
  try {
    entries = arr(value, "entries");
    const page = obj(value, "page");
    nextCursor = str(page, "next_cursor");
    hasMore = optBool(page, "has_more");
  } catch (cause) {
    throw protocolError("invalid transcript page", cause);
  }
  const entryNodes = entries.map((_, i) => at(at(node, "entries"), i));
  return compact({
    entries: entryNodes.map((entry) => transcriptEntry(entry, ref)),
    nextCursor: nonEmpty(nextCursor),
    hasMore: hasMore ?? false,
    raw: rawOf(node),
  });
}

/** Decodes a standalone `obey session transcript --json` document. */
export function decodeTranscriptPage(text: string, ref: SessionRef): TranscriptPage {
  return deepFreeze(transcriptPage({ value: parseJson(text), text, path: [] }, ref));
}
