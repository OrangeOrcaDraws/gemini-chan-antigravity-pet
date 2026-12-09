#!/bin/sh
set -eu

if ! command -v node >/dev/null 2>&1; then
  echo "Install Node.js 22.12 or later and add it to PATH first." >&2
  exit 1
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$script_dir/../ide/scripts/install-ide.mjs"
