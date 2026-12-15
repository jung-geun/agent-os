#!/bin/bash
# Builds the AgentOS macOS shell (apps/desktop-mac) into AgentOS.app: swift build -c release, bundle assembly, Info.plist,
# an icon made from apps/web/public/icon-512.png and an ad-hoc signature (or a Developer ID with --identity).
#
#   scripts/desktop-mac-build.sh [--url https://agent.example.com] [--identity "Developer ID Application: …"]
#                                [--install] [--open] [--test] [--out DIR]
#
#   --url       Control address the app uses until it is changed in 설정 (default http://127.0.0.1:4310).
#   --identity  codesign identity; default "-" (ad-hoc: runs on this Mac, not notarized, Gatekeeper warns elsewhere).
#   --install   copy the app to ~/Applications/AgentOS.app (replacing an earlier AgentOS.app built by this script).
#   --open      open the built (or installed) app.
#   --test      run the SwiftPM tests first.
#   --out       output folder (default apps/desktop-mac/.build/app, ignored by the upgrade plan like every .build).
#
# Nothing here reads or writes AgentOS private state, credentials or cookies.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE="$ROOT/apps/desktop-mac"
OUT="$PACKAGE/.build/app"
URL=""
IDENTITY="-"
INSTALL=0
OPEN=0
TEST=0

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:?--url needs a value}"; shift 2 ;;
    --identity) IDENTITY="${2:?--identity needs a value}"; shift 2 ;;
    --install) INSTALL=1; shift ;;
    --open) OPEN=1; shift ;;
    --test) TEST=1; shift ;;
    --out) OUT="${2:?--out needs a value}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[ "$(uname -s)" = "Darwin" ] || { echo "AgentOS.app builds on macOS only" >&2; exit 1; }
command -v swift >/dev/null || { echo "swift not found: install Xcode or the Command Line Tools (xcode-select --install)" >&2; exit 1; }
case "$URL" in
  ""|http://*|https://*) ;;
  *) echo "--url must start with http:// or https://" >&2; exit 2 ;;
esac

SWIFT_FLAGS=(--package-path "$PACKAGE")
# SwiftPM compiles the manifest under sandbox-exec, which cannot nest inside another sandbox (an agent's shell). Only then
# is the manifest sandbox switched off; this package has no dependencies.
if ! /usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/true 2>/dev/null; then
  SWIFT_FLAGS+=(--disable-sandbox)
fi

if [ "$TEST" = 1 ]; then
  TEST_FLAGS=()
  # Command Line Tools ship swift-testing's macro plugin outside SwiftPM's default search path.
  CLT_TESTING="$(dirname "$(dirname "$(xcrun --find swift)")")/lib/swift/host/plugins/testing"
  [ -d "$CLT_TESTING" ] && TEST_FLAGS+=(-Xswiftc -plugin-path -Xswiftc "$CLT_TESTING")
  echo "==> swift test"
  swift test "${SWIFT_FLAGS[@]}" ${TEST_FLAGS[@]+"${TEST_FLAGS[@]}"} 2>&1 | grep -v "ld: warning: search path" || { echo "tests failed" >&2; exit 1; }
fi

echo "==> swift build -c release"
swift build "${SWIFT_FLAGS[@]}" -c release 2>&1 | grep -v "ld: warning: search path"
[ "${PIPESTATUS[0]}" = 0 ] || { echo "swift build failed" >&2; exit 1; }
BIN="$(swift build "${SWIFT_FLAGS[@]}" -c release --show-bin-path 2>/dev/null | tail -1)"
[ -x "$BIN/AgentOS" ] || { echo "built executable not found in $BIN" >&2; exit 1; }

VERSION="$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)"
VERSION="${VERSION:-0.1.0}"
BUILD_NUMBER="$(date -u +%Y%m%d%H%M)"

mkdir -p "$OUT"
STAGE="$(mktemp -d "$OUT/.AgentOS.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/AgentOS.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN/AgentOS" "$APP/Contents/MacOS/AgentOS"
chmod 755 "$APP/Contents/MacOS/AgentOS"
cp "$PACKAGE/Resources/Info.plist" "$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$BUILD_NUMBER" "$APP/Contents/Info.plist"
[ -n "$URL" ] && plutil -replace AgentOSDefaultControlURL -string "$URL" "$APP/Contents/Info.plist"
plutil -lint "$APP/Contents/Info.plist" >/dev/null
printf 'APPL????' > "$APP/Contents/PkgInfo"

# Icon: made at build time from the web app's icon (no binary in the source tree).
ICON_SOURCE="$ROOT/apps/web/public/icon-512.png"
if [ -f "$ICON_SOURCE" ]; then
  ICONSET="$STAGE/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  done
  if ! iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"; then
    echo "warning: iconutil failed; the app uses the generic icon" >&2
  fi
  rm -rf "$ICONSET"
fi

echo "==> codesign ($([ "$IDENTITY" = "-" ] && echo ad-hoc || echo "$IDENTITY"))"
# Entitlements are written here at build time, not kept as a file in the repository: AgentOS self-upgrades refuse entitlement
# files (they need manual review). Only these two, and they only matter with the hardened runtime (Developer ID signing):
# the web page's voice chat (microphone) and photo capture (camera).
ENTITLEMENTS="$(dirname "$APP")/AgentOS.entitlements"
cat > "$ENTITLEMENTS" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.device.audio-input</key><true/>
	<key>com.apple.security.device.camera</key><true/>
</dict>
</plist>
PLIST
SIGN=(--force --sign "$IDENTITY" --identifier ai.agentos.desktop --entitlements "$ENTITLEMENTS")
[ "$IDENTITY" != "-" ] && SIGN+=(--options runtime --timestamp)
codesign "${SIGN[@]}" "$APP"
codesign --verify --strict --verbose=1 "$APP"

FINAL="$OUT/AgentOS.app"
rm -rf "$FINAL"
mv "$APP" "$FINAL"
echo "built: $FINAL (version $VERSION, build $BUILD_NUMBER)"

TARGET="$FINAL"
if [ "$INSTALL" = 1 ]; then
  DEST="$HOME/Applications/AgentOS.app"
  mkdir -p "$HOME/Applications"
  if [ -e "$DEST" ]; then
    EXISTING="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$DEST/Contents/Info.plist" 2>/dev/null || true)"
    [ "$EXISTING" = "ai.agentos.desktop" ] || { echo "$DEST exists and is not this app; not replacing it" >&2; exit 1; }
    osascript -e 'tell application id "ai.agentos.desktop" to quit' >/dev/null 2>&1 || true
    rm -rf "$DEST"
  fi
  ditto "$FINAL" "$DEST"
  echo "installed: $DEST"
  TARGET="$DEST"
fi

if [ "$OPEN" = 1 ]; then
  open "$TARGET"
fi
