import { ProtocolFailure } from "./failure.ts";
import { arr, numberInt, obj, optNumberInt, str } from "./fields.ts";
import { isObject, parseJson } from "./json.ts";
import type { Capabilities, DaemonStatus, ProtocolSupport } from "./types.ts";
import { safeNumber } from "./values.ts";

function unsupported(message: string, cause?: unknown): ProtocolFailure {
  return new ProtocolFailure("unsupported_protocol", message, { cause });
}

/**
 * Decodes the `obey doctor --json` document (Go DecodeDoctor). Every malformed
 * document is unsupported_protocol: the CLI cannot be negotiated with.
 */
export function decodeCapabilities(text: string): Capabilities {
  let doc: Capabilities;
  let hasCapabilities = false;
  try {
    const value = parseJson(text, "unsupported_protocol");
    const root = value === null ? {} : value;
    if (!isObject(root)) {
      throw unsupported("doctor document is not an object");
    }
    const capabilities = obj(root, "capabilities");
    const protocols: Record<string, ProtocolSupport> = {};
    hasCapabilities = capabilities !== undefined;
    if (capabilities !== undefined) {
      for (const [key, entry] of Object.entries(capabilities)) {
        const support = entry === null ? {} : entry;
        if (!isObject(support)) {
          throw unsupported("malformed capability");
        }
        const versions = arr(support, "versions").map((item) =>
          safeNumber("versions", numberInt({ version: item }, "version", "int64")),
        );
        protocols[key] = Object.freeze({
          protocol: str(support, "protocol"),
          versions: Object.freeze(versions),
        });
      }
    }
    const version = optNumberInt(root, "version", "int64") ?? 0n;
    doc = {
      schema: str(root, "schema"),
      reportVersion: safeNumber("version", version),
      healthStatus: str(root, "status"),
      protocols: Object.freeze(protocols),
      raw: text,
    };
  } catch (cause) {
    if (cause instanceof ProtocolFailure && cause.code === "unsupported_protocol") {
      throw cause;
    }
    throw unsupported("invalid doctor document", cause);
  }
  if (doc.schema !== "obey.doctor" || doc.reportVersion < 1 || !hasCapabilities) {
    throw unsupported("missing doctor schema/capabilities");
  }
  for (const support of Object.values(doc.protocols)) {
    if (support.protocol === "" || support.versions.length === 0) {
      throw unsupported("malformed capability");
    }
    if (support.versions.some((v) => v < 1)) {
      throw unsupported("invalid capability version");
    }
  }
  return Object.freeze(doc);
}

/** True when capability `key` names `protocol` and lists `version` (Go Doctor.Supports). */
export function supports(
  capabilities: Capabilities,
  key: string,
  protocol: string,
  version: number,
): boolean {
  const support = Object.hasOwn(capabilities.protocols, key)
    ? capabilities.protocols[key]
    : undefined;
  return (
    support !== undefined && support.protocol === protocol && support.versions.includes(version)
  );
}

/**
 * Daemon features from the PingResponse payload of `obey status --json --protocol-version 1`
 * (Go Client.Status). Non-boolean feature values are ignored.
 */
export function daemonStatusFromPing(payloadText: string): DaemonStatus {
  let status: DaemonStatus;
  try {
    const value = parseJson(payloadText);
    const root = value === null ? {} : value;
    if (!isObject(root)) {
      throw new Error("status payload is not an object");
    }
    const capabilities = obj(root, "capabilities");
    const features: Record<string, boolean> = {};
    for (const [key, flag] of Object.entries(capabilities ?? {})) {
      if (typeof flag === "boolean") {
        features[key] = flag;
      }
    }
    // Obey sends daemon_version; Go reads only version, which Obey does not send. Prefer
    // daemon_version and fall back to version, as the Python SDK does.
    const daemonVersion = str(root, "daemon_version");
    status = {
      version: daemonVersion !== "" ? daemonVersion : str(root, "version"),
      hostname: str(root, "hostname"),
      capabilitiesPresent: capabilities !== undefined,
      features: Object.freeze(features),
      raw: payloadText,
    };
  } catch (cause) {
    throw new ProtocolFailure("protocol_error", "invalid daemon status", { cause });
  }
  return Object.freeze(status);
}

export type DaemonProbe =
  | { readonly kind: "status"; readonly status: DaemonStatus }
  | { readonly kind: "unsupported_protocol" };

export interface RunPlan {
  readonly version: 1 | 2;
  readonly requireAcceptance: boolean;
  readonly fidelity: "live" | "final_only";
}

export interface RunPlanOptions {
  readonly camp?: string;
  readonly requireLiveEvents?: boolean;
  readonly timerOwner?: string;
  readonly timerPromptsToClient?: boolean;
  readonly minContext?: number;
}

/** True when run planning needs the daemon status read: run v2 advertised and a camp set. */
export function runNeedsDaemonStatus(capabilities: Capabilities, options: RunPlanOptions): boolean {
  return (
    (options.camp ?? "") !== "" && supports(capabilities, "session_run", "obey.session.run", 2)
  );
}

/**
 * Chooses run v1 (final-only) or v2 (live) exactly as Go StreamPrompt does. `daemon` is the
 * status read, or unsupported_protocol when `obey status` is not advertised; pass it when
 * runNeedsDaemonStatus is true. Throws ProtocolFailure with unsupported_capability or
 * unsupported_protocol before anything is spawned.
 */
export function planRun(
  capabilities: Capabilities,
  options: RunPlanOptions,
  daemon?: DaemonProbe,
): RunPlan {
  let version: 1 | 2 = 1;
  let requireAcceptance = false;
  if (runNeedsDaemonStatus(capabilities, options) && daemon !== undefined) {
    if (daemon.kind === "status") {
      const f = daemon.status.features;
      if (f.chat_surfaces === true && f.durable_turns === true && f.turn_identity === true) {
        version = 2;
        requireAcceptance = f.send_acceptance === true;
      }
    }
  }
  if (options.requireLiveEvents === true && version !== 2) {
    throw new ProtocolFailure(
      "unsupported_capability",
      "live run requires explicit camp and compatible CLI/daemon capabilities",
    );
  }
  if (!supports(capabilities, "session_run", "obey.session.run", version)) {
    throw new ProtocolFailure("unsupported_protocol", "run protocol is not advertised");
  }
  if (
    (options.timerOwner ?? "") !== "" &&
    !supports(capabilities, "session_timers", "obey.session.timers", 1)
  ) {
    throw new ProtocolFailure("unsupported_protocol", "session timers are not advertised");
  }
  if (
    options.timerPromptsToClient === true &&
    !supports(capabilities, "session_timers", "obey.session.timers", 2)
  ) {
    throw new ProtocolFailure(
      "unsupported_protocol",
      "client-run timer prompts are not advertised",
    );
  }
  if (
    (options.minContext ?? 0) > 0 &&
    !supports(capabilities, "session_min_context", "obey.session.min_context", 1)
  ) {
    throw new ProtocolFailure("unsupported_protocol", "minimum context is not advertised");
  }
  return { version, requireAcceptance, fidelity: version === 2 ? "live" : "final_only" };
}
