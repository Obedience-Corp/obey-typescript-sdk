import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeModelCatalog,
  decodeProviderCatalog,
  decodeReadiness,
  discoveryHeader,
} from "../../src/core/discovery.ts";
import { ProtocolFailure } from "../../src/core/failure.ts";
import { BASE_CHECKS, modelsDoc, providersDoc, readinessDoc } from "../support/discovery.ts";

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolFailure, String(error));
    return error.code;
  }
  return undefined;
}

const text = (doc: unknown) => `${JSON.stringify(doc)}\n`;

test("a provider without an enabled state is rejected; unknown health and absent flags are kept", () => {
  const doc = providersDoc();
  const provider = (doc.providers as Record<string, unknown>[])[0] as Record<string, unknown>;
  delete provider.enabled;
  assert.equal(
    code(() => decodeProviderCatalog(text(doc))),
    "protocol_error",
  );
  provider.enabled = null;
  assert.equal(
    code(() => decodeProviderCatalog(text(doc))),
    "protocol_error",
  );
  provider.enabled = false;
  provider.health = "future_state";
  const catalog = decodeProviderCatalog(text(doc));
  assert.equal(catalog.providers[0]?.health, "future_state");
  assert.equal(catalog.providers[0]?.enabled, false);
  assert.equal("modelDiscovery" in (catalog.providers[0] ?? {}), false);
  assert.equal(catalog.defaultProvider, "profile-a");
  assert.equal(catalog.raw, text(doc));
  assert.ok(Object.isFrozen(catalog.providers[0]));
});

test("provider catalogs need metadata, both arrays and unique identities", () => {
  assert.equal(
    code(() =>
      decodeProviderCatalog(
        text(
          providersDoc({ providers: [providersDoc().providers, providersDoc().providers].flat() }),
        ),
      ),
    ),
    "protocol_error",
  );
  for (const extra of [
    { observed_at: null },
    { observed_at: "0001-01-01T00:00:00Z" },
    { observed_at: "yesterday" },
    { daemon_version: "" },
    { providers: null },
    { diagnostics: null },
    { version: "1" },
  ]) {
    assert.equal(
      code(() => decodeProviderCatalog(text(providersDoc(extra)))),
      "protocol_error",
      JSON.stringify(extra),
    );
  }
  assert.equal(
    code(() => decodeProviderCatalog("[]")),
    "protocol_error",
  );
});

test("a model catalog for another provider is scope_mismatch; models need unique IDs", () => {
  assert.equal(
    code(() => decodeModelCatalog(text(modelsDoc()), "other")),
    "scope_mismatch",
  );
  assert.equal(
    code(() =>
      decodeModelCatalog(text(modelsDoc({ models: [{ id: "a" }, { id: "a" }] })), "profile-a"),
    ),
    "protocol_error",
  );
  assert.equal(
    code(() => decodeModelCatalog(text(modelsDoc({ catalog_state: "" })), "profile-a")),
    "protocol_error",
  );
  const catalog = decodeModelCatalog(
    text(modelsDoc({ fetched_at: "2026-10-30T00:00:01.5Z", exhaustive: true })),
    "profile-a",
  );
  assert.equal(catalog.fetchedAt, "2026-10-30T00:00:01.5Z");
  assert.equal(catalog.exhaustive, true);
  assert.equal(catalog.models[0]?.toolsOff, undefined);
});

test("readiness keeps unknown checks as neither ready nor failed", () => {
  const request = {
    provider: "profile-a",
    model: "",
    toolPolicy: "daemon" as const,
    requireLiveEvents: false,
  };
  const tools = { stage: "requirements", code: "daemon_managed_tools", state: "ready" };
  const ready = decodeReadiness(text(readinessDoc([...BASE_CHECKS, tools])), request);
  assert.equal(ready.ready, true);
  assert.equal(ready.hasFailures, false);
  const unknown = decodeReadiness(
    text(
      readinessDoc([
        ...BASE_CHECKS,
        tools,
        { stage: "provider", code: "model_unverified", state: "unknown" },
      ]),
    ),
    request,
  );
  assert.equal(unknown.ready, false);
  assert.equal(unknown.hasFailures, false);
});

