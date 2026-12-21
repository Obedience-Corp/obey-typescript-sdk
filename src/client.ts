import {
  formatGoDuration,
  mergeSession,
  minContextArg,
  prepareRun,
  runArgs,
  validateMinContext,
  validatePrompt,
  validateSessionOptions,
} from "./core/argv.ts";
import { sessionInfoIdentity } from "./core/control.ts";
import { Decoder } from "./core/decoder.ts";
import {
  decodeModelCatalog,
  decodeProviderCatalog,
  decodeReadiness,
  discoveryHeader,
  type ModelCatalog,
  PROVIDER_CHECK,
  PROVIDER_LIST,
  PROVIDER_MODELS,
  type PreflightRequest,
  type ProviderCatalog,
  type Readiness,
  type ToolPolicy,
} from "./core/discovery.ts";
import {
  type DaemonProbe,
  daemonStatusFromPing,
  decodeCapabilities,
  planRun,
  runNeedsDaemonStatus,
  supports,
} from "./core/doctor.ts";
import type { Envelope } from "./core/envelope.ts";
import { isObeyError, markValidated, ObeyError } from "./core/errors.ts";
import { ProtocolFailure } from "./core/failure.ts";
import { str } from "./core/fields.ts";
import { isObject, parseJson } from "./core/json.ts";
import {
  decodeMachineList,
  decodeMachineStatus,
  MACHINES_LIST,
  MACHINES_STATUS,
  type MachineList,
  type MachineStatusReport,
} from "./core/machines.ts";
import { decodePoolStatus, POOLS_STATUS, type PoolStatusReport } from "./core/pools.ts";
import { decodeReadError, type ReadError } from "./core/readerror.ts";
import { type ProcessOutcome, ResultBuilder } from "./core/result.ts";
import { goTrimSpace, utf8Length } from "./core/text.ts";
import type {
  Capabilities,
  DaemonStatus,
  Diagnostic,
  Limits,
  Result,
  RunSettings,
  SessionOptions,
  SessionRef,
  TurnRef,
} from "./core/types.ts";
import {
  decodeUsageRollup,
  USAGE_ROLLUP,
  type UsageRollup,
  type UsageRollupRequest,
  usageRollupArgs,
} from "./core/usage.ts";
import { compact, nonEmpty } from "./core/values.ts";
import { type EventStream, type ObserveOptions, startEventStream } from "./events.ts";
import type { MachineCall, MachineRequest, Ops } from "./ops.ts";
import {
  abortError,
  bounded,
  type CallOptions,
  invalid,
  signalOf,
  timing,
  withSignal,
} from "./options.ts";
import { AttachmentError, validateSendFiles } from "./process/attachments.ts";
import { ExecutableError, executableIdentity, resolveExecutable } from "./process/executable.ts";
import { normalizeLimits, type ProcessLimits } from "./process/limits.ts";
import { type ChildHandle, Runner, StartFailure } from "./process/runner.ts";
import {
  causeFor,
  fullUUID,
  type Scope,
  scopedError,
  scopeError,
  scopeFields,
  sessionRefProblem,
  turnRefProblem,
} from "./scope.ts";
import { Session, Turn } from "./session.ts";
import { RunStream } from "./stream.ts";

export interface ClientOptions {
  /** Camp used when a call names none. */
  readonly camp?: string;
  /** Daemon socket, passed to every command as `--socket`. */
  readonly socket?: string;
  /** Working directory of every child, and the base for relative attachment paths. */
  readonly cwd?: string;
  /** Environment overrides for the child only. */
  readonly env?: Readonly<Record<string, string>>;
  readonly sessionDefaults?: SessionOptions;
  readonly limits?: Limits;
}

export interface RunOptions extends SessionOptions {
  readonly files?: readonly string[];
  /** Forwarded to the CLI as `--timeout`. Undefined keeps the CLI default; 0 disables it. */
  readonly runTimeoutMs?: number;
  /** Reject with unsupported_capability instead of falling back to final-only run v1. */
  readonly requireLiveEvents?: boolean;
  /** Ends the child (not daemon work); rejects with timeout or canceled. */
  readonly signal?: AbortSignal;
}

/** The capability probe argv, as Go Client.capabilities spawns it (pkg/obey/client.go). */
export const CAPABILITY_PROBE_ARGS: readonly string[] = Object.freeze(["doctor", "--json"]);

/** The handshake discovery uses instead of broad doctor health checks (Go discovery.go). */
const DISCOVERY_PROBE_ARGS: readonly string[] = Object.freeze([
  "doctor",
  "--json",
  "--capabilities-only",
]);

function discoveryDecodeError(operation: string, text: string, cause: unknown): ObeyError {
  if (cause instanceof ProtocolFailure && cause.code === "scope_mismatch") {
    return new ObeyError({ code: "scope_mismatch", operation, rawRecord: text, cause });
  }
  return new ObeyError(
    compact({
      code: "protocol_error",
      operation,
      message: cause instanceof Error ? cause.message : undefined,
      rawRecord: text,
      cause,
    }),
  );
}

function decodeDiscovery<T>(operation: string, text: string, decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    throw discoveryDecodeError(operation, text, error);
  }
}

const NO_SCOPE: Scope = { campId: "", sessionId: "" };

function scopeOf(ref: Partial<TurnRef>): Scope {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    campId: text(ref.campId),
    sessionId: text(ref.sessionId),
    turnId: text(ref.turnId),
    idempotencyKey: text(ref.idempotencyKey),
    clientRef: text(ref.clientRef),
  };
}

const RETAINED = new Set([
  "local.v1.PingResponse",
  "local.v1.RespondApprovalResponse",
  "local.v1.StopSessionResponse",
  "local.v1.CancelTurnResponse",
  "local.v1.SendMessageResponse",
]);

interface Probe {
  readonly identity: string;
  readonly controller: AbortController;
  promise: Promise<Capabilities>;
  waiters: number;
}

