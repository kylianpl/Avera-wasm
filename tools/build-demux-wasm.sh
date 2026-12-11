#!/usr/bin/env bash
# tools/build-demux-wasm.sh — build the Rust demux WASM for both targets.
#
# The browser target is served by the app (packages/demux-wasm/web); the
# Node.js target is used by the unit tests (packages/demux-wasm/nodejs).
# Both directories are gitignored: rebuild them with this script after
# changing crates/mkv-demux.
#
# Requires Rust (wasm32-unknown-unknown) and wasm-pack.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f "${CARGO_HOME:-$HOME/.cargo}/env" ]; then
  # shellcheck disable=SC1091
  . "${CARGO_HOME:-$HOME/.cargo}/env"
fi

if ! command -v wasm-pack >/dev/null 2>&1; then
  echo "wasm-pack not found: install Rust + wasm-pack first" >&2
  exit 1
fi

# --out-dir is relative to the crate root, not the current directory.
wasm-pack build crates/mkv-demux --target web \
  --out-dir ../../packages/demux-wasm/web
wasm-pack build crates/mkv-demux --target nodejs \
  --out-dir ../../packages/demux-wasm/nodejs
