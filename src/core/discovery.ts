import { ProtocolFailure } from "./failure.ts";
import { arr, bool, numberInt, optBool, optStr, present, str } from "./fields.ts";
import { isObject, type JsonObject, type JsonValue, own, parseJson } from "./json.ts";
import type { StreamFidelity } from "./types.ts";
import { compact, deepFreeze, nonEmpty, safeNumber, validTimestamp } from "./values.ts";

export const PROVIDER_LIST = "obey.providers.list";
export const PROVIDER_MODELS = "obey.providers.models";
export const PROVIDER_CHECK = "obey.providers.check";

export type KnownCheckState = "ready" | "unavailable" | "unsupported" | "unknown";
/** Unknown future CLI states are kept as strings. */
export type CheckState = KnownCheckState | (string & {});
export type ToolPolicy = "daemon" | "off";

export interface CatalogMetadata {
  readonly schema: string;
  readonly version: number;
  /** RFC 3339 text as received. */
  readonly observedAt: string;
  readonly daemonVersion: string;
}

export interface DiscoveryDiagnostic {
  readonly code: string;
  readonly scope: string;
}

export interface ProviderInfo {
  readonly id: string;
  readonly displayName: string;
  readonly type: string;
  readonly revision: string;
  readonly defaultModel: string;
  readonly enabled: boolean;
  readonly health: CheckState;
  readonly modelDiscovery?: boolean;
  readonly modelRefresh?: boolean;
  /**
   * Whether what the provider is sent stays on this machine: a local runtime or
   * OpenAI-compatible server on a loopback address, or Apple's on-device model. It describes
   * the endpoint Obey calls, not where a loopback proxy forwards. Undefined from an Obey that
   * predates the field; treat that as not on device.
   */
  readonly onDevice?: boolean;
}

export interface ProviderCatalog extends CatalogMetadata {
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly providers: readonly ProviderInfo[];
  readonly diagnostics: readonly DiscoveryDiagnostic[];
  readonly raw: string;
}

export interface ModelInfo {
  readonly id: string;
  readonly displayName: string;
  readonly toolsOff?: boolean;
  readonly assistantDeltas?: boolean;
}

export interface ModelCatalog extends CatalogMetadata {
  readonly providerId: string;
  readonly providerRevision: string;
  readonly defaultModel?: string;
  readonly source: string;
  readonly state: string;
  readonly fetchedAt?: string;
  readonly exhaustive?: boolean;
  readonly models: readonly ModelInfo[];
  readonly diagnostics: readonly DiscoveryDiagnostic[];
  readonly raw: string;
}

export interface PreflightRequest {
  readonly provider: string;
  readonly model?: string;
  /** Not supported by the current CLI contract; a value refuses before invocation. */
  readonly camp?: string;
  /** Not supported by the current CLI contract; a value refuses before invocation. */
  readonly workingDirectory?: string;
  readonly toolPolicy?: ToolPolicy;
  readonly requireLiveEvents?: boolean;
}

export interface ReadinessCheck {
  readonly stage: string;
  readonly code: string;
  readonly state: CheckState;
  readonly remediation?: string;
}

export interface Readiness extends CatalogMetadata {
  readonly providerId: string;
  readonly modelId: string;
  readonly fidelity: StreamFidelity | (string & {});
  readonly checks: readonly ReadinessCheck[];
  /** Every reported check is ready. A snapshot, not a reservation. */
  readonly ready: boolean;
  /** Some check is explicitly unavailable or unsupported. Unknown is neither. */
  readonly hasFailures: boolean;
  readonly raw: string;
}

/** The outcome of reading a discovery document's header (Go validateDiscoveryInvocation). */
export type DiscoveryHeader =
  | { readonly kind: "ok" }
  | { readonly kind: "machine_error"; readonly code: string; readonly message: string }
  | { readonly kind: "unsupported"; readonly schema: string; readonly version: number }
  | { readonly kind: "command_error" };

export function bad(message: string, cause?: unknown): ProtocolFailure {
  return new ProtocolFailure("protocol_error", message, { cause });
}

export function root(text: string): JsonObject {
  const value = parseJson(text);
  if (value === null) {
    return {};
  }
  if (!isObject(value)) {
    throw bad("discovery document is not an object");
  }
  return value;
}

export function element(value: JsonValue): JsonObject {
  if (value === null) {
    return {};
  }
  if (!isObject(value)) {
    throw bad("expected an object");
  }
  return value;
}

