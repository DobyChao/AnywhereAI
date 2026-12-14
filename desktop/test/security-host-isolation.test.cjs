"use strict";

/**
 * Penetration & regression tests for Batch 1 Gate 3 (Server host credential isolation):
 *   - `anywhereai-chief` gets its own primary group + `anywhereai-vault` supplementary group ONLY (NEVER `anywhereai`)
 *   - `/etc/anywhereai` is `0700 root:root`; `core.env` & `chief.env` are `0600 root:root` on fresh install & upgrade
 *   - Legacy `$DATA_DIR/vault` migrates to isolated sibling `/var/lib/anywhereai/vault` (`2770`) while `$DATA_DIR` locks to `0700`
 *   - `anywhereai-supervise` parses env files safely as data (NO shell evaluation / RCE via `$(...)` or backticks)
 *   - Systemd units enforce `Group=anywhereai-chief`, `SupplementaryGroups=anywhereai-vault`, `InaccessiblePaths=`, `ProtectHome=true`, `CapabilityBoundingSet=`
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "ops", "install-server.sh");

function writeExec(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createMinimalBundle(dir) {
  fs.mkdirSync(path.join(dir, "packages", "core", "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "agents", "runtime"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "@embedded-postgres", "linux-x64", "native", "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "aa-sec-bundle", version: "1.0.0" }));
  for (const pkg of [
    "@deepseek-ai/dsh-win32-process",
    "@deepseek-ai/dsh-sandbox-windows-acl",
    "@deepseek-ai/dsh-client-store",
    "immer",
    "zustand",
    "@deepseek-ai/libreoffice-kit",
    "@xmldom/xmldom",
  ]) {
    const pdir = path.join(dir, "node_modules", pkg);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0" }));
  }
  fs.writeFileSync(
    path.join(dir, "packages", "core", "dist", "main.js"),
    `
import http from "node:http";
const port = Number(process.env.AA_PORT || 8787);
const host = process.env.AA_HOST || "127.0.0.1";
const adminToken = process.env.AA_ADMIN_TOKEN || "";
let seq = 0;
const validAgentTokens = new Set();
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += String(c); });
  req.on("end", () => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/healthz") return send(200, { ok: true, pid: process.pid });
    if (req.url === "/api/v1/pairing") {
      if (req.headers.authorization !== "Bearer " + adminToken) return send(401, { error: { code: "E_UNAUTHORIZED" } });
      return send(200, { pairingCode: "CODE-" + (++seq) });
    }
    if (req.url === "/api/v1/pair") {
      const p = JSON.parse(body || "{}");
      const tok = "tok-" + (++seq);
      if (p.device?.id === "server-chief-agent") validAgentTokens.add(tok);
      return send(200, { deviceId: "dev_" + seq, deviceToken: tok, tokenId: "tid_" + seq });
    }
    if (req.url === "/api/v1/chief/runtime-model") {
      const tok = String(req.headers.authorization || "").replace(/^Bearer /, "");
      return validAgentTokens.has(tok) ? send(200, { configured: false }) : send(401, {});
    }
    return send(404, {});
  });
});
srv.listen(port, host, () => {});
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
  );
  fs.writeFileSync(
    path.join(dir, "packages", "agents", "runtime", "device.mjs"),
    `
import fs from "node:fs";
import path from "node:path";
const nodeDir = path.join(process.env.AA_HOME, "node");
fs.mkdirSync(nodeDir, { recursive: true });
fs.writeFileSync(path.join(nodeDir, "status.json"), JSON.stringify({ pid: process.pid, state: "awaiting_model", updatedAt: Date.now() }));
const t = setInterval(() => {}, 5000);
process.on("SIGTERM", () => { clearInterval(t); process.exit(0); });
`,
  );
  fs.writeFileSync(
    path.join(dir, "packages", "agents", "runtime", "preflight.mjs"),
    `console.log(JSON.stringify({ ok: true })); process.exit(0);\n`,
  );
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

test("Gate 3: install-server.sh isolates groups/users, locks core.env & chief.env to 0600 root:root, migrates legacy vault, and blocks env RCE", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-sec-host-"));
  const rootDir = path.join(tmpDir, "opt", "anywhereai");
  const stateDir = path.join(tmpDir, "etc", "anywhereai");
  const dataDir = path.join(tmpDir, "var", "lib", "anywhereai", "data");
  const vaultDir = path.join(tmpDir, "var", "lib", "anywhereai", "vault");
  const runDir = path.join(tmpDir, "var", "lib", "anywhereai", "run");
  const logDir = path.join(tmpDir, "var", "log", "anywhereai");
  const chiefHome = path.join(tmpDir, "var", "lib", "anywhereai-chief");
  const binOutDir = path.join(tmpDir, "usr-local-bin");
  const bundleDir = path.join(tmpDir, "bundle");
  const callLog = path.join(tmpDir, "sys-calls.log");
  createMinimalBundle(bundleDir);

  const mockBin = path.join(tmpDir, "mock-bin");
  fs.mkdirSync(mockBin, { recursive: true });
  writeExec(path.join(mockBin, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; *) /usr/bin/uname "$@";; esac\n`);
  writeExec(path.join(mockBin, "id"), `#!/bin/sh\nif [ "$1" = "-u" ] && [ $# -eq 1 ]; then echo 0; exit 0; fi\nif [ "$1" = "-un" ] && [ $# -eq 1 ]; then echo root; exit 0; fi\nif [ "$1" = "-u" ] && [ $# -eq 2 ]; then exit 1; fi\n/usr/bin/id "$@"\n`);
  for (const cmd of ["groupadd", "useradd", "usermod", "gpasswd", "chown"]) {
    writeExec(path.join(mockBin, cmd), `#!/bin/sh\necho "${cmd} $*" >> ${JSON.stringify(callLog)}\nexit 0\n`);
  }
  writeExec(path.join(mockBin, "setpriv"), `#!/bin/sh\nexit 1\n`);
  writeExec(path.join(mockBin, "runuser"), `#!/bin/sh\nshift 2\n[ "$1" = "--" ] && shift\nexec "$@"\n`);
  writeExec(
    path.join(mockBin, "install"),
    `#!/usr/bin/env bash\nargs=()\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac; done\nexec /usr/bin/install "\${args[@]}"\n`,
  );
  writeExec(
    path.join(mockBin, "curl"),
    `#!/bin/sh\nfor a in "$@"; do case "$a" in http://127.0.0.1*|http://localhost*) exec /usr/bin/curl "$@";; esac; done\nexit 7\n`,
  );
  writeExec(path.join(mockBin, "ln"), `#!/bin/sh\nexec /bin/ln "$@"\n`);
  fs.symlinkSync(process.execPath, path.join(mockBin, "node"));

  const ctlPath = path.join(rootDir, "bin", "anywhereai-ctl");
  t.after(() => {
    if (fs.existsSync(ctlPath)) spawnSync("bash", [ctlPath, "stop", "all"], { encoding: "utf8" });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const port = await getFreePort();
  const env = {
    ...process.env,
    PATH: `${mockBin}:/usr/bin:/bin`,
    AA_INSTALL_ROOT: rootDir,
    AA_STATE_DIR: stateDir,
    AA_DATA_DIR: dataDir,
    AA_RUN_DIR: runDir,
    AA_LOG_DIR: logDir,
    AA_CHIEF_HOME: chiefHome,
    AA_BIN_DIR: binOutDir,
    AA_SERVICE_USER: "anywhereai",
    AA_CHIEF_USER: "anywhereai-chief",
  };

  // 1. Fresh install with realistic non-root service accounts
  const res = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--bundle", bundleDir, "--intranet", "--advertise-host", "10.0.0.5", "--port", String(port), "--without-browser", "--service-manager", "supervisor", "--print-json"],
    { cwd: REPO_ROOT, env, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `install failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);

  const calls = fs.readFileSync(callLog, "utf8");
  // anywhereai-chief MUST be created with --gid anywhereai-chief (NEVER --gid anywhereai)
  assert.match(calls, /groupadd --system anywhereai-vault/);
  assert.match(calls, /useradd --system --gid anywhereai-chief .* anywhereai-chief/);
  assert.doesNotMatch(calls, /useradd .* --gid anywhereai .* anywhereai-chief/);
  assert.doesNotMatch(calls, /usermod -aG anywhereai anywhereai-chief/);
  // Upgrade/fresh hardening MUST pin Chief supplementary groups ONLY to anywhereai-vault and strip anywhereai
  assert.match(calls, /usermod -g anywhereai-chief anywhereai-chief/);
  assert.match(calls, /usermod -G anywhereai-vault anywhereai-chief/);
  assert.match(calls, /gpasswd -d anywhereai-chief anywhereai/);
  // Both env files and state dir MUST be owned by root:root
  assert.match(calls, new RegExp(`chown root:root ${stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/core\\.env`));
  assert.match(calls, new RegExp(`chown root:root ${stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/chief\\.env`));
  assert.match(calls, new RegExp(`chown root:root ${stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

  // Verify strict POSIX modes on disk
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700, "STATE_DIR must be 0700");
  assert.equal(fs.statSync(path.join(stateDir, "core.env")).mode & 0o777, 0o600, "core.env must be 0600");
  assert.equal(fs.statSync(path.join(stateDir, "chief.env")).mode & 0o777, 0o600, "chief.env must be 0600");
  assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700, "DATA_DIR must be 0700");
  assert.equal(fs.statSync(chiefHome).mode & 0o777, 0o700, "CHIEF_HOME must be 0700");
  assert.equal(fs.statSync(logDir).mode & 0o777, 0o700, "LOG_DIR must be 0700");
  assert.equal(fs.statSync(vaultDir).mode & 0o777, 0o770, "VAULT_DIR must be group-accessible 770 (with setgid)");

  const coreEnv = fs.readFileSync(path.join(stateDir, "core.env"), "utf8");
  const chiefEnv = fs.readFileSync(path.join(stateDir, "chief.env"), "utf8");
  assert.match(coreEnv, new RegExp(`^AA_VAULT=${vaultDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(chiefEnv, new RegExp(`^AA_VAULT=${vaultDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.doesNotMatch(coreEnv, /^PLAYWRIGHT_BROWSERS_PATH=/m, "core.env must not include Chief-only PLAYWRIGHT_BROWSERS_PATH");

  // 2. Attack test: malicious shell command substitution inside chief.env MUST NOT execute when loaded by anywhereai-supervise
  const supPath = path.join(rootDir, "bin", "anywhereai-supervise");
  const supSrc = fs.readFileSync(supPath, "utf8");
  assert.doesNotMatch(supSrc, /\.\s+"\$STATE_DIR\/(?:core|chief)\.env"/, "anywhereai-supervise must NEVER shell-source env files");
  const fnStart = supSrc.indexOf("load_env_file_safe()");
  const fnEnd = supSrc.indexOf("\nrun_as_target()", fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnBody = supSrc.slice(fnStart, fnEnd);

  const pwn1 = path.join(tmpDir, "pwn-cmdsub");
  const pwn2 = path.join(tmpDir, "pwn-backtick");
  const evilEnv = path.join(tmpDir, "evil.env");
  fs.writeFileSync(
    evilEnv,
    `SAFE=hello\nEVIL1=$(touch ${pwn1})\nEVIL2=\`touch ${pwn2}\`\nQUOTED="value $(touch ${pwn1})"\n`,
    { mode: 0o600 },
  );
  const loadRes = spawnSync(
    "bash",
    ["-c", `${fnBody}\nload_env_file_safe ${JSON.stringify(evilEnv)}\nprintf '%s|%s|%s\\n' "$SAFE" "$EVIL1" "$EVIL2"`],
    { encoding: "utf8" },
  );
  assert.equal(loadRes.status, 0, loadRes.stderr);
  assert.equal(fs.existsSync(pwn1), false, "command substitution $(...) inside env file MUST NOT execute");
  assert.equal(fs.existsSync(pwn2), false, "backtick command substitution inside env file MUST NOT execute");
  assert.equal(loadRes.stdout.trim(), `hello|$(touch ${pwn1})|\`touch ${pwn2}\``);

  // 3. Upgrade migration test: legacy $DATA_DIR/vault + loose core.env (0640) -> migrates to sibling vaultDir & re-locks 0600/0700
  spawnSync("bash", [ctlPath, "stop", "all"], { encoding: "utf8" });
  fs.rmSync(vaultDir, { recursive: true, force: true });
  const legacyVault = path.join(dataDir, "vault");
  fs.mkdirSync(legacyVault, { recursive: true });
  fs.writeFileSync(path.join(legacyVault, "migrated-note.md"), "# Kept across upgrade\n");
  fs.writeFileSync(path.join(stateDir, "core.env"), coreEnv.replace(vaultDir, legacyVault) + "PLAYWRIGHT_BROWSERS_PATH=/legacy\n");
  fs.chmodSync(path.join(stateDir, "core.env"), 0o640);
  fs.chmodSync(dataDir, 0o750);

  const upRes = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--bundle", bundleDir, "--intranet", "--advertise-host", "10.0.0.5", "--port", String(port), "--without-browser", "--service-manager", "supervisor", "--print-json"],
    { cwd: REPO_ROOT, env, encoding: "utf8" },
  );
  assert.equal(upRes.status, 0, `upgrade failed:\nstdout=${upRes.stdout}\nstderr=${upRes.stderr}`);
  assert.equal(fs.existsSync(path.join(vaultDir, "migrated-note.md")), true, "legacy vault docs must migrate to sibling VAULT_DIR");
  assert.equal(fs.existsSync(legacyVault), false, "legacy $DATA_DIR/vault must be removed after migration");
  assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700, "DATA_DIR must be locked to 0700 after migration");
  assert.equal(fs.statSync(path.join(stateDir, "core.env")).mode & 0o777, 0o600, "core.env must be re-locked to 0600 on upgrade");
  assert.doesNotMatch(fs.readFileSync(path.join(stateDir, "core.env"), "utf8"), /^PLAYWRIGHT_BROWSERS_PATH=/m);
});

test("Gate 3: static & generated systemd units and ops scripts enforce strict group isolation and InaccessiblePaths", () => {
  const coreUnit = fs.readFileSync(path.join(REPO_ROOT, "ops", "anywhereai-core.service"), "utf8");
  const chiefUnit = fs.readFileSync(path.join(REPO_ROOT, "ops", "anywhereai-chief.service"), "utf8");
  const confVault = fs.readFileSync(path.join(REPO_ROOT, "ops", "configure-vault.sh"), "utf8");
  const instRel = fs.readFileSync(path.join(REPO_ROOT, "ops", "install-release.sh"), "utf8");
  const instSrv = fs.readFileSync(INSTALL_SCRIPT, "utf8");

  assert.match(coreUnit, /^Group=anywhereai$/m);
  assert.match(coreUnit, /^SupplementaryGroups=anywhereai-vault$/m);
  assert.match(coreUnit, /^InaccessiblePaths=.*-\/etc\/anywhereai/m);
  assert.match(coreUnit, /^CapabilityBoundingSet=$/m);
  assert.match(coreUnit, /^UMask=0077$/m);

  assert.match(chiefUnit, /^Group=anywhereai-chief$/m);
  assert.match(chiefUnit, /^SupplementaryGroups=anywhereai-vault$/m);
  assert.match(chiefUnit, /^InaccessiblePaths=.*-\/etc\/anywhereai.*-\/var\/lib\/anywhereai\/data.*-\/var\/lib\/anywhereai\/run\/upgrader/m);
  assert.match(chiefUnit, /^CapabilityBoundingSet=$/m);

  assert.match(confVault, /^SupplementaryGroups=anywhereai-vault$/m);
  assert.doesNotMatch(confVault, /^Group=anywhereai-vault$/m);

  assert.match(instRel, /chown -R root:root "\$release"/);
  assert.match(instRel, /chmod -R a\+rX,go-w "\$release"/);

  assert.match(instSrv, /^Group=\$CHIEF_GROUP$/m);
  assert.match(instSrv, /^SupplementaryGroups=\$VAULT_GROUP$/m);
  assert.match(instSrv, /^InaccessiblePaths=-\$STATE_DIR.*-\$UPGRADER_SOCK_DIR/m);
  assert.match(instSrv, /core\|chief\|caddy\|ip-renew\|upgrader\) ;;/);
  assert.match(instSrv, /staged-\*\)\s*continue\s*;;/);
  assert.doesNotMatch(instSrv, /chmod o\+rx "\$STATE_DIR"/);
});
