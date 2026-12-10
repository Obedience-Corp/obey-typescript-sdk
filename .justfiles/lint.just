# Type-check src, tests and scripts, then run the Biome formatter and linter checks.
lint:
    npx --no-install tsc -p tsconfig.json
    npx --no-install biome check .