test("readiness never silently drops a requested requirement", () => {
  const request = {
    provider: "profile-a",
    model: "",
    toolPolicy: "off" as const,
    requireLiveEvents: true,
  };
  const toolsOff = { stage: "requirements", code: "tools_off_unsupported", state: "unsupported" };
  assert.equal(
    code(() => decodeReadiness(text(readinessDoc([...BASE_CHECKS, toolsOff])), request)),
    "protocol_error",
  );
  const live = { stage: "requirements", code: "live_events_unsupported", state: "unsupported" };
  const r = decodeReadiness(text(readinessDoc([...BASE_CHECKS, toolsOff, live])), request);
  assert.equal(r.hasFailures, true);
  assert.equal(r.ready, false);
  assert.equal(
    code(() =>
      decodeReadiness(
        text(readinessDoc([...BASE_CHECKS, { ...toolsOff, state: "ready" }, live])),
        request,
      ),
    ),
    "protocol_error",
  );
  assert.equal(
    code(() =>
      decodeReadiness(
        text(
          readinessDoc([
            ...BASE_CHECKS,
            toolsOff,
            { stage: "requirements", code: "live_events_supported", state: "ready" },
          ]),
        ),
        request,
      ),
    ),
    "protocol_error",
  );
  assert.equal(
    code(() =>
      decodeReadiness(text(readinessDoc([...BASE_CHECKS.slice(1), toolsOff, live])), request),
    ),
    "protocol_error",
  );
  assert.equal(
    code(() =>
      decodeReadiness(text(readinessDoc([...BASE_CHECKS, toolsOff, live])), {
        ...request,
        model: "other",
      }),
    ),
    "scope_mismatch",
  );
});

test("a machine error document needs a nonzero exit and the exact operation", () => {
  const doc = text({
    schema: "obey.machine.error",
    version: 1,
    operation: "obey.providers.models",
    code: "timeout",
    message: "Timed out",
  });
  assert.deepEqual(discoveryHeader(doc, "obey.providers.models", 1), {
    kind: "machine_error",
    code: "timeout",
    message: "Timed out",
  });
  assert.equal(
    code(() => discoveryHeader(doc, "obey.providers.list", 1)),
    "protocol_error",
  );
  assert.equal(
    code(() => discoveryHeader(doc, "obey.providers.models", 0)),
    "protocol_error",
  );
  assert.deepEqual(discoveryHeader(text(modelsDoc({ version: 99 })), "obey.providers.models", 0), {
    kind: "unsupported",
    schema: "obey.providers.models",
    version: 99,
  });
  assert.deepEqual(discoveryHeader(text(modelsDoc()), "obey.providers.models", 9), {
    kind: "command_error",
  });
});

// Port of obey-go-sdk v0.3.1 TestDiscoveryProviderOnDevice.
test("on_device is true, false or absent, and absent stays undefined", () => {
  const text =
    '{"schema":"obey.providers.list","version":1,"observed_at":"2026-12-09T00:00:00Z","daemon_version":"0.13.0","providers":[{"id":"local","type":"openai","revision":"r","enabled":true,"health":"unknown","on_device":true},{"id":"remote","type":"http","revision":"r","enabled":true,"health":"unknown","on_device":false},{"id":"old","type":"ollama","revision":"r","enabled":true,"health":"unknown"}],"diagnostics":[]}';
  const [local, remote, old] = decodeProviderCatalog(text).providers;
  assert.equal(local?.onDevice, true);
  assert.equal(remote?.onDevice, false);
  assert.equal(old?.onDevice, undefined);
  assert.ok(old !== undefined && !Object.hasOwn(old, "onDevice"));
  assert.throws(
    () => decodeProviderCatalog(text.replace('"on_device":true', '"on_device":"yes"')),
    (error) => error instanceof ProtocolFailure && error.code === "protocol_error",
  );
});
