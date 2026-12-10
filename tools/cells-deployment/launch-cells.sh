#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
runtime="$PWD/runtime"
mkdir -p "$runtime" "$HOME/.codex" "$HOME/.claude" "$HOME/.dsh"
/usr/local/bin/node "$PWD/seed-cells.mjs" "$PWD" "$runtime"
if [ ! -e "$runtime/cells.toml" ]; then
    temporary=$(mktemp "$runtime/.seed-config.XXXXXXXX")
    trap 'rm -f -- "$temporary"' EXIT
    install -m 0600 cells.toml "$temporary"
    mv -T -- "$temporary" "$runtime/cells.toml"
    trap - EXIT
fi
exec "$runtime/cells" "$runtime/cells.toml"