/** Go int field. */
export function int(object: JsonObject, key: string): number {
  return safeNumber(key, numberInt(object, key, "int64"));
}

/** Go time.Time field: null or absent is the zero time; otherwise RFC 3339 text. */
export function time(object: JsonObject, key: string): string | undefined {
  const v = own(object, key);
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v !== "string" || !validTimestamp(v)) {
    throw bad(`${key} is not an RFC 3339 time`);
  }
  return v;
}

const ZERO_TIME = /^0001-01-01T00:00:00(\.0+)?(Z|[+-]00:00)$/;

function metadata(object: JsonObject): CatalogMetadata & { readonly zero: boolean } {
  const observedAt = time(object, "observed_at");
  return {
    schema: str(object, "schema"),
    version: int(object, "version"),
    observedAt: observedAt ?? "",
    daemonVersion: str(object, "daemon_version"),
    zero: observedAt === undefined || ZERO_TIME.test(observedAt),
  };
}

function checkMetadata(m: { readonly zero: boolean; readonly daemonVersion: string }): void {
  if (m.zero || m.daemonVersion === "") {
    throw bad("missing discovery observation or daemon version");
  }
}

function header(m: CatalogMetadata): CatalogMetadata {
  return {
    schema: m.schema,
    version: m.version,
    observedAt: m.observedAt,
    daemonVersion: m.daemonVersion,
  };
}

function diagnostics(object: JsonObject): DiscoveryDiagnostic[] {
  return arr(object, "diagnostics").map((item) => {
    const d = element(item);
    return { code: str(d, "code"), scope: str(d, "scope") };
  });
}

/**
 * Reads the header of a discovery document. A machine error document needs version 1, the
 * exact operation, a code and a nonzero exit; anything else is a protocol_error.
 */
export function discoveryHeader(text: string, name: string, exitCode: number): DiscoveryHeader {
  const h = root(text);
  const schema = str(h, "schema");
  const version = int(h, "version");
  if (schema === "obey.machine.error") {
    const code = str(h, "code");
    if (version !== 1 || str(h, "operation") !== name || code === "" || exitCode === 0) {
      throw bad("invalid discovery error document or exit status");
    }
    return { kind: "machine_error", code, message: str(h, "message") };
  }
  if (schema !== name || version !== 1) {
    return { kind: "unsupported", schema, version };
  }
  return exitCode === 0 ? { kind: "ok" } : { kind: "command_error" };
}

/** Go Providers decode plus validateProviderCatalog. */
export function decodeProviderCatalog(text: string): ProviderCatalog {
  const r = root(text);
  const m = metadata(r);
  const providers = arr(r, "providers").map((item) => {
    const p = element(item);
    return {
      wire: p,
      info: compact({
        id: str(p, "id"),
        displayName: str(p, "display_name"),
        type: str(p, "type"),
        revision: str(p, "revision"),
        defaultModel: str(p, "default_model"),
        enabled: bool(p, "enabled"),
        health: str(p, "health"),
        modelDiscovery: optBool(p, "model_discovery"),
        modelRefresh: optBool(p, "model_refresh"),
        onDevice: optBool(p, "on_device"),
      }) as ProviderInfo,
    };
  });
  const diags = diagnostics(r);
  checkMetadata(m);
  if (!present(r, "providers") || !present(r, "diagnostics")) {
    throw bad("missing provider or diagnostic array");
  }
  const seen = new Set<string>();
  for (const { wire, info } of providers) {
    if (
      info.id === "" ||
      info.type === "" ||
      info.revision === "" ||
      info.health === "" ||
      seen.has(info.id)
    ) {
      throw bad("invalid or duplicate provider identity/metadata");
    }
    if (!present(wire, "enabled")) {
      throw bad("missing enabled state");
    }
    seen.add(info.id);
  }
  return deepFreeze(
    compact({
      ...header(m),
      defaultProvider: optStr(r, "default_provider"),
      defaultModel: optStr(r, "default_model"),
      providers: providers.map((p) => p.info),
      diagnostics: diags,
      raw: text,
    }) as ProviderCatalog,
  );
}

/**
 * Go Models decode, scope check and validateModelCatalog. A catalog for another provider is
 * scope_mismatch.
 */
