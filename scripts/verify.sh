#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
pnpm docs:check
if (( $# == 0 )); then
    exec pnpm --filter @nestos/http-app typecheck
fi
node --input-type=module - "$1" <<'JS'
import {releaseDirectory, releasesRoot, verifyRelease} from './scripts/httpd-runtime.mjs';
const version = process.argv[2];
verifyRelease(releaseDirectory(releasesRoot(process.cwd()), version));
console.log(JSON.stringify({operation: 'httpd.verify', result: 'success', version}));
JS
