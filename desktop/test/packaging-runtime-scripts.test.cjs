"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const DESKTOP_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");

function writeTree(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(full, content);
    } else {
      fs.writeFileSync(full, content, "utf8");
    }
  }
}

test("runtime.mjs slimDesktopRuntime preserves client.node.js, strips nested/arch prebuilds, guards pkg boundaries, cleans dangling .bin symlinks, and restores +x bits", async () => {
  const runtimeMod = await import(pathToFileURL(path.join(DESKTOP_DIR, "scripts", "runtime.mjs")).href);
  assert.equal(typeof runtimeMod.slimDesktopRuntime, "function", "runtime.mjs should export slimDesktopRuntime");
  assert.equal(typeof runtimeMod.copyRuntimePackages, "function", "runtime.mjs should export copyRuntimePackages");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-runtime-slim-"));
  try {
    const nm = path.join(tmp, "node_modules");
    const big = "x".repeat(256);

    writeTree(tmp, {
      // Browser client bundles vs Node client modules
      "node_modules/@deepseek-ai/dsh-api-gateway/lib/client.browser.js": big,
      "node_modules/@deepseek-ai/dsh-api-gateway/lib/client.node.js": "export const nodeClient = true;\n" + big,
      "node_modules/@deepseek-ai/dsh-client-connection/lib/client.node.js": "export const conn = 1;\n" + big,
      "node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js": big,
      "node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.pdf.js": big,
      "node_modules/@deepseek-ai/dsh-experimental-inspector/lib/devtools/front_end.js": big,
      "node_modules/@deepseek-ai/dsh-web-frontend/dist/app.js": big,

      // Cross-arch & nested native prebuilds
      "node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node": "arm",
      "node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-x64/darwin-platform.node": "x64",
      "node_modules/@earendil-works/pi-tui/native/linux/prebuilds/linux-x64/linux-platform.node": "lin",
      "node_modules/node-pty/prebuilds/darwin-arm64/pty.node": "arm",
      "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper": "#!/bin/sh\n",
      "node_modules/node-pty/prebuilds/win32-x64/conpty.pdb": "pdb",
      "node_modules/@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper": "#!/bin/sh\n",
      "node_modules/@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/darwin-x64/pty.node": "x64",
      "node_modules/@vscode/ripgrep-darwin-arm64/bin/rg": "#!/bin/sh\n",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres": "#!/bin/sh\n",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb": "#!/bin/sh\n",

      // Package boundary protection: a top-level package literally named `docs` or `test` must survive,
      // while nested `some-pkg/docs` and `some-pkg/test` are pruned.
      "node_modules/docs/package.json": '{"name":"docs","version":"1.0.0"}',
      "node_modules/docs/index.js": "module.exports = 1;\n",
      "node_modules/some-pkg/package.json": '{"name":"some-pkg","version":"1.0.0"}',
      "node_modules/some-pkg/test/cli.js": "console.log('test');\n",
      "node_modules/some-pkg/docs/guide.md": "hello\n",
      "node_modules/some-pkg/index.js.map": "map\n",
    });

    // Strip execute bits to simulate npm ci --ignore-scripts / restrictive tarball modes
    for (const rel of [
      "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "node_modules/@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb",
    ]) {
      fs.chmodSync(path.join(tmp, rel), 0o644);
    }

    // Create a `.bin` symlink pointing into `some-pkg/test/cli.js` (which gets pruned AFTER `.bin` is walked alphabetically!)
    fs.mkdirSync(path.join(nm, ".bin"), { recursive: true });
    fs.symlinkSync("../some-pkg/test/cli.js", path.join(nm, ".bin", "stale-test-cli"));
    fs.symlinkSync("../docs/index.js", path.join(nm, ".bin", "valid-docs-cli"));

    runtimeMod.slimDesktopRuntime(tmp, { platform: "darwin", arch: "arm64", silent: true });

    // 1. Browser bundles stubbed, Node client.node.js PRESERVED intact!
    assert.equal(fs.readFileSync(path.join(nm, "@deepseek-ai/dsh-api-gateway/lib/client.browser.js"), "utf8"), ";\n");
    assert.equal(fs.readFileSync(path.join(nm, "@deepseek-ai/dsh-client-ui-chat/lib/client.js"), "utf8"), ";\n");
    assert.equal(fs.readFileSync(path.join(nm, "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/client.pdf.js"), "utf8"), ";\n");
    assert.match(fs.readFileSync(path.join(nm, "@deepseek-ai/dsh-api-gateway/lib/client.node.js"), "utf8"), /export const nodeClient = true/);
    assert.match(fs.readFileSync(path.join(nm, "@deepseek-ai/dsh-client-connection/lib/client.node.js"), "utf8"), /export const conn = 1/);

    // 2. Wrong-arch pi-tui prebuild and nested node-pty wrong-arch prebuild stripped!
    assert.equal(fs.existsSync(path.join(nm, "@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node")), true);
    assert.equal(fs.existsSync(path.join(nm, "@earendil-works/pi-tui/native/darwin/prebuilds/darwin-x64")), false);
    assert.equal(fs.existsSync(path.join(nm, "@earendil-works/pi-tui/native/linux")), false);
    assert.equal(fs.existsSync(path.join(nm, "@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/darwin-x64")), false);
    assert.equal(fs.existsSync(path.join(nm, "node-pty/prebuilds/win32-x64")), false);

    // 3. Top-level package named `docs` preserved; nested `some-pkg/test` & `some-pkg/docs` pruned
    assert.equal(fs.existsSync(path.join(nm, "docs/index.js")), true);
    assert.equal(fs.existsSync(path.join(nm, "some-pkg/test")), false);
    assert.equal(fs.existsSync(path.join(nm, "some-pkg/docs")), false);
    assert.equal(fs.existsSync(path.join(nm, "some-pkg/index.js.map")), false);

    // 4. Dangling `.bin` symlink cleaned up in post-prune sweep; valid symlink preserved
    assert.throws(() => fs.lstatSync(path.join(nm, ".bin/stale-test-cli")));
    assert.equal(fs.lstatSync(path.join(nm, ".bin/valid-docs-cli")).isSymbolicLink(), true);

    // 5. Executable bits restored on POSIX helper binaries
    for (const rel of [
      "node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "node_modules/@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb",
    ]) {
      assert.equal(fs.statSync(path.join(tmp, rel)).mode & 0o111, 0o111, `expected +x on ${rel}`);
    }

    // 6. copyRuntimePackages copies agents/cordis.patch.yml alongside dist + runtime
    const stage = path.join(tmp, "stage");
    runtimeMod.copyRuntimePackages(REPO_ROOT, stage);
    assert.equal(fs.existsSync(path.join(stage, "packages/agents/cordis.patch.yml")), true);
    assert.equal(fs.existsSync(path.join(stage, "packages/agents/runtime/host.mjs")), true);
    assert.equal(fs.existsSync(path.join(stage, "packages/core/migrations")), true);
    const copiedCorePkg = JSON.parse(fs.readFileSync(path.join(stage, "packages/core/package.json"), "utf8"));
    assert.equal(copiedCorePkg.devDependencies, undefined);
    assert.equal(copiedCorePkg.scripts, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("dist.mjs --unsigned clears inherited CSC_LINK/CSC_NAME and after-pack.cjs ad-hoc signs when identity===null even if CSC_LINK is in env", async () => {
  const distMod = await import(pathToFileURL(path.join(DESKTOP_DIR, "scripts", "dist.mjs")).href);
  assert.equal(typeof distMod.resolveDistPlan, "function", "dist.mjs should export resolveDistPlan");

  const plan = distMod.resolveDistPlan(["--mac", "--arm64", "--unsigned", "--skip-web"], {
    platform: "darwin",
    arch: "arm64",
    env: {
      PATH: "/usr/bin",
      CSC_LINK: "base64-cert-data",
      CSC_KEY_PASSWORD: "secret",
      CSC_NAME: "Developer ID Application: Test",
    },
  });
  assert.equal(plan.unsigned, true);
  assert.equal(plan.childEnv.CSC_IDENTITY_AUTO_DISCOVERY, "false");
  assert.equal(plan.childEnv.CSC_LINK, undefined, "unsigned build must strip CSC_LINK");
  assert.equal(plan.childEnv.CSC_KEY_PASSWORD, undefined, "unsigned build must strip CSC_KEY_PASSWORD");
  assert.equal(plan.childEnv.CSC_NAME, undefined, "unsigned build must strip CSC_NAME");
  assert.ok(plan.builderArgs.includes("-c.mac.identity=null"));

  // after-pack.cjs shouldAdHocSignMac
  const afterPack = require("../scripts/after-pack.cjs");
  assert.equal(typeof afterPack.shouldAdHocSignMac, "function", "after-pack.cjs should export shouldAdHocSignMac");

  // Explicitly unsigned via identity: null MUST ad-hoc sign even if CSC_LINK is set in env
  assert.equal(
    afterPack.shouldAdHocSignMac(
      { packager: { platformSpecificBuildOptions: { identity: null } } },
      { CSC_LINK: "cert-from-shell", CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    ),
    true,
  );
  // Signed build with CSC_LINK and no identity:null MUST NOT ad-hoc sign
  assert.equal(
    afterPack.shouldAdHocSignMac(
      { packager: { platformSpecificBuildOptions: {} } },
      { CSC_LINK: "cert-from-ci" },
    ),
    false,
  );
  // Unsigned via CSC_IDENTITY_AUTO_DISCOVERY=false without CSC_LINK MUST ad-hoc sign
  assert.equal(
    afterPack.shouldAdHocSignMac(
      { packager: { platformSpecificBuildOptions: {} } },
      { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
    ),
    true,
  );
});

test("check-runtime.cjs detects stale non-index dist files, missing core/agents files, missing PG executable, and dangling symlinks", async () => {
  const checkRuntime = require("../scripts/check-runtime.cjs");
  assert.equal(typeof checkRuntime.verifyDesktopRuntime, "function", "check-runtime.cjs should export verifyDesktopRuntime");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-check-rt-"));
  try {
    const repo = path.join(tmp, "repo");
    const desktop = path.join(repo, "desktop");
    const rt = path.join(desktop, "runtime");

    const manifest = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "runtime-package.json"), "utf8"));
    writeTree(desktop, {
      "runtime-package.json": JSON.stringify(manifest, null, 2),
    });

    // Populate repo dist + matching runtime copy
    const sharedFiles = {
      "server/core/dist/index.js": "export const core = 1;\n",
      "server/core/dist/main.js": "console.log('core');\n",
      "server/core/migrations/0001_init.sql": "SELECT 1;\n",
      "node/dist/index.js": "export * from './sub.js';\n",
      "node/dist/sub.js": "export const v = 1;\n",
      "packages/docs/dist/index.js": "export const docs = 1;\n",
      "packages/protocol/dist/index.js": "export const proto = 1;\n",
      "agents/dist/plugin.js": "export const plugin = 1;\n",
      "agents/runtime/host.mjs": "export const host = 1;\n",
      "agents/cordis.patch.yml": "- insert: []\n",
    };
    writeTree(repo, sharedFiles);
    writeTree(rt, {
      "packages/core/dist/index.js": sharedFiles["server/core/dist/index.js"],
      "packages/core/dist/main.js": sharedFiles["server/core/dist/main.js"],
      "packages/core/migrations/0001_init.sql": sharedFiles["server/core/migrations/0001_init.sql"],
      "packages/node/dist/index.js": sharedFiles["node/dist/index.js"],
      "packages/node/dist/sub.js": sharedFiles["node/dist/sub.js"],
      "packages/docs/dist/index.js": sharedFiles["packages/docs/dist/index.js"],
      "packages/protocol/dist/index.js": sharedFiles["packages/protocol/dist/index.js"],
      "packages/agents/dist/plugin.js": sharedFiles["agents/dist/plugin.js"],
      "packages/agents/runtime/host.mjs": sharedFiles["agents/runtime/host.mjs"],
      "packages/agents/cordis.patch.yml": sharedFiles["agents/cordis.patch.yml"],
      "node_modules/@anywhereai/core/package.json": '{"name":"@anywhereai/core","version":"0.1.0"}',
      "node_modules/@anywhereai/node/package.json": '{"name":"@anywhereai/node","version":"0.1.0"}',
      "node_modules/@anywhereai/docs/package.json": '{"name":"@anywhereai/docs","version":"0.1.0"}',
      "node_modules/@anywhereai/protocol/package.json": '{"name":"@anywhereai/protocol","version":"0.1.0"}',
      "node_modules/@anywhereai/agents/package.json": '{"name":"@anywhereai/agents","version":"0.1.0"}',
      "node_modules/@anywhereai/agents/runtime/host.mjs": sharedFiles["agents/runtime/host.mjs"],
      "node_modules/@deepseek-ai/dsh/package.json": JSON.stringify({ name: "@deepseek-ai/dsh", version: manifest.dependencies["@deepseek-ai/dsh"] }),
      "node_modules/@deepseek-ai/dsh-web-app/package.json": JSON.stringify({ name: "@deepseek-ai/dsh-web-app", version: manifest.dependencies["@deepseek-ai/dsh"] }),
      "node_modules/@deepseek-ai/dsh-client-store/package.json": JSON.stringify({ name: "@deepseek-ai/dsh-client-store", version: manifest.dependencies["@deepseek-ai/dsh-client-store"] }),
      "node_modules/@deepseek-ai/dsh-win32-process/package.json": '{"name":"@deepseek-ai/dsh-win32-process","version":"0.2.2-rc.1"}',
      "node_modules/@deepseek-ai/dsh-sandbox-windows-acl/package.json": '{"name":"@deepseek-ai/dsh-sandbox-windows-acl","version":"0.2.2-rc.1"}',
      "node_modules/@deepseek-ai/libreoffice-kit/package.json": JSON.stringify({ name: "@deepseek-ai/libreoffice-kit", version: manifest.dependencies["@deepseek-ai/libreoffice-kit"] }),
      "node_modules/@xmldom/xmldom/package.json": JSON.stringify({ name: "@xmldom/xmldom", version: manifest.dependencies["@xmldom/xmldom"] }),
      "node_modules/ds-bot/package.json": JSON.stringify({ name: "ds-bot", version: manifest.dependencies["ds-bot"] }),
      "node_modules/playwright-core/package.json": '{"name":"playwright-core","version":"1.64.1"}',
      "node_modules/node-pty/package.json": '{"name":"node-pty","version":"1.2.0-beta.15"}',
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres": "#!/bin/sh\n",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb": "#!/bin/sh\n",
      "node_modules/@embedded-postgres/darwin-arm64/native/bin/pg_ctl": "#!/bin/sh\n",
    });
    fs.chmodSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres"), 0o755);
    fs.chmodSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb"), 0o755);
    fs.chmodSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/pg_ctl"), 0o755);

    const ctx = {
      electronPlatformName: "darwin",
      arch: 3, // Arch.arm64
      packager: { config: { extraResources: [{ from: "runtime", to: "runtime" }] } },
    };

    // Baseline clean fixture passes
    await checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo });

    // 1. Mutate a NON-index file in node/dist (sub.js) -> MUST catch staleness!
    fs.writeFileSync(path.join(repo, "node/dist/sub.js"), "export const v = 2;\n");
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /stale.*node/i,
    );
    fs.writeFileSync(path.join(repo, "node/dist/sub.js"), sharedFiles["node/dist/sub.js"]);

    // 2. Delete runtime/packages/core/dist/main.js -> MUST NOT silently pass!
    fs.rmSync(path.join(rt, "packages/core/dist/main.js"));
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /core/i,
    );
    fs.writeFileSync(path.join(rt, "packages/core/dist/main.js"), sharedFiles["server/core/dist/main.js"]);

    // 3. Delete postgres binary while keeping empty native/bin dir -> MUST fail!
    fs.rmSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres"));
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /postgres/i,
    );
    fs.writeFileSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres"), "#!/bin/sh\n", { mode: 0o755 });

    // 3b. Delete pg_ctl binary -> MUST fail (Windows elevated startup relies on pg_ctl.exe)!
    fs.rmSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/pg_ctl"));
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /pg_ctl/i,
    );
    fs.writeFileSync(path.join(rt, "node_modules/@embedded-postgres/darwin-arm64/native/bin/pg_ctl"), "#!/bin/sh\n", { mode: 0o755 });

    // 4. Add a dangling symlink inside runtime/node_modules -> MUST fail!
    const broken = path.join(rt, "node_modules/.bin/broken-tool");
    fs.mkdirSync(path.dirname(broken), { recursive: true });
    fs.symlinkSync("../nonexistent/cli.js", broken);
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /dangling symlink/i,
    );
    fs.rmSync(broken);

    // 5. Missing agents/cordis.patch.yml -> MUST fail!
    fs.rmSync(path.join(rt, "packages/agents/cordis.patch.yml"));
    await assert.rejects(
      () => checkRuntime.verifyDesktopRuntime(ctx, { desktopDir: desktop, repoRoot: repo }),
      /cordis\.patch\.yml/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("sign-mac.cjs classifies versioned .so libs, detects FAT_MAGIC_64 vs Java class, and retries bundle signing with stderr", async () => {
  const signMac = require("../scripts/sign-mac.cjs");
  assert.equal(typeof signMac.isSharedLibraryPath, "function", "sign-mac.cjs should export isSharedLibraryPath");
  assert.equal(typeof signMac.isMachO, "function", "sign-mac.cjs should export isMachO");
  assert.equal(typeof signMac.runCodesignWithRetry, "function", "sign-mac.cjs should export runCodesignWithRetry");

  // Versioned shared libraries MUST be classified as libraries (no app entitlements)
  assert.equal(signMac.isSharedLibraryPath("/a/libssl.dylib"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/libicudata.68.2.dylib"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/pty.node"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/libssl.so"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/libssl.so.3"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/libz.so.1.3.2"), true);
  assert.equal(signMac.isSharedLibraryPath("/a/postgres"), false);
  assert.equal(signMac.isSharedLibraryPath("/a/Helper.app"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-sign-mac-"));
  try {
    const fat64 = path.join(tmp, "fat64bin");
    const b64 = Buffer.alloc(16, 0);
    b64.writeUInt32BE(0xcafebabf, 0);
    b64.writeUInt32BE(2, 4);
    fs.writeFileSync(fat64, b64);
    assert.equal(signMac.isMachO(fat64), true);

    const javaFile = path.join(tmp, "Foo.bin");
    const bj = Buffer.alloc(16, 0);
    bj.writeUInt32BE(0xcafebabe, 0);
    bj.writeUInt32BE(52, 4);
    fs.writeFileSync(javaFile, bj);
    assert.equal(signMac.isMachO(javaFile), false);

    // Retry helper succeeds after transient failure
    let calls = 0;
    await signMac.runCodesignWithRetry(
      "/tmp/Fake.app",
      { identity: "Test" },
      {
        maxAttempts: 3,
        delayMs: 1,
        execFn: async () => {
          calls++;
          if (calls < 2) {
            const err = new Error("Command failed");
            err.stderr = "The timestamp service is not available.";
            throw err;
          }
        },
      },
    );
    assert.equal(calls, 2);

    // Permanent failure surfaces stderr cleanly in thrown error message
    await assert.rejects(
      () =>
        signMac.runCodesignWithRetry(
          "/tmp/Fake.app",
          { identity: "Bad" },
          {
            maxAttempts: 2,
            delayMs: 1,
            execFn: async () => {
              const err = new Error("Command failed");
              err.stderr = "errSecInternalComponent: keychain locked";
              throw err;
            },
          },
        ),
      /errSecInternalComponent: keychain locked/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify-package.mjs catches version drift, missing URL scheme, leftover fat PG binary, and dangling runtime symlinks", async () => {
  const verifyMod = await import(pathToFileURL(path.join(DESKTOP_DIR, "scripts", "verify-package.mjs")).href);
  assert.equal(typeof verifyMod.verifyMacPackage, "function", "verify-package.mjs should export verifyMacPackage");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-verify-pkg-"));
  try {
    const appDir = path.join(tmp, "dist", "mac-arm64", "AnywhereAI.app");
    const resDir = path.join(appDir, "Contents", "Resources");
    const expectedVersion = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, "package.json"), "utf8")).version;

    // Minimal XML Info.plist (plutil parses XML plist directly)
    const makePlist = (version, includeScheme) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  ${
    includeScheme
      ? `<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>anywhereai</string></array></dict></array>`
      : ""
  }
</dict></plist>`;

    const thinMachO = Buffer.alloc(8192, 0);
    thinMachO.writeUInt32BE(0xfeedfacf, 0);
    const fatMachO = Buffer.alloc(8192, 0);
    fatMachO.writeUInt32BE(0xcafebabe, 0);
    fatMachO.writeUInt32BE(2, 4);

    writeTree(appDir, {
      "Contents/Info.plist": makePlist(expectedVersion, true),
      "Contents/Resources/icon.icns": Buffer.from("fake-icns"),
      "Contents/Resources/web/index.html": "<html></html>",
      "Contents/Resources/runtime/packages/node/dist/index.js": "export {};\n",
      "Contents/Resources/runtime/packages/core/dist/index.js": "export {};\n",
      "Contents/Resources/runtime/packages/core/dist/main.js": "export {};\n",
      "Contents/Resources/runtime/packages/core/migrations/0001.sql": "SELECT 1;\n",
      "Contents/Resources/runtime/packages/agents/runtime/host.mjs": "export {};\n",
      "Contents/Resources/runtime/packages/agents/cordis.patch.yml": "- insert: []\n",
      "Contents/Resources/runtime/node_modules/@anywhereai/core/package.json": '{"name":"@anywhereai/core"}',
      "Contents/Resources/runtime/node_modules/@anywhereai/node/package.json": '{"name":"@anywhereai/node"}',
      "Contents/Resources/runtime/node_modules/@anywhereai/docs/package.json": '{"name":"@anywhereai/docs"}',
      "Contents/Resources/runtime/node_modules/@anywhereai/protocol/package.json": '{"name":"@anywhereai/protocol"}',
      "Contents/Resources/runtime/node_modules/@anywhereai/agents/package.json": '{"name":"@anywhereai/agents"}',
      "Contents/Resources/runtime/node_modules/@deepseek-ai/dsh/package.json": '{"name":"@deepseek-ai/dsh"}',
      "Contents/Resources/runtime/node_modules/@deepseek-ai/dsh-web-app/package.json": '{"name":"@deepseek-ai/dsh-web-app"}',
      "Contents/Resources/runtime/node_modules/ds-bot/package.json": '{"name":"ds-bot"}',
      "Contents/Resources/runtime/node_modules/node-pty/prebuilds/darwin-arm64/pty.node": thinMachO,
      "Contents/Resources/runtime/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper": thinMachO,
      "Contents/Resources/runtime/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg": thinMachO,
      "Contents/Resources/runtime/node_modules/node-addon-require-builtin-darwin-arm64/prebuilt/darwin-arm64.node": thinMachO,
      "Contents/Resources/runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres": thinMachO,
      "Contents/Resources/runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb": thinMachO,
      "Contents/Resources/runtime/node_modules/@embedded-postgres/darwin-arm64/native/lib/libicudata.68.2.dylib": thinMachO,
    });
    for (const rel of [
      "runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres",
      "runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/initdb",
      "runtime/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "runtime/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg",
    ]) {
      fs.chmodSync(path.join(resDir, rel), 0o755);
    }

    // 1. Clean fixture (with iconutil & codesign skipped for synthetic test binary) passes
    const clean = verifyMod.verifyMacPackage({
      distDir: path.join(tmp, "dist"),
      arch: "arm64",
      expectedVersion,
      skipIconutil: true,
      skipCodesign: true,
      silent: true,
    });
    assert.equal(clean.ok, true, JSON.stringify(clean.checks.filter((c) => !c.ok)));

    // 2. Wrong CFBundleShortVersionString -> MUST fail
    fs.writeFileSync(path.join(appDir, "Contents/Info.plist"), makePlist("9.9.9", true));
    const badVer = verifyMod.verifyMacPackage({
      distDir: path.join(tmp, "dist"),
      arch: "arm64",
      expectedVersion,
      skipIconutil: true,
      skipCodesign: true,
      silent: true,
    });
    assert.equal(badVer.ok, false);
    assert.ok(badVer.checks.some((c) => !c.ok && /CFBundleShortVersionString/i.test(c.name)));

    // 3. Missing anywhereai URL scheme -> MUST fail
    fs.writeFileSync(path.join(appDir, "Contents/Info.plist"), makePlist(expectedVersion, false));
    const badScheme = verifyMod.verifyMacPackage({
      distDir: path.join(tmp, "dist"),
      arch: "arm64",
      expectedVersion,
      skipIconutil: true,
      skipCodesign: true,
      silent: true,
    });
    assert.equal(badScheme.ok, false);
    assert.ok(badScheme.checks.some((c) => !c.ok && /anywhereai/i.test(c.name)));
    fs.writeFileSync(path.join(appDir, "Contents/Info.plist"), makePlist(expectedVersion, true));

    // 4. Leftover universal fat PG binary -> MUST fail
    fs.writeFileSync(path.join(resDir, "runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres"), fatMachO, { mode: 0o755 });
    const fatFail = verifyMod.verifyMacPackage({
      distDir: path.join(tmp, "dist"),
      arch: "arm64",
      expectedVersion,
      skipIconutil: true,
      skipCodesign: true,
      silent: true,
    });
    assert.equal(fatFail.ok, false);
    assert.ok(fatFail.checks.some((c) => !c.ok && /thinned/i.test(c.name)));
    fs.writeFileSync(path.join(resDir, "runtime/node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres"), thinMachO, { mode: 0o755 });

    // 5. Dangling symlink inside runtime/node_modules -> MUST fail
    fs.symlinkSync("nonexistent.dylib", path.join(resDir, "runtime/node_modules/@embedded-postgres/darwin-arm64/native/lib/libbroken.dylib"));
    const linkFail = verifyMod.verifyMacPackage({
      distDir: path.join(tmp, "dist"),
      arch: "arm64",
      expectedVersion,
      skipIconutil: true,
      skipCodesign: true,
      silent: true,
    });
    assert.equal(linkFail.ok, false);
    assert.ok(linkFail.checks.some((c) => !c.ok && /dangling symlink/i.test(c.name)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
