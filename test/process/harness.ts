import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixture } from "../support/corpus.ts";

/** Fails before any file or process is created unless running in the disposable container. */
export function guard(): void {
  if (process.env.OBEY_SDK_TEST_CONTAINER !== "1") {
    throw new Error("process tests create files and processes; run them with `just test process`");
  }
}

guard();

export const FAKE = join(import.meta.dirname, "fake-obey.mjs");

export function scratch(): string {
  guard();
  return mkdtempSync(join(tmpdir(), "obey-sdk-"));
}

export interface Step {
  /** Each line is written with "{call}" replaced by this step's invocation count. */
  readonly lines?: readonly string[];
  readonly exit?: number;
  readonly echo?: boolean;
  readonly skipStdin?: boolean;
  readonly delayMs?: number;
  readonly stderr?: string;
  readonly stderrRepeat?: number;
  readonly chunksHex?: readonly { readonly hex: string; readonly delayMs?: number }[];
  readonly count?: number;
  readonly padBytes?: number;
  readonly hugeBytes?: number;
  readonly flood?: boolean;
  readonly termLines?: readonly string[];
  readonly termExit?: number;
  readonly termStderr?: string;
  readonly ignoreTerm?: boolean;
  readonly hang?: boolean;
  /** Writes `<log>.ready` after `lines`, as a barrier for the test. */
  readonly ready?: boolean;
  /** Writes `{args, input}` (stdin as UTF-8) to `<log>.payload`. */
  readonly capture?: boolean;
}

/** A step, or one step per call with the last repeating. */
export type Plan = Readonly<Record<string, Step | readonly Step[]>>;

export interface Fake {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly log: string;
  invocations(): { command: string; args: string[]; pid: number; value: string | null }[];
}

export function fake(plan: Plan, extraEnv: Record<string, string> = {}): Fake {
  const dir = scratch();
  const planPath = join(dir, "plan.json");
  const log = join(dir, "log.ndjson");
  writeFileSync(planPath, JSON.stringify(plan));
  writeFileSync(log, "");
  return {
    dir,
    log,
    env: { FAKE_OBEY_PLAN: planPath, FAKE_OBEY_LOG: log, ...extraEnv },
    invocations: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line)),
  };
}

/** Removes whitespace outside strings, keeping every lexeme exactly as written. */
export function minify(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[++i];
      } else if (c === '"') {
        inString = false;
      }
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (!/\s/.test(c)) {
      out += c;
    }
  }
  return out;
}

/** A corpus fixture's records as single NDJSON lines with their exact lexemes. */
export function fixtureLines(name: string): string[] {
  return loadFixture(`${name}.json`).records.map(minify);
}

export function doctor(protocols: Record<string, readonly [string, readonly number[]]>): string {
  const capabilities: Record<string, unknown> = {};
  for (const [key, [protocol, versions]] of Object.entries(protocols)) {
    capabilities[key] = { protocol, versions };
  }
  return JSON.stringify({ schema: "obey.doctor", version: 1, status: "pass", capabilities });
}

export const RUN_V1 = { session_run: ["obey.session.run", [1]] } as const;
export const RUN_V2 = {
  session_run: ["obey.session.run", [1, 2]],
  daemon_status: ["obey.daemon.status", [1]],
} as const;

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function record(fields: Record<string, unknown>): string {
  return JSON.stringify({ protocol: "obey.session.run", version: 1, ...fields });
}
