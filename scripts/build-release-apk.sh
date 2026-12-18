#!/usr/bin/env bash
# Build a signed release APK for in.portlabs.pulse.agent with your own upload key.
#
# Credentials are read from ~/.android/pulse-release.keystore and ~/.android/pulse-release.keystore.password
# and exported into the Gradle process only; nothing secret is printed or written into the repo.
# android/ is gitignored (Expo CNG), so the env-driven signing block is re-applied here after any
# `expo prebuild`.
#
# Making your own key (once; keep both files, you cannot update an installed app without them):
#   keytool -genkeypair -v -keystore ~/.android/pulse-release.keystore -alias pulse \
#     -keyalg RSA -keysize 2048 -validity 10000 -storepass "$(openssl rand -hex 16)" \
#     -dname "CN=Pulse"            # then write the same password, one line, to ~/.android/pulse-release.keystore.password
#
# Usage: scripts/build-release-apk.sh [gradle tasks...]   (default: assembleRelease)
#        PULSE_ARCHS=arm64-v8a scripts/build-release-apk.sh   # default: arm64-v8a only
#        PULSE_KEYSTORE=~/.android/mine.keystore PULSE_KEY_ALIAS=mine scripts/build-release-apk.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT/android"
GRADLE_FILE="$ANDROID_DIR/app/build.gradle"
KEYSTORE="${PULSE_KEYSTORE:-$HOME/.android/pulse-release.keystore}"
# The password sits beside the keystore as "<keystore>.password", one line.
KEYSTORE_PASSWORD_FILE="$KEYSTORE.password"
KEY_ALIAS="${PULSE_KEY_ALIAS:-pulse}"
SDK_DIR="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/.android/sdk}}"
ARCHS="${PULSE_ARCHS:-arm64-v8a}"

for f in "$GRADLE_FILE" "$KEYSTORE" "$KEYSTORE_PASSWORD_FILE"; do
  if [ ! -r "$f" ]; then
    echo "missing or unreadable: $f" >&2
    exit 1
  fi
done

if [ -z "${JAVA_HOME:-}" ] || [ ! -x "$JAVA_HOME/bin/javac" ]; then
  # A JAVA_HOME left over from another arch ("…-openjdk-amd64" on an arm64 host) is not enough for
  # Gradle, which wants a real javac, so derive it from the javac on PATH.
  export JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")"
fi

# Gradle locates the SDK through android/local.properties (gitignored with the rest of android/).
printf 'sdk.dir=%s\n' "$SDK_DIR" > "$ANDROID_DIR/local.properties"

python3 "$ROOT/scripts/apply-release-signing.py" "$GRADLE_FILE"

export PULSE_RELEASE_STORE_FILE="$KEYSTORE"
export PULSE_RELEASE_KEY_ALIAS="$KEY_ALIAS"
PULSE_RELEASE_STORE_PASSWORD="$(cat "$KEYSTORE_PASSWORD_FILE")"
export PULSE_RELEASE_STORE_PASSWORD
export PULSE_RELEASE_KEY_PASSWORD="$PULSE_RELEASE_STORE_PASSWORD"

if [ "$#" -gt 0 ]; then
  TASKS=("$@")
else
  TASKS=(assembleRelease)
fi

# Native code bakes absolute source paths (__FILE__) into the .so files, which
# would publish the builder's username and folder names. Rewrite them to neutral
# prefixes (clang reads CCC_OVERRIDE_OPTIONS), and refuse a symlinked
# node_modules, whose real path would leak the same way.
if [ -L "$ROOT/node_modules" ]; then
  echo "node_modules is a symlink; run 'pnpm install' in $ROOT first" >&2; exit 1
fi
export CCC_OVERRIDE_OPTIONS="+-ffile-prefix-map=$ROOT=/src +-ffile-prefix-map=$HOME/.gradle=/gradle +-ffile-prefix-map=$HOME/.android=/android${CCC_OVERRIDE_OPTIONS:+ $CCC_OVERRIDE_OPTIONS}"
cd "$ANDROID_DIR"
exec ./gradlew "${TASKS[@]}" -PreactNativeArchitectures="$ARCHS"