#!/usr/bin/env node
/**
 * Applies macOS 11 (Big Sur) backward-compatibility patches to an upstream
 * pingdotgg/t3code checkout before installing dependencies and building.
 *
 * Key changes:
 * 1. Pins Electron to 37.10.3 (the last major Electron release supporting macOS 11).
 * 2. Enables Electron's install script in pnpm-workspace.yaml if disabled.
 * 3. Sets LSMinimumSystemVersion = "11.0" in the macOS app Info.plist.
 * 4. Replaces the macOS 26-only Apple Speech helper staging with compiling &
 *    bundling `libt3-macos11-shim.dylib` (SecTrustCopyCertificateChain polyfill).
 * 5. Adapts `module.enableCompileCache` for Node 22 (bundled in Electron 37).
 * 6. Patches Antigravity CLI spawning so on macOS 11 (Darwin < 21), the Go 1.24+
 *    `antigravity` binary is ad-hoc re-signed (clearing Hardened Runtime) and
 *    launched with `DYLD_INSERT_LIBRARIES` + `DYLD_FORCE_FLAT_NAMESPACE=1` so
 *    `_SecTrustCopyCertificateChain` resolves cleanly during sign-in & API calls.
 * 7. Patches `ElectronUpdater.ts` so `MacUpdater` downloads & verifies updates
 *    normally via `electron-updater` (SHA-512 + progress), then installs by
 *    atomically swapping the `.app` bundle instead of failing Squirrel.Mac's
 *    Developer ID code-signature check on ad-hoc signed builds.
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
//    - Stage `libt3-macos11-shim.dylib` instead of the macOS 26-only Apple Speech helper
//    - Bundle `macos11-shim` in macOS extraResources (and exclude from app.asar)
patchFile("scripts/build-desktop-artifact.ts", (content) => {
  let out = content;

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

  // Exclude prod-resources/macos11-shim from app.asar (shipped via extraResources)
  if (!out.includes("!apps/desktop/prod-resources/macos11-shim")) {
    out = out.replace(
      '"!apps/desktop/prod-resources/apple-speech/**/*",',
      '"!apps/desktop/prod-resources/apple-speech/**/*",\n  "!apps/desktop/prod-resources/macos11-shim",\n  "!apps/desktop/prod-resources/macos11-shim/**/*",',
    );
  }

  // Compile and stage libt3-macos11-shim.dylib inside stageAppleSpeech
  if (!out.includes("libt3-macos11-shim.dylib")) {
    out = out.replace(
      /export const stageAppleSpeech = Effect\.fn\("stageAppleSpeech"\)\(function\* \(input: \{[\s\S]*?\}\) \{\n  if \(input\.platform !== "mac"\) return;/,
      (match) => `${match}
  // macOS 11 compatibility: skip macOS 26-only Apple Speech helper and compile SecTrustCopyCertificateChain shim
  const shimPath = yield* Path.Path;
  const shimFs = yield* FileSystem.FileSystem;
  const shimSource = shimPath.join(input.repoRoot, "scripts/macos11-security-shim.c");
  const shimOutDir = shimPath.join(input.stageResourcesDir, "macos11-shim");
  const shimOutFile = shimPath.join(shimOutDir, "libt3-macos11-shim.dylib");
  yield* shimFs.makeDirectory(shimOutDir, { recursive: true });
  const clangArch = input.arch === "arm64" ? "arm64" : "x86_64";
  yield* runCommand(
    ChildProcess.make(
      "clang",
      [
        "-dynamiclib",
        "-O2",
        "-arch",
        clangArch,
        "-mmacosx-version-min=11.0",
        "-framework",
        "Security",
        "-framework",
        "CoreFoundation",
        "-o",
        shimOutFile,
        shimSource,
      ],
      { cwd: input.repoRoot },
    ),
    { label: "build macOS 11 Security shim", verbose: input.verbose },
  );
  return;`,
    );
  }

  // Swap MAC_APPLE_SPEECH_EXTRA_RESOURCES for macos11-shim extraResources
  out = out.replace(
    /^\s*\.\.\.\(platform === "mac" \? MAC_APPLE_SPEECH_EXTRA_RESOURCES : \[\]\),/m,
    '      ...(platform === "mac" ? [{ from: "apps/desktop/prod-resources/macos11-shim", to: "macos11-shim" }] : []),',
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
patchFile("scripts/prepare-server-compile-cache.cjs", (content) => {
  if (content.includes("macos11-compat")) {
    return content;
  }
  return content.replace(
    /module\.exports = async \(\{ appOutDir, electronPlatformName, arch, packager \}\) => \{/,
    `module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {\n  console.log("[server-compile-cache] Skipping portable cache generation on Electron 37 / Node 22 (macos11-compat)");\n  return;`,
  );
});

// Both Go tools need the same Security framework compatibility library.
const shimResolver = `import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

function resolveMacos11ShimPath(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const darwinMajor = Number.parseInt(NodeOS.release().split(".")[0] ?? "", 10);
  if (!Number.isFinite(darwinMajor) || darwinMajor >= 21) return undefined;
  const candidates = [
    typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
      ? NodePath.join(
          (process as NodeJS.Process & { resourcesPath: string }).resourcesPath,
          "macos11-shim",
          "libt3-macos11-shim.dylib",
        )
      : undefined,
    NodePath.resolve(
      NodePath.dirname(process.execPath),
      "..",
      "Resources",
      "macos11-shim",
      "libt3-macos11-shim.dylib",
    ),
  ];
  for (const candidate of candidates) {
    if (candidate && NodeFS.existsSync(candidate)) return candidate;
  }
  return undefined;
}`;

// Cover the temporary install probe, cached managed binaries and the tunnel.
// Leave PATH and explicit overrides alone. Fail the release if upstream moves a launch site.
function patchRelayLaunch(file, anchor, replacement) {
  if (!fs.existsSync(path.join(repoRoot, file))) throw new Error("Missing relay source: " + file);
  patchFile(file, (content) => {
    if (content.includes("macos11RelayEnv")) return content;
    if (content.split(anchor).length !== 2) throw new Error("Unexpected relay launch in " + file);
    return content.replace(anchor, () => replacement);
  });
}

patchRelayLaunch(
  "packages/shared/src/relayClient.ts",
  'ChildProcess.make(executablePath, ["version"], { stdin: "ignore", stderr: "ignore" })',
  `ChildProcess.make(executablePath, ["version"], {
        stdin: "ignore",
        stderr: "ignore",
        ...(executablePath.startsWith(managedRoot + path.sep)
          ? { extendEnv: true, env: macos11RelayEnv() }
          : {}),
      })`,
);
patchFile("packages/shared/src/relayClient.ts", (content) => {
  if (content.includes("export function macos11RelayEnv")) return content;
  return `${shimResolver}

export function macos11RelayEnv(): Record<string, string> {
  const shim = resolveMacos11ShimPath();
  return shim ? { DYLD_INSERT_LIBRARIES: shim, DYLD_FORCE_FLAT_NAMESPACE: "1" } : {};
}

${content}`;
});
patchRelayLaunch(
  "apps/server/src/cloud/ManagedEndpointRuntime.ts",
  "TUNNEL_TOKEN: config.connectorToken,",
  `...(executable.source === "managed" ? RelayClient.macos11RelayEnv() : {}),
                  TUNNEL_TOKEN: config.connectorToken,`,
);

// 7. Patch Antigravity CLI spawning for macOS 11 (Darwin < 21):
//    - Ad-hoc re-sign the Go 1.24+ `antigravity` binary to clear Hardened Runtime
//      (and update sibling `.install-complete.json` executable.bytes if present)
//    - Inject `DYLD_INSERT_LIBRARIES` + `DYLD_FORCE_FLAT_NAMESPACE=1` pointing
//      at `Contents/Resources/macos11-shim/libt3-macos11-shim.dylib`
patchFile("apps/server/src/provider/antigravityAuthSupport.ts", (content) => {
  if (content.includes("macos11AntigravityEnv")) {
    return content;
  }
  const helperCode = `import * as NodeChildProcess from "node:child_process";
${shimResolver}
const macos11PreparedBinaries = new Set<string>();

export function macos11AntigravityEnv(
  executablePath: string,
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const shimPath = resolveMacos11ShimPath();
  if (!shimPath) return {};

  if (!macos11PreparedBinaries.has(executablePath)) {
    macos11PreparedBinaries.add(executablePath);
    try {
      const inspect = NodeChildProcess.spawnSync(
        "/usr/bin/codesign",
        ["-dv", executablePath],
        { encoding: "utf8" },
      );
      const output = \`\${inspect.stdout ?? ""}\\n\${inspect.stderr ?? ""}\`;
      if (/flags=[^\\n]*runtime/i.test(output)) {
        const parentDir = NodePath.dirname(executablePath);
        const recordPath = NodePath.join(parentDir, ".install-complete.json");
        const hadRecord = NodeFS.existsSync(recordPath);
        const dirMode = NodeFS.statSync(parentDir).mode & 0o777;
        const binMode = NodeFS.statSync(executablePath).mode & 0o777;
        try {
          NodeFS.chmodSync(parentDir, dirMode | 0o200);
          NodeFS.chmodSync(executablePath, binMode | 0o200);
          const resign = NodeChildProcess.spawnSync(
            "/usr/bin/codesign",
            ["--force", "--sign", "-", executablePath],
            { encoding: "utf8" },
          );
          if (resign.status === 0 && hadRecord) {
            const recMode = NodeFS.statSync(recordPath).mode & 0o777;
            try {
              NodeFS.chmodSync(recordPath, recMode | 0o200);
              const parsed = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
              if (parsed && parsed.executable && typeof parsed.executable.bytes === "number") {
                parsed.executable.bytes = NodeFS.statSync(executablePath).size;
                NodeFS.writeFileSync(recordPath, JSON.stringify(parsed));
              }
            } finally {
              try { NodeFS.chmodSync(recordPath, recMode); } catch {}
            }
          }
        } finally {
          try { NodeFS.chmodSync(executablePath, binMode); } catch {}
          try { NodeFS.chmodSync(parentDir, dirMode); } catch {}
        }
      }
    } catch {
      // Best-effort: non-writable external binaries are left untouched.
    }
  }

  const existingInsert = baseEnv.DYLD_INSERT_LIBRARIES?.trim();
  const dyldInsert = existingInsert
    ? existingInsert.split(":").includes(shimPath)
      ? existingInsert
      : \`\${shimPath}:\${existingInsert}\`
    : shimPath;
  return {
    DYLD_INSERT_LIBRARIES: dyldInsert,
    DYLD_FORCE_FLAT_NAMESPACE: "1",
  };
}
`;

  let out = content.replace(
    'import * as NodeFSP from "node:fs/promises";',
    `import * as NodeFSP from "node:fs/promises";\n${helperCode}`,
  );

  out = out.replace(
    /env: antigravityEnvironment\(\s*input\.profile,\s*input\.baseEnv \?\? process\.env,\s*input\.auth \?\? ANTIGRAVITY_PERSONAL_AUTH,\s*\),/,
    `env: {\n      ...antigravityEnvironment(\n        input.profile,\n        input.baseEnv ?? process.env,\n        input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,\n      ),\n      ...macos11AntigravityEnv(input.installation.executablePath, input.baseEnv ?? process.env),\n    },`,
  );

  return out;
});

patchFile("apps/server/src/provider/antigravityUsageLimits.ts", (content) => {
  if (content.includes("macos11AntigravityEnv")) {
    return content;
  }
  let out = content.replace(
    "  antigravityUsageEnvironment,",
    "  antigravityUsageEnvironment,\n  macos11AntigravityEnv,",
  );
  out = out.replace(
    /const env = antigravityUsageEnvironment\(\s*input\.environment,\s*hasToken \? usageHome : undefined,\s*caBundlePath,\s*\);/,
    `const env = {\n      ...antigravityUsageEnvironment(\n        input.environment,\n        hasToken ? usageHome : undefined,\n        caBundlePath,\n      ),\n      ...macos11AntigravityEnv(executable.executablePath, input.environment),\n    };`,
  );
  return out;
});

// 8. Patch apps/desktop/src/electron/ElectronUpdater.ts so ad-hoc signed macOS builds
//    can download & install updates in-app without Squirrel.Mac rejecting the signature.
patchFile("apps/desktop/src/electron/ElectronUpdater.ts", (content) => {
  if (content.includes("installAdHocMacUpdate")) {
    return content;
  }
  let out = content.replace(
    'import { AppImageUpdater, autoUpdater, DebUpdater } from "electron-updater";',
    'import * as NodeFS from "node:fs";\nimport * as NodeOS from "node:os";\nimport * as NodePath from "node:path";\nimport { app as electronApp } from "electron";\nimport { AppImageUpdater, autoUpdater, DebUpdater, MacUpdater } from "electron-updater";',
  );

  const macUpdaterHelper = `
interface AdHocMacUpdaterInternals {
  updateDownloaded: (zipFileInfo: unknown, event: { readonly downloadedFile?: string }) => Promise<Array<string>>;
  dispatchUpdateDownloaded: (event: unknown) => void;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
  _macos11AdHocPatched?: boolean;
  _macos11DownloadedZip?: string;
}

const resolveRunningMacAppBundlePath = (): string | undefined => {
  const execPath = process.execPath;
  const marker = ".app/Contents/MacOS/";
  const idx = execPath.indexOf(marker);
  if (idx === -1) return undefined;
  return execPath.slice(0, idx + 4);
};

const installAdHocMacUpdate = (zipPath: string, isForceRunAfter: boolean): void => {
  const appPath = resolveRunningMacAppBundlePath();
  if (!appPath) {
    throw new Error(\`Cannot determine .app bundle path from \${process.execPath}\`);
  }
  const scriptPath = NodePath.join(
    NodeOS.tmpdir(),
    \`t3code-macos-update-\${process.pid}-\${Date.now()}.sh\`,
  );
  const script = [
    "#!/bin/sh",
    "set -eu",
    'PID="$1"',
    'ZIP="$2"',
    'APP="$3"',
    'RELAUNCH="$4"',
    'SELF="$5"',
    'TMPDIR="$(mktemp -d "\${TMPDIR:-/tmp}/t3code-update.XXXXXXXX")"',
    'BACKUP="\${APP}.old.$$"',
    'cleanup() { rm -rf "$TMPDIR" "$SELF"; }',
    "trap cleanup EXIT",
    'i=0; while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.2; i=$((i+1)); done',
    '/usr/bin/ditto -x -k "$ZIP" "$TMPDIR"',
    'NEW_APP="$(find "$TMPDIR" -maxdepth 1 -name "*.app" -type d | head -n 1)"',
    'if [ -z "$NEW_APP" ]; then exit 1; fi',
    '/usr/bin/xattr -cr "$NEW_APP" 2>/dev/null || true',
    'mv "$APP" "$BACKUP"',
    'if mv "$NEW_APP" "$APP"; then',
    '  rm -rf "$BACKUP"',
    "else",
    '  mv "$BACKUP" "$APP" 2>/dev/null || true',
    "  exit 1",
    "fi",
    'if [ "$RELAUNCH" = "1" ]; then',
    '  /usr/bin/open "$APP"',
    "fi",
  ].join("\\n") + "\\n";

  NodeFS.writeFileSync(scriptPath, script, { mode: 0o700 });
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [scriptPath, String(process.pid), zipPath, appPath, isForceRunAfter ? "1" : "0", scriptPath],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  electronApp.quit();
};

const patchAdHocMacUpdater = (updater: unknown): void => {
  if (!(updater instanceof MacUpdater)) return;
  const mac = updater as unknown as AdHocMacUpdaterInternals;
  if (mac._macos11AdHocPatched) return;
  mac._macos11AdHocPatched = true;
  mac.updateDownloaded = async (_zipFileInfo, event) => {
    if (typeof event?.downloadedFile === "string" && event.downloadedFile.length > 0) {
      mac._macos11DownloadedZip = event.downloadedFile;
    }
    mac.dispatchUpdateDownloaded(event);
    return [];
  };
  mac.quitAndInstall = (_isSilent?: boolean, isForceRunAfter = true) => {
    const zipPath = mac._macos11DownloadedZip;
    if (!zipPath || !NodeFS.existsSync(zipPath)) {
      throw new Error("No downloaded macOS update archive found.");
    }
    installAdHocMacUpdate(zipPath, isForceRunAfter);
  };
};
`;

  out = out.replace(
    "export type ElectronUpdaterFeedUrl =",
    `${macUpdaterHelper}\nexport type ElectronUpdaterFeedUrl =`,
  );

  // Ensure MacUpdater is patched before checking, downloading, or installing updates
  out = out.replace(
    "try: () => autoUpdater.checkForUpdates(),",
    "try: () => { patchAdHocMacUpdater(autoUpdater); return autoUpdater.checkForUpdates(); },",
  );
  out = out.replace(
    "try: () => autoUpdater.downloadUpdate(),",
    "try: () => { patchAdHocMacUpdater(autoUpdater); return autoUpdater.downloadUpdate(); },",
  );
  out = out.replace(
    "if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);",
    "patchAdHocMacUpdater(autoUpdater);\n      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);",
  );

  return out;
});

console.log("[macos11-compat] All macOS 11 compatibility patches applied successfully.");
