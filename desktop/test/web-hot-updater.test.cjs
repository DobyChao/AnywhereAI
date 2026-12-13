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

const hotMod = require("../src/web-hot-updater.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("web-hot-updater: buildWebBundle + signed hot-reload + confirmBoot + native-upgrade auto-pruning", async () => {
  const buildMod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-web-bundle.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-web-hot-"));
  const builtinWeb = path.join(tmp, "builtin-web");
  const newWebSrc = path.join(tmp, "new-web-src");
  const outDir = path.join(tmp, "out");
  const userData = path.join(tmp, "userData");

  fs.mkdirSync(path.join(builtinWeb, "assets"), { recursive: true });
  fs.writeFileSync(path.join(builtinWeb, "index.html"), "<html>builtin-0.1.2</html>");
  fs.mkdirSync(path.join(newWebSrc, "assets"), { recursive: true });
  fs.writeFileSync(path.join(newWebSrc, "index.html"), "<html>hot-0.1.3</html>");
  fs.writeFileSync(path.join(newWebSrc, "assets", "app.js"), "console.log('hot-0.1.3');\n");

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const built = buildMod.buildWebBundle({
    webDir: newWebSrc,
    outDir,
    version: "0.1.3",
    minNativeVersion: "0.1.2",
    signKeyPem: privPem,
  });
  assert.equal(built.meta.signed, true);
  assert.equal(built.meta.webVersion, "0.1.3");
  assert.equal(built.meta.minNativeVersion, "0.1.2");

  const tarBuf = fs.readFileSync(built.tarballPath);
  let port = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/anywhereai-web-bundle.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip", "content-length": String(tarBuf.length) });
      res.end(tarBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;

  try {
    let reloads = 0;
    const hot = hotMod.createWebHotUpdater({
      userDataDir: userData,
      builtinWebDir: builtinWeb,
      nativeVersion: "0.1.2",
      env: { AA_UPDATE_FEED_URL: `http://127.0.0.1:${port}/update-manifest.json` },
      publicKeyPem: pubPem,
      onReloadWindow: () => { reloads += 1; },
      confirmTimeoutMs: 5_000,
    });

    assert.equal(hot.getActiveWebDir(), builtinWeb);

    // Incompatible minNativeVersion MUST be rejected
    const incomp = hot.evaluateManifest({
      url: `http://127.0.0.1:${port}/anywhereai-web-bundle.tar.gz`,
      sha256: built.sha256,
      size: built.size,
      webVersion: "0.2.0",
      minNativeVersion: "0.2.0",
    });
    assert.equal(incomp.available, false);
    assert.equal(incomp.unavailableReason, "native_too_old");

    // Compatible 0.1.3 bundle is accepted
    const avail = hot.evaluateManifest({
      url: `http://127.0.0.1:${port}/anywhereai-web-bundle.tar.gz`,
      sha256: built.sha256,
      size: built.size,
      webVersion: "0.1.3",
      minNativeVersion: "0.1.2",
    });
    assert.equal(avail.available, true);
    assert.equal(avail.availableVersion, "0.1.3");

    // Download, verify Ed25519 + SHA-256 + per-file hashes, and hot-reload without restarting Electron!
    const applying = await hot.downloadAndApply();
    assert.equal(applying.phase, "applying", JSON.stringify(applying.error));
    assert.equal(applying.usingHotBundle, true);
    assert.equal(applying.activeWebVersion, "0.1.3");
    assert.equal(applying.pendingConfirm, true);
    assert.equal(reloads, 1);
    assert.ok(fs.readFileSync(path.join(hot.getActiveWebDir(), "index.html"), "utf8").includes("hot-0.1.3"));

    // Renderer mounts and confirms boot -> clears pendingConfirm watchdog
    const confirmed = hot.confirmBoot();
    assert.equal(confirmed.pendingConfirm, false);
    assert.equal(confirmed.phase, "applied");

    // Next cold boot on same native 0.1.2 keeps active hot bundle 0.1.3
    const hotBoot2 = hotMod.createWebHotUpdater({
      userDataDir: userData,
      builtinWebDir: builtinWeb,
      nativeVersion: "0.1.2",
      env: {},
    });
    assert.equal(hotBoot2.getState().usingHotBundle, true);
    assert.equal(hotBoot2.getState().activeWebVersion, "0.1.3");
    assert.ok(fs.readFileSync(path.join(hotBoot2.getActiveWebDir(), "index.html"), "utf8").includes("hot-0.1.3"));

    // When native app upgrades to 0.1.3, obsolete hot bundle MUST be automatically deactivated & pruned!
    const hotUpgraded = hotMod.createWebHotUpdater({
      userDataDir: userData,
      builtinWebDir: builtinWeb,
      nativeVersion: "0.1.3",
      env: {},
    });
    assert.equal(hotUpgraded.getState().usingHotBundle, false);
    assert.equal(hotUpgraded.getActiveWebDir(), builtinWeb);
    hot.dispose();
    hotBoot2.dispose();
    hotUpgraded.dispose();
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("web-hot-updater: automatic watchdog rollback when renderer crashes & security path/tamper rejections", async () => {
  const buildMod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-web-bundle.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-web-hot-rb-"));
  const builtinWeb = path.join(tmp, "builtin");
  const webSrc = path.join(tmp, "web-src");
  const outDir = path.join(tmp, "out");
  const userData = path.join(tmp, "ud");

  fs.mkdirSync(builtinWeb, { recursive: true });
  fs.writeFileSync(path.join(builtinWeb, "index.html"), "<html>builtin</html>");
  fs.mkdirSync(webSrc, { recursive: true });
  fs.writeFileSync(path.join(webSrc, "index.html"), "<html>broken-hot-0.1.3</html>");

  const built = buildMod.buildWebBundle({ webDir: webSrc, outDir, version: "0.1.3", minNativeVersion: "0.1.2" });
  const tarBuf = fs.readFileSync(built.tarballPath);

  let port = 0;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-length": String(tarBuf.length) });
    res.end(tarBuf);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;

  try {
    let reloadCount = 0;
    const hot = hotMod.createWebHotUpdater({
      userDataDir: userData,
      builtinWebDir: builtinWeb,
      nativeVersion: "0.1.2",
      env: { AA_UPDATE_FEED_URL: `http://127.0.0.1:${port}/update-manifest.json` },
      onReloadWindow: () => { reloadCount += 1; },
      confirmTimeoutMs: 120,
    });

    hot.evaluateManifest({
      url: `http://127.0.0.1:${port}/anywhereai-web-bundle.tar.gz`,
      sha256: built.sha256,
      size: built.size,
      webVersion: "0.1.3",
      minNativeVersion: "0.1.2",
    });
    await hot.downloadAndApply();
    assert.equal(hot.getState().usingHotBundle, true);
    assert.equal(reloadCount, 1);

    // Do NOT call confirmBoot() -> watchdog fires after 120ms and automatically rolls back to built-in UI!
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(hot.getState().phase, "rolled-back");
    assert.equal(hot.getState().usingHotBundle, false);
    assert.equal(hot.getActiveWebDir(), builtinWeb);
    assert.equal(reloadCount, 2, "must reload back into built-in UI after auto-rollback");
    hot.dispose();

    // Path traversal tar entry guard
    assert.equal(hotMod.isSafeTarEntryPath("./index.html"), true);
    assert.equal(hotMod.isSafeTarEntryPath("../escape.js"), false);
    assert.equal(hotMod.isSafeTarEntryPath("/etc/passwd"), false);
    assert.equal(hotMod.isSafeTarEntryPath("assets/../../evil.js"), false);

    // Tampered file inside extracted bundle MUST be rejected by verifyExtractedWebBundle
    const extractDir = path.join(tmp, "extracted");
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync("tar", ["-xzf", built.tarballPath, "-C", extractDir]);
    fs.writeFileSync(path.join(extractDir, "index.html"), "<html>TAMPERED</html>");
    const tamperRes = hotMod.verifyExtractedWebBundle({
      bundleDir: extractDir,
      expectedVersion: "0.1.3",
      nativeVersion: "0.1.2",
    });
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.code, "E_WEB_BUNDLE_CHECKSUM_MISMATCH");

    // Symlink inside extracted bundle MUST be rejected
    fs.symlinkSync("/etc/hosts", path.join(extractDir, "sneaky-link"));
    const symRes = hotMod.verifyExtractedWebBundle({
      bundleDir: extractDir,
      expectedVersion: "0.1.3",
      nativeVersion: "0.1.2",
    });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, "E_WEB_BUNDLE_UNSAFE_PATH");
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("web-hot-updater: review hardening — pre-extract symlink/hardlink & gzip-bomb rejection, default minNativeVersion, toBuiltin rollback", async () => {
  const zlib = require("node:zlib");
  const buildMod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-web-bundle.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-web-hot-sec-"));
  try {
    // 1. H2: Default buildWebBundle({ version: "0.1.3" }) without explicit minNativeVersion MUST be compatible with native 0.1.2!
    const webSrc = path.join(tmp, "web-src");
    fs.mkdirSync(webSrc, { recursive: true });
    fs.writeFileSync(path.join(webSrc, "index.html"), "<html>0.1.3</html>");
    const defaultBuilt = buildMod.buildWebBundle({ webDir: webSrc, outDir: path.join(tmp, "out-def"), version: "0.1.3" });
    assert.ok(
      defaultBuilt.meta.minNativeVersion === "0.1.0" || defaultBuilt.meta.minNativeVersion === "0.1.2",
      `expected minNativeVersion <= 0.1.2, got ${defaultBuilt.meta.minNativeVersion}`,
    );

    // 2. H4: Pre-extraction validateTarEntries MUST reject symlink ('2') and hardlink ('1') tar entries BEFORE extraction
    const makeTarWithHeader = (name, typeflag, payloadSize = 0) => {
      const hdr = Buffer.alloc(512, 0);
      hdr.write(name, 0, "utf8");
      hdr.write("0000644\0", 100, "ascii");
      hdr.write("0000000\0", 108, "ascii");
      hdr.write("0000000\0", 116, "ascii");
      hdr.write(payloadSize.toString(8).padStart(11, "0") + "\0", 124, "ascii");
      hdr.write("00000000000\0", 136, "ascii");
      hdr.write("        ", 148, "ascii");
      hdr[156] = typeflag.charCodeAt(0);
      hdr.write("ustar\0", 257, "ascii");
      hdr.write("00", 263, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i];
      hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
      const dataBlocks = payloadSize > 0 ? Buffer.alloc(Math.ceil(payloadSize / 512) * 512, 0x41) : Buffer.alloc(0);
      return Buffer.concat([hdr, dataBlocks, Buffer.alloc(1024, 0)]);
    };

    const symTarGz = path.join(tmp, "symlink.tar.gz");
    fs.writeFileSync(symTarGz, zlib.gzipSync(makeTarWithHeader("index.html", "2", 0)));
    await assert.rejects(() => hotMod.validateTarEntries(symTarGz), { code: "E_WEB_BUNDLE_UNSAFE_PATH" });

    const hardTarGz = path.join(tmp, "hardlink.tar.gz");
    fs.writeFileSync(hardTarGz, zlib.gzipSync(makeTarWithHeader("index.html", "1", 0)));
    await assert.rejects(() => hotMod.validateTarEntries(hardTarGz), { code: "E_WEB_BUNDLE_UNSAFE_PATH" });

    // 3. H4: Gzip decompression bomb (both large file AND all-zero stream) MUST be rejected before extraction
    const bombTarGz = path.join(tmp, "bomb.tar.gz");
    fs.writeFileSync(bombTarGz, zlib.gzipSync(makeTarWithHeader("big.bin", "0", 1024 * 1024)));
    await assert.rejects(
      () => hotMod.validateTarEntries(bombTarGz, { maxUncompressedBytes: 64 * 1024 }),
      { code: "E_WEB_BUNDLE_TOO_LARGE" },
    );

    const zeroBombTarGz = path.join(tmp, "zero-bomb.tar.gz");
    fs.writeFileSync(zeroBombTarGz, zlib.gzipSync(Buffer.alloc(512 * 1024, 0)));
    await assert.rejects(
      () => hotMod.validateTarEntries(zeroBombTarGz, { maxUncompressedBytes: 64 * 1024 }),
      { code: "E_WEB_BUNDLE_TOO_LARGE" },
    );

    // 4. M6: rollback(..., { toBuiltin: true }) reverts directly to built-in UI even when previousDir is present
    const builtinDir = path.join(tmp, "builtin");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, "index.html"), "<html>builtin</html>");
    const ud = path.join(tmp, "ud-rb");
    const bundlesBase = path.join(ud, "web-bundles");
    const dirA = path.join(bundlesBase, "v0.1.3-a");
    const dirB = path.join(bundlesBase, "v0.1.4-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, "index.html"), "<html>0.1.3</html>");
    fs.writeFileSync(path.join(dirB, "index.html"), "<html>0.1.4</html>");
    fs.writeFileSync(
      path.join(bundlesBase, "state.json"),
      JSON.stringify({
        activeDir: dirB,
        activeVersion: "0.1.4",
        minNativeVersion: "0.1.2",
        previousDir: dirA,
        previousVersion: "0.1.3",
        pendingConfirm: false,
      }),
    );
    const hot = hotMod.createWebHotUpdater({
      userDataDir: ud,
      builtinWebDir: builtinDir,
      nativeVersion: "0.1.2",
      env: {},
    });
    assert.equal(hot.getActiveWebDir(), dirB);
    hot.rollback("user_requested", { toBuiltin: true });
    assert.equal(hot.getActiveWebDir(), builtinDir);
    assert.equal(hot.getState().usingHotBundle, false);
    hot.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("web-hot-updater: deferReload stages bundle without reloading or premature rollback until reloadWindow() is called", async () => {
  const buildMod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "build-web-bundle.mjs")).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-web-defer-"));
  const builtinWeb = path.join(tmp, "builtin-web");
  const newWebSrc = path.join(tmp, "new-web-src");
  const outDir = path.join(tmp, "out");
  const userData = path.join(tmp, "userData");

  fs.mkdirSync(builtinWeb, { recursive: true });
  fs.writeFileSync(path.join(builtinWeb, "index.html"), "<html>0.1.3</html>");
  fs.mkdirSync(newWebSrc, { recursive: true });
  fs.writeFileSync(path.join(newWebSrc, "index.html"), "<html>0.1.4</html>");

  const built = buildMod.buildWebBundle({
    webDir: newWebSrc,
    outDir,
    version: "0.1.4",
    minNativeVersion: "0.1.2",
  });
  const tarBuf = fs.readFileSync(built.tarballPath);
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/gzip", "content-length": String(tarBuf.length) });
    res.end(tarBuf);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  try {
    let reloads = 0;
    const hot = hotMod.createWebHotUpdater({
      userDataDir: userData,
      builtinWebDir: builtinWeb,
      nativeVersion: "0.1.3",
      env: { AA_UPDATE_FEED_URL: `http://127.0.0.1:${port}/manifest.json` },
      publicKeyPem: "",
      onReloadWindow: () => { reloads += 1; },
      confirmTimeoutMs: 120,
    });

    hot.evaluateManifest({
      url: `http://127.0.0.1:${port}/anywhereai-web-bundle.tar.gz`,
      sha256: built.sha256,
      size: built.size,
      webVersion: "0.1.4",
      minNativeVersion: "0.1.2",
    });

    // Stage with deferReload: true -> must NOT reload, flip getActiveWebDir(), or arm confirm watchdog yet!
    const staged = await hot.downloadAndApply(null, { deferReload: true });
    assert.equal(staged.phase, "staged", JSON.stringify(staged.error));
    assert.equal(staged.pendingReload, true);
    assert.equal(staged.activeWebVersion, "0.1.3", "activeWebVersion must remain running version until reload");
    assert.equal(staged.stagedVersion, "0.1.4");
    assert.equal(hot.getActiveWebDir(), builtinWeb, "getActiveWebDir must keep serving running UI chunks until reloadWindow()");
    assert.equal(reloads, 0);

    // Calling confirmBoot() while still staged MUST be a no-op (never disarm rollback before new UI actually loads!)
    const stillStaged = hot.confirmBoot();
    assert.equal(stillStaged.phase, "staged");
    assert.equal(stillStaged.pendingReload, true);
    const persistedBeforeReload = JSON.parse(fs.readFileSync(path.join(userData, "web-bundles", "state.json"), "utf8"));
    assert.equal(persistedBeforeReload.pendingConfirm, true);

    // Wait longer than confirmTimeoutMs to verify watchdog is NOT armed while waiting for server upgrade
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(hot.getState().phase, "staged");
    assert.equal(hot.getActiveWebDir(), builtinWeb);
    assert.equal(reloads, 0);

    // Calling downloadAndApply(null, { deferReload: false }) while already staged triggers reloadWindow() instead of dead-ending!
    const applying = await hot.downloadAndApply(null, { deferReload: false });
    assert.equal(applying.phase, "applying");
    assert.equal(applying.pendingReload, false);
    assert.equal(applying.activeWebVersion, "0.1.4");
    assert.equal(applying.stagedVersion, null);
    assert.ok(fs.readFileSync(path.join(hot.getActiveWebDir(), "index.html"), "utf8").includes("0.1.4"));
    assert.equal(reloads, 1);

    const confirmed = hot.confirmBoot();
    assert.equal(confirmed.phase, "applied");
    assert.equal(confirmed.pendingConfirm, false);

    // Calling reloadWindow() once already applied (not staged) MUST be a safe no-op
    const afterNoop = hot.reloadWindow();
    assert.equal(afterNoop.phase, "applied");
    assert.equal(reloads, 1);
    hot.dispose();
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