function fromFailure(operation: string, error: unknown, fallback = "protocol_error"): ObeyError {
  if (isObeyError(error)) {
    return error;
  }
  return new ObeyError(
    compact({
      code: error instanceof ProtocolFailure ? error.code : fallback,
      operation,
      message: error instanceof Error ? error.message : undefined,
      cause: error,
    }),
  );
}

function outcomeCause(out: ProcessOutcome): unknown {
  return out.abort !== undefined && out.abortReason !== undefined ? out.abortReason : out.failure;
}

function stringOption(value: unknown, name: string): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw invalid("construct", `${name} must be a string`);
  }
  return value === "" ? undefined : value;
}

function copyEnv(env: unknown): Readonly<Record<string, string>> | undefined {
  if (env === undefined) {
    return undefined;
  }
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw invalid("construct", "env must be an object of strings");
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      key === "" ||
      key.includes("=") ||
      key.includes("\0") ||
      typeof value !== "string" ||
      value.includes("\0")
    ) {
      throw invalid("construct", "invalid environment override");
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

/**
 * Runs agent work through the installed `obey` CLI (Go Client). Construction resolves the
 * executable synchronously and makes no daemon call. Calls may overlap; each spawns its own
 * child. `close()` ends this client's children and never signals the daemon.
 */
export type { CallOptions } from "./options.ts";
export { timing } from "./options.ts";

export class ObeyClient implements AsyncDisposable {
  readonly #binary: string;
  readonly #camp: string | undefined;
  readonly #socket: string | undefined;
  readonly #cwd: string | undefined;
  readonly #ops: Ops;
  readonly #env: Readonly<Record<string, string>> | undefined;
  readonly #defaults: SessionOptions;
  readonly #limits: ProcessLimits;
  readonly #runner: Runner;
  #closed = false;
  #cache: { readonly identity: string; readonly value: Capabilities } | undefined;
  #probe: Probe | undefined;

  constructor(binaryPath: string, options?: ClientOptions) {
    let binary: string;
    try {
      binary = resolveExecutable(binaryPath);
    } catch (cause) {
      throw new ObeyError(
        compact({
          code: "binary_not_found",
          operation: "construct",
          message: cause instanceof Error ? cause.message : undefined,
          cause,
        }),
      );
    }
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw invalid("construct", "options must be an object");
    }
    this.#binary = binary;
    this.#camp = stringOption(options?.camp, "camp");
    this.#socket = stringOption(options?.socket, "socket");
    this.#cwd = stringOption(options?.cwd, "cwd");
    this.#env = copyEnv(options?.env);
    try {
      validateSessionOptions(options?.sessionDefaults);
      this.#defaults = Object.freeze(mergeSession(undefined, options?.sessionDefaults));
      this.#limits = normalizeLimits(options?.limits);
    } catch (error) {
      throw fromFailure("construct", error, "invalid_options");
    }
    this.#runner = new Runner(binary, this.#limits);
    this.#ops = Object.freeze({
      limits: this.#limits,
      cwd: this.#cwd,
      camp: this.#camp,
      defaultCamp: this.#defaults.camp,
      checkOpen: () => this.#checkOpen(),
      requireProtocol: (
        key: string,
        name: string,
        version: number,
        signal: AbortSignal | undefined,
      ) => this.#requireProtocol(key, name, version, signal),
      requireFeatures: (features: readonly string[], signal: AbortSignal | undefined) =>
        this.#requireFeatures(features, signal),
      readJSON: (
        args: readonly string[],
        operation: string,
        ref: Scope,
        signal: AbortSignal | undefined,
      ) => this.#readJSON(args, operation, ref, signal),
      machineCall: (request: MachineRequest, signal: AbortSignal | undefined) =>
        this.#machineCall(request, signal),
      start: (args: readonly string[], signal: AbortSignal) => this.#start(args, undefined, signal),
      invocationError: (operation: string, out: ProcessOutcome) =>
        this.#invocationError(operation, out),
    });
  }

  /** A client for `obey` resolved on PATH. */
  static fromPath(options?: ClientOptions): ObeyClient {
    return new ObeyClient("obey", options);
  }

  /** Ends this client's children and makes later calls reject with closed_client. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#runner.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** The CLI's advertised protocols, cached by executable identity. */
  capabilities(options?: CallOptions): Promise<Capabilities> {
    return this.#capabilities(false, options);
  }

  /** Probes the CLI again, replacing the cached capabilities. */
  refreshCapabilities(options?: CallOptions): Promise<Capabilities> {
    return this.#capabilities(true, options);
  }

  /** Daemon version and features. Read on every call, never cached. */
  async status(options?: CallOptions): Promise<DaemonStatus> {
    const signal = signalOf(options, "status");
    this.#checkOpen();
    await this.#requireProtocol("daemon_status", "obey.daemon.status", 1, signal);
    let records: Envelope[];
    try {
      records = await this.#machineDocument(
        ["status", "--json", "--protocol-version", "1"],
        "status",
        "obey.daemon.status",
        signal,
      );
    } catch (error) {
      this.#cache = undefined;
      throw error;
    }
    let payload: string | undefined;
    for (const record of records) {
      if (record.type === "event" && record.payloadType === "local.v1.PingResponse") {
        payload = record.payload;
      }
    }
    try {
      return daemonStatusFromPing(payload ?? "");
    } catch (error) {
      throw fromFailure("status", error);
    }
  }

  /** Configured provider profiles and defaults; contacts no provider endpoint. */
  async providers(options?: CallOptions): Promise<ProviderCatalog> {
    const signal = signalOf(options, "providers");
    const text = await this.#discovery(
      "provider_list",
      PROVIDER_LIST,
      "providers",
      ["providers"],
      signal,
    );
    return decodeDiscovery("providers", text, () => decodeProviderCatalog(text));
  }

  /** The provider's model catalog, following the daemon's catalog cache policy. */
  models(provider: string, options?: CallOptions): Promise<ModelCatalog> {
    return this.#models(provider, false, options);
  }

  /** Asks the daemon for a new model catalog snapshot. */
  refreshModels(provider: string, options?: CallOptions): Promise<ModelCatalog> {
    return this.#models(provider, true, options);
  }

  /**
   * Pool status: members, slots in use and free, queue depth and health. Empty `name` reads
   * every pool. Needs `pools_status` (Obey 0.15.0 or later). Read-only.
   */
  async pools(name?: string, options?: CallOptions): Promise<PoolStatusReport> {
    const signal = signalOf(options, "pools");
    this.#checkOpen();
    if (name !== undefined && typeof name !== "string") {
      throw invalid("pools", "name must be a string");
    }
    const pool = goTrimSpace(name ?? "");
    const args = pool === "" ? ["pools", "status"] : ["pools", "status", pool];
    const text = await this.#discovery("pools_status", POOLS_STATUS, "pools", args, signal, true);
    return decodeDiscovery("pools", text, () => decodePoolStatus(text, pool));
  }

  /** The paired machines. Needs `machines_list` (Obey 0.15.0 or later). Read-only. */
  async machines(options?: CallOptions): Promise<MachineList> {
    const signal = signalOf(options, "machines");
    const text = await this.#discovery(
      "machines_list",
      MACHINES_LIST,
      "machines",
      ["machines", "list"],
      signal,
      true,
    );
    return decodeDiscovery("machines", text, () => decodeMachineList(text));
  }

  /**
   * Live status of one paired machine, or of all when `machineId` is empty. Needs
   * `machines_status` (Obey 0.15.0 or later). Read-only.
   */
  async machineStatus(machineId?: string, options?: CallOptions): Promise<MachineStatusReport> {
    const signal = signalOf(options, "machine_status");
    this.#checkOpen();
    if (machineId !== undefined && typeof machineId !== "string") {
      throw invalid("machine_status", "machineId must be a string");
    }
    const id = goTrimSpace(machineId ?? "");
    const args = id === "" ? ["machines", "status"] : ["machines", "status", id];
    const text = await this.#discovery(
      "machines_status",
      MACHINES_STATUS,
      "machine_status",
      args,
      signal,
      true,
    );
    return decodeDiscovery("machine_status", text, () => decodeMachineStatus(text, id));
  }

  /**
   * Token and cost usage grouped by model, provider, machine, member or agent. Needs
   * `usage_rollup` (Obey 0.15.0 or later). Read-only.
   */
  async usageRollup(request?: UsageRollupRequest, options?: CallOptions): Promise<UsageRollup> {
    const signal = signalOf(options, "usage_rollup");
    this.#checkOpen();
    let args: string[];
    try {
      args = usageRollupArgs(request);
    } catch (error) {
      throw fromFailure("usage_rollup", error, "invalid_options");
    }
    const text = await this.#discovery(
      "usage_rollup",
      USAGE_ROLLUP,
      "usage_rollup",
      args,
      signal,
      true,
    );
    return decodeDiscovery("usage_rollup", text, () => decodeUsageRollup(text));
  }

  /**
   * A readiness snapshot for a provider and model. `ready` needs every check ready;
   * `hasFailures` reports explicit unavailable or unsupported checks. Not a reservation.
   */
  async preflight(request: PreflightRequest, options?: CallOptions): Promise<Readiness> {
    const signal = signalOf(options, "preflight");
    this.#checkOpen();
    if (typeof request !== "object" || request === null) {
      throw invalid("preflight", "request must be an object");
    }
    const provider = typeof request.provider === "string" ? goTrimSpace(request.provider) : "";
    if (provider === "") {
      throw invalid("preflight", "provider is required");
    }
    for (const key of ["model", "camp", "workingDirectory", "toolPolicy"] as const) {
      if (request[key] !== undefined && typeof request[key] !== "string") {
        throw invalid("preflight", `${key} must be a string`);
      }
    }
    if (request.requireLiveEvents !== undefined && typeof request.requireLiveEvents !== "boolean") {
      throw invalid("preflight", "requireLiveEvents must be a boolean");
    }
    if ((request.camp ?? "") !== "" || (request.workingDirectory ?? "") !== "") {
      throw new ObeyError({
        code: "unsupported_capability",
        operation: "preflight",
        message: "camp and working-directory preflight are not supported by this CLI contract",
      });
    }
    const requested: string | undefined = request.toolPolicy;
    const toolPolicy = requested === undefined || requested === "" ? "daemon" : requested;
    if (toolPolicy !== "daemon" && toolPolicy !== "off") {
      throw invalid("preflight", "unknown tool policy");
    }
    const model = request.model ?? "";
    const requireLiveEvents = request.requireLiveEvents === true;
    const args = ["providers", "check", provider, "--tools", toolPolicy];
    if (model !== "") {
      args.push("--model", model);
    }
    if (requireLiveEvents) {
      args.push("--require-live-events");
    }
    const text = await this.#discovery("provider_check", PROVIDER_CHECK, "preflight", args, signal);
    return decodeDiscovery("preflight", text, () =>
      decodeReadiness(text, {
        provider,
        model,
        toolPolicy: toolPolicy as ToolPolicy,
        requireLiveEvents,
      }),
    );
  }

  /**
   * Creates a daemon-owned session (Go CreateSession). It outlives this client; only
   * `session.stop()` ends it. If creation fails after the daemon assigned an ID, the
   * rejection carries it in `session`.
   */
  async createSession(options?: SessionOptions & CallOptions): Promise<Session> {
    const signal = signalOf(options, "session.create");
    this.#checkOpen();
    let opts: SessionOptions;
    try {
      validateMinContext(options?.minContext);
    } catch (error) {
      throw fromFailure("session.create", error, "invalid_options");
    }
    try {
      validateSessionOptions(options);
      opts = mergeSession(this.#defaults, options);
    } catch (error) {
      throw new ObeyError(
        compact({
          code: "invalid_input",
          operation: "session.create",
          message: error instanceof Error ? error.message : undefined,
          cause: error,
        }),
      );
    }
    let camp = opts.camp ?? "";
    if ((options?.camp ?? "") === "" && this.#camp !== undefined) {
      camp = this.#camp;
    }
    const ref: Scope = { campId: camp, sessionId: "" };
    if (
      goTrimSpace(camp) === "" ||
      goTrimSpace(opts.provider ?? "") === "" ||
      goTrimSpace(opts.model ?? "") === ""
    ) {
      throw scopedError(
        "invalid_input",
        "session.create",
        ref,
        "explicit camp/provider/model required",
      );
    }
    try {
      await this.#requireProtocol("session_create", "obey.session.create", 1, signal);
      if ((opts.timerOwner ?? "") !== "") {
        await this.#requireProtocol("session_timers", "obey.session.timers", 1, signal);
      }
      if (opts.timerPromptsToClient === true) {
        await this.#requireProtocol("session_timers", "obey.session.timers", 2, signal);
      }
      if ((opts.minContext ?? 0) > 0) {
        await this.#requireProtocol("session_min_context", "obey.session.min_context", 1, signal);
      }
    } catch (error) {
      throw scopeError(error, ref);
    }
    const args = [
      "session",
      "create",
      "--campaign",
      camp,
      "--provider",
      opts.provider as string,
      "--model",
      opts.model as string,
      "--json",
      "--protocol-version",
      "1",
    ];
    for (const [flag, value] of [
      ["--workdir", opts.workingDirectory],
      ["--agent", opts.agent],
      ["--agent-profile", opts.agentProfile],
      ["--timer-owner", opts.timerOwner],
      ["--mode", opts.mode],
      ["--reasoning-effort", opts.reasoningEffort],
      ["--festival", opts.festivalId],
      ["--task", opts.taskId],
      ["--min-context", minContextArg(opts.minContext)],
    ] as const) {
      if (value !== undefined && value !== "") {
        args.push(flag, value);
      }
    }
    if (opts.timerPromptsToClient === true) {
      args.push("--timer-prompts-to-client");
    }
    if (opts.config !== undefined) {
      args.push("--config", JSON.stringify(opts.config));
    }
    const call = await this.#machineCall(
      { args, operation: "session.create", name: "obey.session.create", ref },
      signal,
    );
    if (call.error !== undefined) {
      throw call.error;
    }
    for (const record of call.records) {
      if (record.type === "session_created") {
        return new Session(this.#ops, { campId: record.campId, sessionId: record.sessionId });
      }
    }
    throw scopedError(
      "indeterminate_creation",
      "session.create",
      ref,
      "creation succeeded without identity",
    );
  }

  /** Opens an existing session after confirming its exact camp and ID (Go OpenSession). */
  async openSession(ref: SessionRef, options?: CallOptions): Promise<Session> {
    const signal = signalOf(options, "session.open");
    this.#checkOpen();
    const problem = sessionRefProblem(ref);
    if (problem !== undefined) {
      const scope = typeof ref === "object" && ref !== null ? scopeOf(ref) : NO_SCOPE;
      throw scopedError("invalid_input", "session.open", scope, problem);
    }
    const scope: Scope = { campId: ref.campId, sessionId: ref.sessionId };
    const text = await this.#readJSON(
      ["session", "info", `id:${ref.sessionId}`],
      "session.info",
      scope,
      signal,
    );
    let identity: SessionRef;
    try {
      identity = sessionInfoIdentity(text);
    } catch (cause) {
      throw scopedError("protocol_error", "session.open", scope, "invalid session info", { cause });
    }
    if (identity.sessionId !== ref.sessionId || identity.campId !== ref.campId) {
      throw scopedError(
        "scope_mismatch",
        "session.open",
        scope,
        "returned session scope differs from requested identity",
        {
          rawRecord: text,
        },
      );
    }
    return new Session(this.#ops, scope);
  }

  /** Opens an existing turn after reading its state (Go OpenTurn). */
  async openTurn(ref: TurnRef, options?: CallOptions): Promise<Turn> {
    const signal = signalOf(options, "turn.open");
    this.#checkOpen();
    const problem = turnRefProblem(ref);
    if (problem !== undefined) {
      const scope = typeof ref === "object" && ref !== null ? scopeOf(ref) : NO_SCOPE;
      throw scopedError("invalid_input", "turn.open", scope, problem);
    }
    const turn = new Turn(this.#ops, ref, undefined);
    await turn.state(withSignal(signal));
    return turn;
  }

  /**
   * Observes a camp's activity (Go Observe): recent history, then live events with `follow`.
   * The camp defaults to the client's camp, then the session defaults' camp.
   */
  async observe(options?: ObserveOptions): Promise<EventStream> {
    const signal = signalOf(options, "observe");
    this.#checkOpen();
    const o: ObserveOptions = options ?? {};
    for (const key of ["camp", "cursor"] as const) {
      if (o[key] !== undefined && typeof o[key] !== "string") {
        throw invalid("observe", `${key} must be a string`);
      }
    }
    if (o.follow !== undefined && typeof o.follow !== "boolean") {
      throw invalid("observe", "follow must be a boolean");
    }
    if (
      o.tail !== undefined &&
      (typeof o.tail !== "number" ||
        !Number.isInteger(o.tail) ||
        o.tail < 0 ||
        o.tail > 0xffff_ffff)
    ) {
      throw invalid("observe", "tail must be an integer from 0 to 4294967295");
    }
    const ids: unknown = o.sessionIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
      throw invalid("observe", "sessionIds must be an array of strings");
    }
    const sessionIds = [...((ids as string[] | undefined) ?? [])];
    const camp = o.camp || this.#camp || this.#defaults.camp || "";
    const cursor = o.cursor ?? "";
    if (goTrimSpace(camp) === "" || camp.includes("\u0000") || cursor.includes("\u0000")) {
      throw new ObeyError({
        code: "invalid_input",
        operation: "observe",
        message: "explicit camp and valid cursor required",
      });
    }
    for (const id of sessionIds) {
      if (goTrimSpace(id) === "" || id.includes("\u0000")) {
        throw new ObeyError({
          code: "invalid_input",
          operation: "observe",
          message: "session filters must be exact nonempty IDs",
        });
      }
    }
    const follow = o.follow === true;
    let tail = o.tail ?? 0;
    if (tail === 0 && !follow) {
      tail = 20;
    }
    if (follow && tail === 0 && cursor !== "") {
      throw invalid("observe", "history cursor requires a positive tail");
    }
    await this.#requireProtocol("observe", "obey.observe", 1, signal);
    if (follow) {
      await this.#requireFeatures(["chat_surfaces"], signal);
    }
    const args = [
      "observe",
      "--campaign",
      camp,
      "--json",
      "--protocol-version",
      "1",
      "--tail",
      String(tail),
    ];
    if (follow) {
      args.push("--follow");
    }
    if (cursor !== "") {
      args.push("--cursor", cursor);
    }
    for (const id of sessionIds) {
      args.push("--session", id);
    }
    return startEventStream(this.#ops, {
      args,
      name: "obey.observe",
      camp,
      requested: "",
      filters: new Set(sessionIds),
      from: 0n,
      signal,
    });
  }

  /** Runs one prompt in a session the CLI creates and cleans up, and resolves with its Result. */
  async runPrompt(prompt: string, options?: RunOptions): Promise<Result> {
    const stream = await this.streamPrompt(prompt, options);
    return stream.result();
  }

  /**
   * Starts one prompt and returns its event stream. Live events need run v2, an explicit camp
   * and the daemon features Go checks; otherwise the run is final-only v1, or rejects with
   * unsupported_capability when `requireLiveEvents` is set. Nothing is spawned for `obey run`
   * until every check passes.
   */
  async streamPrompt(prompt: string, options?: RunOptions): Promise<RunStream> {
    this.#checkOpen();
    const signal = signalOf(options, "run");
    let settings: RunSettings;
    try {
      settings = prepareRun(this.#defaults, this.#camp, options);
      validatePrompt(prompt);
    } catch (error) {
      throw fromFailure("run", error, "invalid_options");
    }
    const capabilities = await this.capabilities(withSignal(signal));
    let daemon: DaemonProbe | undefined;
    if (runNeedsDaemonStatus(capabilities, settings)) {
      try {
        daemon = { kind: "status", status: await this.status(withSignal(signal)) };
      } catch (error) {
        if (!isObeyError(error) || error.code !== "unsupported_protocol") {
          throw error;
        }
        daemon = { kind: "unsupported_protocol" };
      }
    }
    let plan: ReturnType<typeof planRun>;
    try {
      plan = planRun(capabilities, settings, daemon);
    } catch (error) {
      throw fromFailure("run", error);
    }
    if (plan.version === 2) {
      try {
        await validateSendFiles(prompt, settings.files ?? [], this.#cwd, signal);
      } catch (error) {
        if (signal?.aborted === true) {
          throw abortError("run", signal);
        }
        throw new ObeyError({
          code: "invalid_input",
          operation: "run",
          message: error instanceof Error ? error.message : "invalid attachment",
          cause: error instanceof AttachmentError ? (error.cause ?? error) : error,
        });
      }
    }
    const child = await this.#start(
      runArgs(settings, plan.version),
      new TextEncoder().encode(prompt),
      signal,
    );
    const builder = new ResultBuilder(
      "obey.session.run",
      plan.version,
      this.#limits.maxResultBytes,
    );
    builder.decoder.requireAcceptance = plan.requireAcceptance;
    return new RunStream(child, builder, plan.fidelity);
  }

  async #models(
    provider: string,
    refresh: boolean,
    options: CallOptions | undefined,
  ): Promise<ModelCatalog> {
    const operation = refresh ? "refresh_models" : "models";
    const signal = signalOf(options, operation);
    this.#checkOpen();
    const id = typeof provider === "string" ? goTrimSpace(provider) : "";
    if (id === "") {
      throw invalid(operation, "provider is required");
    }
    const args = ["providers", "models", id];
    if (refresh) {
      args.push("--refresh");
    }
    const text = await this.#discovery("provider_models", PROVIDER_MODELS, operation, args, signal);
    return decodeDiscovery(operation, text, () => decodeModelCatalog(text, id));
  }

  /**
   * Go Client.discovery: the capabilities-only handshake, then the command, both inside one
   * 30 s bound, with the remaining time forwarded as `--timeout`. `plain` is for commands
   * with no `--protocol-version` or `--timeout` flag: the argv is `args --json`, the bound is
   * enforced here, and a document for another schema or version is a protocol_error.
   */
  async #discovery(
    key: string,
    name: string,
    operation: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
    plain = false,
  ): Promise<string> {
    this.#checkOpen();
    const ms = timing.unaryTimeoutMs;
    const deadline = Date.now() + ms;
    const bound = bounded(signal, ms);
    try {
      const caps = await this.#finiteDocument(DISCOVERY_PROBE_ARGS, operation, bound.signal);
      let supported = false;
      let decodeError: unknown;
      try {
        const doc = decodeCapabilities(caps.text);
        supported =
          caps.out.exitCode === 0 && doc.healthStatus === "unknown" && supports(doc, key, name, 1);
      } catch (error) {
        decodeError = error;
      }
      if (!supported) {
        throw new ObeyError(
          compact({
            code: "unsupported_protocol",
            operation,
            protocol: { name, version: 1 },
            exitCode: caps.out.exitCode,
            stderrTail: caps.out.stderrTail,
            cause: decodeError ?? caps.out.failure,
          }),
        );
      }
      const remaining = Math.floor(deadline - Date.now());
      if (remaining <= 0) {
        throw new ObeyError({
          code: "timeout",
          operation,
          cause: new DOMException("discovery deadline exceeded", "TimeoutError"),
        });
      }
      const { text, out } = await this.#finiteDocument(
        plain
          ? [...args, "--json"]
          : [
              ...args,
              "--json",
              "--protocol-version",
              "1",
              "--timeout",
              formatGoDuration(remaining),
            ],
        operation,
        bound.signal,
      );
      let head: ReturnType<typeof discoveryHeader>;
      try {
        head = discoveryHeader(text, name, out.exitCode);
      } catch (error) {
        throw discoveryDecodeError(operation, text, error);
      }
      switch (head.kind) {
        case "ok":
          return text;
        case "machine_error":
          throw new ObeyError(
            compact({
              code: head.code,
              operation,
              message: nonEmpty(head.message),
              protocol: { name, version: 1 },
              exitCode: out.exitCode,
              stderrTail: out.stderrTail,
              rawRecord: text,
              cause: causeFor(head.code, head.message),
            }),
          );
        case "unsupported":
          throw new ObeyError({
            code: plain ? "protocol_error" : "unsupported_protocol",
            operation,
            protocol: { name: head.schema, version: head.version },
            rawRecord: text,
          });
        default:
          throw new ObeyError(
            compact({
              code: "command_error",
              operation,
              exitCode: out.exitCode,
              stderrTail: out.stderrTail,
              cause: out.failure,
            }),
          );
      }
    } finally {
      bound.dispose();
    }
  }

  /**
   * Go finiteDocument: the whole output joined by newlines, bounded by maxRecordBytes. A
   * nonzero exit alone is not an error here; aborts, limits and transport failures are.
   */
  async #finiteDocument(
    args: readonly string[],
    operation: string,
    signal: AbortSignal,
  ): Promise<{ readonly text: string; readonly out: ProcessOutcome }> {
    const child = await this.#start(args, undefined, signal);
    let text = "";
    let bytes = 0;
    let limited = false;
    for (;;) {
      const record = await child.drainNext();
      if (record === undefined) {
        break;
      }
      if (limited) {
        continue;
      }
      bytes += utf8Length(record) + 1;
      if (bytes > this.#limits.maxRecordBytes) {
        limited = true;
        child.cancel({ kind: "output_limit" });
        continue;
      }
      text += `${record}\n`;
    }
    const out = await child.wait();
    if (
      limited ||
      out.outputLimit === true ||
      out.abort !== undefined ||
      out.failure !== undefined
    ) {
      throw this.#invocationError(operation, limited ? { ...out, outputLimit: true } : out);
    }
    return { text, out };
  }

  #checkOpen(): void {
    if (this.#closed) {
      throw new ObeyError({ code: "closed_client", operation: "client" });
    }
  }

  async #start(
    args: readonly string[],
    stdin: Uint8Array | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ChildHandle> {
    this.#checkOpen();
    const full = this.#socket === undefined ? [...args] : ["--socket", this.#socket, ...args];
    try {
      return await this.#runner.start({
        args: full,
        cwd: this.#cwd,
        env: this.#env,
        stdin,
        signal,
      });
    } catch (error) {
      if (error instanceof StartFailure) {
        throw new ObeyError(
          compact({
            code: error.code,
            operation: "start",
            message: error.message,
            cause: error.cause,
          }),
        );
      }
      throw fromFailure("start", error, "command_error");
    }
  }

  #identity(): string {
    try {
      return executableIdentity(this.#binary);
    } catch (cause) {
      throw new ObeyError({
        code: "binary_not_found",
        operation: "capabilities",
        cause: cause instanceof ExecutableError ? (cause.cause ?? cause) : cause,
      });
    }
  }

  async #capabilities(refresh: boolean, options: CallOptions | undefined): Promise<Capabilities> {
    const signal = signalOf(options, "capabilities");
    this.#checkOpen();
    const identity = this.#identity();
    if (!refresh && this.#cache?.identity === identity) {
      return this.#cache.value;
    }
    let probe = this.#probe;
    if (probe === undefined || probe.identity !== identity || probe.controller.signal.aborted) {
      probe = this.#startProbe(identity);
    }
    return this.#join(probe, signal);
  }

  /** Waits on a shared probe; the probe stops only when every waiter has gone. */
  #join(probe: Probe, signal: AbortSignal | undefined): Promise<Capabilities> {
    probe.waiters++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const leave = () => {
        settled = true;
        probe.waiters--;
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled || signal === undefined) {
          return;
        }
        leave();
        if (probe.waiters === 0) {
          probe.controller.abort(signal.reason);
        }
        reject(abortError("capabilities", signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      probe.promise.then(
        (value) => {
          if (!settled) {
            leave();
            resolve(value);
          }
        },
        (error: unknown) => {
          if (!settled) {
            leave();
            reject(error);
          }
        },
      );
    });
  }

  #startProbe(identity: string): Probe {
    const controller = new AbortController();
    const ms = timing.unaryTimeoutMs;
    const timer = setTimeout(
      () =>
        controller.abort(new DOMException(`capability probe exceeded ${ms} ms`, "TimeoutError")),
      ms,
    );
    const probe: Probe = { identity, controller, promise: Promise.resolve() as never, waiters: 0 };
    probe.promise = this.#runProbe(identity, controller.signal).finally(() => {
      clearTimeout(timer);
      if (this.#probe === probe) {
        this.#probe = undefined;
      }
    });
    probe.promise.catch(() => {});
    this.#probe = probe;
    return probe;
  }

  /** `obey doctor --json` (Go Client.capabilities); a nonzero health exit is still valid. */
  async #runProbe(identity: string, signal: AbortSignal): Promise<Capabilities> {
    const child = await this.#start(CAPABILITY_PROBE_ARGS, undefined, signal);
    let document = "";
    let bytes = 0;
    for (;;) {
      const record = await child.drainNext();
      if (record === undefined) {
        break;
      }
      bytes += utf8Length(record) + 1;
      if (bytes > this.#limits.maxRecordBytes) {
        child.cancel({ kind: "output_limit" });
        await child.close();
        throw new ObeyError({ code: "output_limit", operation: "capabilities" });
      }
      document += `${record}\n`;
    }
    const out = await child.wait();
    if (
      out.abort !== undefined ||
      out.outputLimit === true ||
      out.exitCode < 0 ||
      out.failure !== undefined
    ) {
      const code = out.abort ?? (out.outputLimit === true ? "output_limit" : "command_error");
      throw new ObeyError(
        compact({
          code,
          operation: "capabilities",
          exitCode: out.exitCode,
          stderrTail: out.stderrTail,
          cause: outcomeCause(out),
        }),
      );
    }
    let capabilities: Capabilities;
    try {
      capabilities = decodeCapabilities(document);
    } catch (error) {
      throw new ObeyError(
        compact({
          code: "unsupported_protocol",
          operation: "capabilities",
          message: error instanceof Error ? error.message : undefined,
          exitCode: out.exitCode,
          stderrTail: out.stderrTail,
          cause: error,
        }),
      );
    }
    this.#cache = { identity, value: capabilities };
    return capabilities;
  }

  /** Go requireProtocol: one discovery refresh on a miss, never a retry of the operation. */
  async #requireProtocol(
    key: string,
    name: string,
    version: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (supports(await this.capabilities(withSignal(signal)), key, name, version)) {
      return;
    }
    if (supports(await this.refreshCapabilities(withSignal(signal)), key, name, version)) {
      return;
    }
    throw new ObeyError({
      code: "unsupported_protocol",
      operation: key,
      protocol: { name, version },
    });
  }

  /** Go machineDocument: a finite, validated record document bounded to 30 s. */
  async #machineDocument(
    args: readonly string[],
    operation: string,
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<Envelope[]> {
    const call = await this.#machineCall({ args, operation, name, ref: NO_SCOPE }, signal);
    if (call.error !== undefined) {
      throw call.error;
    }
    return call.records;
  }

  /**
   * Go machineDocumentInput. Records retained so far come back with any error, because a send
   * that failed after its receipt still names the accepted turn.
   */
  async #machineCall(
    request: MachineRequest,
    signal: AbortSignal | undefined,
  ): Promise<MachineCall> {
    const { args, operation, name, expectedCall } = request;
    let ref: Scope = request.ref;
    const bound = bounded(signal, timing.unaryTimeoutMs);
    try {
      let child: ChildHandle;
      try {
        child = await this.#start(args, request.stdin, bound.signal);
      } catch (error) {
        return { records: [], error: scopeError(error, ref), ref };
      }
      const decoder = new Decoder({
        protocol: name,
        version: 1,
        campId: name === "obey.session.create" && !fullUUID(ref.campId) ? "" : ref.campId,
        sessionId: ref.sessionId,
        turnId: ref.turnId ?? "",
        idempotencyKey: ref.idempotencyKey ?? "",
        clientRef: ref.clientRef ?? "",
      });
      const validate =
        expectedCall === undefined
          ? undefined
          : (record: Envelope) => {
              if (record.callId !== expectedCall) {
                throw new ProtocolFailure(
                  "scope_mismatch",
                  "approval frame lacks the exact requested call ID",
                );
              }
              return 0;
            };
      const records: Envelope[] = [];
      const retained = new Set<string>();
      let parseError: unknown;
      let invalidRaw: string | undefined;
      for (;;) {
        const raw = await child.drainNext();
        if (raw === undefined) {
          break;
        }
        if (parseError !== undefined) {
          continue;
        }
        let record: Envelope;
        try {
          record = decoder.addWithValidation(raw, validate);
        } catch (error) {
          parseError = error;
          invalidRaw = raw;
          child.cancel({ kind: "failure", error });
          continue;
        }
        const key =
          record.type === "session_created" || record.type === "terminal"
            ? record.type
            : record.type === "event" && RETAINED.has(record.payloadType)
              ? record.payloadType
              : "";
        if (key !== "") {
          if (retained.has(key)) {
            parseError = new ProtocolFailure("protocol_error", "duplicate finite response");
            invalidRaw = raw;
            child.cancel({ kind: "failure", error: parseError });
            continue;
          }
          retained.add(key);
          records.push(record);
        }
      }
      const out = await child.wait();
      ref = {
        campId: decoder.campId || ref.campId,
        sessionId: decoder.sessionId || ref.sessionId,
        turnId: decoder.turnId || ref.turnId,
        idempotencyKey: ref.idempotencyKey,
        clientRef: ref.clientRef,
      };
      let finishError = parseError;
      if (finishError === undefined) {
        try {
          decoder.finish(out.exitCode);
        } catch (error) {
          finishError = error;
        }
      }
      const transport =
        out.abort !== undefined || out.outputLimit === true || out.failure !== undefined;
      const contextOnly =
        out.abort !== undefined && out.outputLimit !== true && out.failure === undefined;
      if (finishError === undefined && out.exitCode === 0 && (!transport || contextOnly)) {
        return { records, ref };
      }
      if (out.outputLimit === true || finishError === undefined) {
        return { records, error: scopeError(this.#invocationError(operation, out), ref), ref };
      }
      if (out.abort !== undefined && parseError === undefined && !decoder.terminal) {
        const error = new ObeyError(
          compact({
            code: out.abort,
            operation,
            cause: out.abortReason,
            exitCode: out.exitCode,
            stderrTail: out.stderrTail,
            ...scopeFields(ref),
          }),
        );
        return { records, error, ref };
      }
      return {
        records,
        error: protocolCallError(operation, name, ref, finishError, out, invalidRaw),
        ref,
      };
    } finally {
      bound.dispose();
    }
  }

  /**
   * Go readJSON: a finite read with versioned machine read errors. An error document must
   * come with a failed process and the requested scope.
   */
  async #readJSON(
    args: readonly string[],
    operation: string,
    ref: Scope,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    try {
      await this.#requireProtocol("machine_read_errors", "obey.machine.error", 1, signal);
    } catch (error) {
      throw scopeError(error, ref);
    }
    const bound = bounded(signal, timing.unaryTimeoutMs);
    let read: { readonly text: string; readonly out: ProcessOutcome };
    try {
      read = await this.#finiteDocument(
        [...args, "--campaign", ref.campId, "--json", "--errors-json"],
        operation,
        bound.signal,
      );
    } catch (error) {
      throw scopeError(error, ref);
    } finally {
      bound.dispose();
    }
    const { text, out } = read;
    let schema: string;
    try {
      const value = parseJson(text);
      if (value !== null && !isObject(value)) {
        throw new Error("read document is not an object");
      }
      schema = value === null ? "" : str(value, "schema");
    } catch (cause) {
      throw new ObeyError(
        compact({
          code: "protocol_error",
          operation,
          cause,
          exitCode: out.exitCode,
          stderrTail: out.stderrTail,
          ...scopeFields(ref),
        }),
      );
    }
    if (schema === "obey.machine.error") {
      let doc: ReadError;
      try {
        doc = decodeReadError(text, operation);
      } catch (cause) {
        throw new ObeyError(
          compact({ code: "protocol_error", operation, cause, ...scopeFields(ref) }),
        );
      }
      if (out.exitCode === 0) {
        throw scopedError(
          "protocol_error",
          operation,
          ref,
          "read error document with successful process",
        );
      }
      const mismatch =
        (doc.campId ?? "") !== ref.campId ||
        (doc.sessionId !== undefined && doc.sessionId !== ref.sessionId) ||
        (doc.turnId !== undefined && doc.turnId !== (ref.turnId ?? ""));
      const code = mismatch ? "scope_mismatch" : doc.code;
      if (code === "unsupported_capability" || code === "daemon_unavailable") {
        this.#cache = undefined;
      }
      throw new ObeyError(
        compact({
          code,
          operation,
          message: doc.message,
          cause: causeFor(code, doc.message),
          protocol: { name: "obey.machine.error", version: 1 },
          daemonCode: doc.daemonCode,
          grpcCode: doc.grpcCode,
          exitCode: out.exitCode,
          stderrTail: out.stderrTail,
          details: doc.details,
          rawRecord: text,
          diagnostics: [
            compact({
              code: doc.code,
              message: doc.message,
              severity: "error",
              daemonCode: doc.daemonCode,
              details: doc.details,
            }),
          ],
          ...scopeFields(ref),
        }),
      );
    }
    if (out.exitCode !== 0) {
      throw scopeError(this.#invocationError(operation, out), ref);
    }
    return text;
  }

  /** Go requireFeatures: every named daemon feature must be advertised by `status`. */
  async #requireFeatures(
    features: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const status = await this.status(withSignal(signal));
    for (const name of features) {
      if (status.features[name] !== true) {
        throw new ObeyError({
          code: "unsupported_capability",
          operation: "preflight",
          message: `daemon does not advertise ${name}`,
        });
      }
    }
  }

  /** Go invocationError; a command_error also drops the cached capabilities. */
  #invocationError(operation: string, out: ProcessOutcome): ObeyError {
    const code = out.outputLimit === true ? "output_limit" : (out.abort ?? "command_error");
    if (code === "command_error") {
      this.#cache = undefined;
    }
    return new ObeyError(
      compact({
        code,
        operation,
        exitCode: out.exitCode,
        stderrTail: out.stderrTail,
        cause: outcomeCause(out),
      }),
    );
  }
}

