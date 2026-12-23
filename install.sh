#!/bin/sh
# Installs lale on a Mac: the menu-bar app, and the Chrome extension's files.
#
#   curl -fsSL https://raw.githubusercontent.com/wgaostudio/lale/main/install.sh | sh
#
# Run it again to update. It never uses sudo. Settings:
#   LALE_VERSION=0.1.0     install this version instead of the latest
#   LALE_APP_DIR=...       where the app goes (default: /Applications)
#   LALE_EXTENSION_DIR=... where the extension goes (default: ~/lale-extension)
#   LALE_NO_START=1        do not open the app afterwards
set -eu

REPO=https://github.com/wgaostudio/lale

say() { printf '%s\n' "$*"; }
fail() { printf 'lale: %s\n' "$*" >&2; exit 1; }

# Everything is in a function called on the last line, so a download cut short
# runs nothing.
main() {
  [ "$(uname -s)" = Darwin ] || fail 'the app runs on macOS only.'
  # A terminal running under Rosetta reports x86_64 on Apple silicon.
  [ "$(uname -m)" = arm64 ] || [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ] \
    || fail 'the app needs a Mac with Apple silicon.'
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 13 ] || fail 'the app needs macOS 13 or later.'

  version=${LALE_VERSION:-}
  if [ -z "$version" ]; then
    latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$REPO/releases/latest") \
      || fail "could not find the latest release at $REPO/releases."
    case $latest in
      */tag/v*) version=${latest##*/tag/v} ;;
      *) fail "no release found at $REPO/releases." ;;
    esac
  fi
  base=${LALE_DOWNLOAD_URL:-$REPO/releases/download/v$version}

  app_dir=${LALE_APP_DIR:-/Applications}
  if [ -z "${LALE_APP_DIR:-}" ] && [ ! -w "$app_dir" ]; then app_dir=$HOME/Applications; fi
  ext_dir=${LALE_EXTENSION_DIR:-$HOME/lale-extension}
  if [ -e "$ext_dir" ] && ! grep -q '"name": *"lale"' "$ext_dir/manifest.json" 2>/dev/null; then
    fail "$ext_dir exists and is not the lale extension. Set LALE_EXTENSION_DIR to another folder."
  fi
  if pgrep -f "$app_dir/lale.app/Contents/MacOS/lale" >/dev/null 2>&1; then
    fail 'lale is running. Quit it from its menu-bar icon, then run this again.'
  fi

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' INT TERM

  app_zip=lale-$version-arm64.zip
  ext_zip=lale-extension-$version.zip
  say "Downloading lale $version (about 130 MB)"
  curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || fail "version $version not found at $base."
  curl -fL --progress-bar -o "$tmp/$app_zip" "$base/$app_zip"
  curl -fsSL -o "$tmp/$ext_zip" "$base/$ext_zip"
  for file in "$app_zip" "$ext_zip"; do
    (cd "$tmp" && awk -v f="$file" '$2 == f' SHA256SUMS | grep . | shasum -a 256 -c - >/dev/null 2>&1) \
      || fail "$file does not match its checksum. Nothing was installed; try again."
  done

  ditto -x -k "$tmp/$app_zip" "$tmp/app"
  ditto -x -k "$tmp/$ext_zip" "$tmp/extension"
  codesign --verify --deep --strict "$tmp/app/lale.app" 2>/dev/null || fail 'the downloaded app is damaged. Nothing was installed.'

  # The old copy goes only once the new one is in place.
  mkdir -p "$app_dir" "$(dirname "$ext_dir")"
  replace "$tmp/app/lale.app" "$app_dir/lale.app"
  replace "$tmp/extension" "$ext_dir"

  say ''
  say "Installed $app_dir/lale.app"
  say ''
  say 'To add the Chrome extension:'
  say '  1. Open chrome://extensions and turn on Developer mode (top right).'
  say "  2. Click Load unpacked and choose $ext_dir"
  say '     If it is already there, click its reload button instead.'
  say '  3. Open an Overleaf project, click the lale icon and press Connect.'
  if [ -z "${LALE_NO_START:-}" ]; then
    open "$app_dir/lale.app"
    say ''
    say 'lale is now running, as an icon in your menu bar.'
  fi
}

replace() {
  rm -rf "$2.previous"
  if [ -e "$2" ]; then mv "$2" "$2.previous"; fi
  if ! mv "$1" "$2"; then
    if [ -e "$2.previous" ]; then rm -rf "$2"; mv "$2.previous" "$2"; fi
    fail "could not write $2."
  fi
  rm -rf "$2.previous"
}

main "$@"
