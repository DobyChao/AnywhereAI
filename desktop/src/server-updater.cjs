"use strict";

/**
 * Desktop-driven Remote Server Auto-Upgrader over SSH.
 *
 * Reuses `server-provisioner.cjs`'s hardened SSH machinery (alias / keyFile / keyPaste / password /
 * ssh-agent, SSH_ASKPASS, host-key change protection, secret scrubbing) and uploads the bundled
 * `ops/upgrade-server.sh` script to execute a backup-first, rollback-safe server upgrade with
 * real-time progress streaming back to the Desktop UI.
 *
 * Does NOT touch `desktop/src/setup.cjs`, `ops/install-server.sh`, or `server/core/src/http/server.ts`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const {
  validateServerInput,
  checkHostKeyFingerprint,
  classifySshError,
  scrubSecrets,
  runSshCommand,
  uploadFileToServer,
} = require("./server-provisioner.cjs");
const { isNewerVersion, compareSemver } = require("./updater.cjs");
const { DEFAULT_RELEASES_PAGE_URL, normalizeMirrorPrefix } = require("./release-config.cjs");

const NEEDS_AUTH_ERROR_CODES = new Set([
  "E_SSH_AUTH",
  "E_SSH_SUDO",
  "E_SSH_CONFIG_REQUIRED",
  "E_SSH_KEY_MISSING",
  "E_SSH_KEY_PERMS",
  "E_SSH_KEY_FORMAT",
  "E_SSH_KEY_UNREADABLE",
  "E_SSH_PASSWORD_REQUIRED",
]);

function isNeedsAuthErrorCode(code) {
  return typeof code === "string" && NEEDS_AUTH_ERROR_CODES.has(code);
}

function isLoopbackHost(host) {
  const h = String(host || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function shellQuote(s) {
  return "'" + String(s ?? "").replace(/'/g, "'\\''") + "'";
}

function parseKeyValueOutput(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const idx = rawLine.indexOf("=");
    if (idx <= 0) continue;
    const k = rawLine.slice(0, idx).trim();
    const v = rawLine.slice(idx + 1).trim();
    if (/^AA_[A-Z0-9_]+$/.test(k)) out[k] = v;
  }
  return out;
}

/** Parse one `AA_UPGRADE_PROGRESS phase=... pct=... msg=...` stderr line emitted by `ops/upgrade-server.sh`. */
function parseUpgradeProgressLine(line) {
  const m = /^AA_UPGRADE_PROGRESS\s+phase=([a-z0-9_-]+)\s+pct=(\d+)\s+msg=(.*)$/.exec(String(line || "").trim());
  if (!m) return null;
  return {
    phase: m[1],
    percent: Math.max(0, Math.min(100, Number(m[2]) || 0)),
    message: m[3].trim(),
  };
}

/** Parse the final JSON object printed on stdout by `ops/upgrade-server.sh`. */
function parseUpgradeResultJson(stdout) {
  const lines = String(stdout || "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.ok === "boolean") return parsed;
    } catch {
      /* continue scanning */
    }
  }
  return null;
}

function resolveBundledUpgradeScriptPath({ isPackaged = false, resourcesPath = "", devRoot = "" } = {}) {
  const candidates = [
    ...(isPackaged && resourcesPath ? [path.join(resourcesPath, "ops", "upgrade-server.sh")] : []),
    ...(devRoot ? [path.join(devRoot, "ops", "upgrade-server.sh")] : []),
    path.resolve(__dirname, "..", "..", "ops", "upgrade-server.sh"),
  ];
  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return null;
}

const INSPECT_SERVER_SCRIPT = [
  'ROOT="${AA_INSTALL_ROOT:-/opt/anywhereai}";',
  'STATE_DIR="${AA_STATE_DIR:-/etc/anywhereai}";',
  'DATA_DIR="${AA_DATA_DIR:-/var/lib/anywhereai/data}";',
  'BACKUP_ROOT="${AA_BACKUP_DIR:-/var/lib/anywhereai/backups}";',
  'RUN_DIR="${AA_RUN_DIR:-/var/lib/anywhereai/run}";',
  'echo AA_OS=$(uname -s 2>/dev/null || echo unknown);',
  'echo AA_ARCH=$(uname -m 2>/dev/null || echo unknown);',
  'echo AA_INSTALLED=$(test -e "$ROOT/current" && echo 1 || echo 0);',
  'HAS_SYS=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0);',
  'SM=$([ "$HAS_SYS" = 1 ] && echo systemd || echo supervisor);',
  'echo AA_SERVICE_MANAGER=$SM;',
  'CUR_VER="";',
  'if [ -f "$ROOT/current/RELEASE_MANIFEST.json" ]; then CUR_VER=$(sed -n "s/.*\\"version\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$ROOT/current/RELEASE_MANIFEST.json" 2>/dev/null | head -n 1 || true); fi;',
  'if [ -z "$CUR_VER" ] && [ -f "$ROOT/current/packages/core/package.json" ]; then CUR_VER=$(sed -n "s/.*\\"version\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$ROOT/current/packages/core/package.json" 2>/dev/null | head -n 1 || true); fi;',
  'echo AA_VERSION=${CUR_VER:-unknown};',
  'MIG_COUNT=0; LATEST_MIG="";',
  'if [ -d "$ROOT/current/packages/core/migrations" ]; then MIG_COUNT=$(ls -1 "$ROOT/current/packages/core/migrations"/*.sql 2>/dev/null | wc -l | tr -d "[:space:]"); LATEST_MIG=$(ls -1 "$ROOT/current/packages/core/migrations"/*.sql 2>/dev/null | sort | tail -n 1 | xargs -r basename 2>/dev/null || true); fi;',
  'echo AA_MIGRATION_COUNT=${MIG_COUNT:-0};',
  'echo AA_LATEST_MIGRATION=$LATEST_MIG;',
  'echo AA_DISK_FREE_MB=$(df -Pm "$ROOT" 2>/dev/null | awk "NR==2{print \\$4}" || df -Pm / 2>/dev/null | awk "NR==2{print \\$4}" || echo 0);',
  'PG_MB=0; if [ -d "$DATA_DIR/pg" ]; then PG_MB=$(du -sm "$DATA_DIR/pg" 2>/dev/null | awk "{print \\$1}" || echo 0); fi;',
  'echo AA_PG_MB=${PG_MB:-0};',
  'DB_MODE=none; if grep -q "^DATABASE_URL=." "$STATE_DIR/core.env" 2>/dev/null; then DB_MODE=external; elif [ -d "$DATA_DIR/pg/data" ]; then DB_MODE=embedded; fi;',
  'echo AA_DB_MODE=$DB_MODE;',
  'AA_PORT=$(sed -n "s/^AA_PORT=//p" "$STATE_DIR/core.env" 2>/dev/null | head -n 1 | tr -d "\\r" || true); AA_PORT=${AA_PORT:-8787};',
  'echo AA_PORT=$AA_PORT;',
  'if [ "$SM" = systemd ]; then echo AA_CORE_STATUS=$(systemctl is-active anywhereai-core 2>/dev/null || echo inactive); echo AA_CHIEF_STATUS=$(systemctl is-active anywhereai-chief 2>/dev/null || echo inactive); else CHK() { F="$RUN_DIR/$1.sup.pid"; if [ -s "$F" ] && kill -0 "$(cat "$F" 2>/dev/null)" 2>/dev/null; then echo active; else echo inactive; fi; }; echo AA_CORE_STATUS=$(CHK core); echo AA_CHIEF_STATUS=$(CHK chief); fi;',
  'HEALTH=$(curl -fsS --max-time 3 --noproxy "*" "http://127.0.0.1:${AA_PORT}/healthz" >/dev/null 2>&1 && echo 1 || echo 0);',
  'echo AA_HEALTH_OK=$HEALTH;',
  'ACTIVE_SESS=0;',
  'TOK=$(sed -n "s/^AA_ADMIN_TOKEN=//p" "$STATE_DIR/core.env" 2>/dev/null | head -n 1 | tr -d "\\r" || true);',
  'if [ -n "$TOK" ]; then SJ=$(printf \'header = "authorization: Bearer %s"\\n\' "$TOK" | curl -fsS --max-time 3 --noproxy "*" -K - "http://127.0.0.1:${AA_PORT}/api/v1/sessions?state=running&limit=20" 2>/dev/null || true); if [ -n "$SJ" ]; then ACTIVE_SESS=$(printf "%s" "$SJ" | grep -o "\\"id\\"[[:space:]]*:" | wc -l | tr -d "[:space:]"); fi; fi;',
  'echo AA_ACTIVE_SESSIONS=${ACTIVE_SESS:-0};',
  'BACKUP_CNT=$(ls -1d "$BACKUP_ROOT"/upgrade-* 2>/dev/null | wc -l | tr -d "[:space:]" || echo 0);',
  'echo AA_BACKUP_COUNT=${BACKUP_CNT:-0};',
  'echo AA_HAS_CHIEF=$(test -f "$STATE_DIR/chief.env" && echo 1 || echo 0);',
].join(" ");

