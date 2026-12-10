import { ProtocolFailure } from "./failure.ts";

type Utf8Decoder = { decode(input: Uint8Array): string };
type Utf8DecoderConstructor = new (
  label: string,
  options: { fatal: boolean; ignoreBOM: boolean },
) => Utf8Decoder;

const NEWLINE = 0x0a;

function strictDecoder(): Utf8Decoder {
  const TextDecoderClass = (globalThis as unknown as { TextDecoder?: Utf8DecoderConstructor })
    .TextDecoder;
  if (TextDecoderClass === undefined) {
    throw new ProtocolFailure("protocol_error", "TextDecoder is unavailable in this runtime");
  }
  return new TextDecoderClass("utf-8", { fatal: true, ignoreBOM: true });
}

/**
 * Splits CLI stdout bytes into NDJSON records. Splitting happens on raw bytes before any
 * decoding, so a multi-byte character split across chunks is decoded intact. Each record is
 * decoded as strict UTF-8; invalid UTF-8 is a protocol_error, never replacement characters.
 *
 * `maxRecordBytes` bounds one record including its newline, as Go's readRecords does; a
 * longer record is output_limit and the splitter never holds more than that many bytes.
 * A blank line is emitted as an empty record so the decoder rejects it, matching Go.
 */
export class NdjsonSplitter {
  readonly #maxRecordBytes: number;
  readonly #decoder = strictDecoder();
  #parts: Uint8Array[] = [];
  #pending = 0;
  #failed = false;

  constructor(maxRecordBytes: number) {
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
      throw new ProtocolFailure("invalid_options", "maxRecordBytes must be a positive integer");
    }
    this.#maxRecordBytes = maxRecordBytes;
  }

  /** Feeds one chunk and returns the records it completed. */
  push(chunk: Uint8Array): string[] {
    this.#assertUsable();
    const records: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      this.#append(chunk.subarray(start, end));
      if (newline >= 0) {
        records.push(this.#take(true));
      }
      start = end;
    }
    return records;
  }

  /** Ends input; returns the final record when stdout did not end with a newline. */
  end(): string[] {
    this.#assertUsable();
    return this.#pending === 0 ? [] : [this.#take(false)];
  }

  #assertUsable(): void {
    if (this.#failed) {
      throw new ProtocolFailure("protocol_error", "splitter already failed");
    }
  }

  #append(fragment: Uint8Array): void {
    if (this.#pending + fragment.length > this.#maxRecordBytes) {
      this.#failed = true;
      this.#parts = [];
      this.#pending = 0;
      throw new ProtocolFailure("output_limit", "record exceeds maxRecordBytes");
    }
    this.#parts.push(fragment.slice());
    this.#pending += fragment.length;
  }

  #take(newline: boolean): string {
    const bytes = new Uint8Array(this.#pending);
    let offset = 0;
    for (const part of this.#parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    this.#parts = [];
    this.#pending = 0;
    const body = newline ? bytes.subarray(0, bytes.length - 1) : bytes;
    try {
      return this.#decoder.decode(body);
    } catch (cause) {
      this.#failed = true;
      throw new ProtocolFailure("protocol_error", "record is not valid UTF-8", { cause });
    }
  }
}
