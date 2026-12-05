#!/usr/bin/env bash
set -euo pipefail

if [[ $(id -u) != 0 ]]; then
    echo "Run the QEMU capture fixture with sudo." >&2
    exit 1
fi
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
private=$(mktemp -d /var/lib/ntrace-qemu-scope.XXXXXX)
mkdir "$private/hostproc"
trap 'rmdir "$private/hostproc"' EXIT
unshare --mount --propagation private bash -ec '
    private=$1; repo=$2; shift 2
    mount --bind /proc "$private/hostproc"
    exec node "$repo/tools/temporary-process/node/cli.mjs" run --host-userns \
        --registry "$private/registry" --scope ntrace-qemu --timeout-ms 150000 -- \
        python3 "$repo/kernel/ntrace/tests/qemu_virtiofs.py" --host-proc "$private/hostproc" "$@"
' bash "$private" "$repo" "$@"