function buildSshContextCommand(cfg, remoteCmd, { useSudo = true } = {}) {
  if (!useSudo) return { cmd: `sh -c ${shellQuote(remoteCmd)}`, stdinData: null };
  if (cfg.sudoPassword) {
    return {
      cmd: `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(remoteCmd)} </dev/null; elif sudo -n true >/dev/null 2>&1; then sudo -n sh -c ${shellQuote(remoteCmd)} </dev/null; else sudo -S -p '' sh -c ${shellQuote(remoteCmd)}; fi`,
      stdinData: cfg.sudoPassword + "\n",
    };
  }
  return {
    cmd: `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(remoteCmd)}; else sudo -n sh -c ${shellQuote(remoteCmd)}; fi`,
    stdinData: null,
  };
}

function extractHostname(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    let candidate = s;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      // Bracket bare IPv6 literals (e.g. "2001:db8::1") before parsing with URL
      if (!candidate.startsWith("[") && (candidate.match(/:/g) || []).length >= 2 && !candidate.includes("/")) {
        candidate = `https://[${candidate}]`;
      } else {
        candidate = `https://${candidate}`;
      }
    }
    const u = new URL(candidate);
    const h = u.hostname.replace(/^\[|\]$/g, "").trim().toLowerCase();
    return h || null;
  } catch {
    return null;
  }
}

/**
 * Verify that an SSH input's target host/alias actually corresponds to the connected remote server URL.
 * Prevents read-only inspect/testing of another host from poisoning `managedServer.url`.
 */
function inputMatchesRemoteServer(input, serverUrl, sshHosts = []) {
  const activeHost = extractHostname(serverUrl);
  if (!activeHost || isLoopbackHost(activeHost) || !input || typeof input !== "object") return false;
  const hostsList = Array.isArray(sshHosts) ? sshHosts : [];
  if (input.authMode === "alias" && typeof input.sshAlias === "string" && input.sshAlias.trim()) {
    const wantAlias = input.sshAlias.trim().toLowerCase();
    if (wantAlias === activeHost) return true;
    const entry = hostsList.find((h) => typeof h?.alias === "string" && h.alias.trim().toLowerCase() === wantAlias);
    return Boolean(entry && extractHostname(entry.hostName) === activeHost);
  }
  const inputHost = extractHostname(input.host);
  return Boolean(inputHost && inputHost === activeHost);
}

/**
 * Determine whether the currently connected remote server can be inspected & upgraded
 * automatically over SSH without prompting for a password.
 *
 * Safety invariants:
 * - Fail closed when `serverUrl` is missing/loopback or an alias cannot be matched to `activeHost`.
 * - Never reuse a saved `managedServer` whose URL belongs to a different server than `serverUrl`.
 * - Never mark a keyless `keyFile` entry as auto-ready.
 */
