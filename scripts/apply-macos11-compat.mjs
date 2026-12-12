#!/usr/bin/env node
/**
 * Applies macOS 11 (Big Sur) backward-compatibility patches to an upstream
 * pingdotgg/t3code checkout before installing dependencies and building.
 *
 * Key changes:
 * 1. Pins Electron to 37.10.3 (the last major Electron release supporting macOS 11).
 * 2. Enables Electron's install script in pnpm-workspace.yaml if disabled.
 * 3. Sets LSMinimumSystemVersion = "11.0" in the macOS app Info.plist.
 * 4. Skips the macOS 26-only Apple Speech Swift helper (which requires Xcode 26
 *    and Darwin 25+ at runtime; T3 Code gracefully reports it unavailable when absent).
 */

import * as fs from "node:fs";
import * as path from "node:path";

const ELECTRON_MACOS11_VERSION = "37.10.3";
const repoRoot = process.cwd();

function patchFile(relPath, transform) {
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    console.log(`[macos11-compat] Skipping missing file: ${relPath}`);
    return;
  }
  const original = fs.readFileSync(fullPath, "utf8");
  const updated = transform(original);
  if (updated !== original) {
    fs.writeFileSync(fullPath, updated, "utf8");
    console.log(`[macos11-compat] Patched: ${relPath}`);
  } else {
    console.log(`[macos11-compat] No changes needed: ${relPath}`);
  }
}

// 1. Pin Electron to 37.10.3 in apps/desktop/package.json
patchFile("apps/desktop/package.json", (content) => {
  const pkg = JSON.parse(content);
  if (!pkg.dependencies || typeof pkg.dependencies.electron !== "string") {
    throw new Error("apps/desktop/package.json does not have dependencies.electron");
  }
  const prev = pkg.dependencies.electron;
  if (prev === ELECTRON_MACOS11_VERSION) {
    return content;
  }
  console.log(`[macos11-compat] Electron version: ${prev} -> ${ELECTRON_MACOS11_VERSION}`);
  pkg.dependencies.electron = ELECTRON_MACOS11_VERSION;
  return `${JSON.stringify(pkg, null, 2)}\n`;
});

// 2. Allow Electron's install script in pnpm-workspace.yaml (Electron 37 uses install.js)
patchFile("pnpm-workspace.yaml", (content) => {
  return content.replace(/^(\s*electron:\s*)false(\s*)$/m, "$1true$2");
});

// 3. Patch scripts/build-desktop-artifact.ts:
//    - Set LSMinimumSystemVersion: "11.0" in buildConfig.mac.extendInfo
//    - Skip staging and bundling the macOS 26-only Apple Speech helper
patchFile("scripts/build-desktop-artifact.ts", (content) => {
  let out = content;

  // Set LSMinimumSystemVersion: "11.0" in extendInfo
  if (!out.includes('LSMinimumSystemVersion: "11.0"')) {
    const extendInfoAnchor = /extendInfo:\s*\{/;
    if (!extendInfoAnchor.test(out)) {
      throw new Error("Could not find buildConfig.mac.extendInfo in scripts/build-desktop-artifact.ts");
    }
    out = out.replace(
      extendInfoAnchor,
      'extendInfo: {\n        LSMinimumSystemVersion: "11.0",',
    );
  }

  // Skip stageAppleSpeech body (macOS 26-only helper)
  out = out.replace(
    /export const stageAppleSpeech = Effect\.fn\("stageAppleSpeech"\)\(function\* \(input: \{[\s\S]*?\}\) \{\n  if \(input\.platform !== "mac"\) return;/,
    (match) => `${match}\n  return; // macOS 11 compatibility: Apple Speech helper targets macOS 26+`,
  );

  // Omit MAC_APPLE_SPEECH_EXTRA_RESOURCES from extraResources
  out = out.replace(
    /^\s*\.\.\.\(platform === "mac" \? MAC_APPLE_SPEECH_EXTRA_RESOURCES : \[\]\),\r?\n/m,
    "",
  );

  return out;
});

// 4. Make apps/desktop/scripts/build-apple-speech.mjs non-fatal if invoked directly
patchFile("apps/desktop/scripts/build-apple-speech.mjs", (content) => {
  if (content.includes("macos11-compat")) {
    return content;
  }
  return content.replace(
    /const required = values\.output !== undefined;/,
    "const required = false; // macos11-compat: Apple Speech targets macOS 26+",
  );
});

// 5. Node 22 (bundled in Electron 37) accepts only a string path in
//    module.enableCompileCache(dir), not the Node 24+ { directory, portable } options object.
patchFile("scripts/lib/server-compile-cache.ts", (content) => {
  let out = content;
  out = out.replace(
    /NodeModule\.enableCompileCache\(\{\s*directory,\s*portable:\s*true,?\s*\}\)/g,
    "NodeModule.enableCompileCache(directory)",
  );
  out = out.replace(
    /NodeModule\.enableCompileCache\(\{\s*directory:\s*prepared,\s*portable:\s*true,?\s*\}\)/g,
    "NodeModule.enableCompileCache(prepared)",
  );
  return out;
});

// 6. Skip portable pre-built server compile cache during packaging on Electron 37 / Node 22
//    (portable compile caches require Node 24+; runtime compile caching still works locally).
patchFile("scripts/prepare-server-compile-cache.cjs", (content) => {
  if (content.includes("macos11-compat")) {
    return content;
  }
  return content.replace(
    /module\.exports = async \(\{ appOutDir, electronPlatformName, arch, packager \}\) => \{/,
    `module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {\n  console.log("[server-compile-cache] Skipping portable cache generation on Electron 37 / Node 22 (macos11-compat)");\n  return;`,
  );
});

console.log("[macos11-compat] All macOS 11 compatibility patches applied successfully.");
