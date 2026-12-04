#!/bin/sh
# Development only. Shipping builds include an independent Node runtime.
if ! command -v node >/dev/null 2>&1; then
  for sandbook_node_dir in "$PWD/runtime/dsh/bin"; do
    if [ -x "$sandbook_node_dir/node" ]; then
      export PATH="$sandbook_node_dir:$PATH"
      break
    fi
  done
fi
export npm_config_cache="$PWD/.cache/npm"
