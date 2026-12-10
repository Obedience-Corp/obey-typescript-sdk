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
