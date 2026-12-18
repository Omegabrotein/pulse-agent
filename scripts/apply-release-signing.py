#!/usr/bin/env python3
"""Re-apply the two build patches android/app/build.gradle needs after `expo prebuild`.

android/ is gitignored (Expo CNG), so `npx expo prebuild` regenerates build.gradle and drops
any hand edit. scripts/build-release-apk.sh runs this after every prebuild.

1. Release signing from the environment, so the APK is signed with your own upload key and no
   keystore path or password ever lives in the repo.
2. Hermes compiler path. Prebuild writes `hermesc/%OS-BIN%/hermesc`; the React Native 0.86
   Gradle plugin resolves %OS-BIN% only on Windows, macOS and linux-amd64 and throws
   "OS not recognized" on this arm64 host. The hermes-compiler package ships an x86-64
   linux64-bin build that runs fine under qemu-user here, so on non-x86_64 hosts the
   placeholder is pinned to that path.

Idempotent: a second run changes nothing. Exit codes: 0 ok, 1 an anchor went missing (the
Expo template changed), 2 bad usage.
"""
import sys
import platform
import pathlib

RELEASE_SIGNING = """            keyPassword 'android'
        }
        // Release signing is configured from the environment so no keystore path or
        // password ever lives in the repo. Export before building:
        //   PULSE_RELEASE_STORE_FILE, PULSE_RELEASE_STORE_PASSWORD,
        //   PULSE_RELEASE_KEY_ALIAS, PULSE_RELEASE_KEY_PASSWORD
        // See scripts/build-release-apk.sh, which reads the password from
        // ~/.android/pulse-release.keystore.password without echoing it.
        release {
            def storePath = System.getenv("PULSE_RELEASE_STORE_FILE")
            if (storePath) {
                storeFile file(storePath)
                storePassword System.getenv("PULSE_RELEASE_STORE_PASSWORD")
                keyAlias System.getenv("PULSE_RELEASE_KEY_ALIAS")
                keyPassword System.getenv("PULSE_RELEASE_KEY_PASSWORD")
            }
        }
    }
    buildTypes {"""

DEBUG_SIGNING_ANCHOR = """            keyPassword 'android'
        }
    }
    buildTypes {"""

RELEASE_SIGNING_ANCHOR = """            // Caution! In production, you need to generate your own keystore file.
            // see https://reactnative.dev/docs/signed-apk-android.
            signingConfig signingConfigs.debug"""

RELEASE_SIGNING_REPLACEMENT = """            // Signed with the upload key when PULSE_RELEASE_* env vars are present;
            // debug signing stays the fallback for local experiments.
            signingConfig System.getenv("PULSE_RELEASE_STORE_FILE") ? signingConfigs.release : signingConfigs.debug"""

GUARD = """
// Fail fast: a release build must be signed with the upload key, not the debug key.
gradle.taskGraph.whenReady { graph ->
    def releaseTasks = ['assembleRelease', 'bundleRelease', 'packageRelease', 'packageReleaseUniversalApk']
    if (graph.allTasks.any { it.name in releaseTasks } && !System.getenv("PULSE_RELEASE_STORE_FILE")) {
        throw new GradleException("Release build needs PULSE_RELEASE_STORE_FILE/_STORE_PASSWORD/_KEY_ALIAS/_KEY_PASSWORD; run scripts/build-release-apk.sh")
    }
}
"""

MARKER = "PULSE_RELEASE_STORE_FILE"
HERMES_PLACEHOLDER = "hermesc/%OS-BIN%/hermesc"
HERMES_PINNED = "hermesc/linux64-bin/hermesc"


def wire_signing(text: str) -> str:
    """Release variant signed from PULSE_RELEASE_* env vars, plus a guard against debug signing."""
    if MARKER in text:
        return text
    if DEBUG_SIGNING_ANCHOR not in text:
        raise SystemExit("debug signingConfig anchor not found; the Expo template changed")
    text = text.replace(DEBUG_SIGNING_ANCHOR, RELEASE_SIGNING, 1)
    if RELEASE_SIGNING_ANCHOR not in text:
        raise SystemExit("release buildType anchor not found; the Expo template changed")
    text = text.replace(RELEASE_SIGNING_ANCHOR, RELEASE_SIGNING_REPLACEMENT, 1)
    return text + GUARD


def pin_hermes(text: str) -> str:
    """Name the Hermes compiler directly on hosts whose arch the RN plugin cannot resolve."""
    if HERMES_PLACEHOLDER not in text:
        return text  # already pinned, or the template stopped using the placeholder
    host = platform.machine()
    if host in ("x86_64", "AMD64", "i686"):
        return text  # the plugin resolves %OS-BIN% itself on linux-amd64
    # arm64 host: hermesc ships only for x86-64 Linux, which runs under qemu-user just as
    # the SDK's aapt2 and keytool do, so point the build at that binary by name.
    pinned = text.replace(HERMES_PLACEHOLDER, HERMES_PINNED, 1)
    print(f"hermesc: {host} cannot resolve %OS-BIN%; pinned {HERMES_PINNED}")
    return pinned


def main(path: str) -> int:
    p = pathlib.Path(path)
    text = p.read_text()
    new = pin_hermes(wire_signing(text))
    if new == text:
        print(f"{p.name}: already patched")
        return 0
    p.write_text(new)
    print(f"{p.name}: patched (release signing + hermesc path)")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: apply-release-signing.py android/app/build.gradle", file=sys.stderr)
        sys.exit(2)
    sys.exit(main(sys.argv[1]))