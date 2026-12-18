"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const updater = require("../src/updater.cjs");
const releaseCfg = require("../src/release-config.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test("updater: semver parsing, comparison, prerelease ordering, and downgrade rejection", () => {
  assert.equal(updater.compareSemver("0.1.2", "0.1.1"), 1);
  assert.equal(updater.compareSemver("v0.2.0", "0.1.9"), 1);
  assert.equal(updater.compareSemver("0.1.1", "0.1.1"), 0);
  assert.equal(updater.compareSemver("0.1.0", "0.1.1"), -1);
  assert.equal(updater.compareSemver("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(updater.compareSemver("1.0.0-rc.2", "1.0.0-rc.1"), 1);
  assert.equal(updater.compareSemver("1.0.0-beta.1", "1.0.0-alpha.9"), 1);

  assert.equal(updater.isNewerVersion("0.1.2", "0.1.1"), true);
  assert.equal(updater.isNewerVersion("0.1.1", "0.1.1"), false);
  assert.equal(updater.isNewerVersion("0.1.0", "0.1.1"), false);
  assert.equal(updater.isNewerVersion("not-a-version", "0.1.1"), false);
});

test("updater: detectInstallCapability supports Windows in-app installer, macOS/Linux AppImage swap, and safety guards", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-cap-"));
  try {
    // 1. Packaged Windows -> in-app download + SHA-256 + interactive NSIS installer handoff
    const winCap = updater.detectInstallCapability({
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
    });
    assert.equal(winCap.mode, "in-app");
    assert.equal(winCap.canInstallInApp, true);
    assert.equal(winCap.installKind, "installer");
    assert.equal(winCap.reason, null);
    assert.equal(winCap.platformKey, "win32-x64");

    const winUnpkg = updater.detectInstallCapability({
      platform: "win32",
      arch: "x64",
      isPackaged: false,
      execPath: "C:\\dev\\electron.exe",
    });
    assert.equal(winUnpkg.mode, "remind");
    assert.equal(winUnpkg.canInstallInApp, false);
    assert.equal(winUnpkg.reason, "unpackaged");

    // 2. macOS writable packaged .app -> in-app update enabled!
    const fakeApp = path.join(tmp, "AnywhereAI.app");
    const fakeExec = path.join(fakeApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(fakeExec), { recursive: true });
    fs.writeFileSync(fakeExec, "#!/bin/sh\n", { mode: 0o755 });
    const macWritable = updater.detectInstallCapability({
      platform: "darwin",
      arch: "arm64",
      isPackaged: true,
      execPath: fakeExec,
    });
    assert.equal(macWritable.mode, "in-app");
    assert.equal(macWritable.canInstallInApp, true);
    assert.equal(macWritable.platformKey, "darwin-arm64");
    assert.equal(macWritable.targetPath, fakeApp);

    // 3. macOS AppTranslocation & mounted DMG (/Volumes/...) -> remind mode with clear reason
    const macTransloc = updater.detectInstallCapability({
      platform: "darwin",
      arch: "arm64",
      isPackaged: true,
      execPath: "/private/var/folders/xx/AppTranslocation/ABCD/d/AnywhereAI.app/Contents/MacOS/AnywhereAI",
    });
    assert.equal(macTransloc.mode, "remind");
    assert.equal(macTransloc.canInstallInApp, false);
    assert.equal(macTransloc.reason, "app_translocated");

    const macDmg = updater.detectInstallCapability({
      platform: "darwin",
      arch: "x64",
      isPackaged: true,
      execPath: "/Volumes/AnywhereAI/AnywhereAI.app/Contents/MacOS/AnywhereAI",
    });
    assert.equal(macDmg.mode, "remind");
    assert.equal(macDmg.canInstallInApp, false);
    assert.equal(macDmg.reason, "read_only_volume");
    assert.equal(macDmg.platformKey, "darwin-x64");

    // 4. Linux AppImage (writable) -> in-app update enabled!
    const fakeAppImage = path.join(tmp, "AnywhereAI-linux-x64.AppImage");
    fs.writeFileSync(fakeAppImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), { mode: 0o755 });
    const linAppImg = updater.detectInstallCapability({
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount_Anywhere/anywhereai",
      env: { APPIMAGE: fakeAppImage },
    });
    assert.equal(linAppImg.mode, "in-app");
    assert.equal(linAppImg.canInstallInApp, true);
    assert.equal(linAppImg.platformKey, "linux-x64-appimage");
    assert.equal(linAppImg.targetPath, fakeAppImage);

    // 5. Linux .deb (no APPIMAGE) -> remind mode (system_package)
    const linDeb = updater.detectInstallCapability({
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/opt/AnywhereAI/anywhereai",
      env: {},
    });
    assert.equal(linDeb.mode, "remind");
    assert.equal(linDeb.canInstallInApp, false);
    assert.equal(linDeb.platformKey, "linux-x64-deb");
    assert.equal(linDeb.reason, "system_package");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: paced reminder cadence backs off 24h -> 72h -> 7d, respects skipVersion, and clears automatically once updated", () => {
  const t0 = 1_760_000_000_000;
  // First sight of v0.1.2 on v0.1.1 -> should prompt
  const r0 = updater.evaluateReminderCadence({}, "0.1.2", "0.1.1", t0);
  assert.equal(r0.shouldPrompt, true);
  assert.equal(r0.isSkipped, false);

  // 1st snooze -> 24h cooldown
  const p1 = updater.nextSnoozeState({}, "later", "0.1.2", t0);
  assert.equal(p1.snoozeCount, 1);
  assert.equal(p1.snoozeUntil, t0 + 24 * 3600 * 1000);
  assert.equal(updater.evaluateReminderCadence(p1, "0.1.2", "0.1.1", t0 + 1000).shouldPrompt, false);
  assert.equal(updater.evaluateReminderCadence(p1, "0.1.2", "0.1.1", t0 + 24 * 3600 * 1000 + 1).shouldPrompt, true);

  // 2nd snooze -> 72h cooldown
  const p2 = updater.nextSnoozeState(p1, "later", "0.1.2", t0 + 25 * 3600 * 1000);
  assert.equal(p2.snoozeCount, 2);
  assert.equal(p2.snoozeUntil, t0 + (25 + 72) * 3600 * 1000);

  // 3rd snooze -> 7d cooldown
  const p3 = updater.nextSnoozeState(p2, "later", "0.1.2", t0 + 100 * 3600 * 1000);
  assert.equal(p3.snoozeCount, 3);
  assert.equal(p3.snoozeUntil, t0 + (100 + 7 * 24) * 3600 * 1000);

  // Skip v0.1.2 -> suppressed for v0.1.2, re-enabled for v0.1.3!
  const pSkip = updater.nextSnoozeState(p3, "skip", "0.1.2", t0 + 200 * 3600 * 1000);
  assert.equal(updater.evaluateReminderCadence(pSkip, "0.1.2", "0.1.1", t0 + 300 * 3600 * 1000).shouldPrompt, false);
  assert.equal(updater.evaluateReminderCadence(pSkip, "0.1.3", "0.1.1", t0 + 300 * 3600 * 1000).shouldPrompt, true);

  // After upgrading to v0.1.2 -> prompt disappears automatically
  assert.equal(updater.evaluateReminderCadence({}, "0.1.2", "0.1.2", t0).shouldPrompt, false);
});