function resolveAutoSshCandidate({ managedServer = null, serverUrl = null, sshHosts = [] } = {}) {
  const activeHost = extractHostname(serverUrl);
  if (!activeHost || isLoopbackHost(activeHost)) {
    return {
      ready: false,
      source: null,
      reason: "no_ssh_config",
      input: null,
      label: null,
    };
  }
  const hostsList = Array.isArray(sshHosts) ? sshHosts : [];

  const findSshConfigMatch = (targetHost) => {
    if (!targetHost) return null;
    const want = String(targetHost).trim().toLowerCase();
    return (
      hostsList.find((h) => extractHostname(h?.hostName) === want) ||
      hostsList.find((h) => typeof h?.alias === "string" && h.alias.trim().toLowerCase() === want) ||
      null
    );
  };

  let managedMatchesActive = false;
  if (managedServer && typeof managedServer === "object") {
    const managedUrlHost = extractHostname(managedServer.url);
    const managedHost = extractHostname(managedServer.host);
    if (managedUrlHost && !isLoopbackHost(managedUrlHost)) {
      managedMatchesActive = managedUrlHost === activeHost;
    } else if (managedHost && !isLoopbackHost(managedHost)) {
      managedMatchesActive = managedHost === activeHost;
    } else if (managedServer.authMode === "alias" && managedServer.sshAlias) {
      const aliasName = String(managedServer.sshAlias).trim().toLowerCase();
      const aliasEntry = hostsList.find((h) => typeof h?.alias === "string" && h.alias.trim().toLowerCase() === aliasName);
      managedMatchesActive = Boolean(aliasEntry && extractHostname(aliasEntry.hostName) === activeHost);
    }
  }

  if (managedMatchesActive) {
    if (managedServer.authMode === "alias" && typeof managedServer.sshAlias === "string" && managedServer.sshAlias.trim()) {
      const alias = managedServer.sshAlias.trim();
      return {
        ready: true,
        source: "managed",
        input: { authMode: "alias", sshAlias: alias },
        label: alias,
      };
    }
    if (
      (managedServer.authMode === "keyFile" || (!managedServer.authMode && managedServer.keyPath)) &&
      typeof managedServer.host === "string" &&
      managedServer.host.trim() &&
      typeof managedServer.keyPath === "string" &&
      managedServer.keyPath.trim()
    ) {
      const host = managedServer.host.trim();
      const user = typeof managedServer.user === "string" && managedServer.user.trim() ? managedServer.user.trim() : "root";
      const port = Number(managedServer.port) > 0 ? Math.floor(Number(managedServer.port)) : 22;
      return {
        ready: true,
        source: "managed",
        input: {
          authMode: "keyFile",
          host,
          user,
          port,
          keyPath: managedServer.keyPath.trim(),
        },
        label: `${user}@${host}`,
      };
    }
    // Saved managedServer used password auth or lacks keyPath — try an ~/.ssh/config alias match before asking.
    const fallbackMatch = findSshConfigMatch(activeHost || managedServer.host);
    if (fallbackMatch?.alias) {
      return {
        ready: true,
        source: "ssh-config",
        input: { authMode: "alias", sshAlias: String(fallbackMatch.alias).trim() },
        label: String(fallbackMatch.alias).trim(),
      };
    }
    const hostLabel = managedServer.host
      ? `${managedServer.user || "root"}@${managedServer.host}`
      : activeHost;
    return {
      ready: false,
      source: "managed",
      reason: managedServer.authMode === "password" ? "password_required" : "no_ssh_config",
      input: null,
      label: hostLabel || null,
    };
  }

  const configMatch = findSshConfigMatch(activeHost);
  if (configMatch?.alias) {
    const alias = String(configMatch.alias).trim();
    return {
      ready: true,
      source: "ssh-config",
      input: { authMode: "alias", sshAlias: alias },
      label: alias,
    };
  }

  return {
    ready: false,
    source: null,
    reason: "no_ssh_config",
    input: null,
    label: activeHost || null,
  };
}

const INTERNAL_AUTO_CALL = Symbol("internalAutoCall");

