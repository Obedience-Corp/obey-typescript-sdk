export const HEADER = { version: 1, observed_at: "2026-10-30T00:00:00Z", daemon_version: "0.5.0" };

export function providersDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.providers.list",
    ...HEADER,
    default_provider: "profile-a",
    default_model: "model-a",
    providers: [
      {
        id: "profile-a",
        display_name: "Profile A",
        type: "openai",
        revision: "r1",
        default_model: "model-a",
        enabled: true,
        health: "unknown",
      },
    ],
    diagnostics: [],
    ...extra,
  };
}

export function modelsDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.providers.models",
    ...HEADER,
    provider_id: "profile-a",
    provider_revision: "r1",
    catalog_source: "live",
    catalog_state: "fresh",
    models: [{ id: "model-a", display_name: "Fixture model" }],
    diagnostics: [],
    ...extra,
  };
}

export const BASE_CHECKS = [
  { stage: "cli", code: "provider_check", state: "ready" },
  { stage: "daemon", code: "daemon_reachable", state: "ready" },
  { stage: "provider", code: "provider_catalog_reachable", state: "ready" },
  { stage: "model", code: "model_advertised", state: "ready" },
];

export function readinessDoc(
  checks: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: "obey.providers.check",
    ...HEADER,
    provider_id: "profile-a",
    model_id: "model-a",
    fidelity: "final_only",
    checks,
    ...extra,
  };
}

export const DISCOVERY_DOCTOR = JSON.stringify({
  schema: "obey.doctor",
  version: 3,
  status: "unknown",
  checks: [],
  capabilities: {
    provider_list: { protocol: "obey.providers.list", versions: [1] },
    provider_models: { protocol: "obey.providers.models", versions: [1] },
    provider_check: { protocol: "obey.providers.check", versions: [1] },
  },
});

export const POOL_CAPABILITIES = {
  session_min_context: { protocol: "obey.session.min_context", versions: [1] },
  pools_status: { protocol: "obey.pools.status", versions: [1] },
  machines_list: { protocol: "obey.machines.list", versions: [1] },
  machines_status: { protocol: "obey.machines.status", versions: [1] },
  usage_rollup: { protocol: "obey.usage.rollup", versions: [1] },
  future_contract: { protocol: "obey.future.contract", versions: [1, 7] },
};

/** The capabilities-only document of an Obey that advertises the pool contracts. */
export const POOLS_DOCTOR = JSON.stringify({
  ...JSON.parse(DISCOVERY_DOCTOR),
  capabilities: { ...JSON.parse(DISCOVERY_DOCTOR).capabilities, ...POOL_CAPABILITIES },
});

export function poolsDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.pools.status",
    version: 1,
    pools: [
      {
        pool: "team-pool",
        floor_tokens_per_sec: 12.5,
        total_slots: 4,
        in_flight: 1,
        queued: 0,
        members: [
          {
            id: "laptop",
            node: "laptop",
            runtime: "ollama",
            model: "example-model:latest",
            endpoint: "http://127.0.0.1:11434",
            transport: "direct",
            context: 32768,
            enabled: true,
            slots: 2,
            slots_source: "runtime",
            health: "up",
            health_reason: "",
            in_flight: 1,
            queued: 0,
            bound_sessions: 1,
            available_slots: 1,
            reserved_slots: 0,
            loaded_context: 32768,
            family: "",
            quantization: "",
            parameter_size: "",
            live_tps: 40.2,
            live_ttft_ms: 350,
            live_samples: 12,
            suggestions: ["ignored"],
          },
        ],
        warnings: [],
      },
    ],
    ...extra,
  };
}

export function machinesDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.machines.list",
    version: 1,
    machines: [
      {
        machine_id: "studio",
        daemon_id: "d-1",
        display_name: "Studio",
        transport: "direct",
        address: "192.0.2.10:47443",
        fingerprint_sha256: "ab12",
        credential_id: "c-1",
        expires_at: "2027-01-01T00:00:00Z",
        paired_at: "2026-12-01T00:00:00Z",
      },
    ],
    ...extra,
  };
}

export function machineStatusDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.machines.status",
    version: 1,
    note: "optional text",
    machines: [
      {
        machine_id: "studio",
        reachable: true,
        error: "",
        code: 0,
        observed_at: "2026-12-21T10:00:00Z",
        stale: false,
        report: { nodes: [{ id: "laptop", load: 1.5 }], big: 1234567890 },
      },
    ],
    ...extra,
  };
}

export function usageDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "obey.usage.rollup",
    version: 1,
    since: "2026-12-20T10:00:00Z",
    until: "2026-12-21T10:00:00Z",
    rows: [
      {
        model: "example-model",
        provider: "team-pool",
        machine: "laptop",
        member: "laptop",
        agent: "",
        attempts: 3,
        tokens_input: 1200,
        tokens_output: 300,
        cached_tokens: 0,
        cost_usd_ticks: 0,
        cost_partial_attempts: 0,
        usage_incomplete_attempts: 0,
      },
    ],
    unavailable: [{ machine: "studio", reason: "not reachable" }],
    ...extra,
  };
}
