"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

const serverUpdater = require("../src/server-updater.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const UPGRADE_SCRIPT = path.join(REPO_ROOT, "ops", "upgrade-server.sh");

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeTarball(stageDir, outTarball) {
  const tarArgs =
    process.platform === "darwin"
      ? ["--no-xattrs", "--no-mac-metadata", "-czf", outTarball, "-C", stageDir, "."]
      : ["-czf", outTarball, "-C", stageDir, "."];
  execFileSync("tar", tarArgs, { stdio: "pipe", env: { ...process.env, COPYFILE_DISABLE: "1" } });
}

function createServerBundleTarball(tmpDir, { version, migrations = {}, behavior = "healthy" }) {
  const stage = path.join(tmpDir, `stage-${version}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(path.join(stage, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(stage, "packages", "core", "migrations"), { recursive: true });
  fs.writeFileSync(
    path.join(stage, "RELEASE_MANIFEST.json"),
    JSON.stringify({ name: "anywhereai-server", version, platform: "linux", arch: "x64" }, null, 2),
  );
  fs.writeFileSync(path.join(stage, "packages", "core", "package.json"), JSON.stringify({ name: "@anywhereai/core", version }));
  fs.writeFileSync(path.join(stage, "packages", "core", "dist", "main.js"), `// behavior=${behavior}\n`);
  fs.writeFileSync(path.join(stage, "behavior.txt"), behavior);
  for (const [name, sql] of Object.entries(migrations)) {
    fs.writeFileSync(path.join(stage, "packages", "core", "migrations", name), sql);
  }
  const tarPath = path.join(tmpDir, `bundle-${version}-${behavior}.tar.gz`);
  makeTarball(stage, tarPath);
  return { tarPath, sha256: sha256File(tarPath) };
}

/**
 * Sets up a realistic isolated server layout (ROOT/current -> releases/v0.1.0, STATE_DIR/core.env,
 * DATA_DIR/pg/data with sentinel data, and an executable service-control hook backed by a real HTTP server)
 * so we can exercise `ops/upgrade-server.sh` end-to-end across success, migration failure rollback,
 * health timeout rollback, checksum failure, and active-session guard scenarios.
 */
async function createMockServerFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-srv-upd-"));
  const rootDir = path.join(tmp, "opt");
  const stateDir = path.join(tmp, "etc");
  const dataDir = path.join(tmp, "data");
  const backupDir = path.join(tmp, "backups");
  const logDir = path.join(tmp, "logs");

  const relOld = path.join(rootDir, "releases", "20261201T000000Z-v0.1.0");
  fs.mkdirSync(path.join(relOld, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(relOld, "packages", "core", "migrations"), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "pg", "data"), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  fs.writeFileSync(path.join(relOld, "RELEASE_MANIFEST.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(relOld, "packages", "core", "dist", "main.js"), "// v0.1.0\n");
  fs.writeFileSync(path.join(relOld, "packages", "core", "migrations", "0001_init.sql"), "SELECT 1;\n");
  fs.writeFileSync(path.join(relOld, "behavior.txt"), "healthy");
  fs.symlinkSync(relOld, path.join(rootDir, "current"));

  // Embedded PG fixture data with sentinel row/file that MUST survive rollback untouched!
  fs.writeFileSync(path.join(dataDir, "pg", "data", "PG_VERSION"), "16\n");
  fs.writeFileSync(path.join(dataDir, "pg", "data", "sentinel.dat"), "USER_DATA_INTACT_V010\n");

  let coreRunning = true;
  let activeSessionsCount = 0;

  const mockHttp = http.createServer((req, res) => {
    if (!coreRunning) {
      res.destroy();
      return;
    }
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.startsWith("/api/v1/sessions")) {
      const sessions = Array.from({ length: activeSessionsCount }, (_, i) => ({ id: `ses_${i + 1}`, state: "running" }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessions }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Tiny control HTTP endpoint so the shell service hook can flip coreRunning & simulate DB mutation/crash
  let coreLogText = "";
  const ctlHttp = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const action = u.searchParams.get("action");
    if (action === "stop") {
      coreRunning = false;
      res.writeHead(200);
      res.end("stopped");
      return;
    }
    if (action === "is-active") {
      res.writeHead(coreRunning ? 200 : 503);
      res.end(coreRunning ? "active" : "inactive");
      return;
    }
    if (action === "logs") {
      res.writeHead(200);
      res.end(coreLogText);
      return;
    }
    if (action === "start") {
      const curTarget = fs.realpathSync(path.join(rootDir, "current"));
      const behavior = fs.existsSync(path.join(curTarget, "behavior.txt"))
        ? fs.readFileSync(path.join(curTarget, "behavior.txt"), "utf8").trim()
        : "healthy";
      if (behavior === "migration_fail") {
        // Simulate partial/corrupt DB mutation during failed migration + crash!
        fs.writeFileSync(path.join(dataDir, "pg", "data", "sentinel.dat"), "CORRUPTED_HALF_MIGRATED_STATE\n");
        fs.writeFileSync(path.join(dataDir, "pg", "data", "partial_table.dat"), "LEFTOVER\n");
        coreLogText = "2026-12-07 ERROR migration 0078_bad.sql failed: syntax error at or near BROKEN\nAA_ADMIN_TOKEN=secret-token-should-be-scrubbed\n";
        coreRunning = false;
        res.writeHead(200); // systemd accepts start, process crashes right after
        res.end("started-then-crashed");
        return;
      }
      if (behavior === "health_timeout") {
        coreLogText = "2026-12-07 WARN core hanging on startup\n";
        coreRunning = false;
        res.writeHead(200);
        res.end("hung");
        return;
      }
      coreLogText = "2026-12-07 INFO core listening\n";
      coreRunning = true;
      res.writeHead(200);
      res.end("started");
      return;
    }
    res.writeHead(400);
    res.end();
  });

  await new Promise((r) => mockHttp.listen(0, "127.0.0.1", r));
  await new Promise((r) => ctlHttp.listen(0, "127.0.0.1", r));
  const corePort = mockHttp.address().port;
  const ctlPort = ctlHttp.address().port;

  fs.writeFileSync(path.join(stateDir, "core.env"), `AA_PORT=${corePort}\nAA_ADMIN_TOKEN=aa-admin-test-token-123456\n`);

  const hookScript = path.join(tmp, "mock-svc-ctl.sh");
  fs.writeFileSync(
    hookScript,
    `#!/bin/sh
ACTION=$1
SVC=$2
if [ "$SVC" != "core" ]; then exit 0; fi
curl -fsS --max-time 3 "http://127.0.0.1:${ctlPort}/?action=$ACTION"
`,
    { mode: 0o755 },
  );

  const runUpgrade = (extraArgs = []) =>
    new Promise((resolve) => {
      const child = spawn(
        "bash",
        [
          UPGRADE_SCRIPT,
          "--root", rootDir,
          "--state-dir", stateDir,
          "--data-dir", dataDir,
          "--backup-dir", backupDir,
          "--log-dir", logDir,
          "--health-timeout", "3",
          "--skip-native-check",
          ...extraArgs,
        ],
        {
          env: { ...process.env, AA_SERVICE_CTL_HOOK: hookScript },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  return {
    tmp,
    rootDir,
    stateDir,
    dataDir,
    backupDir,
    logDir,
    hookPath: hookScript,
    relOld,
    setActiveSessions: (n) => {
      activeSessionsCount = n;
    },
    isCoreRunning: () => coreRunning,
    getCurrentVersion: () => {
      const m = JSON.parse(fs.readFileSync(path.join(rootDir, "current", "RELEASE_MANIFEST.json"), "utf8"));
      return m.version;
    },
    runUpgrade,
    close: () => {
      mockHttp.close();
      ctlHttp.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test("server-updater: pure parsers extract progress events, JSON result, and locate bundled upgrade-server.sh", () => {
  assert.deepEqual(
    serverUpdater.parseUpgradeProgressLine("AA_UPGRADE_PROGRESS phase=backup pct=54 msg=Backing up database..."),
    { phase: "backup", percent: 54, message: "Backing up database..." },
  );
  assert.equal(serverUpdater.parseUpgradeProgressLine("plain log line"), null);

  const parsed = serverUpdater.parseUpgradeResultJson('noise\n{"ok":true,"fromVersion":"0.1.0","toVersion":"0.1.2"}\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.toVersion, "0.1.2");

  const script = serverUpdater.resolveBundledUpgradeScriptPath({ isPackaged: false });
  assert.ok(script && script.endsWith(path.join("ops", "upgrade-server.sh")));
});

test("ops/upgrade-server.sh: real happy-path upgrade backs up DB, switches release, detects new migrations, and reports progress", async () => {
  const fx = await createMockServerFixture();
  try {
    const bundle = createServerBundleTarball(fx.tmp, {
      version: "0.1.2",
      migrations: { "0001_init.sql": "SELECT 1;\n", "0078_new_feature.sql": "SELECT 2;\n" },
      behavior: "healthy",
    });

    const res = await fx.runUpgrade(["--bundle", bundle.tarPath, "--sha256", bundle.sha256, "--version", "0.1.2"]);
    assert.equal(res.code, 0, res.stderr + "\n" + res.stdout);

    const json = serverUpdater.parseUpgradeResultJson(res.stdout);
    assert.ok(json && json.ok === true, res.stdout);
    assert.equal(json.fromVersion, "0.1.0");
    assert.equal(json.toVersion, "0.1.2");
    assert.equal(json.backedUp, true);
    assert.equal(json.hasMigrations, true);
    assert.equal(json.newMigrationsCount, 1);
    assert.ok(fs.existsSync(path.join(json.backupPath, "pg-backup.tar.gz")), "pre-upgrade PG backup must exist");
    assert.ok(fs.existsSync(path.join(json.backupPath, "metadata.json")), "backup metadata must exist");

    // Verify progress lines emitted across all phases
    const phases = res.stderr
      .split(/\r?\n/)
      .map((l) => serverUpdater.parseUpgradeProgressLine(l))
      .filter(Boolean)
      .map((p) => p.phase);
    assert.ok(phases.includes("preflight"));
    assert.ok(phases.includes("download"));
    assert.ok(phases.includes("backup"));
    assert.ok(phases.includes("switch"));
    assert.ok(phases.includes("verify"));
    assert.ok(phases.includes("done"));

    // Current symlink now points at v0.1.2
    const manifest = JSON.parse(fs.readFileSync(path.join(fx.rootDir, "current", "RELEASE_MANIFEST.json"), "utf8"));
    assert.equal(manifest.version, "0.1.2");
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("ops/upgrade-server.sh: migration failure AUTOMATICALLY restores pre-upgrade DB backup, rolls back symlink, scrubs tokens, and restores healthy old version", async () => {
  const fx = await createMockServerFixture();
  try {
    const badBundle = createServerBundleTarball(fx.tmp, {
      version: "0.1.2",
      migrations: { "0001_init.sql": "SELECT 1;\n", "0078_bad.sql": "BROKEN SQL;\n" },
      behavior: "migration_fail",
    });

    const res = await fx.runUpgrade(["--bundle", badBundle.tarPath, "--sha256", badBundle.sha256, "--version", "0.1.2"]);
    assert.equal(res.code, 1);

    const json = serverUpdater.parseUpgradeResultJson(res.stdout);
    assert.ok(json && json.ok === false, res.stdout);
    assert.equal(json.code, "E_SERVER_MIGRATION_FAILED");
    assert.equal(json.rolledBack, true);
    assert.equal(json.rollbackHealthy, true);
    assert.equal(json.restoredVersion, "0.1.0");
    assert.ok(!json.logTail.includes("secret-token-should-be-scrubbed"), "secrets MUST be scrubbed from logTail");

    // Database MUST be restored to exact pre-upgrade snapshot (no corrupt mutation, no leftover partial table!)
    const sentinel = fs.readFileSync(path.join(fx.dataDir, "pg", "data", "sentinel.dat"), "utf8").trim();
    assert.equal(sentinel, "USER_DATA_INTACT_V010");
    assert.equal(fs.existsSync(path.join(fx.dataDir, "pg", "data", "partial_table.dat")), false);

    // Symlink MUST point back to v0.1.0 and service MUST be healthy again!
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("ops/upgrade-server.sh: health timeout rolls back cleanly; checksum mismatch and active sessions abort BEFORE mutating running server", async () => {
  const fx = await createMockServerFixture();
  try {
    // 1. Active sessions guard refuses before touching anything
    fx.setActiveSessions(2);
    const healthyBundle = createServerBundleTarball(fx.tmp, { version: "0.1.2", behavior: "healthy" });
    const activeRes = await fx.runUpgrade(["--bundle", healthyBundle.tarPath, "--sha256", healthyBundle.sha256]);
    assert.equal(activeRes.code, 1);
    const activeJson = serverUpdater.parseUpgradeResultJson(activeRes.stdout);
    assert.equal(activeJson.code, "E_SERVER_ACTIVE_SESSIONS");
    assert.equal(fx.isCoreRunning(), true);
    fx.setActiveSessions(0);

    // 2. Checksum mismatch aborts BEFORE stopping service or creating backup
    const badShaRes = await fx.runUpgrade([
      "--bundle", healthyBundle.tarPath,
      "--sha256", "0".repeat(64),
    ]);
    assert.equal(badShaRes.code, 1);
    const badShaJson = serverUpdater.parseUpgradeResultJson(badShaRes.stdout);
    assert.equal(badShaJson.code, "E_SERVER_CHECKSUM_MISMATCH");
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);

    // 3. Health timeout rolls back cleanly to v0.1.0
    const timeoutBundle = createServerBundleTarball(fx.tmp, { version: "0.1.2", behavior: "health_timeout" });
    const toRes = await fx.runUpgrade(["--bundle", timeoutBundle.tarPath, "--sha256", timeoutBundle.sha256]);
    assert.equal(toRes.code, 1);
    const toJson = serverUpdater.parseUpgradeResultJson(toRes.stdout);
    assert.ok(toJson.code === "E_SERVER_HEALTH_TIMEOUT" || toJson.code === "E_SERVER_START_FAILED");
    assert.equal(toJson.rolledBack, true);
    assert.equal(toJson.rollbackHealthy, true);
    assert.equal(fs.realpathSync(path.join(fx.rootDir, "current")), fs.realpathSync(fx.relOld));
    assert.equal(fx.isCoreRunning(), true);
  } finally {
    fx.close();
  }
});

test("createServerUpdater: enforces confirmation guard, inspects remote version/migrations, and forwards streaming progress", async () => {
  const progressEvents = [];
  const fakeAppUpdater = {
    getState: () => ({ latestVersion: "0.2.0", serverManifest: { version: "0.2.0", tag: "v0.2.0", migrationCount: 78 } }),
    getLatestManifest: () => ({
      version: "0.2.0",
      tag: "v0.2.0",
      releaseNotes: "notes",
      releaseUrl: "https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.0",
      server: {
        "linux-x64": { filename: "anywhereai-server-linux-x64.tar.gz", url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/anywhereai-server-linux-x64.tar.gz", sha256: "a".repeat(64) },
        migrationCount: 78,
        latestMigration: "0078_new.sql",
      },
    }),
    check: async () => ({}),
  };

  const su = serverUpdater.createServerUpdater({
    setup: {
      getManagedServer: () => ({ authMode: "keyFile", host: "203.0.113.10", user: "root", port: 22, keyPath: "~/.ssh/id_ed25519" }),
      status: async () => ({ mode: "remote", hub: { url: "https://hub.example.com" }, sshHosts: [], sshKeys: [] }),
    },
    appUpdater: fakeAppUpdater,
    onProgress: (ev) => progressEvents.push(ev),
    hooks: {
      runSshCommand: async () => ({
        ok: true,
        exitCode: 0,
        target: "root@203.0.113.10",
        stdout: [
          "AA_OS=Linux",
          "AA_ARCH=x86_64",
          "AA_INSTALLED=1",
          "AA_SERVICE_MANAGER=systemd",
          "AA_VERSION=0.1.1",
          "AA_MIGRATION_COUNT=75",
          "AA_LATEST_MIGRATION=0075_old.sql",
          "AA_DISK_FREE_MB=4200",
          "AA_PG_MB=120",
          "AA_DB_MODE=embedded",
          "AA_ACTIVE_SESSIONS=0",
          "AA_CORE_STATUS=active",
          "AA_CHIEF_STATUS=active",
          "AA_HEALTH_OK=1",
        ].join("\n"),
        stderr: "",
      }),
      uploadFileToServer: async () => ({ ok: true }),
      runUpgradeCommand: async ({ emitProgress }) => {
        emitProgress({ phase: "backup", percent: 50, message: "Backing up DB" });
        return {
          code: 0,
          stdout: '{"ok":true,"fromVersion":"0.1.1","toVersion":"0.2.0","backedUp":true,"backupPath":"/var/lib/anywhereai/backups/u1"}\n',
          stderr: "",
        };
      },
    },
  });

  // 1. Inspect detects outdated server + pending migrations
  const insp = await su.inspectServer({});
  assert.equal(insp.ok, true);
  assert.equal(insp.currentVersion, "0.1.1");
  assert.equal(insp.latestVersion, "0.2.0");
  assert.equal(insp.updateAvailable, true);
  assert.equal(insp.hasNewMigrations, true);

  // 2. Upgrade refuses without confirmed: true
  await assert.rejects(() => su.upgradeServer({}), /E_CONFIRMATION_REQUIRED/);

  // 3. Confirmed upgrade runs and emits progress
  const res = await su.upgradeServer({ confirmed: true, serverArch: "linux-x64" });
  assert.equal(res.ok, true);
  assert.equal(res.toVersion, "0.2.0");
  assert.ok(progressEvents.some((e) => e.phase === "backup"));
  assert.ok(progressEvents.some((e) => e.phase === "done"));
});

test("server-updater: resolveAutoSshCandidate matches active server safely and refuses stale managedServer for another host", () => {
  // 1. Matching managedServer with keyFile
  const r1 = serverUpdater.resolveAutoSshCandidate({
    managedServer: { authMode: "keyFile", host: "203.0.113.10", user: "root", port: 22, keyPath: "~/.ssh/id_ed25519", url: "https://203.0.113.10" },
    serverUrl: "https://203.0.113.10",
    sshHosts: [],
  });
  assert.equal(r1.ready, true);
  assert.equal(r1.source, "managed");
  assert.equal(r1.label, "root@203.0.113.10");

  // 2. Stale managedServer for a DIFFERENT server must NOT be reused!
  const r2 = serverUpdater.resolveAutoSshCandidate({
    managedServer: { authMode: "keyFile", host: "1.1.1.1", user: "root", url: "https://old.example.com" },
    serverUrl: "https://new.example.com",
    sshHosts: [{ alias: "new-vps", hostName: "new.example.com", user: "ubuntu" }],
  });
  assert.equal(r2.ready, true);
  assert.equal(r2.source, "ssh-config");
  assert.deepEqual(r2.input, { authMode: "alias", sshAlias: "new-vps" });

  // 3. Password-based managedServer falls back to ~/.ssh/config alias if present, else reports password_required
  const r3 = serverUpdater.resolveAutoSshCandidate({
    managedServer: { authMode: "password", host: "203.0.113.10", user: "root", url: "https://203.0.113.10" },
    serverUrl: "https://203.0.113.10",
    sshHosts: [],
  });
  assert.equal(r3.ready, false);
  assert.equal(r3.reason, "password_required");

  // 4. Unknown server with no matching ~/.ssh/config reports no_ssh_config
  const r4 = serverUpdater.resolveAutoSshCandidate({
    managedServer: null,
    serverUrl: "https://unknown.example.com",
    sshHosts: [{ alias: "other", hostName: "198.51.100.2" }],
  });
  assert.equal(r4.ready, false);
  assert.equal(r4.reason, "no_ssh_config");
  assert.equal(r4.label, "unknown.example.com");

  // 5. Fail closed on missing/loopback serverUrl, missing sshAlias entry, and keyless keyFile
  assert.equal(
    serverUpdater.resolveAutoSshCandidate({
      managedServer: { authMode: "alias", sshAlias: "prod-vps", url: "https://203.0.113.10" },
      serverUrl: null,
      sshHosts: [{ alias: "prod-vps", hostName: "203.0.113.10" }],
    }).ready,
    false,
  );
  assert.equal(
    serverUpdater.resolveAutoSshCandidate({
      managedServer: { authMode: "alias", sshAlias: "prod-vps", url: "https://127.0.0.1:47921" },
      serverUrl: "http://127.0.0.1:47921",
      sshHosts: [],
    }).ready,
    false,
  );
  assert.equal(
    serverUpdater.resolveAutoSshCandidate({
      managedServer: { authMode: "alias", sshAlias: "missing-alias" },
      serverUrl: "https://203.0.113.10",
      sshHosts: [{ alias: "other", hostName: "203.0.113.10" }],
    }).source,
    "ssh-config",
  );
  assert.equal(
    serverUpdater.resolveAutoSshCandidate({
      managedServer: { authMode: "keyFile", host: "203.0.113.10", user: "root", url: "https://203.0.113.10" },
      serverUrl: "https://203.0.113.10",
      sshHosts: [],
    }).ready,
    false,
  );

  // 6. Bare IPv6 host in ~/.ssh/config matches bracketed IPv6 serverUrl
  const r6 = serverUpdater.resolveAutoSshCandidate({
    managedServer: null,
    serverUrl: "https://[2001:db8::1]:8443",
    sshHosts: [{ alias: "ipv6-vps", hostName: "2001:db8::1" }],
  });
  assert.equal(r6.ready, true);
  assert.equal(r6.label, "ipv6-vps");
});

test("createServerUpdater: review regressions — no stale managedServer bleed, no wrong-host poisoning, mirror-unsigned rejection, concurrency & cancel retry, auto-reset across server/release changes", async () => {
  const savedManaged = [];
  const seenSshInputs = [];
  let manifestTrust = "signed";
  let manifestVer = "0.1.4";
  let includeAsset = true;
  let activeServerUrl = "https://new.example.com";
  let inspectDelay = null;
  let installedFlag = "1";

  const fakeAppUpdater = {
    getState: () => ({ latestVersion: manifestVer, mirrorPrefix: "", serverManifest: manifestTrust === "mirror-unsigned" ? null : { version: manifestVer, tag: `v${manifestVer}` } }),
    getLatestManifest: () => ({
      version: manifestVer,
      tag: `v${manifestVer}`,
      manifestTrust,
      releaseNotes: "notes",
      releaseUrl: `https://github.com/Fanzy27/AnywhereAI/releases/tag/v${manifestVer}`,
      server: includeAsset
        ? {
            "linux-x64": {
              filename: "anywhereai-server-linux-x64.tar.gz",
              url: `https://github.com/Fanzy27/AnywhereAI/releases/download/v${manifestVer}/anywhereai-server-linux-x64.tar.gz`,
              sha256: "c".repeat(64),
            },
          }
        : {},
    }),
    check: async () => ({}),
  };

  // Stale managedServer pointing at Server A (old.example.com) with keyFile + custom port
  const staleManaged = {
    authMode: "keyFile",
    host: "1.1.1.1",
    user: "olduser",
    port: 2222,
    keyPath: "~/.ssh/old_key",
    url: "https://old.example.com",
  };

  let installedVer = "0.1.3";
  const su = serverUpdater.createServerUpdater({
    setup: {
      getManagedServer: () => ({ ...staleManaged }),
      saveManagedServer: (info) => {
        savedManaged.push(info);
        return info;
      },
      status: async () => ({
        mode: "remote",
        serverUrl: activeServerUrl,
        hub: { url: "http://127.0.0.1:47921" }, // loopback gateway — must NEVER poison managedServer.url!
        sshHosts: [
          { alias: "new-vps", hostName: "new.example.com" },
          { alias: "server-c", hostName: "c.example.com" },
        ],
        sshKeys: [],
      }),
    },
    appUpdater: fakeAppUpdater,
    hooks: {
      runSshCommand: async (input, hookOpts) => {
        seenSshInputs.push({ ...input });
        if (inspectDelay) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, inspectDelay);
            hookOpts?.signal?.addEventListener?.("abort", () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
        }
        return {
          ok: true,
          exitCode: 0,
          target: input.sshAlias || input.host,
          stdout: [
            "AA_OS=Linux",
            "AA_ARCH=x86_64",
            `AA_INSTALLED=${installedFlag}`,
            "AA_SERVICE_MANAGER=systemd",
            `AA_VERSION=${installedVer}`,
            "AA_ACTIVE_SESSIONS=0",
            "AA_DB_MODE=embedded",
            "AA_DISK_FREE_MB=4000",
            "AA_CORE_STATUS=active",
            "AA_HEALTH_OK=1",
          ].join("\n"),
          stderr: "",
        };
      },
      uploadFileToServer: async (input) => {
        seenSshInputs.push({ upload: true, ...input });
        return { ok: true };
      },
      runUpgradeCommand: async ({ input }) => {
        seenSshInputs.push({ upgrade: true, ...input });
        installedVer = manifestVer;
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, fromVersion: "0.1.3", toVersion: manifestVer, backedUp: true }) + "\n",
          stderr: "",
        };
      },
    },
  });

  // 1. Read-only inspect on a DIFFERENT host (staging.example.com) or uninstalled host MUST NOT poison managedServer!
  await su.inspectServer({ host: "staging.example.com", user: "root", password: "pw" });
  assert.equal(savedManaged.length, 0, "inspecting unrelated host must not overwrite managedServer");
  assert.equal(seenSshInputs[0].host, "staging.example.com");
  assert.equal(seenSshInputs[0].sshAlias, undefined, "explicit host must not inherit stale managedServer alias/key");
  assert.equal(seenSshInputs[0].keyPath, undefined);
  assert.equal(seenSshInputs[0].port, undefined);

  installedFlag = "0";
  await su.inspectServer({ authMode: "alias", sshAlias: "new-vps" });
  assert.equal(savedManaged.length, 0, "inspecting host with AA_INSTALLED=0 must not save managedServer");
  installedFlag = "1";

  // 2. Unsigned 3rd-party mirror manifest MUST be rejected fail-closed
  manifestTrust = "mirror-unsigned";
  const untrustedRes = await su.autoUpgradeServer();
  assert.equal(untrustedRes.ok, false);
  assert.equal(untrustedRes.code, "E_UPDATE_CHECK_FAILED");
  manifestTrust = "signed";

  // 3. Missing verified server asset MUST abort before calling upgradeServer
  includeAsset = false;
  const missingAssetRes = await su.autoUpgradeServer();
  assert.equal(missingAssetRes.ok, false);
  assert.equal(missingAssetRes.code, "E_SERVER_ASSET_MISSING");
  includeAsset = true;

  // 4. Cancel during inspecting + concurrent external upgradeServer rejection + immediate retry succeeds cleanly!
  inspectDelay = 120;
  const pCanceled = su.autoUpgradeServer();
  assert.equal(su.isUpgrading(), true, "isUpgrading must be true synchronously from start of autoUpgradeServer");
  await assert.rejects(
    () => su.upgradeServer({ confirmed: true, authMode: "alias", sshAlias: "new-vps" }),
    { code: "E_SERVER_UPGRADE_IN_PROGRESS" },
  );
  await new Promise((r) => setTimeout(r, 15));
  const cancelRes = su.cancelUpgrade();
  assert.equal(cancelRes.canceled, true);
  assert.equal(su.getAutoState().phase, "idle");

  // Retry immediately after cancel while old promise settles -> must NOT coalesce onto canceled promise!
  inspectDelay = null;
  const [rOld, rRetry] = await Promise.all([pCanceled, su.autoUpgradeServer()]);
  assert.equal(rOld.canceled, true);
  assert.equal(rOld.code, "E_SERVER_UPGRADE_CANCELED");
  assert.equal(rRetry.ok, true, JSON.stringify(rRetry));
  assert.equal(rRetry.toVersion, "0.1.4");
  assert.equal(su.getAutoState().phase, "done");

  // Verify Server A's stale keyPath/port/host NEVER leaked into Server B's alias upgrade!
  const lastUpgradeInput = seenSshInputs.findLast((x) => x.upgrade);
  assert.equal(lastUpgradeInput.authMode, "alias");
  assert.equal(lastUpgradeInput.sshAlias, "new-vps");
  assert.equal(lastUpgradeInput.host, undefined);
  assert.equal(lastUpgradeInput.keyPath, undefined);
  assert.equal(lastUpgradeInput.port, undefined);

  // Verify saved managedServer recorded real remote URL (NOT loopback 127.0.0.1!)
  assert.ok(savedManaged.length >= 1);
  assert.equal(savedManaged.at(-1).url, "https://new.example.com");

  // 5. Auto-state resets to idle when a newer release (v0.1.5) arrives or user switches servers
  manifestVer = "0.1.5";
  const ctxNewRel = await su.getServerContext();
  assert.equal(ctxNewRel.autoState.phase, "idle", "newer release must clear stale done state");

  // Upgrade to 0.1.5, then switch to Server C -> stale done state must reset to idle!
  const upg015 = await su.autoUpgradeServer();
  assert.equal(upg015.ok, true);
  assert.equal(su.getAutoState().phase, "done");
  activeServerUrl = "https://c.example.com";
  const ctxServerC = await su.getServerContext();
  assert.equal(ctxServerC.autoState.phase, "idle", "switching servers must clear stale done state");
});

test("createServerUpdater: autoUpgradeServer handles happy path, alreadyUpToDate, active-session guard, missing SSH config, and non-sensitive persistence", async () => {
  const savedManaged = [];
  const stateTransitions = [];
  let activeSessions = 2;
  let installedVer = "0.1.3";

  const fakeAppUpdater = {
    getState: () => ({ latestVersion: "0.1.4", mirrorPrefix: "https://ghfast.top/", serverManifest: { version: "0.1.4", tag: "v0.1.4" } }),
    getLatestManifest: () => ({
      version: "0.1.4",
      tag: "v0.1.4",
      releaseNotes: "notes",
      releaseUrl: "https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.1.4",
      server: {
        "linux-x64": { filename: "anywhereai-server-linux-x64.tar.gz", url: "https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.4/anywhereai-server-linux-x64.tar.gz", sha256: "b".repeat(64) },
      },
    }),
    check: async () => ({}),
  };

  let sshHosts = [{ alias: "prod-vps", hostName: "203.0.113.10" }];
  const su = serverUpdater.createServerUpdater({
    setup: {
      getManagedServer: () => null,
      saveManagedServer: (info) => {
        savedManaged.push(info);
        return info;
      },
      status: async () => ({
        mode: "remote",
        serverUrl: "https://203.0.113.10",
        hub: { url: "https://203.0.113.10" },
        sshHosts,
        sshKeys: [],
      }),
    },
    appUpdater: fakeAppUpdater,
    onStateChange: (st) => stateTransitions.push(st.phase),
    hooks: {
      runSshCommand: async () => ({
        ok: true,
        exitCode: 0,
        target: "prod-vps",
        stdout: [
          "AA_OS=Linux",
          "AA_ARCH=x86_64",
          "AA_INSTALLED=1",
          "AA_SERVICE_MANAGER=systemd",
          `AA_VERSION=${installedVer}`,
          `AA_ACTIVE_SESSIONS=${activeSessions}`,
          "AA_DB_MODE=embedded",
          "AA_DISK_FREE_MB=4000",
          "AA_CORE_STATUS=active",
          "AA_HEALTH_OK=1",
        ].join("\n"),
        stderr: "",
      }),
      uploadFileToServer: async () => ({ ok: true }),
      runUpgradeCommand: async ({ emitProgress }) => {
        emitProgress({ phase: "backup", percent: 50, message: "Backing up DB" });
        installedVer = "0.1.4";
        return {
          code: 0,
          stdout: '{"ok":true,"fromVersion":"0.1.3","toVersion":"0.1.4","backedUp":true}\n',
          stderr: "",
        };
      },
    },
  });

  // 1. Active sessions pause safely in needs_force (never silently force-interrupts work!)
  const blocked = await su.autoUpgradeServer();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.needsForce, true);
  assert.equal(blocked.activeSessionsCount, 2);
  assert.equal(su.getAutoState().phase, "needs_force");

  // 2. Explicit force succeeds and persists non-sensitive SSH coordinates
  const forced = await su.autoUpgradeServer({ force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.toVersion, "0.1.4");
  assert.equal(su.getAutoState().phase, "done");
  assert.equal(su.isUpgrading(), false);
  assert.ok(savedManaged.length >= 1);
  assert.equal(savedManaged[0].sshAlias, "prod-vps");
  assert.equal(savedManaged[0].password, undefined);

  // 3. Re-running once already on 0.1.4 reports alreadyUpToDate
  activeSessions = 0;
  const upToDate = await su.autoUpgradeServer();
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.alreadyUpToDate, true);
  assert.equal(su.getAutoState().alreadyUpToDate, true);

  // 4. Without any matching SSH config, transitions cleanly to needs_auth
  sshHosts = [];
  const needAuth = await su.autoUpgradeServer();
  assert.equal(needAuth.ok, false);
  assert.equal(needAuth.needsAuth, true);
  assert.equal(needAuth.code, "E_SSH_CONFIG_REQUIRED");
  assert.equal(su.getAutoState().phase, "needs_auth");
  assert.ok(stateTransitions.includes("inspecting"));
  assert.ok(stateTransitions.includes("upgrading"));
  assert.ok(stateTransitions.includes("done"));
});

test("ops/upgrade-server.sh: --stage-only stages without downtime/active-session block and --staged-dir performs fast verified cutover", async () => {
  const fx = await createMockServerFixture();
  try {
    const b020 = createServerBundleTarball(fx.tmp, {
      version: "0.2.0",
      migrations: { "0001_init.sql": "SELECT 1;\n", "0002_self_upg.sql": "CREATE TABLE z(id int);\n" },
      behavior: "healthy",
    });

    // Even with active sessions running, --stage-only MUST succeed without stopping Core!
    fx.setActiveSessions(2);
    const stageRes = await fx.runUpgrade([
      "--stage-only",
      "--bundle", b020.tarPath,
      "--sha256", b020.sha256,
      "--version", "0.2.0",
    ]);
    assert.equal(stageRes.code, 0, `stage-only failed: ${stageRes.stderr}`);
    const stageJson = serverUpdater.parseUpgradeResultJson(stageRes.stdout);
    assert.ok(stageJson && stageJson.ok === true && stageJson.staged === true);
    assert.equal(stageJson.toVersion, "0.2.0");
    assert.equal(stageJson.hasMigrations, true);
    assert.equal(stageJson.newMigrationsCount, 1);
    assert.equal(fs.existsSync(path.join(stageJson.stagedDir, ".staged.json")), true);
    // Running server must STILL be on v0.1.0 and running!
    assert.equal(fx.getCurrentVersion(), "0.1.0");
    assert.equal(fx.isCoreRunning(), true);

    // Path-escape rejection on --staged-dir
    const badPath = await fx.runUpgrade([
      "--staged-dir", fx.tmp,
      "--sha256", b020.sha256,
      "--version", "0.2.0",
      "--force",
    ]);
    assert.notEqual(badPath.code, 0);
    assert.equal(serverUpdater.parseUpgradeResultJson(badPath.stdout)?.code, "E_SERVER_STAGED_INVALID");

    // Checksum mismatch rejection on --staged-dir
    const badSha = await fx.runUpgrade([
      "--staged-dir", stageJson.stagedDir,
      "--sha256", "0".repeat(64),
      "--version", "0.2.0",
      "--force",
    ]);
    assert.notEqual(badSha.code, 0);
    assert.equal(serverUpdater.parseUpgradeResultJson(badSha.stdout)?.code, "E_SERVER_CHECKSUM_MISMATCH");

    // Version mismatch rejection on --version vs tarball package version
    const badVer = await fx.runUpgrade([
      "--stage-only",
      "--bundle", b020.tarPath,
      "--sha256", b020.sha256,
      "--version", "0.9.9",
    ]);
    assert.notEqual(badVer.code, 0);
    assert.equal(serverUpdater.parseUpgradeResultJson(badVer.stdout)?.code, "E_SERVER_VERSION_MISMATCH");

    // Fast cutover using verified --staged-dir (active sessions cleared)
    fx.setActiveSessions(0);
    const cutRes = await fx.runUpgrade([
      "--staged-dir", stageJson.stagedDir,
      "--sha256", b020.sha256,
      "--version", "0.2.0",
    ]);
    assert.equal(cutRes.code, 0, `staged cutover failed: ${cutRes.stderr}`);
    const cutJson = serverUpdater.parseUpgradeResultJson(cutRes.stdout);
    assert.ok(cutJson && cutJson.ok === true);
    assert.equal(cutJson.fromVersion, "0.1.0");
    assert.equal(cutJson.toVersion, "0.2.0");
    assert.equal(cutJson.backedUp, true);
    assert.equal(fx.getCurrentVersion(), "0.2.0");
    // Promoted directory has .staged.json marker removed
    assert.equal(fs.existsSync(path.join(stageJson.stagedDir, ".staged.json")), false);
  } finally {
    await fx.close();
  }
});

test("ops/server-upgrader-daemon.mjs: privilege-separated Unix socket authenticates manifest independently, filters SSRF mirrors, promotes stage->apply, cancels cleanly, and cleans failed staged rollback", async () => {
  const { pathToFileURL } = require("node:url");
  const mod = await import(pathToFileURL(path.join(REPO_ROOT, "ops", "server-upgrader-daemon.mjs")).href);

  // Pure URL & SSRF allow-list invariants
  assert.equal(mod.isAllowedBundleUrl("https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/anywhereai-server-linux-x64.tar.gz"), true);
  assert.equal(mod.isAllowedBundleUrl("https://evil.example.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/x.tar.gz"), false);
  assert.equal(mod.isAllowedBundleUrl("https://github.com/OtherOrg/OtherRepo/releases/download/v0.2.0/x.tar.gz"), false);
  assert.equal(mod.isAllowedBundleUrl("http://127.0.0.1:9999/bundle.tar.gz", { allowLoopbackHttp: false }), false);
  assert.equal(mod.isAllowedBundleUrl("http://127.0.0.1:9999/bundle.tar.gz", { allowLoopbackHttp: true }), true);
  assert.equal(mod.normalizeMirrorPrefix("https://ghfast.top"), "https://ghfast.top/");
  assert.equal(mod.normalizeMirrorPrefix("https://169.254.169.254/"), "");
  assert.equal(mod.normalizeMirrorPrefix("https://127.0.0.1/"), "");
  assert.equal(mod.normalizeMirrorPrefix("https://0177.0.0.1/"), "");
  assert.equal(mod.normalizeMirrorPrefix("https://[::1]/"), "");
  assert.equal(mod.normalizeMirrorPrefix("https://[0:0:0:0:0:0:0:1]/"), "");
  assert.equal(mod.normalizeMirrorPrefix("https://user:pass@mirror.example.com/"), "");
  assert.equal(mod.normalizeMirrorPrefix("http://mirror.example.com/"), "");

  const fx = await createMockServerFixture();
  const b020 = createServerBundleTarball(fx.tmp, { version: "0.2.0", behavior: "healthy" });
  const b030Crash = createServerBundleTarball(fx.tmp, { version: "0.3.0", behavior: "migration_fail" });
  let servedVersion = "0.2.0";
  let servedBundle = b020;
  let delayBundleMs = 0;

  const bundleSrv = http.createServer((req, res) => {
    const bPortCur = bundleSrv.address().port;
    if (req.url === "/update-manifest.json") {
      const asset = {
        filename: "anywhereai-server.tar.gz",
        url: `http://127.0.0.1:${bPortCur}/anywhereai-server-${servedVersion}.tar.gz`,
        sha256: servedBundle.sha256,
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        schemaVersion: 1,
        version: servedVersion,
        tag: `v${servedVersion}`,
        platforms: {},
        server: {
          "linux-x64": asset,
          "linux-arm64": asset,
        },
      }));
      return;
    }
    if (req.url === `/anywhereai-server-${servedVersion}.tar.gz`) {
      const sendTar = () => {
        res.writeHead(200, { "content-type": "application/gzip" });
        fs.createReadStream(servedBundle.tarPath).pipe(res);
      };
      if (delayBundleMs > 0) {
        setTimeout(sendTar, delayBundleMs);
      } else {
        sendTar();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => bundleSrv.listen(0, "127.0.0.1", r));
  const bPort = bundleSrv.address().port;
  const manifestUrl = `http://127.0.0.1:${bPort}/update-manifest.json`;

  // Keep Unix socket path short (< 104 bytes on macOS)
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-upg-"));
  const socketPath = path.join(sockDir, "u.sock");

  const daemon = mod.createUpgraderDaemon({
    installRoot: fx.rootDir,
    stateDir: fx.stateDir,
    dataDir: fx.dataDir,
    backupDir: fx.backupDir,
    runDir: sockDir,
    logDir: fx.logDir,
    socketPath,
    manifestUrl,
    upgradeScriptPath: UPGRADE_SCRIPT,
    serviceCtlHook: fx.hookPath,
    skipNativeCheck: true,
    allowLoopbackHttp: true,
    healthTimeoutSeconds: 4,
  });

  const sockCall = (method, reqPath, body) =>
    new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : null;
      const req = http.request(
        {
          socketPath,
          method,
          path: reqPath,
          headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
        },
        (res) => {
          let raw = "";
          res.on("data", (c) => { raw += c.toString("utf8"); });
          res.on("end", () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
        },
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });

  const waitPhase = async (wantPhases, timeoutMs = 15_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = await sockCall("GET", "/status");
      if (wantPhases.includes(r.data.phase)) return r.data;
      await new Promise((res) => setTimeout(res, 150));
    }
    throw new Error(`Timed out waiting for phase in [${wantPhases.join(",")}]`);
  };

  try {
    await daemon.start();
    const st0 = await sockCall("GET", "/status");
    assert.equal(st0.status, 200);
    assert.equal(st0.data.available, true);
    assert.equal(st0.data.currentVersion, "0.1.0");

    // 1. Reject SSRF private-IP mirrorPrefix with 400 + full state snapshot
    const badMirror = await sockCall("POST", "/stage", {
      mirrorPrefix: "https://169.254.169.254/latest/",
    });
    assert.equal(badMirror.status, 400);
    assert.equal(badMirror.data.code, "E_UPDATE_MIRROR_INVALID");
    assert.equal(badMirror.data.state?.available, true);

    // 2. Spoofed caller bundleUrl/bundleSha256 MUST be ignored (daemon uses root-authenticated manifest!)
    const stg = await sockCall("POST", "/stage", {
      version: "0.2.0",
      bundleUrl: "https://evil.example.com/pwn.tar.gz",
      bundleSha256: "0".repeat(64),
    });
    assert.equal(stg.status, 202);
    const stagedSnap = await waitPhase(["staged", "error"]);
    assert.equal(stagedSnap.phase, "staged");
    assert.equal(stagedSnap.staged?.version, "0.2.0");
    assert.equal(fx.getCurrentVersion(), "0.1.0");

    // 3. Repeated /stage for identical version+sha returns alreadyStaged synchronously
    const stg2 = await sockCall("POST", "/stage", {});
    assert.equal(stg2.status, 200);
    assert.equal(stg2.data.alreadyStaged, true);

    // 4. Apply with active sessions blocked unless force=true, preserving staged dir!
    fx.setActiveSessions(1);
    const appBlocked = await sockCall("POST", "/apply", { force: false });
    assert.equal(appBlocked.status, 202);
    const errSnap = await waitPhase(["error", "done"]);
    assert.equal(errSnap.phase, "error");
    assert.equal(errSnap.error?.code, "E_SERVER_ACTIVE_SESSIONS");
    assert.equal(errSnap.staged?.version, "0.2.0", "staged bundle must be preserved on active-session preflight block");

    // 5. Apply with force=true succeeds using the pre-staged dir!
    const appForce = await sockCall("POST", "/apply", { force: true });
    assert.equal(appForce.status, 202);
    const doneSnap = await waitPhase(["done", "error"]);
    assert.equal(doneSnap.phase, "done");
    assert.equal(doneSnap.lastResult?.ok, true);
    assert.equal(doneSnap.lastResult?.toVersion, "0.2.0");
    assert.equal(fx.getCurrentVersion(), "0.2.0");
    assert.equal(fs.existsSync(daemon.stateFilePath), true);

    // 6. When server is already on 0.2.0, /apply returns alreadyUpToDate
    const upToDate = await sockCall("POST", "/apply", { force: true });
    assert.equal(upToDate.status, 200);
    assert.equal(upToDate.data.alreadyUpToDate, true);

    // 7. C1 + Cancel test: publish 0.3.0 (crashing bundle), start slow stage -> cancel returns to idle;
    //    then start slow stage again and fire POST /apply mid-stage -> seamlessly promotes to apply,
    //    rolls back cleanly to 0.2.0, AND deletes .staged.json so a daemon restart does NOT resurrect broken 0.3.0!
    servedVersion = "0.3.0";
    servedBundle = b030Crash;
    delayBundleMs = 900;
    fx.setActiveSessions(0);

    const stgSlow1 = await sockCall("POST", "/stage", {});
    assert.equal(stgSlow1.status, 202);
    await new Promise((r) => setTimeout(r, 120));
    const cancelRes = await sockCall("POST", "/cancel", {});
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.canceled, true);
    const afterCancel = await waitPhase(["idle"]);
    assert.equal(afterCancel.phase, "idle");

    // Start stage again and immediately fire /apply while staging -> must accept (202) and promote!
    const stgSlow2 = await sockCall("POST", "/stage", {});
    assert.equal(stgSlow2.status, 202);
    await new Promise((r) => setTimeout(r, 120));
    const promoteRes = await sockCall("POST", "/apply", { force: true });
    assert.equal(promoteRes.status, 202, `POST /apply during staging must promote cleanly, got: ${JSON.stringify(promoteRes.data)}`);
    assert.equal(promoteRes.data.accepted, true);
    delayBundleMs = 0;

    // 0.3.0 crashes on startup -> automatic rollback to 0.2.0 AND no leftover broken staged dir!
    const crashSnap = await waitPhase(["error", "done"], 20_000);
    assert.equal(crashSnap.phase, "error");
    assert.equal(crashSnap.lastResult?.rolledBack, true);
    assert.equal(crashSnap.lastResult?.rollbackHealthy, true);
    assert.equal(crashSnap.staged, null, "failed staged release must be cleared after rollback");
    assert.equal(fx.getCurrentVersion(), "0.2.0");

    // Restart daemon -> must NOT resurrect broken 0.3.0 staged dir from disk!
    await daemon.stop();
    const daemon2 = mod.createUpgraderDaemon({
      installRoot: fx.rootDir,
      stateDir: fx.stateDir,
      dataDir: fx.dataDir,
      backupDir: fx.backupDir,
      runDir: sockDir,
      logDir: fx.logDir,
      socketPath,
      manifestUrl,
      upgradeScriptPath: UPGRADE_SCRIPT,
      serviceCtlHook: fx.hookPath,
      skipNativeCheck: true,
      allowLoopbackHttp: true,
      healthTimeoutSeconds: 4,
    });
    try {
      await daemon2.start();
      const rebootSnap = await sockCall("GET", "/status");
      assert.equal(rebootSnap.status, 200);
      assert.equal(rebootSnap.data.staged, null, "rolled-back broken release must not resurrect on daemon restart");
    } finally {
      await daemon2.stop();
    }

    // 8. Reconcile persisted stale 'applying' -> 'done' and stale 'error' -> 'idle' when installed version >= targetVersion
    fs.writeFileSync(
      daemon.stateFilePath,
      JSON.stringify({
        phase: "applying",
        targetVersion: "0.2.0",
        currentVersion: "0.1.0",
        updatedAt: Date.now(),
      }),
    );
    const daemonReconcileApply = mod.createUpgraderDaemon({
      installRoot: fx.rootDir,
      stateDir: fx.stateDir,
      dataDir: fx.dataDir,
      backupDir: fx.backupDir,
      runDir: sockDir,
      logDir: fx.logDir,
      socketPath,
      manifestUrl,
      upgradeScriptPath: UPGRADE_SCRIPT,
      serviceCtlHook: fx.hookPath,
      skipNativeCheck: true,
      allowLoopbackHttp: true,
      healthTimeoutSeconds: 4,
    });
    try {
      await daemonReconcileApply.start();
      const recApplySnap = await sockCall("GET", "/status");
      assert.equal(recApplySnap.status, 200);
      assert.equal(recApplySnap.data.phase, "done", "persisted applying must reconcile to done once currentVersion >= targetVersion");
      assert.equal(recApplySnap.data.lastResult?.ok, true);
      assert.equal(recApplySnap.data.lastResult?.toVersion, "0.2.0");
    } finally {
      await daemonReconcileApply.stop();
    }

    fs.writeFileSync(
      daemon.stateFilePath,
      JSON.stringify({
        phase: "error",
        targetVersion: "0.2.0",
        error: { code: "E_SERVER_UPGRADE_FAILED", message: "stale failure" },
        updatedAt: Date.now(),
      }),
    );
    const daemonReconcileErr = mod.createUpgraderDaemon({
      installRoot: fx.rootDir,
      stateDir: fx.stateDir,
      dataDir: fx.dataDir,
      backupDir: fx.backupDir,
      runDir: sockDir,
      logDir: fx.logDir,
      socketPath,
      manifestUrl,
      upgradeScriptPath: UPGRADE_SCRIPT,
      serviceCtlHook: fx.hookPath,
      skipNativeCheck: true,
      allowLoopbackHttp: true,
      healthTimeoutSeconds: 4,
    });
    try {
      await daemonReconcileErr.start();
      const recErrSnap = await sockCall("GET", "/status");
      assert.equal(recErrSnap.status, 200);
      assert.equal(recErrSnap.data.phase, "idle", "stale error for already-installed version must clear to idle on boot");
      assert.equal(recErrSnap.data.error, null);
    } finally {
      await daemonReconcileErr.stop();
    }
  } finally {
    await daemon.stop().catch(() => {});
    await new Promise((r) => bundleSrv.close(r));
    await fx.close();
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
});
