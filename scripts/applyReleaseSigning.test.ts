// scripts/apply-release-signing.py rewrites android/app/build.gradle after every `expo prebuild` (android/ is
// git-ignored CNG output). A silent break here means either a release APK signed with the debug key or the
// "OS not recognized" hermesc failure on arm64, and neither is visible from the TypeScript. So: run it twice on a
// throwaway copy of the template's anchors and check it patches what it should and that a second run is a no-op.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const TEMPLATE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        release {
            // Caution! In production, you need to generate your own keystore file.
            // see https://reactnative.dev/docs/signed-apk-android.
            signingConfig signingConfigs.debug
        }
    }
}
react { hermesCommand = "/x/hermesc/%OS-BIN%/hermesc" }
`;

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "pulse-signing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("apply-release-signing.py", () => {
  it.skipIf(!hasPython())("signs from the environment, pins hermesc off x86_64, and is idempotent", () => {
    const target = join(dir, "build.gradle");
    writeFileSync(target, TEMPLATE);

    execFileSync("python3", ["scripts/apply-release-signing.py", target]);
    const once = readFileSync(target, "utf8");

    expect(once).toContain("System.getenv(\"PULSE_RELEASE_STORE_FILE\")");
    expect(once).toContain("storePassword System.getenv(\"PULSE_RELEASE_STORE_PASSWORD\")");
    expect(once).toContain("keyPassword System.getenv(\"PULSE_RELEASE_KEY_PASSWORD\")");
    // The debug fallback must be gone from the release buildType, or a release APK ships debug-signed.
    expect(once).not.toContain("signingConfig signingConfigs.debug\n        }");
    expect(once).toContain("gradle.taskGraph.whenReady"); // refuses a release build without the key
    // The only literal password left is the debug keystore's; the release block must read the environment.
    expect(once.match(/storePassword '/g) ?? []).toHaveLength(1);
    expect(once.match(/keyPassword '/g) ?? []).toHaveLength(1); // debug block keeps its own
    // The debug block must stay intact: the patch once swallowed its last line and closing brace.
    expect(once).toContain("keyAlias 'androiddebugkey'\n            keyPassword 'android'\n        }\n");
    expect((once.match(/{/g) ?? []).length).toBe((once.match(/}/g) ?? []).length);

    if (process.arch === "x64" || process.arch === "ia32") {
      expect(once).toContain("%OS-BIN%"); // the plugin resolves it itself on amd64
    } else {
      expect(once).toContain("hermesc/linux64-bin/hermesc"); // arm64: name the x86-64 build directly
      expect(once).not.toContain("%OS-BIN%");
    }

    execFileSync("python3", ["scripts/apply-release-signing.py", target]);
    expect(readFileSync(target, "utf8")).toBe(once); // a second prebuild-adjacent run changes nothing
  });
});