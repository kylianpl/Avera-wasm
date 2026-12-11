#!/usr/bin/env bash
# tools/demo-pull-deploy.sh — pull-based demo update (run on the demo host).
#
# The CI runner builds a release artifact and publishes it to Forgejo. This
# script runs on the demo host (systemd timer), downloads the latest release
# asset, verifies its SHA256, and switches `current` atomically. No inbound
# access, no CI runner on the demo host.
#
# Usage:
#   AVERA_DEMO_ROOT=/srv/avera \
#   FORGEJO_URL=https://git.kytech.fr \
#   FORGEJO_REPO=Kylian/avera-wasm \
#   FORGEJO_TOKEN_FILE=/etc/avera/forgejo.token \
#   tools/demo-pull-deploy.sh
#
# Public repo: the token file can be omitted. Private repo: create a
# read-only token and chmod 640 root:avera.
set -euo pipefail

BASE="${AVERA_DEMO_ROOT:-/srv/avera}"
SERVER="${FORGEJO_URL:-https://git.kytech.fr}"
REPO="${FORGEJO_REPO:-Kylian/avera-wasm}"
API="${SERVER%/}/api/v1/repos/${REPO}"
TOKEN_FILE="${FORGEJO_TOKEN_FILE:-/etc/avera/forgejo.token}"
KEEP="${AVERA_DEMO_KEEP:-5}"

AUTH=()
if [ -r "$TOKEN_FILE" ]; then
  AUTH=(-H "Authorization: token $(tr -d '\r\n' < "$TOKEN_FILE")")
fi

get() { curl -fsS --max-time 60 "${AUTH[@]}" "$1"; }
download() { curl -fSL --max-time 600 "${AUTH[@]}" -o "$2" "$1"; }

# Latest published release (fallback to the list on old instances).
REL="$(get "$API/releases/latest" 2>/dev/null || true)"
if [ -z "$REL" ]; then
  REL="$(get "$API/releases?limit=1" \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); print(json.dumps(d[0]) if d else "")')"
fi
[ -n "$REL" ] || { echo "[demo-pull] no release found"; exit 0; }

TAG="$(printf '%s' "$REL" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("tag_name",""))')"
case "$TAG" in
  v*) ;;
  *) echo "[demo-pull] latest release '$TAG' is not a v* tag — skipping"; exit 0 ;;
esac

# Already on this tag? version.json is authoritative.
if [ -r "$BASE/current/version.json" ]; then
  CUR="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("version",""))' "$BASE/current/version.json" 2>/dev/null || true)"
  if [ "$CUR" = "$TAG" ]; then
    echo "[demo-pull] already on $TAG"
    exit 0
  fi
fi

# Find the tarball + checksum assets.
ASSETS="$(printf '%s' "$REL" | python3 -c '
import sys, json
d = json.load(sys.stdin)
tar = sha = None
for a in d.get("assets", []):
    n = a.get("name", "")
    if n.endswith(".tar.gz"): tar = a
    elif n.endswith(".sha256"): sha = a
if not tar or not sha:
    sys.exit(1)
for a in (tar, sha):
    print(a["name"])
    print(a["browser_download_url"])
')" || { echo "[demo-pull] release $TAG has no dist tarball/sha256"; exit 1; }

TAR_NAME="$(printf '%s\n' "$ASSETS" | sed -n '1p')"
TAR_URL="$(printf '%s\n' "$ASSETS" | sed -n '2p')"
SHA_NAME="$(printf '%s\n' "$ASSETS" | sed -n '3p')"
SHA_URL="$(printf '%s\n' "$ASSETS" | sed -n '4p')"

TMP="$(mktemp -d /tmp/avera-demo-pull.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

echo "[demo-pull] fetching $TAG ($TAR_NAME)"
download "$TAR_URL" "$TMP/$TAR_NAME"
download "$SHA_URL" "$TMP/$SHA_NAME"
(
  cd "$TMP"
  sha256sum -c "$SHA_NAME"
)

mkdir -p "$TMP/dist"
tar -xzf "$TMP/$TAR_NAME" -C "$TMP/dist"
VER="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("version",""))' "$TMP/dist/version.json")"
[ "$VER" = "$TAG" ] || { echo "[demo-pull] version.json '$VER' != tag '$TAG'"; exit 1; }

REL_DIR="$BASE/releases/$TAG"
mkdir -p "$BASE/releases"
rm -rf "$REL_DIR"
mkdir -p "$REL_DIR"
cp -a "$TMP/dist/." "$REL_DIR/"

# Atomic switch.
ln -sfn "$REL_DIR" "$BASE/current.next"
mv -Tf "$BASE/current.next" "$BASE/current"

# Keep the current + newest $KEEP releases.
find "$BASE/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
  | sort -nr | tail -n +$((KEEP + 1)) | cut -d' ' -f2- \
  | while read -r old; do
      [ "$old" = "$REL_DIR" ] && continue
      rm -rf "$old"
    done

if [ -n "${AVERA_DEMO_RELOAD:-}" ]; then
  sh -c "$AVERA_DEMO_RELOAD" || echo "[demo-pull] reload failed" >&2
fi

echo "[demo-pull] deployed $TAG -> $BASE/current"
