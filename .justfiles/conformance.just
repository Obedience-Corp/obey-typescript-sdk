# Recompute SHA-256 of every vendored fixture and fail on any drift from manifest.json.
[no-cd]
check:
    node scripts/conformance-check.ts
