#!/bin/sh
# Deploys the Worker + container, stamping both with the current git commit so the Worker can tell when the running
# container is an older build and replace it (see App.replaceIfStale in worker/index.ts).
set -eu
cd "$(dirname "$0")/.."
BUILD_ID="${BUILD_ID:-$(git rev-parse --short=12 HEAD)$(git diff --quiet HEAD -- app worker || echo -dirty)}"
printf '%s\n' "$BUILD_ID" > app/server/BUILD_ID
echo "Deploying build $BUILD_ID"
npx wrangler deploy --var "BUILD_ID:$BUILD_ID" "$@"
