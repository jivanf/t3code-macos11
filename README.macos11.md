# T3 Code — macOS 11 (Big Sur) Compatibility Fork

This fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) automatically builds and publishes **macOS 11 (Big Sur)** compatible desktop releases (`arm64` and `x64`) in sync with upstream stable releases.

## Why This Fork Exists

Upstream T3 Code ships with Electron 44+, which dropped support for macOS 11 (Big Sur) and macOS 12 (Monterey). The last major Electron release supporting macOS 11 is **Electron 37**.

## What Changes vs. Upstream

Applied automatically to each upstream release tag by [`scripts/apply-macos11-compat.mjs`](scripts/apply-macos11-compat.mjs):

1. **Electron `37.10.3`** (last Electron release with macOS 11 Big Sur support, bundling Chromium 138 and Node 22.x).
2. **T3 Connect enabled** using the official public relay & Clerk identifiers from `.env.example`. On Big Sur the managed `cloudflared` version check and tunnel use the bundled Security shim.
3. **Antigravity macOS 11 compatibility**: bundles [`libt3-macos11-shim.dylib`](scripts/macos11-security-shim.c) implementing macOS 12's `SecTrustCopyCertificateChain` via `SecTrustGetCertificateCount` + `SecTrustGetCertificateAtIndex`, and automatically ad-hoc re-signs and injects the shim into the Go 1.24+ `antigravity` binary on macOS 11 (Darwin < 21). The shim retires the launcher variables in place to preserve Go executable path discovery.
4. **`LSMinimumSystemVersion: "11.0"`** in `Info.plist` and **`MACOSX_DEPLOYMENT_TARGET=11.0`** when compiling native binaries (`t3-resource-monitor`, native Node addons).
5. **Skips the macOS 26-only Apple Speech helper** (`t3-apple-speech`), which requires Xcode 26 to compile and macOS 26 at runtime.
6. **Seamless in-app auto-updates**: `electron-updater` checks this fork's GitHub Releases (with versions aligned to upstream), verifies the downloaded ZIP's SHA-512 hash, and atomically replaces the `.app` bundle on restart without Squirrel.Mac rejecting ad-hoc signatures.

## Installation on macOS 11 (Big Sur)

1. Go to the [Releases](../../releases) page and download the DMG for your architecture:
   - **Intel Mac**: `T3-Code-<version>-x64.dmg`
   - **Apple Silicon (M1)**: `T3-Code-<version>-arm64.dmg`
2. Open the DMG and drag **T3 Code** to `/Applications`.
3. Since these builds are ad-hoc signed rather than Apple-notarized, clear Gatekeeper quarantine before first launch:
   ```bash
   xattr -cr /Applications/T3\ Code*.app
   ```

## Automatic Upstream Sync

The workflow [`.github/workflows/macos11-sync-release.yml`](.github/workflows/macos11-sync-release.yml) runs every 6 hours (and can be triggered manually via `workflow_dispatch`):
- Checks `pingdotgg/t3code` for the latest stable release tag.
- If this fork does not yet have a matching release, checks out the upstream tag, applies `scripts/apply-macos11-compat.mjs`, builds macOS `arm64` and `x64` DMGs/ZIPs, verifies the packaged app launches via `smoke-desktop-app.ts`, and publishes a matching GitHub Release.
