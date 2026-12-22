#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
arch="$(uname -m)"
if [[ "$arch" == x86_64 ]]; then arch=x64; fi
version="$(node -p 'require("./package.json").version')"
electron_version="$(node -p 'require("./package.json").devDependencies.electron')"
app_name='Bastion Bridge'
output="dist/${app_name}.app"
stage="$(mktemp -d "${TMPDIR:-/tmp}/bastion-package.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
source_app="node_modules/electron/dist/Electron.app"

if [[ -n "${ELECTRON_ZIP:-}" || ! -d "$source_app" ]]; then
  archive="${ELECTRON_ZIP:-}"
  if [[ -z "$archive" && -d "$HOME/Library/Caches/electron" ]]; then
    archive="$(find "$HOME/Library/Caches/electron" -type f -name "electron-v${electron_version}-darwin-${arch}.zip" -print -quit)"
  fi
  if [[ -z "$archive" ]]; then
    echo "Install Electron with npm install, or set ELECTRON_ZIP to the official macOS release archive." >&2
    exit 1
  fi
  ditto -x -k "$archive" "$stage/runtime"
  source_app="$stage/runtime/Electron.app"
fi

bundle="$stage/${app_name}.app"
ditto "$source_app" "$bundle"
contents="$bundle/Contents"
mkdir -p "$contents/Resources/app"
rm -f "$contents/Resources/default_app.asar"
ditto src "$contents/Resources/app/src"
cp package.json "$contents/Resources/app/package.json"
cp assets/BastionBridge.icns "$contents/Resources/BastionBridge.icns"

plist="$contents/Info.plist"
mv "$contents/MacOS/Electron" "$contents/MacOS/$app_name"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable $app_name" "$plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleName $app_name" "$plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName $app_name" "$plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier app.bastionbridge.desktop' "$plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleIconFile BastionBridge.icns' "$plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $version" "$plist"
/usr/libexec/PlistBuddy -c "Delete :ElectronAsarIntegrity" "$plist" 2>/dev/null || true

for framework in "$contents"/Frameworks/*.framework; do
  codesign --force --sign - --preserve-metadata=entitlements,flags "$framework"
done
for helper in "$contents"/Frameworks/*.app; do
  codesign --force --sign - --preserve-metadata=entitlements,flags "$helper"
done
codesign --force --sign - --preserve-metadata=entitlements,flags "$bundle"
codesign --verify --deep --strict "$bundle"
mkdir -p dist
if [[ -d "$output" ]]; then mv "$output" "$stage/previous.app"; fi
if ! mv "$bundle" "$output"; then
  if [[ -d "$stage/previous.app" ]]; then mv "$stage/previous.app" "$output"; fi
  exit 1
fi
printf 'Built %s\n' "$output"
