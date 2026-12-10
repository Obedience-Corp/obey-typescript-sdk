# Pure in-memory unit tests for src/core.
[no-cd]
unit:
    node --test 'test/unit/**/*.test.ts'

# Verify the vendored corpus against its manifest, then drive every fixture through src/core.
[no-cd]
conformance:
    just conformance check
    node --test 'test/conformance/**/*.test.ts'

# Spawn, backpressure and shutdown against a fake obey, in a disposable read-only container.
[no-cd]
process:
    bash scripts/test-container.sh process

# Pack the tarball, install it offline into a fresh strict consumer and run the example, in Docker.
[no-cd]
consumer:
    bash scripts/test-consumer.sh

# Candidate SDK against stable Obey installed by released Festival, in a disposable non-root container.
[no-cd]
installed:
    bash scripts/test-installed.sh
