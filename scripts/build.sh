#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ -z "${CODEMCP_OUTPUT_DIR:-}" ]]; then
    exec pnpm httpd:build --no-activate --receipt
fi
# Offline pnpm resolution needs registry metadata in addition to the content store.
export XDG_CACHE_HOME="$PWD/.cache"
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=2304}"
export NESTOS_BUILD_CONCURRENCY="${NESTOS_BUILD_CONCURRENCY:-1}"
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
pnpm httpd:build --no-activate --receipt | tee "$log"
node scripts/project-build-receipt.mjs < "$log"
