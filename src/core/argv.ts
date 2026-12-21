import { ProtocolFailure } from "./failure.ts";
import { goTrimSpace } from "./text.ts";
import type { RunSettings, SessionOptions } from "./types.ts";

const STRING_FIELDS = [
  "provider",
  "model",
  "camp",
  "workingDirectory",
  "agent",
  "agentProfile",
  "timerOwner",
  "mode",
  "reasoningEffort",
  "festivalId",
  "taskId",
] as const satisfies readonly (keyof SessionOptions)[];

type StringField = (typeof STRING_FIELDS)[number];
type MutableSession = { -readonly [K in keyof SessionOptions]: SessionOptions[K] };

function invalid(message: string): ProtocolFailure {
  return new ProtocolFailure("invalid_options", message);
}

function copyConfig(config: unknown): Readonly<Record<string, unknown>> {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw invalid("config must be a JSON object");
  }
  let text: string;
  try {
    text = JSON.stringify(config);
  } catch (cause) {
    throw new ProtocolFailure("invalid_options", "config is not JSON-serializable", { cause });
  }
  return JSON.parse(text) as Record<string, unknown>;
}

/** Throws invalid_options unless `value` is undefined or a non-negative safe integer. */
export function validateMinContext(value: unknown): void {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
  ) {
    throw invalid("minContext must be a non-negative integer");
  }
}

/** Checks session option types at runtime, since JavaScript callers bypass the type system. */
export function validateSessionOptions(options: SessionOptions | undefined): void {
  if (options === undefined) {
    return;
  }
  if (typeof options !== "object" || options === null) {
    throw invalid("options must be an object");
  }
  for (const field of STRING_FIELDS) {
    const value: unknown = options[field];
    if (value !== undefined && typeof value !== "string") {
      throw invalid(`${field} must be a string`);
    }
  }
  if (
    options.timerPromptsToClient !== undefined &&
    typeof options.timerPromptsToClient !== "boolean"
  ) {
    throw invalid("timerPromptsToClient must be a boolean");
  }
  validateMinContext(options.minContext);
  if (options.config !== undefined) {
    copyConfig(options.config);
  }
}

/**
 * Go mergeSession: each string field of `override` that is non-empty replaces the default;
 * `timerPromptsToClient` can only be turned on; a present `config` replaces the default's.
 * The result shares no objects with either input.
 */
export function mergeSession(
  base: SessionOptions | undefined,
  override: SessionOptions | undefined,
): SessionOptions {
  const out: MutableSession = {};
  for (const field of STRING_FIELDS) {
    const value: string | undefined =
      override?.[field] !== undefined && override[field] !== "" ? override[field] : base?.[field];
    if (value !== undefined && value !== "") {
      (out as Record<StringField, string>)[field] = value;
    }
  }
  if (base?.timerPromptsToClient === true || override?.timerPromptsToClient === true) {
    out.timerPromptsToClient = true;
  }
  const minContext = (override?.minContext ?? 0) > 0 ? override?.minContext : base?.minContext;
  if (minContext !== undefined && minContext > 0) {
    out.minContext = minContext;
  }
  const config = override?.config ?? base?.config;
  if (config !== undefined) {
    out.config = copyConfig(config);
  }
  return out;
}

/**
 * Go Client.prepareRun: merges per-call options over the client's session defaults, lets the
 * client camp win when the call names none, then validates. Throws invalid_options.
 */
export function prepareRun(
  defaults: SessionOptions | undefined,
  clientCamp: string | undefined,
  options: RunSettings | undefined,
): RunSettings {
  validateSessionOptions(defaults);
  validateSessionOptions(options);
  const merged: { -readonly [K in keyof RunSettings]: RunSettings[K] } = mergeSession(
    defaults,
    options,
  );
  if ((options?.camp ?? "") === "" && clientCamp !== undefined && clientCamp !== "") {
    merged.camp = clientCamp;
  }
  if (goTrimSpace(merged.provider ?? "") === "" || goTrimSpace(merged.model ?? "") === "") {
    throw invalid("provider and model are required");
  }
  const files = options?.files;
  if (files !== undefined) {
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
      throw invalid("files must be an array of strings");
    }
    merged.files = [...files];
  }
  const timeout = options?.runTimeoutMs;
  if (timeout !== undefined) {
    if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0) {
      throw invalid("runTimeoutMs must be a non-negative integer");
    }
    merged.runTimeoutMs = timeout;
  }
  if (options?.requireLiveEvents !== undefined) {
    if (typeof options.requireLiveEvents !== "boolean") {
      throw invalid("requireLiveEvents must be a boolean");
    }
    merged.requireLiveEvents = options.requireLiveEvents;
  }
  return merged;
}

/** Throws invalid_input for a blank prompt (Go strings.TrimSpace check). */
export function validatePrompt(prompt: unknown): string {
  if (typeof prompt !== "string" || goTrimSpace(prompt) === "") {
    throw new ProtocolFailure("invalid_input", "prompt is required");
  }
  return prompt;
}

/** Formats whole milliseconds exactly as Go's time.Duration.String() does. */
export function formatGoDuration(ms: number): string {
  if (ms === 0) {
    return "0s";
  }
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const wholeSeconds = Math.floor((ms % 60_000) / 1000);
  const fraction = ms % 1000;
  const seconds =
    fraction === 0
      ? `${wholeSeconds}`
      : `${wholeSeconds}.${String(fraction).padStart(3, "0").replace(/0+$/, "")}`;
  if (hours > 0) {
    return `${hours}h${minutes}m${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m${seconds}s`;
  }
  return `${seconds}s`;
}

/** The `--min-context` value, or undefined when the option is unset (undefined or 0). */
export function minContextArg(minContext: number | undefined): string | undefined {
  return minContext !== undefined && minContext > 0 ? String(minContext) : undefined;
}

/**
 * The `obey run` argument list for prepared settings (Go runArgs). Run v1 is flagless;
 * v2 appends `--protocol-version 2`. The prompt is never an argument; it goes on stdin.
 */
export function runArgs(settings: RunSettings, version: 1 | 2): string[] {
  const args = [
    "run",
    "--input",
    "-",
    "--json",
    "--provider",
    settings.provider ?? "",
    "--model",
    settings.model ?? "",
  ];
  const pairs: readonly (readonly [string, string | undefined])[] = [
    ["--campaign", settings.camp],
    ["--workdir", settings.workingDirectory],
    ["--agent", settings.agent],
    ["--agent-profile", settings.agentProfile],
    ["--timer-owner", settings.timerOwner],
    ["--mode", settings.mode],
    ["--reasoning-effort", settings.reasoningEffort],
    ["--festival", settings.festivalId],
    ["--task", settings.taskId],
    ["--min-context", minContextArg(settings.minContext)],
    ["--config", settings.config === undefined ? undefined : JSON.stringify(settings.config)],
  ];
  for (const [flag, value] of pairs) {
    if (value !== undefined && value !== "") {
      args.push(flag, value);
    }
  }
  if (settings.timerPromptsToClient === true) {
    args.push("--timer-prompts-to-client");
  }
  for (const file of settings.files ?? []) {
    args.push("--file", file);
  }
  if (settings.runTimeoutMs !== undefined) {
    args.push("--timeout", formatGoDuration(settings.runTimeoutMs));
  }
  if (version === 2) {
    args.push("--protocol-version", "2");
  }
  return args;
}
