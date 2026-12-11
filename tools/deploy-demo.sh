#!/usr/bin/env bash
# tools/deploy-demo.sh — atomic demo deploy (release dir + current symlink).
#
# Usage:
#   tools/deploy-demo.sh dist v1.2.3
#   AVERA_DEMO_ROOT=/srv/avera tools/deploy-demo.sh dist "$(git describe --tags)"
#
# The web server (Caddy/nginx or server.mjs) must serve $AVERA_DEMO_ROOT/current.
# Releases are immutable; switching `current` is atomic, and the previous five
# are kept for rollback:
#   ln -sfn "$AVERA_DEMO_ROOT/releases/v1.2.2" "$AVERA_DEMO_ROOT/current.next"
#   mv -Tf "$AVERA_DEMO_ROOT/current.next" "$AVERA_DEMO_ROOT/current"
set -euo pipefail

DIST="${1:-dist}"
RAW_TAG="${2:-$(git describe --tags --always 2>/dev/null || echo unknown)}"
BASE="${AVERA_DEMO_ROOT:-/srv/avera}"
KEEP="${AVERA_DEMO_KEEP:-5}"

TAG="$(printf '%s' "$RAW_TAG" | tr -cd 'A-Za-z0-9._-')"
[ -n "$TAG" ] || { echo "empty tag" >&2; exit 2; }
[ -f "$DIST/app/index.html" ] || { echo "not a dist (missing $DIST/app/index.html)" >&2; exit 2; }

REL="$BASE/releases/$TAG"
mkdir -p "$BASE/releases"
rm -rf "$REL"
mkdir -p "$REL"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "$DIST/" "$REL/"
else
  cp -a "$DIST/." "$REL/"
fi

# Atomic symlink swap.
ln -sfn "$REL" "$BASE/current.next"
mv -Tf "$BASE/current.next" "$BASE/current"

# Prune old releases (keep the current + newest $KEEP).
find "$BASE/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
  | sort -nr | tail -n +$((KEEP + 1)) | cut -d' ' -f2- \
  | while read -r old; do
      [ "$old" = "$REL" ] && continue
      rm -rf "$old"
    done

echo "deployed $TAG -> $BASE/current ($REL)"

# Caddy/nginx pick the new symlink up immediately. A node server.mjs process
# resolves its root at startup: set AVERA_DEMO_RELOAD (e.g.
# "systemctl restart avera-demo") when using that fallback.
if [ -n "${AVERA_DEMO_RELOAD:-}" ]; then
  echo "[deploy] reload: $AVERA_DEMO_RELOAD"
  sh -c "$AVERA_DEMO_RELOAD" || echo "[deploy] reload failed (check the service)" >&2
fi
