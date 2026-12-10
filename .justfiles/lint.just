# Type-check src, tests and scripts, check that src/core builds without Node types or timers,
# then run the Biome formatter and linter checks.
lint:
    npx --no-install tsc -p tsconfig.json
    npx --no-install tsc -p tsconfig.core.json
    npx --no-install biome check .