/** Go protocolCallError: the CLI's own error record, when validated, supplies the fields. */
function protocolCallError(
  operation: string,
  name: string,
  ref: Scope,
  cause: unknown,
  out: ProcessOutcome,
  invalidRaw: string | undefined,
): ObeyError {
  const failure = cause instanceof ProtocolFailure ? cause : undefined;
  let code = failure?.code ?? "protocol_error";
  if (code === "canceled" && out.abort === "timeout") {
    code = "timeout";
  }
  const record = failure?.record;
  const diagnostics: Diagnostic[] = [];
  if (record !== undefined) {
    diagnostics.push(
      compact({
        code: record.code,
        message: record.message,
        severity: record.severity,
        daemonCode: record.daemonCode,
        details: record.details,
      }),
    );
  }
  if (invalidRaw !== undefined) {
    diagnostics.push({
      code,
      message: cause instanceof Error ? cause.message : String(cause),
      severity: "error",
      details: invalidRaw,
    });
  }
  const error = new ObeyError(
    compact({
      code,
      operation,
      message: cause instanceof Error ? cause.message : undefined,
      cause:
        code === "timeout" || code === "canceled"
          ? causeFor(code, cause instanceof Error ? cause.message : String(cause), cause)
          : cause,
      protocol: { name, version: 1 },
      exitCode: out.exitCode,
      stderrTail: out.stderrTail,
      daemonCode: record?.daemonCode,
      grpcCode: record === undefined ? undefined : nonEmpty(record.grpcCode),
      details: record?.details,
      rawRecord: invalidRaw ?? record?.raw,
      acceptanceIndeterminate: record?.acceptanceIndeterminate,
      requestedSessionId: record === undefined ? undefined : nonEmpty(record.requestedSessionId),
      observedSessionId: record === undefined ? undefined : nonEmpty(record.observedSessionId),
      targetTurnId: record === undefined ? undefined : nonEmpty(record.targetTurnId),
      callId: record === undefined ? undefined : nonEmpty(record.callId),
      decisionIndeterminate: record?.decisionIndeterminate,
      diagnostics: diagnostics.length === 0 ? undefined : diagnostics,
      ...scopeFields(ref),
    }),
  );
  return record === undefined ? error : markValidated(error);
}