function createServerUpdater(deps = {}) {
  const {
    app,
    setup,
    appUpdater,
    onProgress,
    onStateChange,
    hooks = {},
  } = deps;

  let activeManualAbort = null;
  let activeAutoRun = null; // { id, ctl, promise }
  let currentAutoRunId = 0;
  let upgrading = false;
  let inspectingRunId = 0;
  let autoStateServerUrl = null;

  const makeIdleAutoState = () => ({
    phase: "idle", // idle | inspecting | upgrading | done | needs_auth | needs_force | error
    fromVersion: null,
    toVersion: null,
    target: null,
    progress: null,
    result: null,
    error: null,
    activeSessionsCount: 0,
    alreadyUpToDate: false,
    updatedAt: null,
  });

  let autoState = makeIdleAutoState();

  const getAutoState = () => ({
    ...autoState,
    progress: autoState.progress ? { ...autoState.progress } : null,
    result: autoState.result ? { ...autoState.result } : null,
    error: autoState.error ? { ...autoState.error } : null,
  });

  const emitState = () => {
    try {
      onStateChange?.(getAutoState());
    } catch {
      /* ignore listener errors */
    }
  };

  const setAutoState = (patch, serverUrlHint) => {
    if (serverUrlHint !== undefined) {
      autoStateServerUrl = serverUrlHint;
    }
    autoState = {
      ...autoState,
      ...patch,
      updatedAt: Date.now(),
    };
    emitState();
  };

  const emitProgressOnly = (evt) => {
    try {
      onProgress?.(evt);
    } catch {
      /* ignore listener errors */
    }
  };

  const emitProgress = (evt) => {
    // Only mutate autoState.progress while actively upgrading so trailing logs/events never overwrite terminal states.
    if (evt && evt.phase !== "log" && evt.phase !== "done" && evt.phase !== "error" && autoState.phase === "upgrading") {
      autoState = {
        ...autoState,
        progress: { ...evt },
        updatedAt: Date.now(),
      };
      emitState();
    }
    emitProgressOnly(evt);
  };

  function maybeResetStaleAutoState({ mode, connected, serverUrl, latestVersion }) {
    if (isUpgrading() || autoState.phase === "idle") return;
    const normUrl = typeof serverUrl === "string" && serverUrl.trim() ? serverUrl.trim() : null;
    const serverChanged = Boolean(autoStateServerUrl && normUrl && autoStateServerUrl !== normUrl);
    const newerReleaseArrived = Boolean(
      autoState.phase === "done" &&
      latestVersion &&
      autoState.toVersion &&
      isNewerVersion(latestVersion, autoState.toVersion),
    );
    if (mode !== "remote" || !connected || serverChanged || newerReleaseArrived) {
      autoState = makeIdleAutoState();
      autoStateServerUrl = null;
      emitState();
    }
  }

  function persistManagedServerIfSafe(input, serverUrl, sshHosts = []) {
    if (!setup?.saveManagedServer || !input || typeof input !== "object") return;
    if (input.authMode === "keyPaste") return; // never persist pasted key mode
    if (!inputMatchesRemoteServer(input, serverUrl, sshHosts)) return;
    const hasCoords = Boolean(
      (input.authMode === "alias" && typeof input.sshAlias === "string" && input.sshAlias.trim()) ||
      (input.authMode === "keyFile" && typeof input.host === "string" && input.host.trim() && typeof input.keyPath === "string" && input.keyPath.trim()) ||
      (input.authMode === "password" && typeof input.host === "string" && input.host.trim()),
    );
    if (!hasCoords) return;
    try {
      setup.saveManagedServer({
        authMode: input.authMode,
        ...(input.authMode === "alias"
          ? { sshAlias: input.sshAlias }
          : {
              host: input.host,
              ...(input.user ? { user: input.user } : {}),
              ...(input.port ? { port: input.port } : {}),
              ...(input.authMode === "keyFile" && input.keyPath ? { keyPath: input.keyPath } : {}),
            }),
        url: serverUrl,
      });
    } catch {
      /* best-effort persistence */
    }
  }

  function resolveSshInput(rawInput = {}) {
    const raw = rawInput && typeof rawInput === "object" ? rawInput : {};
    const hasExplicitTarget = Boolean(
      (typeof raw.sshAlias === "string" && raw.sshAlias.trim()) ||
      (typeof raw.host === "string" && raw.host.trim()) ||
      raw.authMode,
    );
    const managed = !hasExplicitTarget ? (setup?.getManagedServer?.() || null) : null;
    const merged = { ...(managed || {}), ...raw };

    if (!merged.authMode) {
      if (merged.sshAlias) merged.authMode = "alias";
      else if (merged.keyContent) merged.authMode = "keyPaste";
      else if (merged.keyPath) merged.authMode = "keyFile";
      else if (merged.password) merged.authMode = "password";
    }

    // Strip mutually exclusive target/credential fields to prevent stale cross-mode contamination
    if (merged.authMode === "alias") {
      delete merged.host;
      delete merged.keyPath;
      delete merged.keyContent;
    } else if (merged.authMode === "keyFile") {
      delete merged.sshAlias;
      delete merged.keyContent;
      delete merged.password;
    } else if (merged.authMode === "keyPaste") {
      delete merged.sshAlias;
      delete merged.keyPath;
      delete merged.password;
    } else if (merged.authMode === "password") {
      delete merged.sshAlias;
      delete merged.keyPath;
      delete merged.keyContent;
    }
    return merged;
  }

  async function getServerContext() {
    let status = null;
    try {
      status = await setup?.status?.();
    } catch {
      status = null;
    }
    const managedServer = setup?.getManagedServer?.() || status?.managedServer || null;
    const updaterState = appUpdater?.getState?.() || null;
    const mode = status?.mode || null;
    const connected = Boolean(status?.hub?.url);
    // Never fall back to loopback `status.hub.url` as remote server URL!
    const serverUrl = mode === "remote" ? (status?.serverUrl || null) : (status?.serverUrl || status?.hub?.url || null);
    const sshHosts = Array.isArray(status?.sshHosts) ? status.sshHosts : [];
    const latestVersion = updaterState?.serverManifest?.version || updaterState?.latestVersion || null;
    maybeResetStaleAutoState({ mode, connected, serverUrl, latestVersion });
    const autoCandidate = mode === "remote" && connected
      ? resolveAutoSshCandidate({ managedServer, serverUrl, sshHosts })
      : { ready: false, source: null, reason: mode === "local" ? "local_mode" : "disconnected", input: null, label: null };
    return {
      mode,
      connected,
      serverUrl,
      managedServer,
      sshHosts,
      sshKeys: Array.isArray(status?.sshKeys) ? status.sshKeys : [],
      latestServerRelease: updaterState?.serverManifest || null,
      latestVersion: updaterState?.latestVersion || null,
      upgrading: isUpgrading(),
      canAutoSsh: Boolean(autoCandidate.ready),
      autoSshLabel: autoCandidate.label || null,
      autoSshReason: autoCandidate.ready ? null : (autoCandidate.reason || null),
      autoState: getAutoState(),
    };
  }

  async function ensureLatestServerManifest(mirrorPrefix) {
    const safeMirror = normalizeMirrorPrefix(mirrorPrefix || "");
    let manifest = appUpdater?.getLatestManifest?.() || null;
    if (!manifest) {
      await appUpdater?.check?.({ silent: true, ...(safeMirror ? { mirrorPrefix: safeMirror } : {}) });
      manifest = appUpdater?.getLatestManifest?.() || null;
    }
    // Fail closed: never execute unsigned third-party mirror server payloads as root!
    if (manifest?.manifestTrust === "mirror-unsigned") {
      return null;
    }
    return manifest;
  }

  async function inspectServer(rawInput = {}, opts = {}) {
    const input = resolveSshInput(rawInput);
    const safeMirror = normalizeMirrorPrefix(input.mirror || "");
    const runFn = hooks.runSshCommand || runSshCommand;
    const res = await runFn(
      { ...input, command: INSPECT_SERVER_SCRIPT, sudo: true, timeoutSec: 30 },
      { ...hooks, homeDir: hooks.homeDir || app?.getPath?.("home") || os.homedir(), ...(opts?.signal ? { signal: opts.signal } : {}) },
    );

    if (!res.ok && !String(res.stdout || "").includes("AA_INSTALLED=")) {
      const code = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      const err = new Error(code);
      err.code = code;
      err.detail = scrubSecrets(res.stderr || res.stdout || "SSH inspect failed").slice(0, 600);
      throw err;
    }

    const kv = parseKeyValueOutput(res.stdout);
    const archRaw = kv.AA_ARCH || "";
    const serverArch = archRaw === "aarch64" || archRaw === "arm64" ? "linux-arm64" : "linux-x64";
    const currentVersion = kv.AA_VERSION && kv.AA_VERSION !== "unknown" ? kv.AA_VERSION : null;
    const currentMigrations = Number(kv.AA_MIGRATION_COUNT || 0) || 0;
    const currentLatestMig = kv.AA_LATEST_MIGRATION || null;

    const manifest = await ensureLatestServerManifest(safeMirror);
    const latestVersion = manifest?.version || null;
    const serverAsset = manifest?.server?.[serverArch] || null;
    const targetMigrationCount = typeof manifest?.server?.migrationCount === "number" ? manifest.server.migrationCount : null;
    const targetLatestMig = manifest?.server?.latestMigration || null;

    const updateAvailable = Boolean(
      latestVersion && (!currentVersion || isNewerVersion(latestVersion, currentVersion)),
    );
    const hasNewMigrations = Boolean(
      (targetMigrationCount !== null && targetMigrationCount > currentMigrations) ||
        (targetLatestMig && currentLatestMig && targetLatestMig !== currentLatestMig),
    );

    // Only persist non-sensitive SSH coordinates after verified installed remote inspection matching active serverUrl
    if (!opts?.signal?.aborted && kv.AA_INSTALLED === "1" && rawInput && (rawInput.host || rawInput.sshAlias)) {
      try {
        const st = await setup?.status?.();
        if (st?.mode === "remote" && st?.serverUrl) {
          persistManagedServerIfSafe(input, st.serverUrl, st.sshHosts);
        }
      } catch { /* ignore */ }
    }

    return {
      ok: true,
      target: res.target,
      installed: kv.AA_INSTALLED === "1",
      os: kv.AA_OS || "Linux",
      arch: archRaw || "x86_64",
      serverArch,
      serviceManager: kv.AA_SERVICE_MANAGER === "systemd" ? "systemd" : "supervisor",
      currentVersion,
      latestVersion,
      tag: manifest?.tag || null,
      releaseNotes: manifest?.releaseNotes || "",
      releaseUrl: manifest?.releaseUrl || DEFAULT_RELEASES_PAGE_URL,
      updateAvailable,
      alreadyUpToDate: Boolean(currentVersion && latestVersion && compareSemver(currentVersion, latestVersion) >= 0),
      dbMode: kv.AA_DB_MODE || "embedded",
      diskFreeMb: Number(kv.AA_DISK_FREE_MB || 0) || 0,
      pgDataMb: Number(kv.AA_PG_MB || 0) || 0,
      activeSessionsCount: Number(kv.AA_ACTIVE_SESSIONS || 0) || 0,
      backupCount: Number(kv.AA_BACKUP_COUNT || 0) || 0,
      coreStatus: kv.AA_CORE_STATUS || "unknown",
      chiefStatus: kv.AA_CHIEF_STATUS || "unknown",
      hasChief: kv.AA_HAS_CHIEF === "1",
      healthOk: kv.AA_HEALTH_OK === "1",
      currentMigrations,
      targetMigrationCount,
      hasNewMigrations,
      bundleAsset: serverAsset
        ? {
            filename: serverAsset.filename,
            url: serverAsset.url,
            size: serverAsset.size || 0,
            sha256: serverAsset.sha256 || null,
          }
        : null,
    };
  }

  async function upgradeServer(rawInput = {}, internalOpts = null) {
    const isInternalAuto = Boolean(internalOpts && internalOpts[INTERNAL_AUTO_CALL]);
    if (upgrading || (!isInternalAuto && (inspectingRunId !== 0 || (activeAutoRun && !activeAutoRun.ctl.signal.aborted)))) {
      const err = new Error("E_SERVER_UPGRADE_IN_PROGRESS");
      err.code = "E_SERVER_UPGRADE_IN_PROGRESS";
      throw err;
    }
    if (rawInput?.confirmed !== true) {
      const err = new Error("E_CONFIRMATION_REQUIRED");
      err.code = "E_CONFIRMATION_REQUIRED";
      throw err;
    }

    const input = resolveSshInput(rawInput);
    const safeMirror = normalizeMirrorPrefix(input.mirror || "");
    const homeDir = hooks.homeDir || app?.getPath?.("home") || os.homedir();
    const scriptPath =
      hooks.upgradeScriptPath ||
      resolveBundledUpgradeScriptPath({
        isPackaged: Boolean(app?.isPackaged),
        resourcesPath: process.resourcesPath || "",
      });
    if (!scriptPath || !fs.existsSync(scriptPath)) {
      const err = new Error("E_UPGRADE_SCRIPT_MISSING");
      err.code = "E_UPGRADE_SCRIPT_MISSING";
      err.detail = "Bundled ops/upgrade-server.sh not found.";
      throw err;
    }

    upgrading = true;
    const ctl = isInternalAuto && internalOpts.ctl ? internalOpts.ctl : new AbortController();
    if (!isInternalAuto) {
      activeManualAbort = ctl;
    }
    const owningAutoRunId = isInternalAuto ? internalOpts[INTERNAL_AUTO_CALL] : null;
    const canMutateState = () => !isInternalAuto || owningAutoRunId === currentAutoRunId;

    const targetLabel =
      input.sshAlias ||
      (input.host ? `${input.user || "root"}@${input.host}` : null) ||
      autoState.target;
    if (canMutateState()) {
      setAutoState(
        {
          phase: "upgrading",
          target: targetLabel,
          fromVersion: isInternalAuto ? autoState.fromVersion : null,
          toVersion: String(input.targetVersion || (isInternalAuto ? autoState.toVersion : "") || "").trim() || null,
          progress: { phase: "preflight", percent: 3, message: "Connecting to server and verifying SSH host..." },
          error: null,
          result: null,
          activeSessionsCount: 0,
          alreadyUpToDate: false,
        },
        isInternalAuto ? internalOpts.serverUrl : undefined,
      );
    }

    try {
      if (ctl.signal.aborted) {
        if (canMutateState()) {
          autoState = makeIdleAutoState();
          autoStateServerUrl = null;
          emitState();
        }
        return {
          ok: false,
          canceled: true,
          code: "E_SERVER_UPGRADE_CANCELED",
          message: "Server upgrade canceled",
          rolledBack: false,
          rollbackHealthy: false,
        };
      }

      emitProgressOnly({ phase: "preflight", percent: 3, message: "Connecting to server and verifying SSH host..." });

      const manifest = await ensureLatestServerManifest(safeMirror);
      const targetVersion = String(input.targetVersion || manifest?.version || "").trim();
      const targetArch = input.serverArch === "linux-arm64" ? "linux-arm64" : "linux-x64";
      const asset = manifest?.server?.[targetArch] || null;
      const bundleUrl = String(input.bundleUrl || asset?.url || "").trim();
      const bundleSha256 = String(input.bundleSha256 || asset?.sha256 || "").trim();

      if (ctl.signal.aborted) {
        if (canMutateState()) {
          autoState = makeIdleAutoState();
          autoStateServerUrl = null;
          emitState();
        }
        return {
          ok: false,
          canceled: true,
          code: "E_SERVER_UPGRADE_CANCELED",
          message: "Server upgrade canceled",
          rolledBack: false,
          rollbackHealthy: false,
        };
      }

      // Upload verified local upgrade-server.sh to a unique remote temp file
      const runId = crypto.randomBytes(6).toString("hex");
      const remoteScript = `/tmp/aa-upgrade-${runId}.sh`;
      const uploadFn = hooks.uploadFileToServer || uploadFileToServer;
      await uploadFn(
        { ...input, localPath: scriptPath, remotePath: remoteScript, timeoutSec: 60 },
        { ...hooks, homeDir, signal: ctl.signal },
      );

      // Build safe CLI args (all quoted via shellQuote; zero secrets in argv!)
      const flagParts = ["--print-json"];
      if (bundleUrl) flagParts.push("--bundle", shellQuote(bundleUrl));
      if (bundleSha256) flagParts.push("--sha256", shellQuote(bundleSha256));
      if (targetVersion) flagParts.push("--version", shellQuote(targetVersion));
      if (safeMirror) flagParts.push("--mirror", shellQuote(safeMirror));
      if (input.force === true) flagParts.push("--force");

      const remoteExec = `chmod 700 ${shellQuote(remoteScript)} && bash ${shellQuote(remoteScript)} ${flagParts.join(" ")}; RC=$?; rm -f ${shellQuote(remoteScript)} >/dev/null 2>&1 || true; exit $RC`;

      // Run with live stderr progress streaming when using real SSH (or hooks.runUpgradeCommand for tests)
      let result;
      if (typeof hooks.runUpgradeCommand === "function") {
        result = await hooks.runUpgradeCommand(
          { input, remoteScript, remoteExec, emitProgress },
          { signal: ctl.signal },
        );
      } else {
        result = await runStreamingSshUpgrade(input, remoteExec, {
          homeDir,
          signal: ctl.signal,
          onProgressLine: (line) => {
            const parsed = parseUpgradeProgressLine(line);
            if (parsed) {
              emitProgress(parsed);
            } else if (line.trim()) {
              emitProgressOnly({
                phase: "log",
                percent: -1,
                message: scrubSecrets(line.trim(), []).slice(0, 300),
              });
            }
          },
        });
      }

      if (ctl.signal.aborted) {
        if (canMutateState()) {
          autoState = makeIdleAutoState();
          autoStateServerUrl = null;
          emitState();
        }
        return {
          ok: false,
          canceled: true,
          code: "E_SERVER_UPGRADE_CANCELED",
          message: "Server upgrade canceled",
          rolledBack: false,
          rollbackHealthy: false,
        };
      }

      const parsedJson = parseUpgradeResultJson(result.stdout);
      if (parsedJson) {
        if (parsedJson.ok) {
          let activeRemoteUrl = isInternalAuto ? (internalOpts.serverUrl || null) : null;
          try {
            const st = await setup?.status?.();
            if (st?.mode === "remote" && st?.serverUrl) {
              activeRemoteUrl = st.serverUrl;
              persistManagedServerIfSafe(input, st.serverUrl, st.sshHosts);
            }
          } catch { /* ignore */ }
          const doneMsg = `Upgraded server from v${parsedJson.fromVersion} to v${parsedJson.toVersion}`;
          if (canMutateState()) {
            setAutoState(
              {
                phase: "done",
                fromVersion: parsedJson.fromVersion || autoState.fromVersion,
                toVersion: parsedJson.toVersion || targetVersion || autoState.toVersion,
                progress: { phase: "done", percent: 100, message: doneMsg },
                result: parsedJson,
                error: null,
                activeSessionsCount: 0,
                alreadyUpToDate: false,
              },
              activeRemoteUrl,
            );
          }
          emitProgressOnly({
            phase: "done",
            percent: 100,
            message: doneMsg,
          });
        } else {
          const failCode = parsedJson.code || "E_SERVER_UPGRADE_FAILED";
          const nextPhase =
            failCode === "E_SERVER_ACTIVE_SESSIONS"
              ? "needs_force"
              : isNeedsAuthErrorCode(failCode)
                ? "needs_auth"
                : "error";
          const parsedActiveMatch = failCode === "E_SERVER_ACTIVE_SESSIONS"
            ? /(\d+)\s+active/i.exec(String(parsedJson.message || ""))
            : null;
          const activeCnt = parsedActiveMatch ? Number(parsedActiveMatch[1]) || 1 : (failCode === "E_SERVER_ACTIVE_SESSIONS" ? Math.max(1, autoState.activeSessionsCount || 1) : 0);
          if (canMutateState()) {
            setAutoState({
              phase: nextPhase,
              progress: null,
              result: parsedJson,
              activeSessionsCount: activeCnt,
              error: {
                code: failCode,
                message: parsedJson.message || failCode,
                ...(parsedJson.detail ? { detail: parsedJson.detail } : {}),
              },
            });
          }
          emitProgressOnly({
            phase: "error",
            percent: 100,
            message: parsedJson.message || parsedJson.code || "Server upgrade failed",
          });
        }
        return parsedJson;
      }

      // Non-JSON exit (e.g. SSH dropped mid-upgrade)
      const errCode = classifySshError(result.stderr, result.stdout, "E_SERVER_UPGRADE_FAILED");
      const fallbackResult = {
        ok: false,
        code: errCode,
        message: "Server upgrade did not return a completion status",
        detail: scrubSecrets((result.stderr || result.stdout || "").slice(-800)),
        rolledBack: false,
        rollbackHealthy: false,
      };
      if (canMutateState()) {
        setAutoState({
          phase: isNeedsAuthErrorCode(errCode) ? "needs_auth" : "error",
          progress: null,
          result: fallbackResult,
          activeSessionsCount: 0,
          error: { code: errCode, message: fallbackResult.message, detail: fallbackResult.detail },
        });
      }
      emitProgressOnly({ phase: "error", percent: 100, message: fallbackResult.message });
      return fallbackResult;
    } catch (err) {
      if (ctl.signal.aborted) {
        if (canMutateState()) {
          autoState = makeIdleAutoState();
          autoStateServerUrl = null;
          emitState();
        }
        return {
          ok: false,
          canceled: true,
          code: "E_SERVER_UPGRADE_CANCELED",
          message: "Server upgrade canceled",
          rolledBack: false,
          rollbackHealthy: false,
        };
      }
      const errCode = typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_SERVER_UPGRADE_FAILED";
      if (canMutateState()) {
        setAutoState({
          phase: isNeedsAuthErrorCode(errCode) ? "needs_auth" : "error",
          progress: null,
          result: null,
          activeSessionsCount: 0,
          error: {
            code: errCode,
            message: String(err?.message || errCode).slice(0, 300),
            ...(typeof err?.detail === "string" && err.detail ? { detail: err.detail.slice(0, 600) } : {}),
          },
        });
      }
      throw err;
    } finally {
      upgrading = false;
      if (!isInternalAuto && activeManualAbort === ctl) activeManualAbort = null;
    }
  }

  async function autoUpgradeServer(opts = {}) {
    if (activeAutoRun && !activeAutoRun.ctl.signal.aborted) {
      return activeAutoRun.promise;
    }
    if (upgrading || inspectingRunId !== 0) {
      return { ok: false, inProgress: true, code: "E_SERVER_UPGRADE_IN_PROGRESS", state: getAutoState() };
    }

    const runId = ++currentAutoRunId;
    const autoCtl = new AbortController();
    const isActiveRun = () => runId === currentAutoRunId;
    const cancelReturn = () => {
      if (isActiveRun()) {
        autoState = makeIdleAutoState();
        autoStateServerUrl = null;
        emitState();
      }
      return { ok: false, canceled: true, code: "E_SERVER_UPGRADE_CANCELED", state: getAutoState() };
    };

    const runObj = { id: runId, ctl: autoCtl, promise: null };
    activeAutoRun = runObj;

    const promise = (async () => {
      const ctx = await getServerContext();
      if (autoCtl.signal.aborted) return cancelReturn();

      if (ctx.mode !== "remote" || !ctx.connected) {
        return {
          ok: true,
          skipped: true,
          reason: ctx.mode === "local" ? "local_mode" : "disconnected",
          state: getAutoState(),
        };
      }

      const candidate = resolveAutoSshCandidate({
        managedServer: ctx.managedServer,
        serverUrl: ctx.serverUrl,
        sshHosts: ctx.sshHosts,
      });

      if (!candidate.ready || !candidate.input) {
        const code = candidate.reason === "password_required" ? "E_SSH_AUTH" : "E_SSH_CONFIG_REQUIRED";
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "needs_auth",
              fromVersion: null,
              toVersion: ctx.latestVersion || null,
              target: candidate.label || null,
              progress: null,
              result: null,
              activeSessionsCount: 0,
              alreadyUpToDate: false,
              error: {
                code,
                message: candidate.reason === "password_required"
                  ? "SSH password is required to upgrade the remote server."
                  : "SSH connection details are required to upgrade the remote server.",
              },
            },
            ctx.serverUrl,
          );
        }
        return { ok: false, needsAuth: true, code, state: getAutoState() };
      }

      const safeMirror = normalizeMirrorPrefix(opts?.mirrorPrefix || opts?.mirror || appUpdater?.getState?.()?.mirrorPrefix || "");
      inspectingRunId = runId;
      if (isActiveRun()) {
        setAutoState(
          {
            phase: "inspecting",
            target: candidate.label || null,
            fromVersion: null,
            toVersion: ctx.latestVersion || null,
            progress: { phase: "preflight", percent: 5, message: "Inspecting remote server over SSH..." },
            result: null,
            error: null,
            activeSessionsCount: 0,
            alreadyUpToDate: false,
          },
          ctx.serverUrl,
        );
      }

      let insp;
      try {
        insp = await inspectServer(
          {
            ...candidate.input,
            ...(safeMirror ? { mirror: safeMirror } : {}),
          },
          { signal: autoCtl.signal },
        );
      } catch (err) {
        if (autoCtl.signal.aborted) return cancelReturn();
        const code = typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_SSH_UNREACHABLE";
        const needsAuth = isNeedsAuthErrorCode(code);
        if (isActiveRun()) {
          setAutoState(
            {
              phase: needsAuth ? "needs_auth" : "error",
              progress: null,
              result: null,
              activeSessionsCount: 0,
              error: {
                code,
                message: String(err?.message || code).slice(0, 300),
                ...(typeof err?.detail === "string" && err.detail ? { detail: err.detail.slice(0, 600) } : {}),
              },
            },
            ctx.serverUrl,
          );
        }
        return { ok: false, needsAuth, code, state: getAutoState() };
      } finally {
        if (inspectingRunId === runId) inspectingRunId = 0;
      }

      if (autoCtl.signal.aborted) return cancelReturn();

      if (!insp.installed) {
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "error",
              target: insp.target || candidate.label || null,
              progress: null,
              result: null,
              error: { code: "E_SERVER_NOT_INSTALLED", message: "No AnywhereAI server installation found on remote host." },
            },
            ctx.serverUrl,
          );
        }
        return { ok: false, code: "E_SERVER_NOT_INSTALLED", state: getAutoState() };
      }

      if (!insp.latestVersion) {
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "error",
              fromVersion: insp.currentVersion,
              target: insp.target || candidate.label || null,
              progress: null,
              result: null,
              error: { code: "E_UPDATE_CHECK_FAILED", message: "Could not resolve verified server release manifest." },
            },
            ctx.serverUrl,
          );
        }
        return { ok: false, code: "E_UPDATE_CHECK_FAILED", state: getAutoState() };
      }

      if (insp.alreadyUpToDate || !insp.updateAvailable) {
        const ver = insp.currentVersion || insp.latestVersion;
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "done",
              fromVersion: ver,
              toVersion: ver,
              target: insp.target || candidate.label || null,
              progress: { phase: "done", percent: 100, message: `Server is already up to date (v${ver})` },
              result: { ok: true, fromVersion: ver, toVersion: ver },
              error: null,
              activeSessionsCount: 0,
              alreadyUpToDate: true,
            },
            ctx.serverUrl,
          );
        }
        return { ok: true, alreadyUpToDate: true, fromVersion: ver, toVersion: ver, state: getAutoState() };
      }

      if (!insp.bundleAsset?.url || !insp.bundleAsset?.sha256 || !/^[0-9a-f]{64}$/i.test(insp.bundleAsset.sha256)) {
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "error",
              fromVersion: insp.currentVersion,
              toVersion: insp.latestVersion,
              target: insp.target || candidate.label || null,
              progress: null,
              result: null,
              error: {
                code: "E_SERVER_ASSET_MISSING",
                message: `Verified server bundle for ${insp.serverArch} is not available in v${insp.latestVersion}.`,
              },
            },
            ctx.serverUrl,
          );
        }
        return { ok: false, code: "E_SERVER_ASSET_MISSING", state: getAutoState() };
      }

      if (insp.activeSessionsCount > 0 && opts?.force !== true) {
        if (isActiveRun()) {
          setAutoState(
            {
              phase: "needs_force",
              fromVersion: insp.currentVersion,
              toVersion: insp.latestVersion,
              target: insp.target || candidate.label || null,
              progress: null,
              result: null,
              activeSessionsCount: insp.activeSessionsCount,
              alreadyUpToDate: false,
              error: {
                code: "E_SERVER_ACTIVE_SESSIONS",
                message: `Server has ${insp.activeSessionsCount} active running session(s).`,
              },
            },
            ctx.serverUrl,
          );
        }
        return {
          ok: false,
          needsForce: true,
          activeSessionsCount: insp.activeSessionsCount,
          code: "E_SERVER_ACTIVE_SESSIONS",
          state: getAutoState(),
        };
      }

      if (isActiveRun()) {
        setAutoState(
          {
            phase: "upgrading",
            fromVersion: insp.currentVersion,
            toVersion: insp.latestVersion,
            target: insp.target || candidate.label || null,
            progress: { phase: "preflight", percent: 8, message: "Starting remote server upgrade..." },
            result: null,
            error: null,
            activeSessionsCount: insp.activeSessionsCount || 0,
            alreadyUpToDate: false,
          },
          ctx.serverUrl,
        );
      }

      try {
        const res = await upgradeServer(
          {
            ...candidate.input,
            confirmed: true,
            serverArch: insp.serverArch,
            targetVersion: insp.latestVersion,
            bundleUrl: insp.bundleAsset.url,
            bundleSha256: insp.bundleAsset.sha256,
            ...(safeMirror ? { mirror: safeMirror } : {}),
            force: opts?.force === true,
          },
          { [INTERNAL_AUTO_CALL]: runId, ctl: autoCtl, serverUrl: ctx.serverUrl },
        );
        if (res.canceled || autoCtl.signal.aborted) {
          return cancelReturn();
        }
        if (res.ok) {
          return {
            ok: true,
            fromVersion: res.fromVersion || insp.currentVersion,
            toVersion: res.toVersion || insp.latestVersion,
            result: res,
            state: getAutoState(),
          };
        }
        const failCode = res.code || "E_SERVER_UPGRADE_FAILED";
        return {
          ok: false,
          code: failCode,
          needsAuth: isNeedsAuthErrorCode(failCode),
          needsForce: failCode === "E_SERVER_ACTIVE_SESSIONS",
          result: res,
          state: getAutoState(),
        };
      } catch (err) {
        if (autoCtl.signal.aborted) return cancelReturn();
        const code = typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_SERVER_UPGRADE_FAILED";
        const needsAuth = isNeedsAuthErrorCode(code);
        return { ok: false, needsAuth, code, state: getAutoState() };
      }
    })().finally(() => {
      if (activeAutoRun === runObj) activeAutoRun = null;
    });

    runObj.promise = promise;
    return promise;
  }

  function resetAutoState() {
    if (isUpgrading()) return getAutoState();
    autoState = makeIdleAutoState();
    autoStateServerUrl = null;
    emitState();
    return getAutoState();
  }

  function cancelUpgrade() {
    let canceled = false;
    if (activeAutoRun && !activeAutoRun.ctl.signal.aborted) {
      activeAutoRun.ctl.abort();
      if (inspectingRunId === activeAutoRun.id) inspectingRunId = 0;
      canceled = true;
    }
    if (activeManualAbort && !activeManualAbort.signal.aborted) {
      activeManualAbort.abort();
      activeManualAbort = null;
      canceled = true;
    }
    if (canceled) {
      autoState = makeIdleAutoState();
      autoStateServerUrl = null;
      emitState();
      return { canceled: true };
    }
    return { canceled: false };
  }

  function isUpgrading() {
    return Boolean(upgrading || inspectingRunId !== 0 || (activeAutoRun && !activeAutoRun.ctl.signal.aborted));
  }

  return {
    getServerContext,
    inspectServer,
    upgradeServer,
    autoUpgradeServer,
    getAutoState,
    resetAutoState,
    cancelUpgrade,
    isUpgrading,
  };
}

