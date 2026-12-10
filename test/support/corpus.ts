import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rawAt } from "../../src/core/json.ts";

export const corpusDir = join(import.meta.dirname, "..", "conformance");

export interface Fixture {
  readonly file: string;
  readonly name: string;
  readonly operation: string;
  readonly schema: string;
  readonly expected: string;
  readonly exitCode: number;
  /** Each record as the exact substring of the fixture file, never re-serialized. */
  readonly records: readonly string[];
  readonly rawStdout?: string;
  readonly generatedCase?: { readonly repeatByte: string; readonly size: number };
}

export function loadFixture(file: string): Fixture {
  const text = readFileSync(join(corpusDir, "fixtures", file), "utf8");
  const meta = JSON.parse(text) as {
    name: string;
    operation: string;
    schema: string;
    expected: string;
    exit_code: number;
    records?: unknown[];
    raw_stdout?: string;
    generated_case?: { repeat_byte: string; size: number };
  };
  const records = (meta.records ?? []).map((_, i) => {
    const raw = rawAt(text, ["records", i]);
    if (raw === undefined) {
      throw new Error(`${file}: record ${i} not found`);
    }
    return raw;
  });
  return {
    file,
    name: meta.name,
    operation: meta.operation,
    schema: meta.schema,
    expected: meta.expected,
    exitCode: meta.exit_code,
    records,
    ...(meta.raw_stdout === undefined ? {} : { rawStdout: meta.raw_stdout }),
    ...(meta.generated_case === undefined
      ? {}
      : {
          generatedCase: {
            repeatByte: meta.generated_case.repeat_byte,
            size: meta.generated_case.size,
          },
        }),
  };
}

export function manifestFiles(): string[] {
  const manifest = JSON.parse(readFileSync(join(corpusDir, "manifest.json"), "utf8")) as {
    sha256: Record<string, string>;
  };
  return Object.keys(manifest.sha256).sort();
}

export function fixtureFiles(): string[] {
  return readdirSync(join(corpusDir, "fixtures")).sort();
}
