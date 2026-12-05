#!/usr/bin/env bash
set -euo pipefail

if [[ $(id -u) != 0 ]]; then
    echo "Run this privileged fixture with sudo." >&2
    exit 1
fi
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
group=$(mktemp -d /sys/fs/cgroup/ntrace-fs-test.XXXXXX)
private=$(mktemp -d /var/lib/ntrace-fs-scope.XXXXXX)

cleanup() {
    if [[ $(cat "$group/cgroup.events") != *"populated 0"* ]]; then
        echo "Fixture cgroup $group remains populated" >&2
        return 1
    fi
    find "$group" -mindepth 1 -depth -type d -exec rmdir -- {} +
    rmdir "$group"
    rm -f -- "$private/host.lock"
    rmdir "$private/hostproc"
}
trap cleanup EXIT
mkdir "$group/driver" "$private/hostproc"
touch "$private/host.lock"
# The fixture binds its own inode over this name in a private mount namespace.
test -e /run/nestos-firecracker.lock || touch /run/nestos-firecracker.lock

unshare --mount --propagation private bash -ec '
    group=$1; private=$2; repo=$3; shift 3
    mount --bind /proc "$private/hostproc"
    mount --bind "$private/host.lock" /run/nestos-firecracker.lock
    printf "%s\n" "$$" > "$group/cgroup.procs"
    exec unshare --cgroup bash -ec '\''
        group=$1; private=$2; repo=$3; shift 3
        printf "%s\n" "$$" > "$group/driver/cgroup.procs"
        printf "%s\n" "+cpu +memory +pids" > "$group/cgroup.subtree_control"
        mount -t cgroup2 none /sys/fs/cgroup
        test -d /sys/fs/cgroup/driver
        test ! -e /sys/fs/cgroup/nestos-firecracker
        test ! -e /sys/fs/cgroup/nestos-firecracker-fs
        exec node "$repo/tools/temporary-process/node/cli.mjs" run --host-userns \
            --registry "$private/registry" --scope ntrace-virtiofs --timeout-ms 150000 -- \
            python3 "$repo/kernel/ntrace/tests/fc_server_virtiofs.py" --host-proc "$private/hostproc" "$@"
    '\'' bash "$group" "$private" "$repo" "$@"
' bash "$group" "$private" "$repo" "$@"
