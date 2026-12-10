# Pure in-memory unit tests for src/core.
[no-cd]
unit:
    node --test 'test/unit/**/*.test.ts'

# Verify the vendored corpus against its manifest, then drive every fixture through src/core.
[no-cd]
conformance:
    just conformance check
    node --test 'test/conformance/**/*.test.ts'
