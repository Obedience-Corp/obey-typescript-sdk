# Install the locked development dependencies.
setup:
    npm ci

# Compile src/ to dist/ (JavaScript, declarations, source maps).
build:
    npx --no-install tsc -p tsconfig.build.json