export function decodeModelCatalog(text: string, provider: string): ModelCatalog {
  const r = root(text);
  const m = metadata(r);
  const catalog = compact({
    ...header(m),
    providerId: str(r, "provider_id"),
    providerRevision: str(r, "provider_revision"),
    defaultModel: optStr(r, "default_model"),
    source: str(r, "catalog_source"),
    state: str(r, "catalog_state"),
    fetchedAt: time(r, "fetched_at"),
    exhaustive: optBool(r, "exhaustive"),
    models: arr(r, "models").map((item) => {
      const x = element(item);
      return compact({
        id: str(x, "id"),
        displayName: str(x, "display_name"),
        toolsOff: optBool(x, "tools_off"),
        assistantDeltas: optBool(x, "assistant_deltas"),
      }) as ModelInfo;
    }),
    diagnostics: diagnostics(r),
    raw: text,
  }) as ModelCatalog;
  if (catalog.providerId !== provider) {
    throw new ProtocolFailure("scope_mismatch", "model catalog is for another provider");
  }
  checkMetadata(m);
  if (
    catalog.providerRevision === "" ||
    catalog.source === "" ||
    catalog.state === "" ||
    !present(r, "models") ||
    !present(r, "diagnostics")
  ) {
    throw bad("missing model catalog metadata/arrays");
  }
  const seen = new Set<string>();
  for (const model of catalog.models) {
    if (model.id === "" || seen.has(model.id)) {
      throw bad("invalid or duplicate model ID");
    }
    seen.add(model.id);
  }
  return deepFreeze(catalog);
}

const REQUIRED_STAGES = ["cli", "daemon", "provider", "model", "requirements"];

/**
 * Go Preflight decode, scope check and validateReadiness. A readiness document for another
 * provider or model is scope_mismatch; a requested requirement that was not checked is a
 * protocol_error.
 */
export function decodeReadiness(
  text: string,
  request: {
    readonly provider: string;
    readonly model: string;
    readonly toolPolicy: ToolPolicy;
    readonly requireLiveEvents: boolean;
  },
): Readiness {
  const r = root(text);
  const m = metadata(r);
  const checks = arr(r, "checks").map((item) => {
    const c = element(item);
    return compact({
      stage: str(c, "stage"),
      code: str(c, "code"),
      state: str(c, "state"),
      remediation: nonEmpty(str(c, "remediation")),
    }) as ReadinessCheck;
  });
  const providerId = str(r, "provider_id");
  const modelId = str(r, "model_id");
  const fidelity = str(r, "fidelity");
  if (providerId !== request.provider || (request.model !== "" && modelId !== request.model)) {
    throw new ProtocolFailure("scope_mismatch", "readiness is for another provider or model");
  }
  checkMetadata(m);
  if (fidelity === "" || !present(r, "checks")) {
    throw bad("missing readiness fidelity/checks");
  }
  const stages = new Set<string>();
  let tools = false;
  let live = false;
  for (const check of checks) {
    if (check.stage === "" || check.code === "" || check.state === "") {
      throw bad("incomplete readiness check");
    }
    stages.add(check.stage);
    if (check.stage !== "requirements") {
      continue;
    }
    if (check.code === "tools_off_unsupported" && check.state !== "unsupported") {
      throw bad("contradictory tools-off requirement result");
    }
    if (check.code === "live_events_unsupported" && check.state !== "unsupported") {
      throw bad("contradictory live-event requirement result");
    }
    if (request.toolPolicy === "off" && check.code === "tools_off_unsupported") {
      tools = true;
    }
    if (request.toolPolicy === "daemon" && check.code === "daemon_managed_tools") {
      tools = true;
    }
    if (
      check.code === "live_events_supported" &&
      (check.state !== "ready" || fidelity !== "live")
    ) {
      throw bad("live events lack verified fidelity");
    }
    if (check.code === "live_events_unsupported" || check.code === "live_events_supported") {
      live = true;
    }
  }
  if (!REQUIRED_STAGES.every((stage) => stages.has(stage))) {
    throw bad("missing required readiness stage");
  }
  if (!tools || (request.requireLiveEvents && !live)) {
    throw bad("requested execution requirement was not checked");
  }
  return deepFreeze({
    ...header(m),
    providerId,
    modelId,
    fidelity,
    checks,
    ready: checks.length > 0 && checks.every((c) => c.state === "ready"),
    hasFailures: checks.some((c) => c.state === "unavailable" || c.state === "unsupported"),
    raw: text,
  });
}
