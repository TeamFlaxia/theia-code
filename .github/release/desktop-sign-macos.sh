#!/usr/bin/env bash
# Signs and notarizes a Theia Code Desktop macOS .app when signing credentials are configured.
# When THEIACODE_MACOS_CERTIFICATE is unset, emits a GitHub notice/warning and leaves the ad-hoc
# signed bundle untouched so unsigned release builds still complete.
#
#   .github/release/desktop-sign-macos.sh <path/to/App.app>
#
# Environment:
#   THEIACODE_MACOS_CERTIFICATE            base64-encoded .p12 (secret)
#   THEIACODE_MACOS_CERTIFICATE_PASSWORD   .p12 password (secret)
#   THEIACODE_MACOS_KEYCHAIN_PASSWORD      optional temporary keychain password (secret)
#   THEIACODE_MACOS_SIGNING_IDENTITY       optional Developer ID Application identity (var)
#   THEIACODE_MAC_TEAM_ID                  Apple Developer team ID (var, required with a certificate)
#   THEIACODE_MACOS_NOTARY_APPLE_ID        Apple ID for notarytool (secret or var; optional)
#   THEIACODE_MACOS_NOTARY_PASSWORD        app-specific password for notarytool (secret or var; optional)
set -euo pipefail

APP=${1:?usage: desktop-sign-macos.sh <App.app>}
[ -d "$APP" ] || { echo "desktop-sign-macos: missing app bundle: $APP" >&2; exit 1; }

emit() {
  local kind=$1 message=$2
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "::${kind}::${message}"
  else
    echo "$message" >&2
  fi
}

if [ -z "${THEIACODE_MACOS_CERTIFICATE:-}" ]; then
  emit warning "THEIACODE_MACOS_CERTIFICATE is not configured; skipping macOS Developer ID signing and notarization (shipping unsigned/ad-hoc artifacts)."
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf 'signed=false\n' >> "$GITHUB_OUTPUT"; fi
  exit 0
fi

TEAM_ID=${THEIACODE_MAC_TEAM_ID:-}
[ -n "$TEAM_ID" ] || { echo "desktop-sign-macos: THEIACODE_MAC_TEAM_ID is required when THEIACODE_MACOS_CERTIFICATE is set" >&2; exit 1; }

WORK=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/theiacode-mac-sign.XXXXXX")
KEYCHAIN="$WORK/signing.keychain-db"
KEYCHAIN_PASSWORD=${THEIACODE_MACOS_KEYCHAIN_PASSWORD:-$(openssl rand -hex 24)}
cleanup() {
  security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

printf '%s' "$THEIACODE_MACOS_CERTIFICATE" | tr -d ' \t\r\n' > "$WORK/cert.b64"
openssl base64 -d -A -in "$WORK/cert.b64" -out "$WORK/cert.p12"
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security import "$WORK/cert.p12" -P "${THEIACODE_MACOS_CERTIFICATE_PASSWORD:-}" -A -t cert -f pkcs12 -k "$KEYCHAIN" >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN" >/dev/null

keychains=("$KEYCHAIN")
while IFS= read -r existing; do
  existing=${existing#\"}
  existing=${existing%\"}
  if [ -n "$existing" ] && [ "$existing" != "$KEYCHAIN" ]; then keychains+=("$existing"); fi
done < <(security list-keychains -d user)
security list-keychains -d user -s "${keychains[@]}"

IDENTITY=${THEIACODE_MACOS_SIGNING_IDENTITY:-}
if [ -z "$IDENTITY" ]; then
  IDENTITY=$(security find-identity -v -p codesigning "$KEYCHAIN" | sed -n 's/.*"\(Developer ID Application:.*\)"/\1/p' | head -n 1)
fi
[ -n "$IDENTITY" ] || { echo "desktop-sign-macos: no Developer ID Application signing identity found in the imported certificate (set THEIACODE_MACOS_SIGNING_IDENTITY)" >&2; exit 1; }

APP_ENT="$WORK/app.entitlements"
CLI_ENT="$WORK/cli.entitlements"
cat > "$APP_ENT" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.device.audio-input</key><true/>
</dict></plist>
PLIST
cat > "$CLI_ENT" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>
PLIST

sign() {
  local path=$1 ent=${2:-}
  local -a args=(codesign --force --options runtime --timestamp --keychain "$KEYCHAIN" --sign "$IDENTITY")
  if [ -n "$ent" ]; then args+=(--entitlements "$ent"); fi
  args+=("$path")
  "${args[@]}"
}

list_macho() {
  find "$APP/Contents" -type f -print0 | while IFS= read -r -d '' file; do
    if file -b "$file" | grep -q 'Mach-O'; then printf '%s\n' "$file"; fi
  done | awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr | cut -f2-
}

while IFS= read -r file; do
  [ -n "$file" ] || continue
  if [ "$file" = "$APP/Contents/Resources/opencode-cli" ]; then sign "$file" "$CLI_ENT"; else sign "$file"; fi
done < <(list_macho)

while IFS= read -r bundle_dir; do
  [ -n "$bundle_dir" ] || continue
  sign "$bundle_dir"
done < <(find "$APP/Contents" -type d \( -name '*.framework' -o -name '*.app' \) | awk -F/ '{ print NF "\t" $0 }' | sort -t "$(printf '\t')" -k1,1nr | cut -f2-)

sign "$APP" "$APP_ENT"
codesign --verify --deep --strict --verbose=2 "$APP"

if [ -n "${THEIACODE_MACOS_NOTARY_APPLE_ID:-}" ] && [ -n "${THEIACODE_MACOS_NOTARY_PASSWORD:-}" ]; then
  /usr/bin/ditto -c -k --norsrc --keepParent "$APP" "$WORK/notarize.zip"
  xcrun notarytool submit "$WORK/notarize.zip" \
    --apple-id "$THEIACODE_MACOS_NOTARY_APPLE_ID" \
    --password "$THEIACODE_MACOS_NOTARY_PASSWORD" \
    --team-id "$TEAM_ID" \
    --wait --output-format json > "$WORK/notary.out" 2> "$WORK/notary.err" || true
  status=$(python3 - "$WORK/notary.out" <<'PY' 2>/dev/null || true
import json, sys
try:
    with open(sys.argv[1]) as source:
        value = json.load(source)
    print(value.get("status", ""))
except Exception:
    print("")
PY
)
  id=$(python3 - "$WORK/notary.out" <<'PY' 2>/dev/null || true
import json, sys
try:
    with open(sys.argv[1]) as source:
        value = json.load(source)
    print(value.get("id", ""))
except Exception:
    print("")
PY
)
  if [ "$status" != "Accepted" ]; then
    if [ -n "$id" ]; then
      xcrun notarytool log "$id" --apple-id "$THEIACODE_MACOS_NOTARY_APPLE_ID" --password "$THEIACODE_MACOS_NOTARY_PASSWORD" --team-id "$TEAM_ID" >&2 || true
    fi
    cat "$WORK/notary.err" >&2 || true
    cat "$WORK/notary.out" >&2 || true
    emit error "Apple notarization failed for $(basename "$APP") (status=${status:-unknown} id=${id:-none})"
    exit 1
  fi
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  emit notice "Notarized and stapled $(basename "$APP") (id=$id)."
else
  emit warning "macOS notarization credentials are not configured; shipping the signed app without notarization."
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then printf 'signed=true\n' >> "$GITHUB_OUTPUT"; fi
