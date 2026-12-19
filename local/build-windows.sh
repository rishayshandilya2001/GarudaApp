#!/usr/bin/env bash
# Builds AIC-Local-Windows.zip (portable: node.exe + app + start.bat). Needs npm + zip + internet (npm registry).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$HERE/dist}"
NODE_VER="${NODE_VER:-22.23.5}"
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT

B="$W/AIC-Local"
mkdir -p "$B/node" "$B/app" "$B/data" "$OUT"

( cd "$W" && npm pack "node-win-x64@$NODE_VER" --silent >/dev/null && tar xzf node-win-x64-*.tgz && cp package/bin/node.exe "$B/node/node.exe" )

cp "$HERE/server.js" "$HERE/package.json" "$B/app/"
[ -f "$HERE/package-lock.json" ] && cp "$HERE/package-lock.json" "$B/app/"
cp -r "$HERE/../public" "$B/app/public"
( cd "$B/app" && npm install --omit=dev --no-audit --no-fund --silent )

for f in start.bat reset-data.bat README-PEHLE-PADHO.txt; do
  sed 's/\r$//; s/$/\r/' "$HERE/windows/$f" > "$B/$f"   # Windows line endings
done

( cd "$W" && rm -f "$OUT/AIC-Local-Windows.zip" && zip -qr "$OUT/AIC-Local-Windows.zip" AIC-Local )
ls -la "$OUT/AIC-Local-Windows.zip"
