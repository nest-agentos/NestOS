#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ $# != 3 || -z "$1" || -z "$2" || -z "$3" ]]; then
    echo 'Usage: scripts/deploy.sh <release-id> <operation-id> <expected-current>' >&2
    exit 64
fi
options=()
if [[ "${NESTOS_HTTPD_ENQUEUE_ONLY:-}" == 1 ]]; then
    options=(--enqueue-only --service-id "${NESTOS_HTTPD_SERVICE_ID:?}")
fi
exec node scripts/httpd.mjs switch "$1" --operation-id "$2" --expected-current "$3" "${options[@]}"