/**
 * Execute the remote upgrade command over SSH while streaming stderr lines live for UI progress.
 * Uses the exact same input validation, host-key check, and ephemeral askpass security model as
 * `server-provisioner.cjs`.
 */
async function runStreamingSshUpgrade(input, remoteExec, opts = {}) {
  if (opts.signal?.aborted) {
    return { code: 1, stdout: "", stderr: "Aborted before SSH check" };
  }
  const homeDir = opts.homeDir || os.homedir();
  const cfg = validateServerInput(input, homeDir);
  const hostCheck = await checkHostKeyFingerprint(cfg, opts);
  if (hostCheck.status === "changed") {
    const err = new Error("E_SSH_HOST_KEY_CHANGED");
    err.code = "E_SSH_HOST_KEY_CHANGED";
    err.detail = hostCheck.resetCommand;
    throw err;
  }

  // Build ephemeral SSH context identically to server-provisioner (no secrets in argv or persistent files)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-upd-"), { mode: 0o700 });
  fs.chmodSync(tmpDir, 0o700);
  const sshArgs = [
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=4",
  ];
  const env = { ...process.env };
  let keyFileToWipe = null;

  try {
    if (cfg.authMode === "alias") {
      const cfgPath = path.join(homeDir, ".ssh", "config");
      if (fs.existsSync(cfgPath)) sshArgs.push("-F", cfgPath);
    } else {
      if (cfg.port && cfg.port !== 22) sshArgs.push("-p", String(cfg.port));
      if (cfg.user) sshArgs.push("-l", cfg.user);
    }

    if (cfg.authMode === "keyFile" && cfg.keyPath) {
      sshArgs.push("-i", cfg.keyPath, "-o", "IdentitiesOnly=yes");
    } else if (cfg.authMode === "keyPaste" && cfg.keyContent) {
      keyFileToWipe = path.join(tmpDir, "id_ephemeral");
      fs.writeFileSync(keyFileToWipe, cfg.keyContent.endsWith("\n") ? cfg.keyContent : cfg.keyContent + "\n", { mode: 0o600 });
      sshArgs.push("-i", keyFileToWipe, "-o", "IdentitiesOnly=yes");
    }

    const askSecret = cfg.authMode === "password" ? cfg.password : cfg.passphrase;
    let detached = false;
    if (askSecret) {
      const askpass = path.join(tmpDir, "askpass.sh");
      fs.writeFileSync(askpass, "#!/bin/sh\nprintf '%s\\n' \"$AA_SSH_ASKPASS_SECRET\"\n", { mode: 0o700 });
      env.SSH_ASKPASS = askpass;
      env.SSH_ASKPASS_REQUIRE = "force";
      env.DISPLAY = env.DISPLAY || "anywhereai:0";
      env.AA_SSH_ASKPASS_SECRET = askSecret;
      detached = true;
    } else {
      sshArgs.push("-o", "BatchMode=yes");
    }

    const { cmd, stdinData } = buildSshContextCommand(cfg, remoteExec, { useSudo: true });

    if (opts.signal?.aborted) {
      return { code: 1, stdout: "", stderr: "Aborted before SSH spawn" };
    }

    return await new Promise((resolve, reject) => {
      const child = spawn(opts.sshBin || "ssh", [...sshArgs, cfg.target, cmd], {
        env,
        detached,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let stderrLineBuf = "";
      let killTimer = null;
      const killChildTree = () => {
        const sendSig = (sig) => {
          try {
            if (detached && child.pid) {
              process.kill(-child.pid, sig);
              return;
            }
          } catch {
            /* fall back to direct child signal */
          }
          try {
            child.kill(sig);
          } catch {
            /* ignore */
          }
        };
        sendSig("SIGTERM");
        if (!killTimer) {
          killTimer = setTimeout(() => sendSig("SIGKILL"), 1500);
          killTimer.unref?.();
        }
      };

      const timeoutMs = 12 * 60 * 1000;
      const timer = setTimeout(killChildTree, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        killChildTree();
      };
      if (opts.signal?.aborted) {
        killChildTree();
      } else {
        opts.signal?.addEventListener?.("abort", onAbort, { once: true });
      }

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 128_000) stdout = stdout.slice(-128_000);
      });
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        if (stderr.length > 128_000) stderr = stderr.slice(-128_000);
        stderrLineBuf += text;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() || "";
        for (const l of lines) {
          try {
            opts.onProgressLine?.(scrubSecrets(l, cfg.secrets));
          } catch {
            /* ignore */
          }
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener?.("abort", onAbort);
        if (stderrLineBuf.trim()) {
          try {
            opts.onProgressLine?.(scrubSecrets(stderrLineBuf.trim(), cfg.secrets));
          } catch {
            /* ignore */
          }
        }
        resolve({
          code: typeof code === "number" ? code : 1,
          stdout: scrubSecrets(stdout, cfg.secrets),
          stderr: scrubSecrets(stderr, cfg.secrets),
        });
      });

      if (stdinData) {
        child.stdin.write(stdinData);
      }
      child.stdin.end();
    });
  } finally {
    if (keyFileToWipe) {
      try {
        const len = fs.statSync(keyFileToWipe).size;
        fs.writeFileSync(keyFileToWipe, Buffer.alloc(len, 0));
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  extractHostname,
  inputMatchesRemoteServer,
  isNeedsAuthErrorCode,
  resolveAutoSshCandidate,
  parseKeyValueOutput,
  parseUpgradeProgressLine,
  parseUpgradeResultJson,
  resolveBundledUpgradeScriptPath,
  buildSshContextCommand,
  createServerUpdater,
};