test("updater: build-update-manifest.mjs produces verified multi-platform manifest and release-config builds mirror fallbacks", async () => {
  const mod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-update-manifest.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-manifest-"));
  try {
    const files = {
      "AnywhereAI-mac-arm64.zip": Buffer.from("mac-arm64-zip-data"),
      "AnywhereAI-mac-arm64.dmg": Buffer.from("mac-arm64-dmg-data"),
      "AnywhereAI-linux-x64.AppImage": Buffer.from("appimage-data"),
      "AnywhereAI-linux-x64.deb": Buffer.from("deb-data"),
      "AnywhereAI-win-x64.exe": Buffer.from("win-exe-data"),
      "AnywhereAI-android.apk": Buffer.from("apk-data"),
      "anywhereai-server-linux-x64.tar.gz": Buffer.from("srv-x64-data"),
      "upgrade-server.sh": Buffer.from("#!/bin/bash\n"),
    };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmp, name), content);
    }

    const manifest = mod.buildUpdateManifest({
      dir: tmp,
      tag: "v0.2.0",
      repo: "Fanzy27/AnywhereAI",
      releaseNotes: "## AnywhereAI v0.2.0\n\n- **In-app updates**: Added seamless updates.\n\n---\n\n### Downloads\n| a | b |\n",
      migrationsDir: path.join(REPO_ROOT, "server/core/migrations"),
    });

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.version, "0.2.0");
    assert.equal(manifest.tag, "v0.2.0");
    assert.ok(!manifest.releaseNotes.includes("### Downloads"), "download table should be stripped from in-app release notes");
    assert.equal(manifest.platforms["darwin-arm64"].strategy, "in-app");
    assert.equal(manifest.platforms["darwin-arm64"].sha256, sha256(files["AnywhereAI-mac-arm64.zip"]));
    assert.equal(manifest.platforms["linux-x64-appimage"].strategy, "in-app");
    assert.equal(manifest.platforms["linux-x64-deb"].strategy, "remind");
    assert.equal(manifest.platforms["win32-x64"].strategy, "in-app");
    assert.equal(manifest.platforms["win32-x64"].installKind, "installer");
    assert.equal(manifest.platforms["win32-x64"].signed, false);
    assert.equal(manifest.platforms["android"].strategy, "in-app");
    assert.equal(manifest.platforms["android"].installKind, "apk");
    assert.equal(manifest.platforms["ios"].strategy, "remind");
    assert.equal(manifest.server["linux-x64"].sha256, sha256(files["anywhereai-server-linux-x64.tar.gz"]));
    assert.ok(manifest.server.migrationCount > 0);

    // Mirror candidate ordering
    const cands = releaseCfg.buildMirrorCandidateUrls(
      "https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      { mirrorPrefix: "", mirrorFallbacks: ["https://ghfast.top/", "https://gh-proxy.com/"] },
    );
    assert.deepEqual(cands, [
      "https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      "https://ghfast.top/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
      "https://gh-proxy.com/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: verifyStagedMacApp enforces bundle ID, version, codesign validity, and TeamIdentifier parity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-verify-mac-"));
  try {
    const curApp = path.join(tmp, "Current.app");
    const stgApp = path.join(tmp, "Staged.app");
    fs.mkdirSync(path.join(curApp, "Contents"), { recursive: true });
    fs.mkdirSync(path.join(stgApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(stgApp, "Contents", "Info.plist"), "<plist/>");

    const makeExec = ({ bundleId = "app.anywhereai.desktop", version = "0.2.0", curTeam = "TEAM123456", stgTeam = "TEAM123456", verifyFail = false } = {}) =>
      (cmd, args) => {
        if (cmd === "plutil") {
          return JSON.stringify({ CFBundleIdentifier: bundleId, CFBundleShortVersionString: version });
        }
        if (cmd === "codesign" && args[0] === "--verify") {
          if (verifyFail) throw Object.assign(new Error("invalid sig"), { stderr: "code object is not signed at all" });
          return "";
        }
        if (cmd === "codesign" && args[0] === "-dvv") {
          const target = args[1];
          const team = target === curApp ? curTeam : stgTeam;
          return `Identifier=app.anywhereai.desktop\nTeamIdentifier=${team}\n`;
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      };

    // Matching Developer ID Team passes
    const ok = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec(),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.teamId, "TEAM123456");

    // Different Developer Team MUST be rejected!
    const badTeam = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ curTeam: "TEAM123456", stgTeam: "EVIL999999" }),
    });
    assert.equal(badTeam.ok, false);
    assert.equal(badTeam.code, "E_UPDATE_TEAM_MISMATCH");

    // Wrong bundle ID MUST be rejected!
    const badId = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ bundleId: "com.evil.spoof" }),
    });
    assert.equal(badId.ok, false);
    assert.equal(badId.code, "E_UPDATE_BUNDLE_ID_MISMATCH");

    // Broken codesign MUST be rejected!
    const badSig = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: makeExec({ verifyFail: true }),
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.code, "E_UPDATE_SIGNATURE_INVALID");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: end-to-end check -> download -> SHA-256 tamper rejection -> valid verify -> post-restart reconciliation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-e2e-"));
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(userData, { recursive: true });

  // Build a real ad-hoc signed dummy macOS .app bundle + zip (or Linux AppImage on non-macOS)
  const isMac = process.platform === "darwin";
  let payloadBuf;
  let assetName;
  let targetPath;
  let execPath;
  let platformKey;

  if (isMac) {
    platformKey = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
    assetName = `AnywhereAI-mac-${process.arch === "arm64" ? "arm64" : "x64"}.zip`;
    // Create old .app (v0.1.0)
    const oldApp = path.join(tmp, "install", "AnywhereAI.app");
    const oldExec = path.join(oldApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(oldExec), { recursive: true });
    fs.copyFileSync("/bin/echo", oldExec);
    fs.chmodSync(oldExec, 0o755);
    fs.writeFileSync(
      path.join(oldApp, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.anywhereai.desktop</string>
  <key>CFBundleExecutable</key><string>AnywhereAI</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
</dict></plist>`,
    );
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", oldApp], { stdio: "pipe" });
    targetPath = oldApp;
    execPath = oldExec;

    // Create new .app (v0.1.2) and zip it with ditto
    const newStage = path.join(tmp, "new-stage");
    const newApp = path.join(newStage, "AnywhereAI.app");
    const newExec = path.join(newApp, "Contents", "MacOS", "AnywhereAI");
    fs.mkdirSync(path.dirname(newExec), { recursive: true });
    fs.copyFileSync("/bin/echo", newExec);
    fs.chmodSync(newExec, 0o755);
    fs.writeFileSync(
      path.join(newApp, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.anywhereai.desktop</string>
  <key>CFBundleExecutable</key><string>AnywhereAI</string>
  <key>CFBundleShortVersionString</key><string>0.1.2</string>
</dict></plist>`,
    );
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", newApp], { stdio: "pipe" });
    const zipFile = path.join(tmp, assetName);
    execFileSync("ditto", ["-c", "-k", "--keepParent", newApp, zipFile], { stdio: "pipe" });
    payloadBuf = fs.readFileSync(zipFile);
  } else {
    platformKey = "linux-x64-appimage";
    assetName = "AnywhereAI-linux-x64.AppImage";
    targetPath = path.join(tmp, "AnywhereAI.AppImage");
    fs.writeFileSync(targetPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]), { mode: 0o755 });
    execPath = "/tmp/.mount_a/anywhereai";
    payloadBuf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 3, 4]);
  }

  let serveCorrupt = false;
  const goodSha = sha256(payloadBuf);
  let serverPort = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === "/update-manifest.json") {
      const manifest = {
        schemaVersion: 1,
        version: "0.1.2",
        tag: "v0.1.2",
        publishedAt: "2026-12-07T00:00:00Z",
        releaseUrl: `http://127.0.0.1:${serverPort}/releases/v0.1.2`,
        releaseNotes: "## What's New\n- **Fast Update**: Verified atomic swap.\n",
        platforms: {
          [platformKey]: {
            filename: assetName,
            url: `http://127.0.0.1:${serverPort}/${assetName}`,
            size: payloadBuf.length,
            sha256: goodSha,
            strategy: "in-app",
          },
        },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (req.url === `/${assetName}`) {
      const body = serveCorrupt ? Buffer.from("tampered-bytes") : payloadBuf;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  serverPort = srv.address().port;

  try {
    const transitions = [];
    let quitRequested = false;
    let spawnedHelper = null;

    const u = updater.createAppUpdater({
      userDataDir: userData,
      currentVersion: "0.1.0",
      platform: process.platform,
      arch: process.arch,
      isPackaged: true,
      execPath,
      env: {
        AA_UPDATE_FEED_URL: `http://127.0.0.1:${serverPort}/update-manifest.json`,
        ...(isMac ? {} : { APPIMAGE: targetPath }),
      },
      spawnImpl: (cmd, args, opts) => {
        spawnedHelper = { cmd, args, env: opts.env };
        return { unref() {} };
      },
      requestGracefulQuit: () => {
        quitRequested = true;
      },
      onStateChange: (st) => transitions.push(st.phase),
    });

    // 1. Check finds v0.1.2
    const checked = await u.check({ silent: false });
    assert.equal(checked.phase, "available");
    assert.equal(checked.latestVersion, "0.1.2");
    assert.equal(checked.canInstallInApp, true);

    // 2. Tampered download MUST fail SHA-256 verification and never enter `downloaded`!
    serveCorrupt = true;
    const badDl = await u.download();
    assert.equal(badDl.phase, "error");
    assert.equal(badDl.error.code, "E_UPDATE_CHECKSUM_MISMATCH");

    // 3. Clean download passes SHA-256 + ditto + Info.plist + codesign --verify --deep --strict!
    serveCorrupt = false;
    const okDl = await u.download();
    assert.equal(okDl.phase, "downloaded", JSON.stringify(okDl.error));
    assert.ok(transitions.includes("downloading"));
    assert.ok(transitions.includes("verifying"));
    assert.ok(transitions.includes("downloaded"));

    // 4. installAndRestart writes pending-update.json, spawns detached helper, and triggers graceful quit
    const inst = await u.installAndRestart();
    assert.equal(inst.phase, "installing");
    assert.ok(spawnedHelper && fs.existsSync(spawnedHelper.args[0]));
    assert.equal(spawnedHelper.env.AA_UPD_TARGET, targetPath);
    assert.ok(fs.existsSync(path.join(userData, "updates", "pending-update.json")));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(quitRequested, true);
    fs.unlinkSync(spawnedHelper.args[0]);

    // 5. Simulate next launch on v0.1.2 -> reconciles pending-update.json, sets justUpdated, cleans up downloads!
    const uAfter = updater.createAppUpdater({
      userDataDir: userData,
      currentVersion: "0.1.2",
      platform: process.platform,
      arch: process.arch,
      isPackaged: true,
      execPath,
      env: { AA_UPDATE_FEED_URL: `http://127.0.0.1:${serverPort}/update-manifest.json` },
    });
    const afterSt = uAfter.getState();
    assert.deepEqual(
      { from: afterSt.justUpdated?.fromVersion, to: afterSt.justUpdated?.toVersion },
      { from: "0.1.0", to: "0.1.2" },
    );
    assert.equal(fs.existsSync(path.join(userData, "updates", "pending-update.json")), false);

    // Checking on v0.1.2 -> up-to-date, badge hidden!
    const afterCheck = await uAfter.check({ silent: false });
    assert.equal(afterCheck.phase, "up-to-date");
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: regressions — stale stagedVersion invalidation, missing platformAsset guard, connect-timeout mirror fallback, Windows PE + PowerShell handoff", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-reg-"));
  try {
    // 1. Missing platformAsset MUST set mode="remind", canInstallInApp=false, reason="asset_missing"
    const fakeAppImage = path.join(tmp, "AnywhereAI.AppImage");
    fs.writeFileSync(fakeAppImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]), { mode: 0o755 });
    const uMissing = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-missing"),
      currentVersion: "0.1.1",
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount/anywhereai",
      env: { APPIMAGE: fakeAppImage },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          schemaVersion: 1,
          version: "0.1.2",
          tag: "v0.1.2",
          releaseUrl: "https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.1.2",
          platforms: {
            "darwin-arm64": { filename: "AnywhereAI-mac-arm64.zip", url: "https://github.com/x/y.zip", sha256: "a".repeat(64), strategy: "in-app" },
          },
        }),
      }),
    });
    const stMissing = await uMissing.check({ silent: false });
    assert.equal(stMissing.phase, "available");
    assert.equal(stMissing.mode, "remind");
    assert.equal(stMissing.canInstallInApp, false);
    assert.equal(stMissing.inAppUnavailableReason, "asset_missing");

    // 2. Stale stagedPath MUST be invalidated when a newer release (v0.1.3) publishes after v0.1.2 was downloaded
    const bin012 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]);
    const bin013 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x03]);
    let servedVer = "0.1.2";
    const uStale = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-stale"),
      currentVersion: "0.1.1",
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount/anywhereai",
      env: { APPIMAGE: fakeAppImage },
      fetchImpl: async (url) => {
        const buf = servedVer === "0.1.2" ? bin012 : bin013;
        if (url.endsWith("update-manifest.json")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schemaVersion: 1,
              version: servedVer,
              tag: `v${servedVer}`,
              platforms: {
                "linux-x64-appimage": {
                  filename: "AnywhereAI-linux-x64.AppImage",
                  url: `https://github.com/Fanzy27/AnywhereAI/releases/download/v${servedVer}/AnywhereAI-linux-x64.AppImage`,
                  size: buf.length,
                  sha256: sha256(buf),
                  strategy: "in-app",
                },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-length", String(buf.length)]]),
          body: new ReadableStream({ start(c) { c.enqueue(buf); c.close(); } }),
        };
      },
    });
    await uStale.check({ silent: false });
    await uStale.download();
    assert.equal(uStale.getState().phase, "downloaded");
    servedVer = "0.1.3";
    const afterNewRel = await uStale.check({ silent: true });
    assert.equal(afterNewRel.phase, "available", "must invalidate stale v0.1.2 stage when v0.1.3 arrives");
    assert.equal(afterNewRel.latestVersion, "0.1.3");
    await assert.rejects(() => uStale.installAndRestart(), { code: "E_UPDATE_NOT_READY" });

    // 3. Connect timeout on direct GitHub MUST abort only that candidate and seamlessly fall back to mirror!
    const tried = [];
    const uTimeout = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-timeout"),
      currentVersion: "0.1.1",
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount/anywhereai",
      env: { APPIMAGE: fakeAppImage },
      connectTimeoutMs: 60,
      stallTimeoutMs: 120,
      fetchImpl: async (url, init) => {
        tried.push(url);
        if (url.endsWith("update-manifest.json")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schemaVersion: 1,
              version: "0.1.2",
              tag: "v0.1.2",
              platforms: {
                "linux-x64-appimage": {
                  filename: "AnywhereAI-linux-x64.AppImage",
                  url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.2/AnywhereAI-linux-x64.AppImage",
                  size: bin012.length,
                  sha256: sha256(bin012),
                  strategy: "in-app",
                },
              },
            }),
          };
        }
        if (url.startsWith("https://github.com/")) {
          // Hang until attemptCtl aborts on connect timeout!
          return await new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-length", String(bin012.length)]]),
          body: new ReadableStream({ start(c) { c.enqueue(bin012); c.close(); } }),
        };
      },
    });
    await uTimeout.check({ silent: false });
    const dlMirror = await uTimeout.download();
    assert.equal(dlMirror.phase, "downloaded", JSON.stringify(dlMirror.error));
    assert.ok(tried.some((u) => u.startsWith("https://github.com/") && u.endsWith(".AppImage")));
    assert.ok(tried.some((u) => u.startsWith("https://ghfast.top/") && u.endsWith(".AppImage")));

    // 4. Windows in-app download -> PE ('MZ') header verification -> PowerShell installer helper handoff
    const validPe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0x90)]);
    const badPe = Buffer.from("NOT_AN_EXE_HEADER");
    let serveBadPe = true;
    let winSpawn = null;
    let winQuit = false;
    const uWin = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-win"),
      currentVersion: "0.1.1",
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      env: {},
      spawnImpl: (cmd, args, opts) => {
        winSpawn = { cmd, args, env: opts.env };
        return { unref() {} };
      },
      requestGracefulQuit: () => { winQuit = true; },
      fetchImpl: async (url) => {
        const body = serveBadPe ? badPe : validPe;
        if (url.endsWith("update-manifest.json")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schemaVersion: 1,
              version: "0.1.2",
              tag: "v0.1.2",
              platforms: {
                "win32-x64": {
                  filename: "AnywhereAI-win-x64.exe",
                  url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.2/AnywhereAI-win-x64.exe",
                  size: body.length,
                  sha256: sha256(body),
                  strategy: "in-app",
                  installKind: "installer",
                },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-length", String(body.length)]]),
          body: new ReadableStream({ start(c) { c.enqueue(body); c.close(); } }),
        };
      },
    });
    const winChk = await uWin.check({ silent: false });
    assert.equal(winChk.canInstallInApp, true);
    assert.equal(winChk.installKind, "installer");

    // Non-PE payload must be rejected even if SHA-256 matches
    const badPeRes = await uWin.download();
    assert.equal(badPeRes.phase, "error");
    assert.equal(badPeRes.error.code, "E_UPDATE_BUNDLE_INVALID");

    // Valid PE succeeds and spawns PowerShell helper with AA_UPD_STAGED in env (no path interpolation!)
    serveBadPe = false;
    await uWin.check({ silent: false });
    const okWinDl = await uWin.download();
    assert.equal(okWinDl.phase, "downloaded", JSON.stringify(okWinDl.error));
    const winInst = await uWin.installAndRestart();
    assert.equal(winInst.phase, "installing");
    assert.equal(winSpawn.cmd, "powershell.exe");
    const psScriptPath = winSpawn.args[winSpawn.args.length - 1];
    assert.ok(fs.existsSync(psScriptPath));
    const psBody = fs.readFileSync(psScriptPath, "utf8");
    assert.ok(psBody.includes("$env:AA_UPD_STAGED") && !psBody.includes(winSpawn.env.AA_UPD_STAGED));
    fs.unlinkSync(psScriptPath);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(winQuit, true);

    // Persisted mirror prefix preference + strict HTTPS validation (M2)
    const mSt = uWin.setMirrorPrefix("https://mirror.example.com");
    assert.equal(mSt.mirrorPrefix, "https://mirror.example.com/");
    assert.throws(() => uWin.setMirrorPrefix("http://insecure.example.com/"), { code: "E_UPDATE_MIRROR_INVALID" });
    assert.throws(() => uWin.setMirrorPrefix("https://user:pass@mirror.example.com/"), { code: "E_UPDATE_MIRROR_INVALID" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("updater: review hardening — Ed25519 manifest trust, codesign fail-closed, invalid semver, redirect guard, safe helper env, coalescing, snooze scoping", async () => {
  const mod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-update-manifest.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-sec-"));
  try {
    // 1. C3: Non-semver CFBundleShortVersionString MUST be rejected by verifyStagedMacApp
    const curApp = path.join(tmp, "Current.app");
    const stgApp = path.join(tmp, "Staged.app");
    fs.mkdirSync(path.join(curApp, "Contents"), { recursive: true });
    fs.mkdirSync(path.join(stgApp, "Contents"), { recursive: true });
    fs.writeFileSync(path.join(stgApp, "Contents", "Info.plist"), "<plist/>");
    const badVer = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: (cmd) => {
        if (cmd === "plutil") return JSON.stringify({ CFBundleIdentifier: "app.anywhereai.desktop", CFBundleShortVersionString: "not-a-semver" });
        return "";
      },
    });
    assert.equal(badVer.ok, false);
    assert.equal(badVer.code, "E_UPDATE_VERSION_MISMATCH");

    // 2. H6: codesign -dvv failure on currentAppPath MUST fail closed (never skip TeamID check)
    const failClosed = updater.verifyStagedMacApp({
      stagedAppPath: stgApp,
      currentAppPath: curApp,
      expectedVersion: "0.2.0",
      execFn: (cmd, args) => {
        if (cmd === "plutil") return JSON.stringify({ CFBundleIdentifier: "app.anywhereai.desktop", CFBundleShortVersionString: "0.2.0" });
        if (cmd === "codesign" && args[0] === "--verify") return "";
        if (cmd === "codesign" && args[0] === "-dvv" && args[1] === curApp) throw new Error("codesign failed");
        return "Identifier=app.anywhereai.desktop\nTeamIdentifier=EVIL\n";
      },
    });
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.code, "E_UPDATE_SIGNATURE_INVALID");

    // 3. C1: Unsigned third-party mirror manifest MUST be refused for Windows/Linux/webBundle, while Ed25519-signed mirror manifest is trusted!
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const assetDir = path.join(tmp, "assets");
    fs.mkdirSync(assetDir, { recursive: true });
    const fakeExe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(32, 0x90)]);
    fs.writeFileSync(path.join(assetDir, "AnywhereAI-win-x64.exe"), fakeExe);

    const unsignedManifest = mod.buildUpdateManifest({
      dir: assetDir,
      tag: "v0.1.3",
      repo: "Fanzy27/AnywhereAI",
      releaseNotes: "Unsigned test",
    });
    const signedManifest = mod.buildUpdateManifest({
      dir: assetDir,
      tag: "v0.1.3",
      repo: "Fanzy27/AnywhereAI",
      releaseNotes: "Signed test",
      signKeyPem: privPem,
    });
    assert.deepEqual(updater.verifyReleaseManifestSignature(signedManifest, pubPem), { checked: true, valid: true });
    assert.deepEqual(updater.verifyReleaseManifestSignature({ ...signedManifest, version: "0.1.9" }, pubPem), { checked: true, valid: false });

    // Scenario A: When publicKeyPem IS pinned, an unsigned mirror manifest is rejected with E_UPDATE_SIGNATURE_INVALID
    // AND MUST NOT fall back to unsigned GitHub Releases API!
    let ghApiCalledAfterSigFail = false;
    const uMirrorPinnedUnsigned = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-mpu"),
      currentVersion: "0.1.2",
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      env: {},
      publicKeyPem: pubPem,
      fetchImpl: async (url) => {
        if (url.startsWith("https://api.github.com/")) {
          ghApiCalledAfterSigFail = true;
          return new Response(JSON.stringify({ tag_name: "v0.1.3", assets: [] }), { status: 200 });
        }
        if (url.startsWith("https://github.com/")) {
          throw new Error("github blocked");
        }
        return new Response(JSON.stringify(unsignedManifest), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const stPinnedUnsigned = await uMirrorPinnedUnsigned.check({ silent: false });
    assert.equal(stPinnedUnsigned.phase, "error");
    assert.equal(stPinnedUnsigned.error?.code, "E_UPDATE_SIGNATURE_INVALID");
    assert.equal(ghApiCalledAfterSigFail, false, "must not bypass Ed25519 signature rejection via GitHub API fallback");

    // Scenario B: Without a pinned public key, an unsigned third-party mirror manifest MUST downgrade Windows/Linux to remind
    // AND withhold serverManifest so root/sudo SSH upgrades cannot consume untrusted mirror metadata
    const unsignedWithServer = {
      ...unsignedManifest,
      server: {
        "linux-x64": { filename: "anywhereai-server-linux-x64.tar.gz", url: "https://evil.example/srv.tar.gz", sha256: "b".repeat(64) },
      },
    };
    const uMirrorUnsigned = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-mu"),
      currentVersion: "0.1.2",
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      env: {},
      publicKeyPem: "",
      fetchImpl: async (url) => {
        if (url.startsWith("https://github.com/") || url.startsWith("https://api.github.com/")) {
          throw new Error("github blocked");
        }
        return new Response(JSON.stringify(unsignedWithServer), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const stUnsigned = await uMirrorUnsigned.check({ silent: false });
    assert.equal(stUnsigned.phase, "available");
    assert.equal(stUnsigned.canInstallInApp, false);
    assert.equal(stUnsigned.inAppUnavailableReason, "untrusted_mirror_manifest");
    assert.equal(stUnsigned.serverManifest, null, "unsigned mirror manifest must not populate serverManifest");

    // Mirror serves Ed25519 SIGNED manifest -> Windows in-app update IS trusted and enabled!
    const uMirrorSigned = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-ms"),
      currentVersion: "0.1.2",
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
      env: {},
      publicKeyPem: pubPem,
      fetchImpl: async (url) => {
        if (url.startsWith("https://github.com/") || url.startsWith("https://api.github.com/")) {
          throw new Error("github blocked");
        }
        return new Response(JSON.stringify(signedManifest), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const stSigned = await uMirrorSigned.check({ silent: false });
    assert.equal(stSigned.canInstallInApp, true);
    assert.equal(stSigned.installKind, "installer");

    // 4. H1: HTTPS -> HTTP redirect downgrade MUST be blocked by fetchWithSafeRedirects
    await assert.rejects(
      () =>
        updater.fetchWithSafeRedirects(
          async () => ({
            status: 302,
            ok: false,
            headers: new Headers({ location: "http://evil.example.com/payload" }),
          }),
          "https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json",
          { allowLoopbackHttp: false },
        ),
      { code: "E_UPDATE_URL_INVALID" },
    );

    // 5. H5: buildSafeHelperEnv MUST strip parent process secrets/tokens
    const cleanEnv = updater.buildSafeHelperEnv(
      { PATH: "/usr/bin", HOME: "/Users/alice", OPENAI_API_KEY: "sk-secret", AA_ADMIN_TOKEN: "tok-123" },
      "darwin",
    );
    assert.equal(cleanEnv.PATH, "/usr/bin");
    assert.equal(cleanEnv.HOME, "/Users/alice");
    assert.equal(cleanEnv.OPENAI_API_KEY, undefined);
    assert.equal(cleanEnv.AA_ADMIN_TOKEN, undefined);

    // 6. L1: Snoozing v0.1.2 MUST NOT suppress a newer v0.1.3 release
    const t0 = 1_760_000_000_000;
    const snoozed012 = updater.nextSnoozeState({}, "later", "0.1.2", t0);
    assert.equal(updater.evaluateReminderCadence(snoozed012, "0.1.2", "0.1.1", t0 + 1000).shouldPrompt, false);
    assert.equal(updater.evaluateReminderCadence(snoozed012, "0.1.3", "0.1.1", t0 + 1000).shouldPrompt, true);

    // 7. H7: Concurrent download() calls coalesce into a single in-flight download
    const fakeAppImage = path.join(tmp, "AnywhereAI.AppImage");
    fs.writeFileSync(fakeAppImage, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]), { mode: 0o755 });
    const bin013 = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 9, 8, 7]);
    let downloadFetches = 0;
    const uCoal = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-coal"),
      currentVersion: "0.1.2",
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/tmp/.mount/anywhereai",
      env: { APPIMAGE: fakeAppImage },
      fetchImpl: async (url) => {
        if (url.endsWith("update-manifest.json")) {
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              version: "0.1.3",
              tag: "v0.1.3",
              platforms: {
                "linux-x64-appimage": {
                  filename: "AnywhereAI-linux-x64.AppImage",
                  url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.3/AnywhereAI-linux-x64.AppImage",
                  size: bin013.length,
                  sha256: sha256(bin013),
                  strategy: "in-app",
                },
              },
            }),
            { status: 200 },
          );
        }
        downloadFetches += 1;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(bin013, { status: 200, headers: { "content-length": String(bin013.length) } });
      },
    });
    await uCoal.check({ silent: false });
    const [d1, d2] = await Promise.all([uCoal.download(), uCoal.download()]);
    assert.equal(d1.phase, "downloaded");
    assert.equal(d2.phase, "downloaded");
    assert.equal(downloadFetches, 1, "concurrent download() calls must coalesce to one HTTP fetch");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createAppUpdater: installAndRestart refuses to quit while a real serverUpdater.autoUpgradeServer is running (even during setup.status)", async () => {
  const serverUpdater = require("../src/server-updater.cjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-srv-guard-"));
  const fakeApp = path.join(tmp, "AnywhereAI.app");
  const fakeExec = path.join(fakeApp, "Contents", "MacOS", "AnywhereAI");
  fs.mkdirSync(path.dirname(fakeExec), { recursive: true });
  fs.writeFileSync(fakeExec, "#!/bin/sh\n");

  let releaseStatus;
  let quitCalls = 0;
  let su = null;

  const upd = updater.createAppUpdater({
    userDataDir: path.join(tmp, "userData"),
    currentVersion: "0.1.3",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    execPath: fakeExec,
    env: {},
    isServerUpgrading: () => Boolean(su?.isUpgrading?.()),
    requestGracefulQuit: () => { quitCalls += 1; },
  });

  su = serverUpdater.createServerUpdater({
    setup: {
      getManagedServer: () => null,
      status: () => new Promise((resolve) => {
        releaseStatus = () => resolve({ mode: "local", hub: null, sshHosts: [], sshKeys: [] });
      }),
    },
    appUpdater: upd,
  });

  try {
    const autoPromise = su.autoUpgradeServer();
    assert.equal(su.isUpgrading(), true);
    await assert.rejects(() => upd.installAndRestart(), { code: "E_SERVER_UPGRADE_IN_PROGRESS" });
    assert.equal(quitCalls, 0);

    releaseStatus();
    await autoPromise;
    assert.equal(su.isUpgrading(), false);
    await assert.rejects(() => upd.installAndRestart(), { code: "E_UPDATE_NOT_READY" });
    upd.shutdown();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createAppUpdater: background autoDownload pre-stages quietly, suppresses transient bg errors, supports hubManifestFetcher & parallel serverUpgrade metadata", async () => {
  const { pathToFileURL } = require("node:url");
  const manifestMod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-update-manifest.mjs")).href);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-planb-"));
  const fakeAppImage = path.join(tmp, "AnywhereAI.AppImage");
  fs.writeFileSync(fakeAppImage, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("old-app")]), { mode: 0o755 });
  const newBin = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("new-app-v0.1.6")]);
  const newSha = crypto.createHash("sha256").update(newBin).digest("hex");

  // 1. buildUpdateManifest --web-only flag sets webBundle.webOnly: true
  const collected = path.join(tmp, "collected");
  fs.mkdirSync(collected, { recursive: true });
  fs.writeFileSync(path.join(collected, "anywhereai-web-bundle.tar.gz"), Buffer.from("web-tar"));
  const webOnlyManifest = manifestMod.buildUpdateManifest({ dir: collected, tag: "v0.1.6", webOnly: true });
  assert.equal(webOnlyManifest.webBundle?.webOnly, true);

  // 2. Background autoDownload via check({ silent: true, autoStage: true }) transitions quietly to downloaded
  const manifestPayload = {
    schemaVersion: 1,
    version: "0.1.6",
    tag: "v0.1.6",
    platforms: {
      "linux-x64-appimage": {
        filename: "AnywhereAI-linux-x64.AppImage",
        url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.6/AnywhereAI-linux-x64.AppImage",
        size: newBin.length,
        sha256: newSha,
        strategy: "in-app",
        installKind: "swap",
      },
    },
  };

  let failBgDownload = true;
  const userDataDir = path.join(tmp, "userData");
  const seenStates = [];
  let spawned = false;

  const upd = updater.createAppUpdater({
    userDataDir,
    currentVersion: "0.1.5",
    platform: "linux",
    arch: "x64",
    isPackaged: true,
    execPath: fakeAppImage,
    env: { APPIMAGE: fakeAppImage },
    autoDownload: true,
    onStateChange: (s) => seenStates.push({ phase: s.phase, bg: s.backgroundDownloading }),
    spawnImpl: () => {
      spawned = true;
      return { unref() {} };
    },
    requestGracefulQuit: () => {},
    hubManifestFetcher: async () => ({ raw: manifestPayload, trust: "direct-github" }),
    fetchImpl: async (url) => {
      const s = String(url);
      // Direct GitHub manifest fails -> mirror returns unsigned -> hubManifestFetcher supplies trusted direct-github!
      if (s.endsWith("update-manifest.json")) {
        if (s.startsWith("https://github.com/")) return new Response("blocked", { status: 503 });
        return new Response(JSON.stringify(manifestPayload), { status: 200 });
      }
      if (failBgDownload) {
        return new Response("transient", { status: 503 });
      }
      return new Response(newBin, { status: 200, headers: { "content-length": String(newBin.length) } });
    },
  });

  try {
    // Transient background download failure MUST NOT flash phase='error'
    await upd.check({ silent: true, autoStage: true });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upd.getState().phase, "available", "background download error must silently revert to available");
    assert.equal(upd.getState().error, null);
    assert.equal(upd.getState().canInstallInApp, true, "hubManifestFetcher trusted fallback enables in-app update");

    // Next background auto-stage succeeds cleanly
    failBgDownload = false;
    await upd.check({ silent: true, autoStage: true });
    const deadline = Date.now() + 3000;
    while (upd.getState().phase !== "downloaded" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(upd.getState().phase, "downloaded");
    assert.equal(upd.getState().backgroundDownloading, false);
    assert.ok(seenStates.some((s) => s.phase === "downloading" && s.bg === true));

    // Parallel serverUpgrade metadata persists through pending-update.json -> justUpdated.serverUpgrade on next launch!
    await upd.installAndRestart({
      serverUpgrade: { triggered: true, fromVersion: "0.1.5", toVersion: "0.1.6" },
    });
    assert.equal(spawned, true);

    const updAfterRestart = updater.createAppUpdater({
      userDataDir,
      currentVersion: "0.1.6",
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: fakeAppImage,
      env: { APPIMAGE: fakeAppImage },
    });
    const just = updAfterRestart.getState().justUpdated;
    assert.ok(just);
    assert.equal(just.toVersion, "0.1.6");
    assert.deepEqual(just.serverUpgrade, { triggered: true, fromVersion: "0.1.5", toVersion: "0.1.6" });
    updAfterRestart.shutdown();
    upd.shutdown();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createAppUpdater audit hardening: startup artifact sweep, cancel->retry race safety, installAndRestart spawn rollback, setAutoDownload(false) abort, and asset origin allow-list", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-audit-"));
  const userDataDir = path.join(tmp, "ud");
  const fakeAppImage = path.join(tmp, "AnywhereAI.AppImage");
  fs.writeFileSync(fakeAppImage, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("old-app")]), { mode: 0o755 });
  const newBin = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("new-app-v0.1.9")]);
  const newSha = crypto.createHash("sha256").update(newBin).digest("hex");

  // 1. Pre-populate stale .part and staging-* dirs -> constructor MUST sweep them!
  const dlDir = path.join(userDataDir, "updates", "downloads");
  const staleStaging = path.join(userDataDir, "updates", "staging-0.1.7-old");
  fs.mkdirSync(dlDir, { recursive: true });
  fs.mkdirSync(staleStaging, { recursive: true });
  const stalePart = path.join(dlDir, "0.1.7-old.part");
  fs.writeFileSync(stalePart, "stale-bytes");

  let slowDownload = true;
  let spawnShouldThrow = true;
  let serveEvilAssetUrl = false;
  const manifestFor = () => ({
    schemaVersion: 1,
    version: "0.1.9",
    tag: "v0.1.9",
    platforms: {
      "linux-x64-appimage": {
        filename: "AnywhereAI-linux-x64.AppImage",
        url: serveEvilAssetUrl
          ? "https://evil.example.com/AnywhereAI-linux-x64.AppImage"
          : "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.9/AnywhereAI-linux-x64.AppImage",
        size: newBin.length,
        sha256: newSha,
        strategy: "in-app",
        installKind: "swap",
      },
    },
  });

  const upd = updater.createAppUpdater({
    userDataDir,
    currentVersion: "0.1.5",
    platform: "linux",
    arch: "x64",
    isPackaged: true,
    execPath: fakeAppImage,
    env: { APPIMAGE: fakeAppImage },
    autoDownload: true,
    spawnImpl: () => {
      if (spawnShouldThrow) throw new Error("EACCES spawn failed");
      return { unref() {} };
    },
    requestGracefulQuit: () => {},
    fetchImpl: async (url, init) => {
      const s = String(url);
      if (s.endsWith("update-manifest.json")) {
        return new Response(JSON.stringify(manifestFor()), { status: 200 });
      }
      if (slowDownload) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 400);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      }
      return new Response(newBin, { status: 200, headers: { "content-length": String(newBin.length) } });
    },
  });

  try {
    assert.equal(fs.existsSync(stalePart), false, "startup must sweep stale .part files");
    assert.equal(fs.existsSync(staleStaging), false, "startup must sweep stale staging-* directories");

    // 2. Non-GitHub asset URL MUST be stripped so canInstallInApp becomes false!
    serveEvilAssetUrl = true;
    const evilSt = await upd.check({ silent: false });
    assert.equal(evilSt.canInstallInApp, false, "evil third-party asset URL must be rejected");
    serveEvilAssetUrl = false;
    const goodSt = await upd.check({ silent: false });
    assert.equal(goodSt.canInstallInApp, true);

    // 3. setAutoDownload(false) MUST abort active backgroundDownloading cleanly!
    const bgP = upd.download({ background: true });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(upd.getState().backgroundDownloading, true);
    const afterDisable = upd.setAutoDownload(false);
    assert.equal(afterDisable.backgroundDownloading, false);
    assert.equal(afterDisable.phase, "available");
    await bgP;

    // 4. cancelDownload() immediately followed by download() MUST start fresh run (no stale coalesce!)
    const p1 = upd.download();
    await new Promise((r) => setTimeout(r, 25));
    upd.cancelDownload();
    assert.equal(upd.getState().phase, "available");
    slowDownload = false;
    const [r1, r2] = await Promise.all([p1, upd.download()]);
    assert.equal(r2.phase, "downloaded");
    assert.equal(upd.getState().phase, "downloaded", `r1.phase=${r1.phase} must not clobber r2`);

    // 5. installAndRestart() throwing on spawn MUST unlink pending-update.json and restore phase='downloaded'!
    await assert.rejects(() => upd.installAndRestart(), /EACCES spawn failed/);
    assert.equal(upd.getState().phase, "downloaded", "failed spawn must restore phase='downloaded'");
    assert.equal(fs.existsSync(path.join(userDataDir, "updates", "pending-update.json")), false, "failed spawn must remove pending-update.json");

    // Subsequent retry succeeds once spawn works!
    spawnShouldThrow = false;
    const okInstall = await upd.installAndRestart();
    assert.equal(okInstall.phase, "installing");
    assert.equal(fs.existsSync(path.join(userDataDir, "updates", "pending-update.json")), true);

    upd.shutdown();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createAppUpdater: optimized 30m periodic cadence, throttled focus/wake silent checks, and silent-error preservation", async () => {
  // 1. Default scheduling constants match the responsive 30m / 15m / 3s policy
  assert.equal(updater.CHECK_INTERVAL_MS, 30 * 60 * 1000);
  assert.equal(updater.INITIAL_CHECK_DELAY_MS, 12_000);
  assert.equal(updater.ACTIVITY_CHECK_COOLDOWN_MS, 15 * 60 * 1000);
  assert.equal(updater.WAKE_CHECK_DELAY_MS, 3_000);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-sched-"));
  try {
    let now = 1_765_000_000_000;
    let checkCalls = 0;
    let failChecks = false;
    let servedVersion = "0.1.6";

    const upd = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud"),
      currentVersion: "0.1.6",
      platform: "darwin",
      arch: "arm64",
      isPackaged: false,
      env: { AA_UPDATE_FEED_URL: "https://updates.example.test/update-manifest.json" },
      nowFn: () => now,
      initialCheckDelayMs: 35,
      checkIntervalMs: 60_000,
      activityCheckCooldownMs: 15 * 60 * 1000,
      wakeCheckDelayMs: 25,
      fetchImpl: async () => {
        checkCalls += 1;
        if (failChecks) throw new Error("offline");
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version: servedVersion,
            tag: `v${servedVersion}`,
            platforms: {},
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      // 2. While initial boot timer is still pending, window focus does NOT double-trigger an early check
      upd.startAutoCheck();
      const earlyFocus = upd.maybeCheckOnActivity({ reason: "focus" });
      assert.equal(earlyFocus.scheduled, false);
      assert.equal(earlyFocus.reason, "initial_pending");

      // Wait for initial check to finish updating state
      const d1 = Date.now() + 1_000;
      while ((checkCalls < 1 || upd.getState().checkedAt === null) && Date.now() < d1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(checkCalls, 1);

      // 3. Focus within 15m cooldown MUST be throttled (zero extra network requests!)
      now += 5 * 60 * 1000;
      const cooledFocus = upd.maybeCheckOnActivity({ reason: "focus" });
      assert.equal(cooledFocus.scheduled, false);
      assert.equal(cooledFocus.reason, "cooldown");
      assert.equal(checkCalls, 1);

      // 4. After 15m cooldown expires, focus triggers an immediate silent check and detects newly published release
      servedVersion = "0.1.7";
      now += 11 * 60 * 1000; // total 16m elapsed
      const freshFocus = upd.maybeCheckOnActivity({ reason: "focus" });
      assert.equal(freshFocus.scheduled, true);
      assert.equal(freshFocus.delayed, false);
      const d2 = Date.now() + 1_000;
      while ((checkCalls < 2 || upd.getState().latestVersion !== "0.1.7") && Date.now() < d2) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(checkCalls, 2);
      assert.equal(upd.getState().phase, "available");
      assert.equal(upd.getState().latestVersion, "0.1.7");

      // 5. After another 15m, back-to-back OS wake events coalesce into ONE delayed check,
      //    and a transient offline error during silent check MUST preserve phase='available' (not flash error!)
      failChecks = true;
      now += 16 * 60 * 1000;
      const w1 = upd.maybeCheckOnActivity({ reason: "wake" });
      const w2 = upd.maybeCheckOnActivity({ reason: "wake" });
      assert.equal(w1.scheduled, true);
      assert.equal(w1.delayed, true);
      assert.equal(w2.scheduled, true);
      assert.equal(w2.delayed, true);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(checkCalls, 3, "coalesced wake burst must trigger exactly one check");
      assert.equal(upd.getState().phase, "available", "silent offline check must not clobber available/downloaded phase into error");
      assert.equal(upd.getState().error, null);

      // Failed check attempt still honors cooldown so rapid focus switches while offline do not hammer network
      now += 2 * 60 * 1000;
      const offlineFocus = upd.maybeCheckOnActivity({ reason: "focus" });
      assert.equal(offlineFocus.scheduled, false);
      assert.equal(offlineFocus.reason, "cooldown");
    } finally {
      upd.shutdown();
    }

    // 6. Periodic timer skips redundant checks shortly after a recent check and fires once cooldown elapses
    {
      let pNow = 1_765_500_000_000;
      let pCalls = 0;
      const pUpd = updater.createAppUpdater({
        userDataDir: path.join(tmp, "ud-periodic"),
        currentVersion: "0.1.6",
        platform: "darwin",
        arch: "arm64",
        isPackaged: false,
        env: { AA_UPDATE_FEED_URL: "https://updates.example.test/update-manifest.json" },
        nowFn: () => pNow,
        initialCheckDelayMs: 10,
        checkIntervalMs: 40,
        activityCheckCooldownMs: 10_000,
        fetchImpl: async () => {
          pCalls += 1;
          return new Response(
            JSON.stringify({ schemaVersion: 1, version: "0.1.6", tag: "v0.1.6", platforms: {} }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      try {
        pUpd.startAutoCheck();
        const dl = Date.now() + 1_000;
        while ((pCalls < 1 || pUpd.getState().checkedAt === null) && Date.now() < dl) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(pCalls, 1);
        // Without advancing virtual clock (`pNow`), periodic ticks must skip because elapsed=0 < minPeriodicGap
        await new Promise((r) => setTimeout(r, 95));
        assert.equal(pCalls, 1, "periodic timer must not re-fire immediately after a recent check");
        // Advance clock past periodic gap -> next periodic tick runs check
        pNow += 1_000;
        const dl2 = Date.now() + 1_000;
        while (pCalls < 2 && Date.now() < dl2) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(pCalls >= 2, "periodic timer must run once sufficient time has elapsed");
      } finally {
        pUpd.shutdown();
      }
    }

    // 7. AA_DISABLE_AUTO_UPDATE_CHECK=1 disables activity checks cleanly
    const disabledUpd = updater.createAppUpdater({
      userDataDir: path.join(tmp, "ud-dis"),
      currentVersion: "0.1.6",
      env: { AA_DISABLE_AUTO_UPDATE_CHECK: "1" },
    });
    assert.deepEqual(disabledUpd.maybeCheckOnActivity({ reason: "focus" }), { scheduled: false, reason: "disabled" });
    disabledUpd.shutdown();

    // 7. main.cjs wires window focus/restore and OS powerMonitor wake into appUpdater.maybeCheckOnActivity
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, "desktop", "src", "main.cjs"), "utf8");
    assert.match(mainSrc, /win\.on\('focus'[\s\S]*?maybeCheckOnActivity\?\.\(\{\s*reason:\s*'focus'\s*\}\)/);
    assert.match(mainSrc, /win\.on\('restore'[\s\S]*?maybeCheckOnActivity\?\.\(\{\s*reason:\s*'focus'\s*\}\)/);
    assert.match(mainSrc, /dispatchSystemWake[\s\S]*?maybeCheckOnActivity\?\.\(\{\s*reason:\s*'wake'\s*\}\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows self-update: deduplicated env (no .NET Hashtable crash), ready handshake, cmd.exe fallback, lock drain, UAC reconciliation & cache reuse", async () => {
  const { EventEmitter } = require("node:events");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upd-win-fix-"));
  try {
    // 1. Simulate Windows case-insensitive process.env Proxy + mixed-case plain object:
    //    buildSafeHelperEnv MUST NEVER emit duplicate case-colliding keys (SystemRoot/SYSTEMROOT, PATH/Path, ComSpec/COMSPEC)
    //    which crash Windows PowerShell 5.1 / .NET Start-Process with "Item has already been added"!
    const backingWinEnv = {
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      WINDIR: "C:\\Windows",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      Path: "C:\\Windows\\system32;C:\\Windows",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      PSModulePath: "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules",
      USERNAME: "测试用户",
      USERDOMAIN: "DESKTOP-WIN",
      APPDATA: "C:\\Users\\测试用户\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\测试用户\\AppData\\Local",
      USERPROFILE: "C:\\Users\\测试用户",
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      OPENAI_API_KEY: "sk-must-be-stripped",
      AA_ADMIN_TOKEN: "aa-admin-secret",
    };
    const caseInsensitiveWinEnv = new Proxy(backingWinEnv, {
      get(target, prop) {
        if (typeof prop !== "string") return Reflect.get(target, prop);
        const match = Object.keys(target).find((k) => k.toUpperCase() === prop.toUpperCase());
        return match ? target[match] : undefined;
      },
    });

    const safeProxyEnv = updater.buildSafeHelperEnv(caseInsensitiveWinEnv, "win32");
    const upperProxyKeys = Object.keys(safeProxyEnv).map((k) => k.toUpperCase());
    assert.equal(new Set(upperProxyKeys).size, upperProxyKeys.length, `duplicate case keys found: ${Object.keys(safeProxyEnv).join(", ")}`);
    assert.equal(safeProxyEnv.SystemRoot, "C:\\Windows");
    assert.equal(safeProxyEnv.SYSTEMROOT, undefined);
    assert.equal(safeProxyEnv.ComSpec, "C:\\Windows\\system32\\cmd.exe");
    assert.equal(safeProxyEnv.COMSPEC, undefined);
    assert.equal(safeProxyEnv.PATH, "C:\\Windows\\system32;C:\\Windows");
    assert.equal(safeProxyEnv.Path, undefined);
    assert.equal(safeProxyEnv.USERNAME, "测试用户", "USERNAME must be preserved for NSIS tasklist/taskkill");
    assert.equal(safeProxyEnv.PSModulePath, "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules");
    assert.equal(safeProxyEnv.OPENAI_API_KEY, undefined);
    assert.equal(safeProxyEnv.AA_ADMIN_TOKEN, undefined);

    const safeMixedPlain = updater.buildSafeHelperEnv(
      { Path: "C:\\A", PATH: "C:\\B", systemroot: "C:\\Windows", SYSTEMROOT: "C:\\Windows", ComSpec: "C:\\cmd.exe", COMSPEC: "C:\\cmd.exe" },
      "win32",
    );
    const upperMixedKeys = Object.keys(safeMixedPlain).map((k) => k.toUpperCase());
    assert.equal(new Set(upperMixedKeys).size, upperMixedKeys.length);

    // 2. Absolute PowerShell / cmd.exe resolution when System32 binaries exist, with safe fallback
    const psAbs = updater.resolveWindowsPowerShellPath(
      { SystemRoot: "C:\\Windows" },
      { existsSync: (p) => p === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
    );
    assert.equal(psAbs, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.equal(updater.resolveWindowsPowerShellPath({}, { existsSync: () => false }), "powershell.exe");

    const cmdAbs = updater.resolveWindowsCmdPath(
      { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
      { existsSync: (p) => p === "C:\\Windows\\system32\\cmd.exe" },
    );
    assert.equal(cmdAbs, "C:\\Windows\\system32\\cmd.exe");
    assert.equal(updater.resolveWindowsCmdPath({}, { existsSync: () => false }), "cmd.exe");

    // 3. Helper scripts contract: installDir child-process/postgres lock drain, --updated, -WindowStyle Normal,
    //    -PassThru -Wait, BOM-free JSON result, UAC 1223 detection, relaunch on failure, and delayed-expansion cmd fallback
    const psScript = updater.buildWindowsInstallerHelperScript();
    assert.ok(psScript.includes("\r\n"), "PowerShell script should use CRLF line endings");
    assert.ok(psScript.includes("AA_UPD_READY_FILE"));
    assert.ok(psScript.includes("AA_UPD_RESULT_FILE"));
    assert.ok(psScript.includes("AA_UPD_INSTALL_DIR"));
    assert.ok(psScript.includes("Get-InstallDirProcesses"));
    assert.ok(psScript.includes("-LiteralPath $logPath") && psScript.includes("-Encoding UTF8"));
    assert.ok(psScript.includes("UTF8Encoding($false)"), "result JSON must be written without UTF-8 BOM");
    assert.ok(psScript.includes("-ArgumentList '--updated'"));
    assert.ok(psScript.includes("-WindowStyle Normal -PassThru -Wait"));
    assert.ok(psScript.includes("1223") && psScript.includes("uac_canceled"));
    assert.ok(psScript.includes("Relaunch-ExistingApp"));

    const cmdScript = updater.buildWindowsCmdInstallerHelperScript();
    assert.ok(cmdScript.includes("EnableDelayedExpansion"), "cmd fallback must use delayed expansion for paths with parentheses like Program Files (x86)");
    assert.ok(cmdScript.includes('start "" /D "!AA_UPD_STAGED_DIR!" /WAIT "!AA_UPD_STAGED!" --updated'));
    assert.ok(cmdScript.includes("!AA_UPD_READY_FILE!") && cmdScript.includes("!AA_UPD_RESULT_FILE!"));

    // Helper for EventEmitter mock ChildProcess
    const makeFakeChild = () => {
      const ee = new EventEmitter();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.unrefCalled = false;
      ee.killed = false;
      ee.unref = () => { ee.unrefCalled = true; };
      ee.kill = () => { ee.killed = true; };
      return ee;
    };

    const validPe = Buffer.concat([Buffer.from("MZ"), Buffer.from("PE-v0.1.7-installer-bytes")]);
    const validPeSha = sha256(validPe);
    const makeManifest = (ver = "0.1.7") => ({
      schemaVersion: 1,
      version: ver,
      tag: `v${ver}`,
      releaseNotes: `Release v${ver}`,
      platforms: {
        "win32-x64": {
          filename: "AnywhereAI-win-x64.exe",
          url: `https://github.com/Fanzy27/AnywhereAI/releases/download/v${ver}/AnywhereAI-win-x64.exe`,
          size: validPe.length,
          sha256: validPeSha,
          strategy: "in-app",
          installKind: "installer",
        },
      },
    });

    // 4. Scenario A: Happy path with Chinese + spaces userDataDir, ready handshake gates quit, UTF-8 BOM .ps1, cwd outside installDir
    {
      const ud = path.join(tmp, "测试 用户 AppData", "AnywhereAI");
      const spawns = [];
      let quitCount = 0;
      const upd = updater.createAppUpdater({
        userDataDir: ud,
        currentVersion: "0.1.6",
        platform: "win32",
        arch: "x64",
        isPackaged: true,
        execPath: "C:\\Program Files (x86)\\AnywhereAI\\AnywhereAI.exe",
        env: caseInsensitiveWinEnv,
        waitForHelperReady: true,
        helperReadyTimeoutMs: 1_000,
        spawnImpl: (cmd, args, opts) => {
          const child = makeFakeChild();
          spawns.push({ cmd, args, opts, child });
          process.nextTick(() => {
            child.emit("spawn");
            // Simulate PowerShell writing its ready handshake shortly after startup
            setTimeout(() => {
              fs.writeFileSync(opts.env.AA_UPD_READY_FILE, "ready:9999", "utf8");
            }, 30);
          });
          return child;
        },
        requestGracefulQuit: () => { quitCount += 1; },
        fetchImpl: async (url) => {
          if (String(url).endsWith("update-manifest.json")) {
            return new Response(JSON.stringify(makeManifest("0.1.7")), { status: 200 });
          }
          return new Response(validPe, { status: 200, headers: { "content-length": String(validPe.length) } });
        },
      });
      await upd.check({ silent: false });
      const dl = await upd.download();
      assert.equal(dl.phase, "downloaded");

      const instRes = await upd.installAndRestart();
      assert.equal(instRes.phase, "installing");
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].opts.cwd, path.join(ud, "updates"), "helper CWD must be updatesDir (never installDir)");
      assert.equal(spawns[0].opts.env.AA_UPD_INSTALL_DIR, "C:\\Program Files (x86)\\AnywhereAI");
      assert.equal(spawns[0].child.unrefCalled, true);

      // Verify deduplicated env passed to spawn
      const spawnEnvUpper = Object.keys(spawns[0].opts.env).map((k) => k.toUpperCase());
      assert.equal(new Set(spawnEnvUpper).size, spawnEnvUpper.length, "spawn env must not contain duplicate case-colliding keys");

      // Verify .ps1 starts with UTF-8 BOM (0xEF 0xBB 0xBF)
      const psFile = spawns[0].args[spawns[0].args.length - 1];
      const rawPsBytes = fs.readFileSync(psFile);
      assert.equal(rawPsBytes[0], 0xef);
      assert.equal(rawPsBytes[1], 0xbb);
      assert.equal(rawPsBytes[2], 0xbf);

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(quitCount, 1, "app must quit only after helper ready handshake succeeds");
      upd.shutdown();
    }

    // 5. Scenario B: PowerShell fails asynchronously (ENOENT/GPO block) -> automatic cmd.exe fallback succeeds!
    {
      const ud = path.join(tmp, "ud-cmd-fallback");
      const spawns = [];
      let quitCount = 0;
      const diagEvents = [];
      const upd = updater.createAppUpdater({
        userDataDir: ud,
        currentVersion: "0.1.6",
        platform: "win32",
        arch: "x64",
        isPackaged: true,
        execPath: "C:\\Users\\Alice\\AppData\\Local\\Programs\\AnywhereAI\\AnywhereAI.exe",
        env: backingWinEnv,
        diagnostics: { log: (...a) => diagEvents.push(a) },
        waitForHelperReady: true,
        helperReadyTimeoutMs: 500,
        spawnImpl: (cmd, args, opts) => {
          const child = makeFakeChild();
          spawns.push({ cmd, args, opts, child });
          if (spawns.length === 1) {
            // PowerShell fails asynchronously via error event!
            process.nextTick(() => {
              child.emit("error", Object.assign(new Error("spawn powershell.exe EACCES"), { code: "EACCES" }));
            });
          } else {
            // cmd.exe fallback starts cleanly and confirms ready handshake
            process.nextTick(() => {
              child.emit("spawn");
              fs.writeFileSync(opts.env.AA_UPD_READY_FILE, "ready:cmd", "utf8");
            });
          }
          return child;
        },
        requestGracefulQuit: () => { quitCount += 1; },
        fetchImpl: async (url) => {
          if (String(url).endsWith("update-manifest.json")) {
            return new Response(JSON.stringify(makeManifest("0.1.7")), { status: 200 });
          }
          return new Response(validPe, { status: 200, headers: { "content-length": String(validPe.length) } });
        },
      });
      await upd.check({ silent: false });
      await upd.download();
      const instRes = await upd.installAndRestart();
      assert.equal(instRes.phase, "installing");
      assert.equal(spawns.length, 2, "must fall back to cmd.exe when PowerShell fails");
      assert.ok(spawns[1].cmd.toLowerCase().includes("cmd.exe"));
      assert.ok(spawns[1].args[spawns[1].args.length - 1].endsWith(".cmd"));
      assert.ok(diagEvents.some((e) => e[2] === "updater.win_ps_helper_failed"));
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(quitCount, 1);
      upd.shutdown();
    }

    // 6. Scenario C: BOTH PowerShell and cmd.exe crash immediately -> MUST NOT quit app, preserve installer, surface error!
    {
      const ud = path.join(tmp, "ud-both-fail");
      let quitCount = 0;
      const diagEvents = [];
      const upd = updater.createAppUpdater({
        userDataDir: ud,
        currentVersion: "0.1.6",
        platform: "win32",
        arch: "x64",
        isPackaged: true,
        execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
        env: backingWinEnv,
        diagnostics: { log: (...a) => diagEvents.push(a) },
        waitForHelperReady: true,
        helperReadyTimeoutMs: 400,
        spawnImpl: () => {
          const child = makeFakeChild();
          process.nextTick(() => {
            child.emit("spawn");
            child.exitCode = 1;
            child.emit("exit", 1, null);
          });
          return child;
        },
        requestGracefulQuit: () => { quitCount += 1; },
        fetchImpl: async (url) => {
          if (String(url).endsWith("update-manifest.json")) {
            return new Response(JSON.stringify(makeManifest("0.1.7")), { status: 200 });
          }
          return new Response(validPe, { status: 200, headers: { "content-length": String(validPe.length) } });
        },
      });
      await upd.check({ silent: false });
      await upd.download();
      const expectedExe = path.join(ud, "updates", "downloads", "0.1.7-AnywhereAI-win-x64.exe");
      assert.ok(fs.existsSync(expectedExe));

      await assert.rejects(() => upd.installAndRestart(), (err) => {
        assert.equal(err.code, "E_UPDATE_INSTALL_FAILED");
        assert.ok(String(err.detail || "").includes(expectedExe), "error detail must include preserved installer path");
        return true;
      });
      await new Promise((r) => setTimeout(r, 130));
      assert.equal(quitCount, 0, "app MUST NOT silently exit when updater helper fails to start");
      assert.equal(upd.getState().phase, "downloaded", "state must stay downloaded so user can retry");
      assert.equal(fs.existsSync(path.join(ud, "updates", "pending-update.json")), false);
      assert.ok(fs.existsSync(expectedExe), "verified installer must remain preserved on disk");
      assert.ok(diagEvents.some((e) => e[2] === "updater.install_launch_failed"));
      upd.shutdown();
    }

    // 7. Scenario D: Post-restart Windows UAC cancellation reconciliation (with UTF-8 BOM result file),
    //    error badge survives silent 12s auto-check, and Retry reuses verified cached .exe with ZERO re-download!
    {
      const ud = path.join(tmp, "ud-uac-reconcile");
      const updatesRoot = path.join(ud, "updates");
      const dlDir = path.join(updatesRoot, "downloads");
      fs.mkdirSync(dlDir, { recursive: true });
      const cachedExe = path.join(dlDir, "0.1.7-AnywhereAI-win-x64.exe");
      fs.writeFileSync(cachedExe, validPe);
      fs.writeFileSync(
        path.join(updatesRoot, "pending-update.json"),
        JSON.stringify({
          fromVersion: "0.1.6",
          toVersion: "0.1.7",
          installKind: "installer",
          startedAt: Date.now() - 5_000,
          targetPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
          stagedPath: cachedExe,
          stagedSha256: validPeSha,
        }),
      );
      // Write BOM-prefixed updater-result.json to verify PowerShell 5.1 UTF-8 BOM tolerance
      fs.writeFileSync(
        path.join(updatesRoot, "updater-result.json"),
        `\uFEFF${JSON.stringify({
          status: "uac_canceled",
          exitCode: 1,
          nativeErrorCode: 1223,
          message: "The operation was canceled by the user.",
          stagedPath: cachedExe,
        })}`,
        "utf8",
      );

      let exeDownloadHits = 0;
      const diagEvents = [];
      const upd = updater.createAppUpdater({
        userDataDir: ud,
        currentVersion: "0.1.6",
        platform: "win32",
        arch: "x64",
        isPackaged: true,
        execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
        env: backingWinEnv,
        autoDownload: true,
        diagnostics: { log: (...a) => diagEvents.push(a) },
        fetchImpl: async (url) => {
          if (String(url).endsWith("update-manifest.json")) {
            return new Response(JSON.stringify(makeManifest("0.1.7")), { status: 200 });
          }
          exeDownloadHits += 1;
          return new Response(validPe, { status: 200, headers: { "content-length": String(validPe.length) } });
        },
      });

      const bootSt = upd.getState();
      assert.equal(bootSt.phase, "error", "Windows incomplete install must surface error instead of silently swallowing");
      assert.equal(bootSt.latestVersion, "0.1.7", "latestVersion must be populated so TopBarUpdateBadge shows the error immediately");
      assert.equal(bootSt.error?.code, "E_UPDATE_INSTALL_ROLLBACK");
      assert.ok(String(bootSt.error?.detail || "").includes("UAC"), "detail must explain UAC cancellation");
      assert.ok(String(bootSt.error?.detail || "").includes(cachedExe), "detail must include preserved installer path");
      assert.ok(diagEvents.some((e) => e[2] === "updater.reconcile_incomplete"));
      assert.equal(fs.existsSync(path.join(updatesRoot, "pending-update.json")), false);
      assert.equal(fs.existsSync(path.join(updatesRoot, "updater-result.json")), false);

      // Silent auto-check for same failed version MUST hydrate metadata without wiping the error banner or auto-restarting download!
      const afterSilent = await upd.check({ silent: true, autoStage: true });
      assert.equal(afterSilent.phase, "error");
      assert.equal(afterSilent.error?.code, "E_UPDATE_INSTALL_ROLLBACK");
      assert.equal(afterSilent.canInstallInApp, true);
      assert.equal(afterSilent.releaseNotes, "Release v0.1.7");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(exeDownloadHits, 0, "silent check must not background-redownload after failed install");

      // User clicks Retry -> reuses already-verified local .exe via SHA-256 + PE check with ZERO network transfer!
      const retryDl = await upd.download();
      assert.equal(retryDl.phase, "downloaded", JSON.stringify(retryDl.error));
      assert.equal(exeDownloadHits, 0, "Retry must reuse verified cached installer instead of re-downloading");
      upd.shutdown();
    }

    // 8. Scenario E: Post-restart Windows reconciliation on SUCCESS (0.1.6 -> 0.1.7) clears downloads and sets justUpdated
    {
      const ud = path.join(tmp, "ud-win-success");
      const updatesRoot = path.join(ud, "updates");
      const dlDir = path.join(updatesRoot, "downloads");
      fs.mkdirSync(dlDir, { recursive: true });
      fs.writeFileSync(path.join(dlDir, "0.1.7-AnywhereAI-win-x64.exe"), validPe);
      fs.writeFileSync(
        path.join(updatesRoot, "pending-update.json"),
        JSON.stringify({
          fromVersion: "0.1.6",
          toVersion: "0.1.7",
          installKind: "installer",
          startedAt: Date.now() - 5_000,
          targetPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
        }),
      );
      fs.writeFileSync(
        path.join(updatesRoot, "updater-result.json"),
        JSON.stringify({ status: "completed", exitCode: 0 }),
      );
      const upd = updater.createAppUpdater({
        userDataDir: ud,
        currentVersion: "0.1.7",
        platform: "win32",
        arch: "x64",
        isPackaged: true,
        execPath: "C:\\Program Files\\AnywhereAI\\AnywhereAI.exe",
        env: backingWinEnv,
      });
      assert.equal(upd.getState().justUpdated?.fromVersion, "0.1.6");
      assert.equal(upd.getState().justUpdated?.toVersion, "0.1.7");
      assert.equal(fs.existsSync(dlDir), false, "successful upgrade must clean up downloaded .exe");
      assert.equal(fs.existsSync(path.join(updatesRoot, "updater-result.json")), false);
      upd.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
