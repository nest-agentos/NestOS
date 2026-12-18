#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ -z "${CODEMCP_OUTPUT_DIR:-}" ]]; then
    exec pnpm httpd:build --no-activate --receipt
fi
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
pnpm httpd:build --no-activate --receipt | tee "$log"
node scripts/project-build-receipt.mjs < "$log"
