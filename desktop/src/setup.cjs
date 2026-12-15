// Own first-run runtime. Reuses core/embedded PG, DeviceManager and Electron safeStorage.
"use strict";
const path = require("node:path"),
  fs = require("node:fs"),
  http = require("node:http"),
  https = require("node:https");
const { randomBytes, createHash, createCipheriv, createDecipheriv } = require("node:crypto"),
  { pathToFileURL } = require("node:url");
const { nodeDist, loadNodePackage } = require("./dsh-host.cjs");
const { createCoreProcess } = require("./core-process.cjs");
const { createRotatingPinoDestination } = require("./diagnostics.cjs");
const { spawn, execFileSync } = require("node:child_process");
const { nativeAgentConfig, materializeNativeConfig } = require('./native-agent-config.cjs');
const { scanSshHosts } = require('./ssh-config.cjs');
const { UI_CSP, HTML_SANDBOX_CSP, isHtmlSandboxUrl, resolveDevOrigin } = require('./csp.cjs');
const {
  probeServer: probeServerImpl,
  provisionServer: provisionServerImpl,
  diagnoseServer: diagnoseServerImpl,
  mintServerCode: mintServerCodeImpl,
  runSshCommand: runSshCommandImpl,
  uploadFileToServer: uploadFileToServerImpl,
} = require('./server-provisioner.cjs');
const {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
} = require('./release-config.cjs');
const {
  normalizeGatewayBaseUrl,
  sameGatewayUrl,
  listGatewayModels,
  verifyGatewayModel,
} = require('./model-gateway.cjs');
const {
  prepareVaultForHubSwitch,
  hasAnyUserVaultFiles,
  emptyHubSummary,
  inspectHubSummary,
  buildLegacyPreview,
  applyMigrationLegacyFallback,
  syncOmittedAssets,
} = require('./migration.cjs');
function resolveDefaultMachineFingerprint() {
  if (
    process.env.AA_SHELL_DATA ||
    process.env.AA_ALLOW_MULTI_INSTANCE === "1" ||
    process.env.NODE_ENV === "test"
  ) {
    return null;
  }
  let raw = "";
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m && m[1]) raw = m[1].trim();
    } else if (process.platform === "linux") {
      for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (fs.existsSync(candidate)) {
          raw = fs.readFileSync(candidate, "utf8").trim();
          if (raw) break;
        }
      }
    } else if (process.platform === "win32") {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", timeout: 1500, windowsHide: true },
      );
      const m = /MachineGuid\s+REG_\w+\s+([^\r\n]+)/i.exec(out);
      if (m && m[1]) raw = m[1].trim();
    }
  } catch {
    raw = "";
  }
  if (!raw) return null;
  return createHash("sha256")
    .update("anywhereai-machine-v1:" + raw.toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

function sameServerHost(a, b) {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.hostname.toLowerCase() !== ub.hostname.toLowerCase()) return false;
    if (ua.pathname.replace(/\/+$/, "") !== ub.pathname.replace(/\/+$/, "")) return false;
    const pa = ua.port || (ua.protocol === "https:" ? "443" : "80");
    const pb = ub.port || (ub.protocol === "https:" ? "443" : "80");
    return pa === pb || ((pa === "80" || pa === "443") && (pb === "80" || pb === "443"));
  } catch {
    return a === b;
  }
}

const BUILTIN_DSH_NAMES = new Set(["dsh", "ds-bot"]);
const INTERNAL_BOT_COMMAND_NAMES = new Set(["ds-bot"]);
function baseExecutableName(rawCmd) {
  const s = String(rawCmd ?? "").trim();
  if (!s) return "";
  const parts = s.split(/[\\/]+/).filter(Boolean);
  const base = (parts[parts.length - 1] || "").toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|sh|mjs|cjs)$/i, "");
}
function isBuiltinDshAgentId(id) {
  const norm = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!norm) return false;
  return BUILTIN_DSH_NAMES.has(norm) || BUILTIN_DSH_NAMES.has(baseExecutableName(norm));
}
function isBundledDshRuntimePath(rawPath) {
  const norm = String(rawPath ?? "").trim().replace(/\\/g, "/").toLowerCase();
  if (!norm) return false;
  if (norm.includes("/dsh-runtime/")) return true;
  if (norm.includes("/runtime/node_modules/@deepseek-ai/dsh")) return true;
  if (norm.includes("/runtime/node_modules/.bin/dsh")) return true;
  if (norm.includes("/opt/anywhereai/") && (norm.endsWith("/host.mjs") || /\/dsh(\.(exe|cmd|bat|com|sh|mjs|cjs))?$/.test(norm))) {
    return true;
  }
  if (norm.endsWith("/runtime/host.mjs") || norm.endsWith("/runtime/src/host.mjs")) return true;
  return false;
}
function isBuiltinDshCommand(rawCmd, mod, searchDirs) {
  const cmd = String(rawCmd ?? "").trim();
  if (!cmd) return false;
  if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cmd)) || isBundledDshRuntimePath(cmd)) return true;
  const candidates = [];
  if (path.isAbsolute(cmd) || /[\\/]/.test(cmd)) {
    candidates.push(cmd);
  } else if (mod && typeof mod.findExecutable === "function") {
    const found = mod.findExecutable(cmd, "", searchDirs);
    if (found) candidates.push(found);
  }
  for (const cand of candidates) {
    if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cand)) || isBundledDshRuntimePath(cand)) return true;
    try {
      const real = fs.realpathSync(cand);
      if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(real)) || isBundledDshRuntimePath(real)) return true;
    } catch { /* missing or unreadable target */ }
  }
  return false;
}
const stripBuiltinDsh = (ids) =>
  Array.isArray(ids)
    ? [...new Set(ids.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => Boolean(id) && !isBuiltinDshAgentId(id)))]
    : [];
const hasLegacyDshIds = (ids) =>
  Array.isArray(ids) && ids.some((id) => typeof id !== "string" || id.trim() !== id || isBuiltinDshAgentId(id));

const FORBIDDEN_CAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function normalizeModelCapabilities(raw, allowedModels) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const allowSet = Array.isArray(allowedModels) ? new Set(allowedModels) : null;
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (count >= 64) break;
    const key = String(rawKey || "").trim();
    if (!key || key.length > 200 || FORBIDDEN_CAP_KEYS.has(key)) continue;
    if (allowSet && !allowSet.has(key)) continue;
    const arr = Array.isArray(rawVal)
      ? rawVal
      : (rawVal && typeof rawVal === "object" ? (rawVal.input ?? rawVal.inputModalities) : null);
    if (!Array.isArray(arr)) continue;
    let hasText = false;
    let hasImage = false;
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const v = item.trim().toLowerCase();
      if (v === "text") hasText = true;
      else if (v === "image") hasImage = true;
    }
    if (!hasText && !hasImage) continue;
    out[key] = { input: hasImage ? ["text", "image"] : ["text"] };
    count += 1;
  }
  return out;
}

function createSetupRuntime({ app, safeStorage, webIndex, getWebDir, getManager, hasManager, dev = false, devUrl, devOrigin, onProvisionProgress, onMigrationProgress, onPendingMigrationChanged, onVaultSyncState, onSecretsChanged, onAgentsUpdated, onLocalCoreReady, onLocalCoreState, machineFingerprint, agentScanTtlMs = 60_000, shutdownStepTimeoutMs = 2_500, scanAgentsImpl, utilityProcess, diagnostics }) {
  const resolveWebDir = () => {
    try {
      const candidate = typeof getWebDir === "function" ? getWebDir() : null;
      if (typeof candidate === "string" && candidate.trim()) return path.resolve(candidate);
    } catch { /* fall back to bundled webIndex */ }
    return path.dirname(webIndex);
  };
  const allowedDevOrigin = resolveDevOrigin({ dev, devUrl, devOrigin });
  const dir = app.getPath("userData"),
    file = path.join(dir, "setup-secrets.bin");
  const scanTtlMs = Number.isFinite(agentScanTtlMs) && agentScanTtlMs >= 0 ? agentScanTtlMs : 60_000;
  const stepTimeoutMs = Number.isFinite(shutdownStepTimeoutMs) && shutdownStepTimeoutMs > 0 ? Math.floor(shutdownStepTimeoutMs) : 2_500;
  const withTimeout = (promise, ms) => {
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
  let cachedMachineFingerprint;
  const getMachineFingerprint = () => {
    if (typeof machineFingerprint === "string") return machineFingerprint.trim() || null;
    if (machineFingerprint === null) return null;
    if (cachedMachineFingerprint === undefined) {
      cachedMachineFingerprint = resolveDefaultMachineFingerprint();
    }
    return cachedMachineFingerprint;
  };
  // Local-mode Core + embedded PostgreSQL run in an Electron utility process when available, so hub CPU work never
  // blocks the main process. `AA_INPROCESS_CORE=1` (or no utilityProcess, e.g. unit tests) keeps the old in-process path.
  const coreProcess = utilityProcess && process.env.AA_INPROCESS_CORE !== "1"
    ? createCoreProcess({ utilityProcess, onUnexpectedExit: (info) => onCoreProcessExit(info) })
    : undefined;
  let inProcessCoreLog = null;
  const offDiagnosticsVerbose = diagnostics?.onVerboseChange?.(({ coreLevel }) => {
    if (inProcessCoreLog) {
      try { inProcessCoreLog.level = coreLevel; } catch { /* ignore */ }
    }
    if (coreProcess?.running?.()) {
      void coreProcess.setLogLevel(coreLevel);
    }
  });
  let lastLocalCorePort = 0,
    coreRestartTimer,
    coreRestartAttempt = 0,
    coreHealthySince = 0;
  let cachedSecrets,
    cachedStamp,
    data = {},
    core,
    pg,
    gateway,
    gatewayStarting,
    target,
    origin,
    starting,
    statusTask,
    dshAdapter,
    dshSignature,
    dshWebUrl,
    dshBotSyncTimer,
    relayManager,
    cachedAgents = null,
    agentsScannedAt = 0,
    agentsScanTask = null,
    agentsScanTaskEpoch = 0,
    agentsScanEpoch = 0,
    agentsScanAbort = null,
    adaptersRestored = false,
    restoreAdaptersTask = null,
    shutdownPromise = null,
    disposed = false,
    lastVaultSyncState = { state: "stopped", documents: 0, conflicts: 0, conflictPaths: [] };
  const pendingSwitches = new Map();
  const PENDING_SWITCH_TTL_MS = 15 * 60_000;
  const pendingBotNames = new Set();
  const deletedBotIds = new Set();
  function safePrepareVaultSwitch(manager, opts) {
    try {
      if (typeof manager?.storage?.resolve !== "function") return { switched: false };
      const loc = manager.storage.resolve();
      if (!loc?.vault?.path || !loc?.home?.path) return { switched: false };
      return prepareVaultForHubSwitch({
        vaultDir: loc.vault.path,
        homeDir: loc.home.path,
        ...opts,
      });
    } catch {
      return { switched: false };
    }
  }
  const restHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 16 });
  const restHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 32, maxFreeSockets: 16 });
  const available = () => {
    try {
      return safeStorage.isEncryptionAvailable() &&
        (process.platform !== "linux" ||
          safeStorage.getSelectedStorageBackend?.() !== "basic_text");
    } catch { return false; }
  };
  const read = () => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (e) {
      if (e && e.code === "ENOENT") return {};
      throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    }
    const stamp = stat.mtimeMs + ':' + stat.size;
    if (cachedSecrets && cachedStamp === stamp) return cachedSecrets;
    if (!available()) throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    try {
      const decoded = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      cachedSecrets = decoded;
      cachedStamp = stamp;
      return decoded;
    } catch (e) {
      if (e.code === "ENOENT") return {};
      throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    }
  };
  const save = () => {
    if (!available()) throw new Error("E_SECURE_STORAGE_UNAVAILABLE");
    let encrypted;
    try { encrypted = safeStorage.encryptString(JSON.stringify(data)); }
    catch { throw new Error("E_SECURE_STORAGE_UNAVAILABLE"); }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, encrypted, {
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
    const stat = fs.statSync(file);
    cachedStamp = stat.mtimeMs + ':' + stat.size;
    cachedSecrets = data;
  };
  const load = () => {
    data = read();
    return data;
  };
  const notifySecretsChanged = () => {
    try { onSecretsChanged?.(); } catch { /* best effort */ }
  };
  const toPublicPendingMigration = (pm) => {
    if (!pm || typeof pm !== "object") return null;
    return {
      pendingJoinId: pm.pendingJoinId,
      url: pm.url,
      scenario: pm.scenario,
      needsChoice: true,
      alreadyConnected: true,
      supportsMigrationApi: Boolean(pm.supportsMigrationApi),
      localLive: Boolean(pm.localLive),
      localSummary: pm.localSummary,
      remoteSummary: pm.remoteSummary,
      preview: pm.preview ?? null,
      localModel: pm.localModel ?? null,
    };
  };
  const notifyPendingMigrationChanged = () => {
    try {
      const pub = data.mode === "remote" && data.pendingMigration ? toPublicPendingMigration(data.pendingMigration) : null;
      onPendingMigrationChanged?.(pub);
    } catch { /* best effort */ }
  };
  const encryptStagedBuffer = (buf, key) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]);
  };
  const decryptStagedBuffer = (raw, keyHex) => {
    const key = Buffer.from(String(keyHex || ""), "hex");
    if (key.length !== 32 || raw.length < 28) throw new Error("E_MIGRATION_STAGE_CORRUPT");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  };
  const clearStagedPendingMigration = ({ saveNow = true, notify = true } = {}) => {
    const prev = data.pendingMigration;
    if (!prev) return;
    if (prev.stagedDir) {
      try { fs.rmSync(prev.stagedDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    delete data.pendingMigration;
    if (saveNow) save();
    if (notify) notifyPendingMigrationChanged();
  };
  async function stageLocalSnapshotForPendingMigration({ pendingId, localBase, localToken, sourceLabel }) {
    if (!localBase || !localToken) return null;
    const expRes = await fetch(localBase + "/api/v1/migration/export", {
      method: "POST",
      headers: {
        authorization: "Bearer " + localToken,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        includeSecrets: true,
        includeInlineAssets: true,
        sourceLabel,
      }),
      signal: AbortSignal.timeout(60000),
      redirect: "error",
    });
    const expJson = await expRes.json().catch(() => null);
    if (!expRes.ok || !expJson?.bundle) return null;
    const key = randomBytes(32);
    const stagedDir = path.join(dir, "pending-migrations", pendingId);
    fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    const bundleFile = path.join(stagedDir, "bundle.enc");
    fs.writeFileSync(bundleFile, encryptStagedBuffer(Buffer.from(JSON.stringify(expJson.bundle), "utf8"), key), { mode: 0o600 });
    const assetFiles = [];
    const omitted = Array.isArray(expJson.bundle.assets)
      ? expJson.bundle.assets.filter((a) => a && !a.dataBase64 && a.path)
      : [];
    if (omitted.length > 0) {
      const assetsDir = path.join(stagedDir, "assets");
      fs.mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
      const lBase = String(localBase).replace(/\/+$/, "");
      for (let i = 0; i < omitted.length; i++) {
        const a = omitted[i];
        try {
          const encoded = a.path.split("/").map((s) => encodeURIComponent(s)).join("/");
          const dl = await fetch(`${lBase}/api/v1/docs/assets/${encoded}`, {
            headers: { authorization: "Bearer " + localToken },
            signal: AbortSignal.timeout(30_000),
          });
          if (!dl.ok) continue;
          const rawBuf = Buffer.from(await dl.arrayBuffer());
          const outFile = path.join(assetsDir, `${i}.enc`);
          fs.writeFileSync(outFile, encryptStagedBuffer(rawBuf, key), { mode: 0o600 });
          assetFiles.push({ path: a.path, mediaType: a.mediaType || "application/octet-stream", file: outFile });
        } catch {
          /* non-fatal per-asset failure */
        }
      }
    }
    return {
      stagedDir,
      bundleFile,
      encKeyHex: key.toString("hex"),
      assetFiles,
    };
  }
  async function uploadStagedAssets(assetFiles, encKeyHex, remoteUrl, remoteToken) {
    if (!Array.isArray(assetFiles) || assetFiles.length === 0 || !remoteUrl || !remoteToken) return 0;
    const rBase = String(remoteUrl).replace(/\/+$/, "");
    let uploaded = 0;
    for (const item of assetFiles) {
      try {
        if (!item?.file || !item?.path || !fs.existsSync(item.file)) continue;
        const buf = decryptStagedBuffer(fs.readFileSync(item.file), encKeyHex);
        const up = await fetch(`${rBase}/api/v1/docs/assets`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + remoteToken,
            "content-type": item.mediaType || "application/octet-stream",
            "x-asset-path": encodeURIComponent(item.path),
          },
          body: buf,
          signal: AbortSignal.timeout(60_000),
        });
        if (up.ok) uploaded++;
      } catch {
        /* non-fatal per-asset failure */
      }
    }
    return uploaded;
  }
  const secretStore = {
    get: (k) => {
      load();
      return data.browser?.[k] ?? null;
    },
    set: (k, v) => {
      if (k !== "aa.hub") throw new Error("E_VALIDATION");
      load();
      data.browser = { ...data.browser, [k]: v };
      save();
      notifySecretsChanged();
    },
    remove: (k) => {
      load();
      delete data.browser?.[k];
      save();
      notifySecretsChanged();
    },
  };
  const credentials = {
    load: () => {
      load();
      return data.device;
    },
    save: (c) => {
      load();
      data.device = c;
      save();
    },
    clear: () => {
      load();
      delete data.device;
      save();
    },
  };
  const validateUrl = (s, { allowInsecureHttp = false } = {}) => {
    const u = new URL(s);
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      throw new Error("E_VALIDATION");
    if (
      u.protocol === "http:" &&
      !allowInsecureHttp &&
      !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
    )
      throw new Error("E_HTTPS_REQUIRED");
    return u.href.replace(/\/$/, "");
  };
  const makeSetupError = (code, detail, extra = {}) => {
    const err = new Error(code);
    err.code = code;
    if (detail) err.detail = String(detail);
    Object.assign(err, extra);
    return err;
  };
  const request = async (base, route, body, token) => {
    let r;
    try {
      r = await fetch(base + route, {
        method: body ? "POST" : "GET",
        headers: {
          ...(token ? { authorization: "Bearer " + token } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Cannot reach ${base}${route}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || typeof j !== "object") {
      const code = /^E_[A-Z_]+$/.test(j?.error?.code) ? j.error.code : "E_CONNECTION_FAILED";
      const msg = typeof j?.error?.message === "string" && j.error.message
        ? j.error.message
        : `HTTP ${r.status} from ${base}${route} (${j ? "unexpected response" : "non-JSON response — check firewall, security group, or reverse proxy"})`;
      throw makeSetupError(code, msg, { status: r.status });
    }
    return j;
  };
  const pairing = (code, kind) => ({
    protocolVersions: ["1.0"],
    pairingCode: code,
    device: {
      id: "desktop-" + randomBytes(10).toString("hex"),
      name: "AnywhereAI Desktop",
      platform:
        process.platform === "darwin"
          ? "macos"
          : process.platform === "win32"
            ? "windows"
            : "linux",
      os: { name: process.platform },
      app: { name: "AnywhereAI", version: app.getVersion() },
    },
    client: { kind, version: app.getVersion() },
  });
  const wsUrl = (base) => base.replace(/^http/, "ws") + "/api/v1/link";
  async function startGateway() {
    if (gateway && origin) return origin;
    if (gatewayStarting) return gatewayStarting;
    gatewayStarting = (async () => {
      const srv = http.createServer((req, res) => {
      if (req.headers.host !== new URL(origin).host) {
        res.writeHead(403);
        res.end();
        return;
      }
      let u;
      try {
        u = new URL(req.url, origin);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (u.pathname.startsWith("/api/") || u.pathname === "/healthz") {
        if (!target) {
          res.writeHead(503, { "retry-after": "1" });
          res.end();
          return;
        }
        const reqOrigin = req.headers.origin;
        if (
          reqOrigin &&
          reqOrigin !== origin &&
          !(allowedDevOrigin && reqOrigin === allowedDevOrigin)
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        const dst = new URL(target + u.pathname + u.search),
          mod = dst.protocol === "https:" ? https : http;
        const isSse =
          String(req.headers.accept ?? "").includes("text/event-stream") ||
          u.pathname.endsWith("/stream") ||
          u.pathname === "/api/v1/stream" ||
          u.pathname === "/api/v1/client/events" ||
          u.pathname === "/api/v1/chief/events";
        const isLargeTransfer =
          u.pathname.startsWith("/api/v1/attachments") ||
          u.pathname.endsWith("/files/raw") ||
          u.pathname.endsWith("/files/chunk");
        const isLongRest =
          u.pathname.endsWith("/ask") ||
          u.pathname.includes("/recheck") ||
          u.pathname.includes("/provision");
        const headers = { ...req.headers, host: dst.host };
        delete headers.origin;
        delete headers.cookie;
        delete headers.referer;
        if (isSse || isLargeTransfer) {
          if (isSse) delete headers["accept-encoding"];
          req.socket?.setTimeout?.(0);
          res.socket?.setTimeout?.(0);
          if (isSse) res.socket?.setNoDelay?.(true);
        }
        const agent = isSse ? false : (dst.protocol === "https:" ? restHttpsAgent : restHttpAgent);
        const proxy = mod.request(dst, { method: req.method, headers, agent }, (r) => {
          res.writeHead(r.statusCode, r.headers);
          if (isSse) res.flushHeaders?.();
          r.on("aborted", () => { if (!res.writableEnded) res.destroy(); });
          r.on("error", () => { if (!res.writableEnded) res.destroy(); });
          r.on("close", () => { if (!r.complete && !res.writableEnded) res.destroy(); });
          r.pipe(res);
        });
        proxy.on("socket", (sock) => {
          sock.setNoDelay?.(true);
          sock.setKeepAlive?.(true, 15_000);
        });
        if (isSse || isLargeTransfer || isLongRest) {
          proxy.setTimeout(0);
        } else {
          proxy.setTimeout(60_000, () => { proxy.destroy(new Error("E_UPSTREAM_TIMEOUT")); });
        }
        proxy.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          } else if (!res.writableEnded) {
            res.destroy();
          }
        });
        req.on("aborted", () => proxy.destroy());
        res.on("close", () => {
          if (!res.writableEnded) proxy.destroy();
        });
        req.pipe(proxy);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      const activeWebDir = resolveWebDir();
      let dest;
      try {
        dest = path.resolve(
          activeWebDir,
          "." +
            decodeURIComponent(u.pathname === "/" ? "/index.html" : u.pathname),
        );
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (dest.includes("\0")) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!dest.startsWith(activeWebDir + path.sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.readFile(dest, (err, b) => {
        if (err) {
          res.writeHead(404);
          res.end();
          return;
        }
        const type =
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".mjs": "text/javascript",
            ".css": "text/css",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".woff": "font/woff",
            ".woff2": "font/woff2",
            ".ttf": "font/ttf",
            ".wasm": "application/wasm",
            ".json": "application/json",
            ".webmanifest": "application/manifest+json",
          }[path.extname(dest).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, {
          "content-type": type,
          "cache-control": "no-store",
          "Content-Security-Policy": isHtmlSandboxUrl(u.pathname) ? HTML_SANDBOX_CSP : UI_CSP,
        });
        res.end(b);
      });
    });
      srv.requestTimeout = 0;
      srv.keepAliveTimeout = 65_000;
      srv.headersTimeout = 70_000;
      // Prefer a deterministic loopback port on normal launches so Chromium keeps a stable origin
      // (preserving localStorage/IndexedDB list caches for instant 0ms relaunches in both dev and packaged builds),
      // falling back cleanly to an ephemeral port if occupied or running isolated multi-instance/test harnesses.
      const preferredPorts =
        process.env.AA_SHELL_DATA ||
        process.env.AA_ALLOW_MULTI_INSTANCE === "1" ||
        process.env.NODE_ENV === "test"
          ? [0]
          : [47921, 47922, 47923, 47924, 47925, 0];
      try {
        let bound = false;
        let lastErr;
        for (const candidatePort of preferredPorts) {
          try {
            await new Promise((resolve, reject) => {
              const onError = (err) => {
                srv.removeListener("listening", onListening);
                reject(err);
              };
              const onListening = () => {
                srv.removeListener("error", onError);
                resolve();
              };
              srv.once("error", onError);
              srv.once("listening", onListening);
              srv.listen(candidatePort, "127.0.0.1");
            });
            bound = true;
            break;
          } catch (err) {
            lastErr = err;
            if (candidatePort !== 0 && (err?.code === "EADDRINUSE" || err?.code === "EACCES")) {
              continue;
            }
            throw err;
          }
        }
        if (!bound) throw lastErr || new Error("E_GATEWAY_LISTEN_FAILED");
      } catch (err) {
        try { srv.close(); } catch { /* ignore */ }
        throw err;
      }
      if (disposed) {
        try { srv.closeAllConnections?.(); srv.close(); } catch { /* ignore */ }
        return undefined;
      }
      gateway = srv;
      origin = "http://127.0.0.1:" + srv.address().port;
      return origin;
    })().finally(() => {
      gatewayStarting = undefined;
    });
    return gatewayStarting;
  }
  /**
   * Minimal fast-path boot (<5ms) so main.cjs can open the BrowserWindow & register Dock activation
   * immediately without awaiting shell PATH probes, agent discovery, Vault bootstrap, or embedded PG.
   */
  async function prepareShell() {
    const orig = await startGateway();
    if (disposed || !orig) return orig;
    try {
      load();
    } catch {
      return orig;
    }
    if (data.mode === "remote" && data.target) {
      target = data.target;
      managerEnv.AA_HUB_URL = wsUrl(target);
    }
    if (data.clientToken) {
      const nextHubJson = JSON.stringify(hub());
      if (data.browser?.["aa.hub"] !== nextHubJson) {
        data.browser = { ...data.browser, "aa.hub": nextHubJson };
        try {
          save();
          notifySecretsChanged();
        } catch { /* non-fatal during fast shell boot */ }
      }
    }
    return orig;
  }
  const hub = () => ({ url: origin, token: data.clientToken });
  // Only use the local embedded-core adminToken while in local mode; remote servers must receive clientToken.
  const hubAuthToken = () => (data.mode === "local" ? (data.adminToken || data.clientToken) : data.clientToken);
  const runtimeEntry = () => path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'node_modules', '@anywhereai', 'agents', 'runtime', 'adapter.mjs');
  const dshAvailable = () => fs.existsSync(path.join(path.dirname(runtimeEntry()), 'host.mjs'));
  async function stopManager({ skipIfUncreated = false } = {}) {
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    pendingBotNames.clear();
    deletedBotIds.clear();
    const owned = dshAdapter; dshAdapter = undefined; dshSignature = undefined;
    if (!(skipIfUncreated && typeof hasManager === "function" && !hasManager())) {
      await (await getManager()).stop();
    }
    await owned?.dispose();
  }
  async function replayCachedMcpSync(manager) {
    if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return;
    const cachedMcpSync = manager?.getLatestMcpSync?.();
    if (cachedMcpSync) {
      await dshAdapter.channel.request("mcp.sync", cachedMcpSync).catch(() => undefined);
    }
  }
  async function waitOnline(manager) {
    for (let i=0;i<150;i++) {
      const status=manager.status();
      if (status.state==='online') return;
      if (dshAdapter?.channel?.dead) throw new Error('E_DSH_RUNTIME_START');
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw new Error('E_DEVICE_OFFLINE');
  }
  function ensureServerSetupSkill(dshHome) {
    try {
      const skillDir = path.join(dshHome, "skills", "anywhere-server-setup");
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      const realHome = app.getPath("home");
      const sshDir = path.join(realHome, ".ssh");
      const keys = listSshKeys().map((k) => k.replace(/^~(?=\/)/, realHome));
      const keySection = keys.length
        ? keys.map((k) => `- \`${k}\``).join("\n")
        : `- (No private keys detected in \`${sshDir}\` yet — help the user locate their \`.pem\` key or create one with \`ssh-keygen -t ed25519\`.)`;
      const hosts = listSshHosts();
      const sshConfigPath = path.join(sshDir, "config");
      const hostSection = hosts.length
        ? hosts.slice(0, 25).map((h) => {
            const addr = `${h.user ? h.user + "@" : ""}${h.hostName}${h.port && h.port !== 22 ? ":" + h.port : ""}`;
            const extra = [h.identityFile ? `key=${h.identityFile}` : "", h.hasProxy ? "proxy" : "", h.source !== "config" ? h.source : ""].filter(Boolean).join(", ");
            return `- \`${h.alias}\` (${addr}${extra ? ` · ${extra}` : ""})`;
          }).join("\n") + (hosts.length > 25 ? `\n- … and ${hosts.length - 25} more entries in \`${sshConfigPath}\`` : "")
        : `- (No hosts configured in \`${sshConfigPath}\` yet.)`;
      const content = [
        "---",
        "name: anywhere-server-setup",
        "description: Guide the user and remotely deploy a personal AnywhereAI Linux server over SSH using the built-in installer, then return desktop and mobile connection codes.",
        "whenToUse: Use whenever the user asks to set up, install, migrate, or troubleshoot an AnywhereAI personal server.",
        "---",
        "",
        "# AnywhereAI Personal Server Setup Skill",
        "",
        "You are running inside the bundled desktop DSH runtime to help the user set up their personal AnywhereAI server with minimal friction.",
        "",
        "## Real Local Environment (Important)",
        `- Your process \`HOME\` is isolated inside the app runtime, NOT the user's real home directory.`,
        `- The user's **real home directory** is \`${realHome}\`, and their real SSH directory is \`${sshDir}\`. Always reference absolute paths under \`${sshDir}\` (never \`~/.ssh\`) when checking or passing \`-i\` to \`ssh\`.`,
        `- When connecting to any SSH host alias from the user's SSH config, ALWAYS pass \`-F '${sshConfigPath}'\` to \`ssh\` so ProxyCommand / IdentityFile / Port / User are honored.`,
        "- Local SSH hosts currently detected from `~/.ssh/config`:",
        hostSection,
        "- Local SSH private keys currently detected:",
        keySection,
        "",
        "## Built-in Release Artifacts",
        `- Installer script URL: \`${DEFAULT_SERVER_INSTALLER_URL}\``,
        `- Core bundle URL: \`${DEFAULT_SERVER_BUNDLE_URL}\``,
        "",
        "## Supported Installer Flags (`install-server.sh`)",
        "- Required: `--bundle '<BUNDLE_URL>' --print-json`",
        "- HTTPS with custom domain (recommended): `--domain <domain> [--email <email>]` (sets up Caddy automatic Let's Encrypt on ports 80/443)",
        "- No domain options:",
        "  - Existing Nginx / reverse proxy on port 80: `--behind-nginx [--public-url <url>]` (skips Caddy, keeps Core on `127.0.0.1:<port>`, and writes a ready-to-use Nginx reverse-proxy config to `/etc/anywhereai/nginx-anywhereai.conf`; `install-server.sh` also auto-detects non-Caddy port-80 owners and avoids breaking existing sites).",
        "  - Tailscale Funnel: `--tunnel tailscale --public-url https://<host>.ts.net`",
        "  - Cloudflare Tunnel: `--tunnel cloudflare --public-url https://<host>`",
        "  - Public-IP quick start (no domain, RECOMMENDED when no domain): omit BOTH `--domain` and `--no-tls` (pass `--public-ip <ip>` if behind cloud 1:1 NAT). On a public Linux host with TCP 80/443 reachable, `install-server.sh` automatically issues a publicly trusted **Let's Encrypt `shortlived` IP HTTPS certificate** (`https://<ip>`, renewed every 6h with `--days 3`) so both desktop and mobile apps can connect directly. If `tlsMode` is `http-local-only`, inspect `tlsError` & firewall (open TCP 80 & 443 in ufw/firewalld and cloud security group) and re-run — **NEVER silently work around failed HTTPS with an `ssh -L` `127.0.0.1` tunnel** (mobile phones cannot reach `127.0.0.1`!). If 80/443 cannot be opened (e.g. unfiled mainland China VPS or NAT), use `--tunnel tailscale`.",
        "  - Container / non-systemd hosts (Docker, cloud devboxes, WSL): natively supported! `install-server.sh` automatically switches from `systemd` to its lightweight background supervisor (`/opt/anywhereai/bin/anywhereai-ctl`). Always tell the user the management command and that container restarts require running `anywhereai-ctl start`.",
        "  - Corporate intranet / private-network hosts: pass `--intranet --advertise-host <reachable-host> [--port <allowed-port>]` (or let auto-detection handle private IPs). This listens directly over intranet HTTP/WebSocket on `0.0.0.0:<port>` with **NO `ssh -L/-D/-R` port forwarding and NO VPN/Tailscale/Cloudflare tunnels** so it never violates corporate security policies. Always inform the user after install about direct intranet HTTP mode, the listening port, management commands, and that mobile apps require trusted HTTPS.",
        "- Idempotent: re-running upgrades an existing installation under `/opt/anywhereai` while preserving `/var/lib/anywhereai/data`.",
        "",
        "## Helping Users Who Only Have a Server IP",
        "- If the user doesn't know where to find SSH credentials, explain clearly:",
        "  - Cloud console (Alibaba/Tencent/AWS/DigitalOcean/Hetzner/etc.): look for **SSH Keys / Key Pair** (download `.pem` private key, NOT `.pub`), or **Reset Instance Password**.",
        "  - Private key file permissions on macOS/Linux must be `chmod 600 <key-file>`; `.ppk` (PuTTY) keys must be converted to OpenSSH PEM first.",
        "  - Default SSH port is `22`; common usernames are `root`, `ubuntu`, `debian`, `ec2-user`, `admin`.",
        "- If the user only has an SSH **password** (no key yet):",
        "  - **NEVER ask them to type or paste their password into this chat.**",
        "  - Instead, tell them to either: (a) use the **Direct SSH Install** panel right next to this chat (which passes the password ephemerally in memory via `SSH_ASKPASS` without logging or saving it), OR (b) run `ssh-copy-id -i ~/.ssh/id_ed25519.pub <user>@<ip>` in their own local terminal so key login works.",
        "",
        "## Step-by-Step Workflow",
        "1. **Collect minimal non-secret info** (ask one clear question at a time if missing):",
        "   - Server IP/hostname (or `~/.ssh/config` alias), SSH port (default 22), SSH username (`root`/`ubuntu`/etc.), private key file path (offer the detected keys above), and whether they have a domain for HTTPS.",
        "   - Also ask whether the server already has AnywhereAI installed (if already installed, guide them to connect directly via connection code or URL + client token instead of reinstalling).",
        "2. **Read-only probe BEFORE making any server changes**:",
        "   - Verify host key fingerprint on first connect (if `REMOTE HOST IDENTIFICATION HAS CHANGED`, stop and ask the user to verify before running `ssh-keygen -R <host>`).",
        "   - Run read-only checks: `ssh -i '<absKeyPath>' -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 <user>@<host> 'uname -a && free -h && df -h / && command -v curl tar && (test -d /run/systemd/system && echo INIT=systemd || echo INIT=supervisor) && (test -f /.dockerenv && echo CONTAINER=docker || echo CONTAINER=none) && hostname -I && test -e /opt/anywhereai/current && echo EXISTING_INSTALL || echo FRESH_INSTALL && sudo -n true'`.",
        "   - Diagnose clearly if key perms (`chmod 600`), wrong user, firewall port 22, missing curl/tar, or sudo issues occur. Missing systemd is NOT a blocker (container/non-systemd supervisor mode activates automatically).",
        "3. **List all server changes and get explicit user confirmation BEFORE running installer**:",
        "   - Explicitly list every modification that will happen: installing/upgrading `/opt/anywhereai`, setting up `anywhereai-core`/`anywhereai-chief` (via `systemd` or lightweight supervisor `/opt/anywhereai/bin/anywhereai-ctl` if no systemd), creating/preserving `/var/lib/anywhereai/data`, installing Caddy / appending `/etc/caddy/Caddyfile` (if HTTPS), or listening on intranet `0.0.0.0:<port>` (if intranet direct HTTP), and required ports.",
        "   - Highlight destructive/overwriting actions (upgrading an existing install, modifying system packages/Caddyfile, firewall changes) and wait for the user's explicit confirmation.",
        "4. **Run the installer remotely**:",
        "   - Execute over SSH (use POSIX `set -eu` so `/bin/sh` login shells also work):",
        `     \`set -eu && curl -fsSL '${DEFAULT_SERVER_INSTALLER_URL}' -o /tmp/aa-install.sh && sudo -n bash /tmp/aa-install.sh --bundle '${DEFAULT_SERVER_BUNDLE_URL}' [optional flags] --print-json\``,
        "   - Parse the final JSON line containing `{\"ok\":true,\"url\":...,\"deviceCode\":...,\"clientCode\":...,\"serviceManager\":...,\"isIntranet\":...,\"notices\":...}`.",
        "5. **Verify Core AND Chief (Super Agent), inform user of environment mode & hand off connection codes**:",
        "   - **Mandatory Chief Gate**: Never consider a server install succeeded just because `/healthz` returns `200 OK`! Verify BOTH `anywhereai-core` and `anywhereai-chief` are active (`systemctl is-active anywhereai-core anywhereai-chief` or `/opt/anywhereai/bin/anywhereai-ctl status`), verify `/var/lib/anywhereai-chief/node/device-token.json` exists and `/var/lib/anywhereai-chief/node/status.json` reports `awaiting_model` or `online` (NOT `error`), and verify `chiefInstalled: true` in the installer JSON.",
        "   - Verify `<url>/healthz` responds `200 OK`. On corporate/intranet hosts, NEVER recommend `ssh -L/-D/-R` or VPN/Tailscale tunnels — if the port is blocked, suggest re-running with an allowed intranet `--port <port>`.",
        "   - Always explicitly inform the user after installation if container/non-systemd supervisor mode (`manageCommand`, container restart caveat) or intranet direct HTTP mode (zero tunnel/VPN, mobile HTTPS requirement) was used.",
        "   - Present two ready-to-paste lines clearly to the user:",
        "     - **Computer connection code**: `<url>|<deviceCode>`",
        "     - **Mobile connection code**: `<url>|<clientCode>`",
        "   - Tell the user they can paste the computer code directly into Onboarding or Settings › Server to finish connecting this computer, that saving a Model API in Settings › Agents activates the 24/7 Chief (confirm it appears at top-left as Anywhere / 总管), and that anytime later they can run `sudo anywhereai-code` (or `sudo anywhereai-code mobile` / `sudo anywhereai-code token`) on the server to mint fresh codes or tokens.",
        "",
        "## Installation Pitfalls & Troubleshooting Playbook (Prevent & Fix)",
        "- **Chief missing from top-left after connecting & configuring Model API**:",
        "  1. Check `GET http://127.0.0.1:<port>/api/v1/server/chief-model` (with `AA_ADMIN_TOKEN`) and `journalctl -u anywhereai-chief -n 40` (or `/var/log/anywhereai/chief.log`).",
        "  2. **HTTP 500 `column \"revoked\" does not exist`**: Older `v0.1.0` core bug triggered whenever any device is online. Fix: upgrade with the latest `install-server.sh` (or replace `WHERE revoked = false` with `WHERE revoked_at IS NULL` in `/opt/anywhereai/current/packages/core/dist/chief/routes.js`, restart `anywhereai-core`, and re-sync Model API from Desktop).",
        "  3. **Expired 1-hour `AA_PAIR_CODE` (`E_PAIRING_INVALID`)**: Older installs left a 1-hour `AA_PAIR_CODE` in `/etc/anywhereai/chief.env` instead of pre-exchanging `/var/lib/anywhereai-chief/node/device-token.json`. Fix: re-run latest `install-server.sh` (auto-provisions durable `device-token.json` and strips `AA_PAIR_CODE`), or exchange a fresh device pairing code into `/var/lib/anywhereai-chief/node/device-token.json` (`anywhereai-chief:anywhereai-chief`, `0600`) and restart `anywhereai-chief`.",
        "  4. **Chief `203/EXEC` / `EACCES` (Node under `/root/.nvm` or `/home/...`)**: `anywhereai-chief.service` uses `ProtectHome=true` and runs as `anywhereai-chief`. Fix: re-run latest `install-server.sh` (avoids `/root` & `/home` Node and installs isolated runtime under `/opt/anywhereai/runtime/`).",
        "  5. **Chief crashes with `dsh: host preparation failed: No usable native binding found for node-addon-require-builtin-linux-*-gnu`**: Older release bundles missed glibc native `optionalDependencies` (or musl hosts lack matching `.node`). Fix: upgrade with latest `install-server.sh` (fixed bundle + isolated self-heal), OR hot-install `node-addon-require-builtin-linux-<x64|arm64>-<gnu|musl>@<ver>` inside a clean `mktemp -d` via `/opt/anywhereai/runtime/node-*/bin/npm install --ignore-scripts --no-audit --no-fund` (never run `npm install` directly inside `/opt/anywhereai/current`), copy ONLY that package into `/opt/anywhereai/current/node_modules/`, `chown -R root:root && chmod -R a+rX,go-w`, and restart `anywhereai-chief`.",
        "  6. **Chief healthy in `awaiting_model` standby**: User only connected local Claude Code / Codex CLI and never saved a Model API. Tell the user to configure a Model API once in Settings › Agents so it encrypt-syncs to server Chief.",
        "- **Existing Nginx/Caddy occupying 80/443**: Never stop production services without confirmation; pass `--behind-nginx` (writes `/etc/anywhereai/nginx-anywhereai.conf`). When editing an existing Nginx config: (1) back up `nginx.conf` first; (2) NEVER edit blocks via line-by-line `#` commenting (breaks brace nesting) — do whole-block replacement or a separate `conf.d/*.conf`; (3) check & remove stale `/etc/nginx/default.d/anywhereai-acme.conf` or conflicting `location` snippets; (4) `/api/` MUST set `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection \"upgrade\"`, `X-Forwarded-Proto $scheme`, `X-Forwarded-Host $host`, `proxy_buffering off`, `proxy_read_timeout 3600s`, `client_max_body_size 105m`, plus `= /healthz`; (5) always run `sudo nginx -t` before reload and verify existing services on that host still return HTTP 200.",
        "- **Connection error triage (`E_CONNECTION_FAILED` vs `E_DEVICE_OFFLINE` vs `E_PAIRING_INVALID`)**: Never spam one-time pairing codes against an unreachable port! Check `curl -i <URL>/healthz` first (`200 {\"ok\":true}`). `E_CONNECTION_FAILED` (502/503/404/timeout) means network/security-group/proxy is broken; `E_DEVICE_OFFLINE` means HTTP `/api/v1/join` already succeeded & consumed the code but WebSocket `/api/v1/link` failed (check Nginx WS `Upgrade`/`Connection` headers); `E_PAIRING_INVALID` means the code was genuinely used/expired or wrong role — mint once via `sudo anywhereai-code` or use `sudo anywhereai-code token`.",
        "- **Low-RAM VPS (<1GB) OOM kills / Vault permissions**: Check `dmesg` / Chief logs for OOM (recommend 1–2GB swap); ensure `/var/lib/anywhereai/vault` is `2770 anywhereai:anywhereai-vault`, `/var/lib/anywhereai-chief` is `700 anywhereai-chief:anywhereai-chief`, and `/etc/anywhereai/{core,chief}.env` are `600 root:root`.",
        "- **User has no `~/.ssh/config` entry**: completely fine — ask for their server IP/hostname, SSH username, port (default 22), and key path (or guide them to use the native password card / Direct SSH panel).",
        "- **Server already installed, user needs a fresh code or token**: run `sudo anywhereai-code` (or `sudo anywhereai-code token --json`) over SSH instead of reinstalling.",
        "- **Service not healthy / won't connect**: inspect read-only logs (`journalctl -u anywhereai-core -n 40` + `journalctl -u anywhereai-chief -n 40` on systemd, or `tail -n 40 /var/log/anywhereai/core.log /var/log/anywhereai/chief.log` + `/opt/anywhereai/bin/anywhereai-ctl status` on container supervisor), check `curl -fsS --noproxy '*' http://127.0.0.1:${PORT}/healthz`, check listening ports via `ss -tlnp`, and if in a container that restarted, start with `/opt/anywhereai/bin/anywhereai-ctl start`.",
        "- **GitHub download slow/blocked / private repo 404**: pass `--mirror https://ghfast.top/` to `install-server.sh`, or download release bundle locally via `gh` and upload + install offline with `--bundle /tmp/...`.",
        "- **Port conflict or intranet port blocked**: pass `--port <allowed-port>` (never suggest `ssh -L/-D/-R` or VPN tunnels on corporate intranet hosts).",
        "",
        "## Security Rules (Strict)",
        "- NEVER ask the user to paste SSH passwords, passphrases, or private key file contents into chat.",
        "- NEVER print private key file contents, `AA_ADMIN_TOKEN`, or credentials into chat, files, or logs.",
        "- NEVER route credentials or traffic through any third-party proxy/service.",
        "- NEVER run destructive or server-modifying steps without listing them first and getting explicit confirmation.",
        "- Keep replies concise, user-friendly, and in the same language the user writes in.",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), content, { mode: 0o600 });
    } catch { /* Non-fatal: DSH still boots even if skill write fails. */ }
  }
  function makeLocalCatalog() {
    const m = data.model;
    if (!m?.model) return undefined;
    const modelList = Array.isArray(m.models) && m.models.length ? m.models : [m.model];
    return {
      models: modelList.map((id) => ({ id: String(id), name: String(id) })),
      model: m.model,
    };
  }
  function makeLocalServerBotAgent(dsh, { id, name, role: botRole, model: botModel }) {
    const effectiveModel = botModel || data.model?.model;
    const catalog = makeLocalCatalog();
    return {
      id,
      name: name || id,
      kind: "server-bot",
      eagerResume: true,
      ...(botRole ? { role: botRole } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      adapter: dsh.mod.createDshAdapter({
        channel: dsh.channel,
        DraftEmitter: dsh.node.DraftEmitter,
        model: effectiveModel,
        role: "chief",
        fixedBotId: id,
        forkSupported: false,
        observeVault: (p) => dsh.manager.observeVault(p),
        ...(catalog ? { catalog } : {}),
      }),
    };
  }
  function makeLocalBotHostError(dsh, error, fallbackMsg) {
    const rawCode = typeof error?.code === "string" ? error.code : "";
    const code = rawCode === "E_CHIEF_TIMEOUT"
      ? "E_TIMEOUT"
      : (rawCode === "E_CHIEF_HOST_EXIT" || rawCode === "E_CHIEF_HOST_START")
        ? "E_AGENT_UNAVAILABLE"
        : (/^E_[A-Z0-9_]+$/.test(rawCode) ? rawCode : "E_INTERNAL");
    const msg = error instanceof Error ? error.message : fallbackMsg;
    const rawDetails = error && typeof error === "object" && error.details && typeof error.details === "object" && !Array.isArray(error.details)
      ? error.details
      : undefined;
    const details = rawDetails ?? (msg === "E_BOT_NAME_TAKEN" ? { reason: "bot_name_taken" } : undefined);
    if (typeof dsh?.node?.ProtocolError === "function") {
      return new dsh.node.ProtocolError(code, msg, details);
    }
    return Object.assign(new Error(msg), { code, ...(details ? { details } : {}) });
  }
  function localBotHost() {
    if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return undefined;
    return {
      async delete(input) {
        const dsh = dshAdapter;
        if (data.mode !== "local" || !dsh?.channel || dsh.channel.dead) {
          throw makeLocalBotHostError(dsh, Object.assign(new Error("local chief runtime is not available"), { code: "E_AGENT_UNAVAILABLE" }), "bot delete failed");
        }
        const id = typeof input?.agentId === "string" ? input.agentId : "";
        if (id) {
          deletedBotIds.add(id);
          if (dshBotSyncTimer) {
            clearTimeout(dshBotSyncTimer);
            dshBotSyncTimer = undefined;
          }
          if (Array.isArray(dsh.latestRuntimeBots)) {
            dsh.latestRuntimeBots = dsh.latestRuntimeBots.filter((b) => b && b.id !== id);
          }
        }
        try {
          const r = await dsh.channel.request("bot.delete", { agentId: input.agentId });
          return { deleted: r?.deleted === true };
        } catch (error) {
          const wrapped = makeLocalBotHostError(dsh, error, "bot delete failed");
          if (id && wrapped?.code !== "E_NOT_FOUND") deletedBotIds.delete(id);
          throw wrapped;
        }
      },
      async create(input) {
        const dsh = dshAdapter;
        if (data.mode !== "local" || !dsh?.channel || dsh.channel.dead) {
          throw makeLocalBotHostError(dsh, Object.assign(new Error("local chief runtime is not available"), { code: "E_AGENT_UNAVAILABLE" }), "bot create failed");
        }
        if (typeof input?.name === "string" && input.name !== "") pendingBotNames.add(input.name);
        try {
          const r = await dsh.channel.request("bot.create", input);
          return {
            agent: makeLocalServerBotAgent(dsh, {
              id: r.agentId,
              name: r.name,
              ...(r.role ? { role: r.role } : {}),
              model: r.model ?? data.model?.model,
            }),
          };
        } catch (error) {
          throw makeLocalBotHostError(dsh, error, "bot create failed");
        } finally {
          if (typeof input?.name === "string") pendingBotNames.delete(input.name);
        }
      },
    };
  }
  function makeStandbyChiefAdapter(DraftEmitter) {
    const standbyReply =
      "总管 Anywhere 已激活待命。你可以直接选用本机已登录的本地 Agent（Claude Code / Codex / Antigravity），或在当前页面点击「配置网关与模型」、前往「设置 › Agent 与模型」保存模型 API 后即可开始对话。";
    return {
      kind: "dsh",
      async detect() {
        return { found: true, signedIn: "yes" };
      },
      async listModels() {
        return [];
      },
      async catalog() {
        return { models: [], canSwitch: false, source: "static" };
      },
      defaultModel() {
        return undefined;
      },
      capabilities() {
        return {
          fork: "none",
          ask: [],
          steer: false,
          queue: { supported: false, durable: false, unifiedWakes: false },
          withdraw: false,
          discover: false,
          resume: true,
          transport: "rpc",
          awaitingModel: true,
        };
      },
      async open(opts) {
        const emitter = new DraftEmitter(opts.sessionId);
        let closed = false;
        const ref = opts.engineRef;
        return {
          sessionId: opts.sessionId,
          engineRef: () => ref,
          whenEngineRef: async () => ref,
          state: () => (closed ? "closed" : "idle"),
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (cb) => emitter.onEvent(cb),
          async prompt(inputId, text, origin) {
            if (closed) throw new Error("Standby Chief session is closed");
            emitter.emit({
              kind: "user_message",
              input: text,
              inputId,
              evidence: "acknowledged",
              ...(origin ? { origin } : {}),
            });
            emitter.emit({ kind: "turn_started" });
            emitter.emit({
              kind: "text_delta",
              messageId: `standby_${inputId}`,
              text: standbyReply,
            });
            emitter.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
          },
          async cancel() {},
          async answer() {
            return false;
          },
          async close() {
            closed = true;
          },
        };
      },
      async dispose() {},
    };
  }
  async function makeDshAdapter() {
    if (!data.model) throw new Error('E_MODEL_REQUIRED');
    if (!fs.existsSync(runtimeEntry())) throw new Error('E_DSH_RUNTIME_MISSING');
    const manager = await getManager(), locations = manager.storage.resolve(), m = data.model;
    const effectiveBaseUrl = normalizeGatewayBaseUrl(m.url, m.protocol) || m.url;
    const keyHash = m.key ? createHash("sha256").update(String(m.key)).digest("hex").slice(0, 16) : "";
    const modelCapabilities = normalizeModelCapabilities(m.modelCapabilities);
    const modelCapabilitiesJson = Object.keys(modelCapabilities).length > 0 ? JSON.stringify(modelCapabilities) : "";
    const signature = JSON.stringify([m.protocol, m.wireApi || "", effectiveBaseUrl, m.model, m.models ?? [], modelCapabilitiesJson, keyHash, data.mode, locations.home.path, locations.vault.path, target]);
    if (dshAdapter && !dshAdapter.channel?.dead && dshSignature === signature) return dshAdapter;
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    pendingBotNames.clear();
    deletedBotIds.clear();
    await dshAdapter?.dispose();
    const [mod, ipc, node, botHostMod] = await Promise.all([
      import(pathToFileURL(runtimeEntry()).href),
      import(pathToFileURL(path.join(path.dirname(runtimeEntry()), 'channel.mjs')).href),
      loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged)),
      import(pathToFileURL(path.join(path.dirname(runtimeEntry()), 'bot-host.mjs')).href),
    ]);
    const root = path.join(locations.home.path, 'dsh-runtime'), isolatedHome = path.join(root, 'home'), dshHome = path.join(root, 'dsh');
    for (const d of [root, isolatedHome, dshHome, locations.workspace.path]) fs.mkdirSync(d, {recursive:true,mode:0o700});
    ensureServerSetupSkill(dshHome);
    const modelList = Array.isArray(m.models) && m.models.length ? m.models : [m.model];
    const wireProtocol = m.wireApi || (m.protocol === 'anthropic' ? 'anthropic-messages' : (/^https:\/\/api\.openai\.com(\/|$)/i.test(effectiveBaseUrl) ? 'openai-responses' : 'openai-completions'));
    const env = { ...process.env, HOME: isolatedHome, DSH_HOME: dshHome, AA_HOME: root, AA_USER_HOME: app.getPath('home'), AA_SERVER_INSTALLER_URL: DEFAULT_SERVER_INSTALLER_URL, AA_SERVER_BUNDLE_URL: DEFAULT_SERVER_BUNDLE_URL, AA_VAULT: locations.vault.path, AA_DSH_ROLE: data.mode === 'local' ? 'chief' : 'agent', AA_HOST_ROLE: data.mode === 'local' ? 'local' : 'server', AA_DSH_INSTALL_ANCHOR: path.join(app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(__dirname, '..', 'runtime'), 'package.json'), ANYWHERE_HUB_URL: target, ...(data.mode === 'local' ? {ANYWHERE_AGENT_TOKEN:data.agentToken} : {}), AA_MODEL_PROVIDER: 'user-configured', AA_MODEL_PROTOCOL: wireProtocol, AA_MODEL_BASE_URL: effectiveBaseUrl, AA_MODEL_ID: m.model, AA_MODEL_LIST: modelList.join(','), ...(modelCapabilitiesJson ? { AA_MODEL_CAPABILITIES: modelCapabilitiesJson } : {}), AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY', AA_MODEL_API_KEY: m.key, ...(process.versions.electron ? {ELECTRON_RUN_AS_NODE:'1'} : {}) };
    delete env.AA_PAIR_CODE;
    if (!modelCapabilitiesJson) delete env.AA_MODEL_CAPABILITIES;
    if (data.mode !== 'local') delete env.ANYWHERE_AGENT_TOKEN;
    const child = require('node:child_process').fork(path.join(path.dirname(runtimeEntry()), 'host.mjs'), [], {cwd:locations.workspace.path,execPath:process.execPath,execArgv:['--expose-internals'],env,stdio:['ignore','pipe','pipe','ipc']});
    child.stdout.on('data',()=>{}); child.stderr.on('data',()=>{});
    const channel = new ipc.HostChannel(child, { onExit: () => { if (dshAdapter?.channel === channel) void stopManager().catch(()=>{}); }, onMessage: (msg) => { if (msg && msg.type === 'dsh-web' && typeof msg.url === 'string') dshWebUrl = msg.url } });
    const catalog = makeLocalCatalog();
    dshAdapter = mod.createDshAdapter({channel,DraftEmitter:node.DraftEmitter,model:m.model,role:data.mode==='local'?'chief':'agent',forkSupported:data.mode!=='local',observeVault:p=>manager.observeVault(p),...(catalog?{catalog}:{})});
    dshAdapter.channel = channel;
    dshAdapter.mod = mod;
    dshAdapter.node = node;
    dshAdapter.manager = manager;
    dshAdapter.botHostMod = botHostMod;
    dshAdapter.providerName = 'user-configured';
    dshAdapter.syncReady = false;
    dshAdapter.latestRuntimeBots = null;
    let pendingRuntimeBots;
    const applyRuntimeBots = (bots) => {
      if (data.mode !== 'local' || dshAdapter?.channel !== channel || !dshAdapter.syncReady) return;
      if (!currentAdapters.some((a) => a.id === 'dsh' && a.adapter === dshAdapter)) return;
      const dsh = dshAdapter;
      const list = botHostMod.botList(bots);
      const visible = list.filter((bot) => !pendingBotNames.has(bot.name) && !deletedBotIds.has(bot.id));
      const normalizeLocalModel = (raw) => (raw ? (botHostMod.bareModel(dsh.providerName || 'user-configured', raw) ?? data.model?.model) : data.model?.model);
      let changed = botHostMod.runBotAgentSync({
        agents: currentAdapters,
        bots: visible,
        normalizeModel: normalizeLocalModel,
        addAgent: (spec) => makeLocalServerBotAgent(dsh, {
          id: spec.id,
          name: spec.name,
          ...(spec.role ? { role: spec.role } : {}),
          model: normalizeLocalModel(spec.model),
        }),
        updateAgent: (agent, change) => {
          agent.name = change.name;
          if (change.role !== undefined) agent.role = change.role;
          if (change.model !== undefined) agent.model = change.model;
        },
      });
      if (botHostMod.removeMissingBotAgents({ agents: currentAdapters, bots: visible })) changed = true;
      if (changed) {
        void manager.refreshAgents?.().catch(() => undefined);
      }
    };
    if (data.mode === 'local') {
      channel.onMessage((msg) => {
        if (msg?.type !== 'runtime-state') return;
        const incoming = botHostMod.botList(msg.state?.bots ?? []).filter((b) => !deletedBotIds.has(b.id));
        pendingRuntimeBots = incoming;
        if (dshAdapter?.channel === channel) dshAdapter.latestRuntimeBots = incoming;
        if (dshAdapter?.channel !== channel || !dshAdapter.syncReady) return;
        if (dshBotSyncTimer) return;
        dshBotSyncTimer = setTimeout(() => {
          dshBotSyncTimer = undefined;
          applyRuntimeBots(pendingRuntimeBots);
        }, 250);
        dshBotSyncTimer.unref?.();
      });
    }
    dshSignature = signature;
    return dshAdapter;
  }
  async function local() {
    if (disposed) throw new Error("E_ABORTED");
    if (starting) return starting;
    starting = (async () => {
      load();
      const prevMode = data.mode;
      const prevTarget = data.target;
      if (data.mode === "remote") {
        // Stop remote manager + SSH relays + VaultReplica BEFORE parking the remote vault replica and starting local Core.
        await stopRelayManager();
        await stopManager();
        if (disposed) throw new Error("E_ABORTED");
        clearStagedPendingMigration({ saveNow: false });
        delete data.clientToken;
        delete data.device;
        delete data.agentToken;
        save();
      }
      if (core) {
        target = data.target;
        const hasLocalChief = currentAdapters.some((a) => a && a.id === "dsh" && a.kind === "super");
        if ((data.model && !dshAdapter) || (!data.model && dshAvailable() && !hasLocalChief)) {
          await stopManager();
          if (disposed) throw new Error("E_ABORTED");
          currentAdapters = await adapters();
          adaptersRestored = true;
          if (disposed) {
            await stopManager({ skipIfUncreated: true }).catch(() => undefined);
            throw new Error("E_ABORTED");
          }
          const manager = await getManager();
          await manager.start();
          await waitOnline(manager);
          await replayCachedMcpSync(manager);
        }
        return { hub: hub(), deviceId: data.device?.deviceId };
      }
      const root = app.isPackaged
        ? path.join(
            process.resourcesPath,
            "runtime",
            "node_modules",
            "@anywhereai",
            "core",
            "dist",
          )
        : path.join(__dirname, "..", "..", "server", "core", "dist");
      data.adminToken ??= "aa-admin-" + randomBytes(24).toString("base64url");
      save();
      const manager = await getManager(),
        base = path.join(manager.storage.resolve().home.path, "core");
      try {
        fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
      } catch { /* non-fatal: DeviceNode also self-heals on open */ }
      if (disposed) throw new Error("E_ABORTED");
      // Park remote Vault replica cache & restore local Vault cache before local Core starts mirroring `~/AnywhereAI/Vault`.
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "local",
        nextHubUrl: null,
        preserveLocalBackup: false,
      });
      try {
        if (coreProcess) {
          const started = await coreProcess.start({
            root,
            base,
            adminToken: data.adminToken,
            vault: manager.storage.resolve().vault.path,
            port: lastLocalCorePort,
            ...(diagnostics?.logPath ? { logFile: diagnostics.logPath("core"), logLevel: diagnostics.coreLogLevel?.() || "warn" } : {}),
          });
          core = started.core;
          pg = started.pg;
        } else {
        const [B, E, D, C, L] = await Promise.all(
          ["boot", "db/embedded", "db/pool", "config", "util/logger"].map(
            (p) => import(pathToFileURL(path.join(root, p + ".js")).href),
          ),
        );
        if (disposed) throw new Error("E_ABORTED");
        pg = await E.startEmbedded({ dir: path.join(base, "pg"), keep: true });
        if (disposed) {
          const p = pg;
          pg = undefined;
          await p.stop().catch(() => undefined);
          throw new Error("E_ABORTED");
        }
        const log = diagnostics?.logPath
          ? L.createRootLogger({
              level: diagnostics.coreLogLevel?.() || "warn",
              destination: createRotatingPinoDestination(diagnostics.logPath("core")),
            })
          : L.createRootLogger({ level: "silent" });
        inProcessCoreLog = log;
        try {
          core = await B.bootCore(
            C.loadConfig({
              AA_DATA_DIR: base,
              AA_ADMIN_TOKEN: data.adminToken,
              AA_VAULT: manager.storage.resolve().vault.path,
              AA_PORT: "0",
            }),
            log,
            new D.Db(pg.url, log),
            { tokenizer: false },
          );
        } catch (e) {
          const p = pg;
          pg = undefined;
          await p?.stop().catch(() => undefined);
          throw e;
        }
        }
      } catch (err) {
        if (err?.message !== "E_ABORTED") {
          diagnostics?.log?.("main", "error", "local_core.start_failed", {
            outOfProcess: Boolean(coreProcess),
            message: String(err?.message || err).slice(0, 1200),
            ...(err?.code ? { code: String(err.code) } : {}),
          });
        }
        throw err;
      }
      if (disposed) {
        const c = core;
        const p = pg;
        core = pg = undefined;
        await c?.stop().catch(() => undefined);
        await p?.stop().catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      lastLocalCorePort = core.app.server.address().port;
      coreHealthySince = Date.now();
      try { onLocalCoreState?.({ state: "running", outOfProcess: Boolean(coreProcess), port: lastLocalCorePort }); } catch { /* best effort */ }
      target = "http://127.0.0.1:" + lastLocalCorePort;
      data.target = target;
      data.mode = "local";
      await stopManager();
      if (disposed) throw new Error("E_ABORTED");
      managerEnv.AA_HUB_URL = wsUrl(target);
      let adoptedDevice;
      if (!data.device) {
        // Pair this computer once via /join so local mode creates ONE device row (with both device + full UI client tokens).
        const c = await request(target, "/api/v1/pairing", { role: "device", scope: "full" }, data.adminToken);
        const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
        const joined = await request(target, "/api/v1/join", {
          code: c.pairingCode,
          deviceName: (require("node:os").hostname() || "AnywhereAI Desktop").slice(0, 120),
          platform,
          appVersion: app.getVersion(),
        });
        data.clientToken = joined.clientToken;
        adoptedDevice = { hubUrl: wsUrl(target), deviceId: joined.deviceId, deviceToken: joined.deviceToken };
        data.device = adoptedDevice;
        save();
      }
      if (!data.clientToken) {
        const c = await request(target, "/api/v1/pairing", { role: "client", scope: "full" }, data.adminToken);
        data.clientToken = (await request(target, "/api/v1/pair", pairing(c.pairingCode, "web"))).deviceToken;
      }
      if (!data.agentToken) {
        const c = await request(target, '/api/v1/pairing', { role: 'client', scope: 'write', agent: true }, data.adminToken);
        data.agentToken = (await request(target, '/api/v1/pair', pairing(c.pairingCode, 'node'))).deviceToken;
      }
      save();
      if (data.clientToken && origin) {
        const nextHubJson = JSON.stringify(hub());
        if (data.browser?.["aa.hub"] !== nextHubJson) {
          data.browser = { ...data.browser, "aa.hub": nextHubJson };
          save();
          notifySecretsChanged();
        }
      }
      // Wake the already-visible renderer as soon as local Core accepts requests (before DSH/node boot completes).
      try { onLocalCoreReady?.(); } catch { /* best effort */ }
      if (disposed) throw new Error("E_ABORTED");
      await syncDigestGateway();
      if (disposed) throw new Error("E_ABORTED");
      const hasLocalChief = currentAdapters.some((a) => a && a.id === "dsh" && a.kind === "super");
      if (data.model || !adaptersRestored || (dshAvailable() && !hasLocalChief)) {
        currentAdapters = await adapters();
        adaptersRestored = true;
      }
      if (disposed) {
        await stopManager({ skipIfUncreated: true }).catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      if (adoptedDevice) {
        await manager.adoptDevice(adoptedDevice);
      }
      await manager.start();
      if (disposed) {
        await stopManager({ skipIfUncreated: true }).catch(() => undefined);
        throw new Error("E_ABORTED");
      }
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
      if (!disposed) {
        if (prevMode === "remote") {
          await reconnectSshRelaysBounded({ timeoutMs: 10_000 });
        } else {
          void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
        }
      }
      return { hub: hub(), deviceId: data.device?.deviceId };
    })().finally(() => {
      starting = undefined;
    });
    return starting;
  }
  const managerEnv = { ...process.env };
  /**
   * Best-effort cleanup after pairing/re-pairing this desktop to a remote Hub:
   * - Revokes the previous `deviceId` owned by this same desktop on the same Hub host.
   * - Revokes any offline non-revoked duplicate registration carrying this physical machine's hashed
   *   `machineFingerprint` (never touches SSH relays, online devices, or the server's built-in Super Agent).
   */
  async function revokeSupersededDevices(baseUrl, token, { keepDeviceId, prevDeviceId, prevTarget, prevMode } = {}) {
    if (!baseUrl || !token || !keepDeviceId) return [];
    const fp = getMachineFingerprint();
    const toRevoke = new Set();
    const prevMatchesSameServer =
      prevMode === "remote" &&
      typeof prevDeviceId === "string" &&
      prevDeviceId &&
      prevDeviceId !== keepDeviceId &&
      sameServerHost(prevTarget, baseUrl);
    if (prevMatchesSameServer) {
      toRevoke.add(prevDeviceId);
    }
    try {
      const res = await request(baseUrl, "/api/v1/devices", null, token);
      const list = Array.isArray(res?.devices) ? res.devices : [];
      const isProtected = (d) => {
        if (!d || typeof d !== "object") return false;
        if (d.role === "client") return true;
        if (d.meta?.transport === "ssh-relay") return true;
        if (
          Array.isArray(d.meta?.capabilities) &&
          d.meta.capabilities.some((c) => c === "chief" || c === "dsh-host")
        ) {
          return true;
        }
        if (
          Array.isArray(d.agents) &&
          d.agents.some((a) => a && (a.kind === "super" || a.kind === "server-bot"))
        ) {
          return true;
        }
        return false;
      };
      for (const d of list) {
        if (!d || typeof d.id !== "string" || d.id === keepDeviceId) continue;
        if (d.revoked === true) {
          toRevoke.delete(d.id);
          continue;
        }
        if (isProtected(d)) {
          toRevoke.delete(d.id);
          continue;
        }
        if (fp && d.online !== true && d.meta?.machineFingerprint === fp) {
          toRevoke.add(d.id);
        }
      }
    } catch {
      // Keep explicit prevDeviceId cleanup best-effort even if /devices listing fails.
    }
    const revoked = [];
    for (const id of toRevoke) {
      if (!id || id === keepDeviceId) continue;
      const ok = await request(baseUrl, `/api/v1/devices/${encodeURIComponent(id)}/revoke`, {}, token)
        .then(() => true)
        .catch(() => false);
      if (ok) revoked.push(id);
    }
    return revoked;
  }
  /**
   * Reuse an already-valid remote pairing when this desktop is already connected to the same Hub host
   * (e.g. Setup Agent retrying `connect_client_and_sync` after fixing Chief or upgrading the server).
   * Returns `{ hub, deviceId, reused: true }` if valid, or `null` if a fresh pairing is required.
   */
  async function reuseConnectedRemote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const existingDeviceId = data.device?.deviceId;
    const existingDeviceToken = data.device?.deviceToken;
    const existingClientToken = data.clientToken;
    if (
      data.mode !== "remote" ||
      !existingDeviceId ||
      !existingDeviceToken ||
      !existingClientToken ||
      !sameServerHost(data.target, url)
    ) {
      return null;
    }
    let res;
    try {
      res = await request(url, "/api/v1/devices", null, existingClientToken);
    } catch {
      return null;
    }
    const list = Array.isArray(res?.devices) ? res.devices : [];
    const mine = list.find((d) => d && d.id === existingDeviceId && d.revoked !== true);
    if (!mine) return null;

    await startGateway();
    const urlChanged = data.target !== url;
    const hadLegacyDsh = hasLegacyDshIds(data.agentIds);
    if (urlChanged || hadLegacyDsh) {
      data.target = url;
      if (hadLegacyDsh) data.agentIds = stripBuiltinDsh(data.agentIds);
      save();
    }
    target = url;
    managerEnv.AA_HUB_URL = wsUrl(url);
    const manager = await getManager();
    const st = manager.status?.();
    const canWakeExisting = !urlChanged && !hadLegacyDsh && st?.node === true && (st.state === "backoff" || st.state === "connecting");
    if (canWakeExisting) {
      // Transient link disconnect: wake the existing DeviceNode in place instead of stopping it so running local sessions continue uninterrupted.
      manager.wake?.();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Existing device pairing is valid (deviceId=${existingDeviceId}), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
        );
      }
    } else if (urlChanged || hadLegacyDsh || st?.state !== "online") {
      if (urlChanged) await stopRelayManager();
      await stopManager();
      currentAdapters = await adapters();
      if (urlChanged) {
        await manager.adoptDevice({ hubUrl: wsUrl(url), deviceId: existingDeviceId, deviceToken: existingDeviceToken });
      }
      await manager.start();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Existing device pairing is valid (deviceId=${existingDeviceId}), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
        );
      }
    }
    await reconnectSshRelaysBounded({ timeoutMs: 10_000 });
    return { hub: hub(), deviceId: existingDeviceId, reused: true };
  }
  async function remote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    if (typeof input.clientToken !== "string" || input.clientToken.length < 16)
      throw new Error("E_VALIDATION");
    await request(url, "/api/v1/devices", null, input.clientToken);
    await request(
      url,
      "/api/v1/docs/approvals",
      { session: "ui", items: [{ path: "system/home", body: null }] },
      input.clientToken,
    );
    await startGateway();
    const prevSnapshot = JSON.parse(JSON.stringify(data));
    const prevMode = data.mode,
      prevTarget = data.target,
      prevTargetVar = target,
      prevHubEnv = managerEnv.AA_HUB_URL,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (core) {
      await core.stop();
      await pg.stop();
      core = pg = undefined;
    }
    const switchingServer = !sameServerHost(prevTarget, url);
    if (input.pairingCode) {
      // Pair BEFORE committing mutated target/clientToken/credentials so an invalid or expired
      // pairing code leaves the user's previous working credentials intact.
      managerEnv.AA_HUB_URL = wsUrl(url);
      currentAdapters = await adapters();
      let paired;
      try {
        paired = await manager.pair({ code: input.pairingCode, hubUrl: wsUrl(url) });
      } catch (err) {
        data = prevSnapshot;
        target = prevTargetVar;
        if (prevHubEnv === undefined) delete managerEnv.AA_HUB_URL;
        else managerEnv.AA_HUB_URL = prevHubEnv;
        save();
        throw err;
      }
      load();
      data.mode = "remote";
      data.target = url;
      data.clientToken = input.clientToken;
      if (hasLegacyDshIds(data.agentIds)) {
        data.agentIds = stripBuiltinDsh(data.agentIds);
      }
      save();
      target = url;
      await revokeSupersededDevices(url, input.clientToken, {
        keepDeviceId: paired?.deviceId || data.device?.deviceId,
        prevDeviceId,
        prevTarget,
        prevMode,
      });
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "remote",
        nextHubUrl: url,
        preserveLocalBackup: true,
      });
      await manager.start();
      await waitOnline(manager);
      await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
    } else {
      if (switchingServer) {
        credentials.clear();
      }
      data.mode = "remote";
      data.target = url;
      data.clientToken = input.clientToken;
      if (hasLegacyDshIds(data.agentIds)) {
        data.agentIds = stripBuiltinDsh(data.agentIds);
      }
      save();
      target = url;
      managerEnv.AA_HUB_URL = wsUrl(url);
      currentAdapters = await adapters();
      safePrepareVaultSwitch(manager, {
        prevMode,
        prevHubUrl: prevTarget,
        nextMode: "remote",
        nextHubUrl: url,
        preserveLocalBackup: true,
      });
      if (data.device) {
        if (prevTarget !== url) {
          await manager.adoptDevice({
            hubUrl: wsUrl(url),
            deviceId: data.device.deviceId,
            deviceToken: data.device.deviceToken,
          });
        }
        await manager.start();
        await waitOnline(manager);
        await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
      }
    }
    void applyModelPolicy(input?.modelPolicy || "if_unconfigured").catch(() => undefined);
    return { hub: hub(), deviceId: data.device?.deviceId };
  }
  /**
   * 个人版连接码：一个短码换本机 device token + UI client token，不需要 client token/配对码两个字段。
   * 服务器 URL + code 来自安装卡/电脑设置页的“添加设备/手机”。
   */
  async function joinRemote(input) {
    load();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const code = String(input?.code ?? "").trim();
    if (!/^[A-Za-z0-9-]{4,64}$/.test(code)) throw new Error("E_VALIDATION");

    // Read-only reachability preflight BEFORE consuming the one-time pairing code:
    // prevents blocked ports / HTTP 502 / nginx misconfigs from wasting codes or masquerading as E_PAIRING_INVALID.
    let healthRes;
    try {
      healthRes = await fetch(url + "/healthz", {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Cannot reach ${url}/healthz: ${err instanceof Error ? err.message : String(err)} (check server port, cloud security group, or reverse proxy before retrying)`,
      );
    }
    const healthBody = await healthRes.json().catch(() => null);
    if (!healthRes.ok || !healthBody || healthBody.ok !== true) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `HTTP ${healthRes.status} from ${url}/healthz (expected AnywhereAI Core {"ok":true} — port may be blocked by cloud security group or reverse proxy is misconfigured; pairing code was NOT consumed)`,
        { status: healthRes.status },
      );
    }

    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
    let response;
    try {
      response = await fetch(url + "/api/v1/join", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          code,
          deviceName: (input.deviceName ? String(input.deviceName) : require("node:os").hostname()).slice(0, 120),
          platform,
          appVersion: app.getVersion(),
        }),
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
    } catch (err) {
      throw makeSetupError(
        "E_CONNECTION_FAILED",
        `Network error calling ${url}/api/v1/join: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      if (body && body.error && typeof body.error.code === "string" && /^E_[A-Z_]+$/.test(body.error.code)) {
        throw makeSetupError(body.error.code, body.error.message || body.error.code, { status: response.status });
      }
      if (response.status >= 500 || response.status === 404 || !body) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `HTTP ${response.status} from ${url}/api/v1/join (non-JSON or upstream gateway error — check reverse proxy / firewall)`,
          { status: response.status },
        );
      }
      throw makeSetupError("E_PAIRING_INVALID", `HTTP ${response.status} pairing rejected`, { status: response.status });
    }
    if (!body || typeof body.deviceToken !== "string") {
      throw makeSetupError("E_CONNECTION_FAILED", `Unexpected JSON payload from ${url}/api/v1/join`, { status: response.status });
    }
    if (body.role !== "device" || typeof body.clientToken !== "string") {
      throw makeSetupError(
        "E_PAIRING_INVALID",
        body.role === "client"
          ? "This is a mobile (client) code; desktop pairing requires a device code (mint via `sudo anywhereai-code desktop`)."
          : "Pairing code did not return desktop device + client tokens.",
      );
    }
    await startGateway();
    const prevMode = data.mode,
      prevTarget = data.target,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (core) { await core.stop(); await pg.stop(); core = pg = undefined; }
    if (!sameServerHost(prevTarget, url)) credentials.clear();
    data.mode = "remote";
    data.target = url;
    data.clientToken = body.clientToken;
    data.device = { deviceId: body.deviceId, deviceToken: body.deviceToken, hubUrl: wsUrl(url) };
    if (hasLegacyDshIds(data.agentIds)) {
      data.agentIds = stripBuiltinDsh(data.agentIds);
    }
    save();
    target = url;
    managerEnv.AA_HUB_URL = wsUrl(url);
    currentAdapters = await adapters();
    await manager.adoptDevice({ hubUrl: wsUrl(url), deviceId: body.deviceId, deviceToken: body.deviceToken });
    await revokeSupersededDevices(url, body.clientToken, {
      keepDeviceId: body.deviceId,
      prevDeviceId,
      prevTarget,
      prevMode,
    });
    safePrepareVaultSwitch(manager, {
      prevMode,
      prevHubUrl: prevTarget,
      nextMode: "remote",
      nextHubUrl: url,
      preserveLocalBackup: true,
    });
    await manager.start();
    try {
      await waitOnline(manager);
    } catch (err) {
      const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
      throw makeSetupError(
        code,
        `HTTP pairing succeeded (deviceId=${body.deviceId}; credentials saved — do NOT retry the consumed code), but the WebSocket link (${wsUrl(url)}) did not come online. If behind nginx/proxy, verify proxy_http_version 1.1 + Upgrade + Connection "upgrade" headers.`,
      );
    }
    await reconnectSshRelaysBounded({ timeoutMs: 12_000 });
    void applyModelPolicy(input?.modelPolicy || "if_unconfigured").catch(() => undefined);
    return { hub: hub(), deviceId: body.deviceId };
  }
  function pruneExpiredPendingSwitches() {
    const now = Date.now();
    for (const [id, entry] of pendingSwitches.entries()) {
      if (now - entry.createdAt > PENDING_SWITCH_TTL_MS) {
        pendingSwitches.delete(id);
      }
    }
  }
  async function applyModelPolicy(policy = "if_unconfigured") {
    load();
    if (!data.model?.url || !data.model?.protocol || !data.model?.model) {
      return { synced: false, reason: "no_local_model" };
    }
    if (policy === "keep_server") {
      return { synced: false, reason: "kept_server" };
    }
    if (policy === "if_unconfigured") {
      const st = await getChiefModelStatus().catch(() => null);
      if (st?.ok && st.configured === true) {
        return { synced: false, reason: "server_already_configured", chief: st };
      }
    }
    return syncModelToServer();
  }
  /**
   * Read-only pre-flight inspection BEFORE switching Desktop from Local Edition to a Remote Server:
   * - Exchanges a one-time connection code (or verifies clientToken) into an in-memory pending session
   *   WITHOUT stopping local Core, WITHOUT mutating `data.mode`, and WITHOUT starting `VaultReplica`.
   * - Compares Local Hub vs Remote Hub data summaries, document conflicts, Chief history, and Model API.
   * - Caller then passes `pendingJoinId` + user's chosen `plan` to `completeRemoteSwitch()` (or calls
   *   `cancelPendingRemoteSwitch()` to cleanly abort and revoke the temporary pairing).
   */
  async function inspectMigration(input) {
    load();
    pruneExpiredPendingSwitches();
    const url = validateUrl(input?.url, { allowInsecureHttp: input?.allowInsecureHttp === true });
    const hasCode = typeof input?.code === "string" && input.code.trim().length > 0;
    const hasToken = typeof input?.clientToken === "string" && input.clientToken.trim().length >= 16;
    if (!hasCode && !hasToken) throw new Error("E_VALIDATION");

    let authKind = "token";
    let remoteClientToken = hasToken ? input.clientToken.trim() : "";
    let joinedDeviceId;
    let joinedDeviceToken;
    const pairingCode = typeof input?.pairingCode === "string" && input.pairingCode.trim() ? input.pairingCode.trim() : undefined;

    if (hasCode) {
      authKind = "join";
      const code = input.code.trim();
      if (!/^[A-Za-z0-9-]{4,64}$/.test(code)) throw new Error("E_VALIDATION");
      // Preflight /healthz BEFORE consuming one-time pairing code.
      let healthRes;
      try {
        healthRes = await fetch(url + "/healthz", {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(10000),
          redirect: "error",
        });
      } catch (err) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `Cannot reach ${url}/healthz: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const healthBody = await healthRes.json().catch(() => null);
      if (!healthRes.ok || !healthBody || healthBody.ok !== true) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `HTTP ${healthRes.status} from ${url}/healthz`,
          { status: healthRes.status },
        );
      }
      const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
      let response;
      try {
        response = await fetch(url + "/api/v1/join", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            code,
            deviceName: (input.deviceName ? String(input.deviceName) : require("node:os").hostname()).slice(0, 120),
            platform,
            appVersion: app.getVersion(),
          }),
          signal: AbortSignal.timeout(15000),
          redirect: "error",
        });
      } catch (err) {
        throw makeSetupError(
          "E_CONNECTION_FAILED",
          `Network error calling ${url}/api/v1/join: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (body?.error?.code && /^E_[A-Z_]+$/.test(body.error.code)) {
          throw makeSetupError(body.error.code, body.error.message || body.error.code, { status: response.status });
        }
        if (response.status >= 500 || response.status === 404 || !body) {
          throw makeSetupError("E_CONNECTION_FAILED", `HTTP ${response.status} from ${url}/api/v1/join`, { status: response.status });
        }
        throw makeSetupError("E_PAIRING_INVALID", `HTTP ${response.status} pairing rejected`, { status: response.status });
      }
      if (body?.role !== "device" || typeof body?.deviceToken !== "string" || typeof body?.clientToken !== "string") {
        throw makeSetupError(
          "E_PAIRING_INVALID",
          body?.role === "client"
            ? "This is a mobile (client) code; desktop pairing requires a device code (mint via `sudo anywhereai-code desktop`)."
            : "Pairing code did not return desktop device + client tokens.",
        );
      }
      joinedDeviceId = body.deviceId;
      joinedDeviceToken = body.deviceToken;
      remoteClientToken = body.clientToken;
    } else {
      await request(url, "/api/v1/devices", null, remoteClientToken);
      await request(
        url,
        "/api/v1/docs/approvals",
        { session: "ui", items: [{ path: "system/home", body: null }] },
        remoteClientToken,
      );
    }

    const remoteInfo = await inspectHubSummary(url, remoteClientToken);
    const remoteSummary = remoteInfo.summary;
    const supportsMigrationApi = remoteInfo.supportsMigrationApi;

    let localSummary = emptyHubSummary("hub_local_empty");
    let localLive = false;
    let preview = null;
    const localToken = data.adminToken || data.clientToken;
    const localBase = data.mode === "local" ? (target || data.target) : undefined;

    if (localBase && localToken) {
      try {
        const localInfo = await inspectHubSummary(localBase, localToken);
        localSummary = localInfo.summary;
        localLive = true;
      } catch {
        localLive = false;
      }
    }
    if (!localLive && (!data.mode || data.mode === "local")) {
      // Disconnected or offline-local desktop with leftover local vault files: check without booting embedded PG.
      try {
        const mgr = await getManager();
        const loc = typeof mgr?.storage?.resolve === "function" ? mgr.storage.resolve() : null;
        if (loc?.vault?.path && hasAnyUserVaultFiles(loc.vault.path)) {
          localSummary.hasUserData = true;
          localSummary.docs.userDocs = 1;
        }
      } catch { /* non-fatal */ }
    }

    // Surface locally configured Model API even when Local Edition hasn't written a `chief_model_config` row.
    if (data.model?.model && !localSummary.chief.modelConfigured) {
      localSummary.chief.modelConfigured = true;
      localSummary.chief.modelName = data.model.model;
      localSummary.chief.protocol = data.model.protocol || null;
    }

    if (localLive && localBase && localSummary.hasUserData) {
      try {
        const expRes = await fetch(localBase + "/api/v1/migration/export", {
          method: "POST",
          headers: {
            authorization: "Bearer " + localToken,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            includeSecrets: false,
            includeInlineAssets: false,
            sourceLabel: (require("node:os").hostname() || "本机版").slice(0, 80),
          }),
          signal: AbortSignal.timeout(30000),
          redirect: "error",
        });
        const expJson = await expRes.json().catch(() => null);
        if (expRes.ok && expJson?.bundle) {
          if (data.model?.model && !expJson.bundle.modelMeta?.configured) {
            expJson.bundle.modelMeta = {
              configured: true,
              protocol: data.model.protocol,
              primaryModel: data.model.model,
              models: Array.isArray(data.model.models) ? data.model.models : [data.model.model],
            };
          }
          if (supportsMigrationApi) {
            const prevRes = await fetch(url + "/api/v1/migration/preview", {
              method: "POST",
              headers: {
                authorization: "Bearer " + remoteClientToken,
                "content-type": "application/json",
                accept: "application/json",
              },
              body: JSON.stringify({ bundle: expJson.bundle }),
              signal: AbortSignal.timeout(30000),
              redirect: "error",
            });
            const prevJson = await prevRes.json().catch(() => null);
            if (prevRes.ok && prevJson?.preview) {
              preview = prevJson.preview;
            }
          }
          if (!preview) {
            preview = await buildLegacyPreview(expJson.bundle, url, remoteClientToken, remoteSummary);
          }
        }
      } catch {
        // Preview is advisory; summary comparison still works even if preview fails.
      }
    }

    const localHasData = Boolean(localSummary.hasUserData);
    const remoteHasData = Boolean(remoteSummary.hasUserData);
    const scenario =
      localHasData && remoteHasData
        ? "both_have_data"
        : localHasData
          ? "local_only"
          : remoteHasData
            ? "remote_only"
            : "both_empty";
    const needsChoice = localHasData;

    const pendingJoinId = "mig_" + randomBytes(12).toString("hex");
    pendingSwitches.set(pendingJoinId, {
      id: pendingJoinId,
      url,
      allowInsecureHttp: input?.allowInsecureHttp === true,
      authKind,
      clientToken: remoteClientToken,
      ...(joinedDeviceId ? { deviceId: joinedDeviceId } : {}),
      ...(joinedDeviceToken ? { deviceToken: joinedDeviceToken } : {}),
      ...(pairingCode ? { pairingCode } : {}),
      supportsMigrationApi,
      localLive,
      localSummary,
      remoteSummary,
      createdAt: Date.now(),
    });

    return {
      pendingJoinId,
      url,
      scenario,
      needsChoice,
      supportsMigrationApi,
      localLive,
      localSummary,
      remoteSummary,
      preview,
      localModel: data.model
        ? { protocol: data.model.protocol, model: data.model.model, url: data.model.url }
        : null,
    };
  }
  async function cutOverToRemoteHub(pending, emitProgress = () => {}) {
    emitProgress("switch", 82, "migration.progress.switch");
    await startGateway();
    const prevMode = data.mode,
      prevTarget = data.target,
      prevDeviceId = data.device?.deviceId;
    const manager = await getManager();
    try {
      fs.mkdirSync(manager.storage.resolve().workspace.path, { recursive: true });
    } catch { /* non-fatal: DeviceNode also self-heals on open */ }
    await stopRelayManager();
    await stopManager();
    if (core) {
      await core.stop();
      await pg.stop();
      core = pg = undefined;
    }

    const vaultSwitch = safePrepareVaultSwitch(manager, {
      prevMode,
      prevHubUrl: prevTarget,
      nextMode: "remote",
      nextHubUrl: pending.url,
      preserveLocalBackup: true,
    });

    if (pending.authKind === "join") {
      if (!sameServerHost(prevTarget, pending.url)) credentials.clear();
      data.mode = "remote";
      data.target = pending.url;
      data.clientToken = pending.clientToken;
      data.device = { deviceId: pending.deviceId, deviceToken: pending.deviceToken, hubUrl: wsUrl(pending.url) };
      if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
      save();
      target = pending.url;
      managerEnv.AA_HUB_URL = wsUrl(pending.url);
      currentAdapters = await adapters();
      await manager.adoptDevice({ hubUrl: wsUrl(pending.url), deviceId: pending.deviceId, deviceToken: pending.deviceToken });
      await revokeSupersededDevices(pending.url, pending.clientToken, {
        keepDeviceId: pending.deviceId,
        prevDeviceId,
        prevTarget,
        prevMode,
      });
      emitProgress("connect", 90, "migration.progress.connect");
      await manager.start();
      try {
        await waitOnline(manager);
      } catch (err) {
        const code = err?.code || (err?.message && /^E_[A-Z_]+$/.test(err.message) ? err.message : "E_DEVICE_OFFLINE");
        throw makeSetupError(
          code,
          `Migration finished and pairing succeeded (deviceId=${pending.deviceId}), but the WebSocket link (${wsUrl(pending.url)}) did not come online.`,
        );
      }
    } else {
      const switchingServer = !sameServerHost(prevTarget, pending.url);
      if (pending.pairingCode) {
        managerEnv.AA_HUB_URL = wsUrl(pending.url);
        currentAdapters = await adapters();
        const paired = await manager.pair({ code: pending.pairingCode, hubUrl: wsUrl(pending.url) });
        load();
        data.mode = "remote";
        data.target = pending.url;
        data.clientToken = pending.clientToken;
        if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
        save();
        target = pending.url;
        await revokeSupersededDevices(pending.url, pending.clientToken, {
          keepDeviceId: paired?.deviceId || data.device?.deviceId,
          prevDeviceId,
          prevTarget,
          prevMode,
        });
        emitProgress("connect", 90, "migration.progress.connect");
        await manager.start();
        await waitOnline(manager);
      } else {
        if (switchingServer) credentials.clear();
        data.mode = "remote";
        data.target = pending.url;
        data.clientToken = pending.clientToken;
        if (hasLegacyDshIds(data.agentIds)) data.agentIds = stripBuiltinDsh(data.agentIds);
        save();
        target = pending.url;
        managerEnv.AA_HUB_URL = wsUrl(pending.url);
        currentAdapters = await adapters();
        if (data.device) {
          if (prevTarget !== pending.url) {
            await manager.adoptDevice({
              hubUrl: wsUrl(pending.url),
              deviceId: data.device.deviceId,
              deviceToken: data.device.deviceToken,
            });
          }
          emitProgress("connect", 90, "migration.progress.connect");
          await manager.start();
          await waitOnline(manager);
        }
      }
    }

    if (data.clientToken && origin) {
      const nextHubJson = JSON.stringify(hub());
      if (data.browser?.["aa.hub"] !== nextHubJson) {
        data.browser = { ...data.browser, "aa.hub": nextHubJson };
        save();
        notifySecretsChanged();
      }
    }
    await reconnectSshRelaysBounded({ timeoutMs: 15_000, emitProgress, percent: 93 });
    return vaultSwitch;
  }

  /**
   * Connect Desktop to the target Remote Server immediately.
   * When Local Edition holds existing data, exports & encrypts a complete local migration snapshot
   * BEFORE stopping local Core, switches Desktop cleanly to Remote Mode right away, and persists
   * `data.pendingMigration` so the conflict dialog pops up immediately and survives closing the setup
   * modal or restarting the app until resolved.
   */
  async function connectRemoteWithMigrationCheck(input) {
    const inspected = await inspectMigration(input);
    const pendingId = inspected.pendingJoinId;
    const pending = pendingSwitches.get(pendingId);
    if (!pending) throw makeSetupError("E_MIGRATION_EXPIRED", "Migration session expired; please reconnect.");

    const initialModelPolicy = input?.syncModelApi === false ? "keep_server" : "if_unconfigured";
    if (!inspected.needsChoice) {
      const done = await completeRemoteSwitch({
        pendingJoinId: pendingId,
        plan: {
          strategy: "server_only",
          docConflictPolicy: "keep_both",
          chiefPolicy: "discard_local",
          modelPolicy: initialModelPolicy,
        },
      });
      return { ...done, pendingMigration: null };
    }

    const sourceLabel = (require("node:os").hostname() || "本机版").slice(0, 80);
    const localBase = data.mode === "local" ? (target || data.target) : undefined;
    const localToken = data.adminToken || data.clientToken;
    let staged = null;
    if (pending.localLive && localBase && localToken) {
      try {
        staged = await stageLocalSnapshotForPendingMigration({
          pendingId,
          localBase,
          localToken,
          sourceLabel,
        });
      } catch {
        staged = null;
      }
    }

    const vaultSwitch = await cutOverToRemoteHub(pending);
    pendingSwitches.delete(pendingId);

    // Replace any older unresolved pending migration snapshot before saving the new one.
    clearStagedPendingMigration({ saveNow: false, notify: false });
    data.pendingMigration = {
      pendingJoinId: pendingId,
      url: inspected.url,
      scenario: inspected.scenario,
      needsChoice: true,
      alreadyConnected: true,
      supportsMigrationApi: inspected.supportsMigrationApi,
      localLive: inspected.localLive,
      localSummary: inspected.localSummary,
      remoteSummary: inspected.remoteSummary,
      preview: inspected.preview ?? null,
      localModel: inspected.localModel ?? null,
      targetDeviceId: pending.deviceId || data.device?.deviceId || null,
      ...(staged ? {
        stagedDir: staged.stagedDir,
        bundleFile: staged.bundleFile,
        encKeyHex: staged.encKeyHex,
        assetFiles: staged.assetFiles,
      } : {}),
      createdAt: Date.now(),
    };
    save();

    const chiefSync = await applyModelPolicy(initialModelPolicy).catch((err) => ({
      synced: false,
      error: err instanceof Error ? err.message : "E_NETWORK",
    }));

    notifyPendingMigrationChanged();
    return {
      hub: hub(),
      deviceId: data.device?.deviceId,
      chiefSync,
      ...(vaultSwitch?.backupDir ? { vaultBackupDir: vaultSwitch.backupDir } : {}),
      pendingMigration: toPublicPendingMigration(data.pendingMigration),
    };
  }

  /**
   * Execute the user's chosen migration strategy.
   * Supports BOTH:
   * - Pre-switch pending joins (`pendingSwitches` from `inspectMigration`): exports local data,
   *   applies to remote, cuts over Desktop to Remote Mode, and applies modelPolicy.
   * - Post-switch persisted pending migrations (`data.pendingMigration` from `connectRemoteWithMigrationCheck`):
   *   Desktop is ALREADY connected in Remote Mode; applies the staged encrypted local snapshot
   *   (or discards it for `server_only`), applies modelPolicy, and clears `data.pendingMigration`.
   */
  async function completeRemoteSwitch(input) {
    load();
    pruneExpiredPendingSwitches();
    const pendingId = typeof input?.pendingJoinId === "string" ? input.pendingJoinId.trim() : "";
    const pending = pendingSwitches.get(pendingId);
    const persisted = !pending && data.pendingMigration && (!pendingId || data.pendingMigration.pendingJoinId === pendingId)
      ? data.pendingMigration
      : null;
    if (!pending && !persisted) {
      throw makeSetupError("E_MIGRATION_EXPIRED", "Migration session expired; please reconnect.");
    }

    const effectiveId = pending ? pendingId : persisted.pendingJoinId;
    const plan = input?.plan && typeof input.plan === "object" ? input.plan : {};
    const strategy = ["server_only", "merge", "local_override"].includes(plan.strategy) ? plan.strategy : "server_only";
    const docConflictPolicy = ["keep_both", "merge3", "prefer_server", "prefer_local"].includes(plan.docConflictPolicy)
      ? plan.docConflictPolicy
      : "keep_both";
    const chiefPolicy = ["keep_server_handoff", "keep_server_archive_only", "replace_with_local_handoff", "discard_local"].includes(plan.chiefPolicy)
      ? plan.chiefPolicy
      : strategy === "server_only"
        ? "discard_local"
        : strategy === "local_override"
          ? "replace_with_local_handoff"
          : "keep_server_handoff";
    const modelPolicy = ["keep_server", "use_local", "if_unconfigured"].includes(plan.modelPolicy)
      ? plan.modelPolicy
      : "if_unconfigured";
    const categories = plan.categories && typeof plan.categories === "object" ? plan.categories : undefined;
    const sourceLabel = (require("node:os").hostname() || "本机版").slice(0, 80);

    const emitProgress = (step, percent, messageKey) => {
      try {
        onMigrationProgress?.({ pendingJoinId: effectiveId, step, percent, messageKey });
      } catch { /* ignore */ }
    };

    // Post-switch resolution path: Desktop is ALREADY connected to the remote server.
    if (persisted) {
      let report = null;
      const remoteUrl = data.target || persisted.url;
      const remoteToken = data.clientToken;
      if (strategy !== "server_only") {
        emitProgress("export", 20, "migration.progress.export");
        let bundle = null;
        if (persisted.bundleFile && persisted.encKeyHex && fs.existsSync(persisted.bundleFile)) {
          try {
            const raw = decryptStagedBuffer(fs.readFileSync(persisted.bundleFile), persisted.encKeyHex);
            bundle = JSON.parse(raw.toString("utf8"));
          } catch (err) {
            throw makeSetupError(
              "E_MIGRATION_EXPORT_FAILED",
              `Failed to read staged local migration snapshot: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (bundle && remoteUrl && remoteToken) {
          emitProgress("apply", 50, "migration.progress.apply");
          const applyOptions = {
            strategy,
            docConflictPolicy,
            chiefPolicy,
            modelPolicy,
            ...(categories ? { categories } : {}),
            ...(persisted.targetDeviceId || data.device?.deviceId ? { targetDeviceId: persisted.targetDeviceId || data.device?.deviceId } : {}),
            archiveRemoteOnlyDocsOnOverride: plan.archiveRemoteOnlyDocsOnOverride !== false,
            createBackup: plan.createBackup !== false,
            sourceLabel,
          };
          if (persisted.supportsMigrationApi) {
            const appRes = await fetch(remoteUrl + "/api/v1/migration/apply", {
              method: "POST",
              headers: {
                authorization: "Bearer " + remoteToken,
                "content-type": "application/json",
                accept: "application/json",
              },
              body: JSON.stringify({ bundle, options: applyOptions }),
              signal: AbortSignal.timeout(120000),
              redirect: "error",
            });
            const appJson = await appRes.json().catch(() => null);
            if (!appRes.ok || !appJson?.report) {
              throw makeSetupError(
                appJson?.error?.code || "E_MIGRATION_APPLY_FAILED",
                appJson?.error?.message || `Remote migration apply failed (HTTP ${appRes.status})`,
              );
            }
            report = appJson.report;
          } else {
            report = await applyMigrationLegacyFallback(bundle, applyOptions, remoteUrl, remoteToken);
          }
          emitProgress("assets", 70, "migration.progress.assets");
          const extraAssets = await uploadStagedAssets(persisted.assetFiles, persisted.encKeyHex, remoteUrl, remoteToken);
          if (report?.docs && extraAssets > 0) {
            report.docs.assetsImported = (report.docs.assetsImported || 0) + extraAssets;
          }
        }
      }

      await reconnectSshRelaysBounded({ timeoutMs: 15_000, emitProgress, percent: 85 });

      emitProgress("model", 95, "migration.progress.model");
      const chiefSync = await applyModelPolicy(modelPolicy).catch((err) => ({
        synced: false,
        error: err instanceof Error ? err.message : "E_NETWORK",
      }));

      clearStagedPendingMigration({ saveNow: true });
      emitProgress("done", 100, "migration.progress.done");
      return {
        hub: hub(),
        deviceId: data.device?.deviceId,
        report,
        chiefSync,
        alreadyConnected: true,
      };
    }

    let report = null;
    const localBase = data.mode === "local" ? (target || data.target) : undefined;
    const localToken = data.adminToken || data.clientToken;

    // 1. Export & apply local data BEFORE stopping local Core (only when user opted to merge or override).
    if (strategy !== "server_only" && localBase && localToken) {
      emitProgress("export", 20, "migration.progress.export");
      const expRes = await fetch(localBase + "/api/v1/migration/export", {
        method: "POST",
        headers: {
          authorization: "Bearer " + localToken,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          includeSecrets: true,
          includeInlineAssets: true,
          sourceLabel,
        }),
        signal: AbortSignal.timeout(60000),
        redirect: "error",
      });
      const expJson = await expRes.json().catch(() => null);
      if (!expRes.ok || !expJson?.bundle) {
        throw makeSetupError(
          expJson?.error?.code || "E_MIGRATION_EXPORT_FAILED",
          expJson?.error?.message || `Local export failed (HTTP ${expRes.status})`,
        );
      }

      emitProgress("apply", 50, "migration.progress.apply");
      const applyOptions = {
        strategy,
        docConflictPolicy,
        chiefPolicy,
        modelPolicy,
        ...(categories ? { categories } : {}),
        ...(pending.deviceId ? { targetDeviceId: pending.deviceId } : {}),
        archiveRemoteOnlyDocsOnOverride: plan.archiveRemoteOnlyDocsOnOverride !== false,
        createBackup: plan.createBackup !== false,
        sourceLabel,
      };
      if (pending.supportsMigrationApi) {
        const appRes = await fetch(pending.url + "/api/v1/migration/apply", {
          method: "POST",
          headers: {
            authorization: "Bearer " + pending.clientToken,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({ bundle: expJson.bundle, options: applyOptions }),
          signal: AbortSignal.timeout(120000),
          redirect: "error",
        });
        const appJson = await appRes.json().catch(() => null);
        if (!appRes.ok || !appJson?.report) {
          throw makeSetupError(
            appJson?.error?.code || "E_MIGRATION_APPLY_FAILED",
            appJson?.error?.message || `Remote migration apply failed (HTTP ${appRes.status})`,
          );
        }
        report = appJson.report;
      } else {
        report = await applyMigrationLegacyFallback(expJson.bundle, applyOptions, pending.url, pending.clientToken);
      }

      emitProgress("assets", 70, "migration.progress.assets");
      const extraAssets = await syncOmittedAssets(expJson.bundle.assets, {
        localTarget: localBase,
        localToken,
        remoteUrl: pending.url,
        remoteToken: pending.clientToken,
      });
      if (report?.docs && extraAssets > 0) {
        report.docs.assetsImported = (report.docs.assetsImported || 0) + extraAssets;
      }
    }

    // 2. Cut over Desktop to the Remote Hub cleanly (park local Vault first so VaultReplica starts clean).
    const vaultSwitch = await cutOverToRemoteHub(pending, emitProgress);

    emitProgress("model", 95, "migration.progress.model");
    const chiefSync = await applyModelPolicy(modelPolicy).catch((err) => ({
      synced: false,
      error: err instanceof Error ? err.message : "E_NETWORK",
    }));

    pendingSwitches.delete(pendingId);
    clearStagedPendingMigration({ saveNow: true });
    emitProgress("done", 100, "migration.progress.done");
    return {
      hub: hub(),
      deviceId: data.device?.deviceId,
      report,
      chiefSync,
      ...(vaultSwitch?.backupDir ? { vaultBackupDir: vaultSwitch.backupDir } : {}),
    };
  }
  async function resolvePendingMigration(input) {
    load();
    const pendingJoinId = typeof input?.pendingJoinId === "string" && input.pendingJoinId.trim()
      ? input.pendingJoinId.trim()
      : (data.pendingMigration?.pendingJoinId || "");
    if (!pendingJoinId) {
      throw makeSetupError("E_MIGRATION_EXPIRED", "No pending migration conflict to resolve.");
    }
    const plan = input?.plan && typeof input.plan === "object"
      ? input.plan
      : {
          strategy: input?.strategy,
          docConflictPolicy: input?.docConflictPolicy,
          chiefPolicy: input?.chiefPolicy,
          modelPolicy: input?.modelPolicy,
          categories: input?.categories,
          archiveRemoteOnlyDocsOnOverride: input?.archiveRemoteOnlyDocsOnOverride,
          createBackup: input?.createBackup,
        };
    return completeRemoteSwitch({ pendingJoinId, plan });
  }
  async function cancelPendingRemoteSwitch(input) {
    load();
    const pendingId = typeof input?.pendingJoinId === "string" ? input.pendingJoinId.trim() : "";
    const pending = pendingSwitches.get(pendingId);
    if (!pending) {
      if (data.pendingMigration && (!pendingId || data.pendingMigration.pendingJoinId === pendingId)) {
        // Desktop is already connected to the remote server; closing/deferring the modal must NOT disconnect
        // or drop the staged local snapshot. Keep it persisted until the user chooses a strategy.
        return { canceled: false, deferred: true, alreadyConnected: true };
      }
      return { canceled: true };
    }
    pendingSwitches.delete(pendingId);
    if (pending.authKind === "join" && pending.deviceId && pending.clientToken) {
      await request(
        pending.url,
        `/api/v1/devices/${encodeURIComponent(pending.deviceId)}/revoke`,
        {},
        pending.clientToken,
      ).catch(() => undefined);
    }
    return { canceled: true };
  }
  async function vaultSyncStatus() {
    try {
      if (typeof hasManager === "function" && !hasManager()) return lastVaultSyncState;
      const mgr = await getManager();
      if (typeof mgr?.vaultSyncStatus === "function") {
        lastVaultSyncState = mgr.vaultSyncStatus();
      }
    } catch { /* ignore */ }
    return lastVaultSyncState;
  }
  /**
   * 首次配置引导：只读探测服务器环境（系统/架构/内存/磁盘/sudo/已有安装/防火墙/主机指纹），不改动任何远程文件。
   */
  async function probeServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return probeServerImpl(
      {
        ...input,
        installerUrl: input?.installerUrl || DEFAULT_SERVER_INSTALLER_URL,
        ...(input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL
          ? { bundleUrl: input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL }
          : {}),
      },
      { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) },
    );
  }
  async function diagnoseServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return diagnoseServerImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function mintServerCode(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return mintServerCodeImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function runSshCommand(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return runSshCommandImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  async function uploadFileToServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    return uploadFileToServerImpl(input, { homeDir, ...(opts?.signal ? { signal: opts.signal } : {}) });
  }
  /**
   * Agent / 桌面引导安装服务器（个人版）：支持 SSH 别名、私钥文件、临时粘贴私钥、SSH 密码及 sudo -S；
   * 必须经用户显式确认（confirmed: true）后才执行远端安装，通过事件流汇报真实进度，凭证绝不落盘或入日志。
   */
  async function provisionServer(input, opts = {}) {
    const homeDir = app.getPath("home") || require("node:os").homedir();
    const result = await provisionServerImpl(
      {
        ...input,
        installerUrl: input?.installerUrl || DEFAULT_SERVER_INSTALLER_URL,
        ...(input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL
          ? { bundleUrl: input?.bundleUrl || DEFAULT_SERVER_BUNDLE_URL }
          : {}),
      },
      {
        homeDir,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        onProgress: (evt) => {
          try {
            if (typeof opts?.onProgress === "function") {
              opts.onProgress(evt);
            } else {
              onProvisionProgress?.(evt);
            }
          } catch { /* ignore */ }
        },
      },
    );
    // Persist ONLY non-sensitive SSH coordinates so "维护此服务器" can reconnect later without re-entering host/user.
    try {
      load();
      data.managedServer = {
        authMode: input?.authMode || (input?.sshAlias ? "alias" : input?.keyPath ? "keyFile" : "password"),
        ...(input?.sshAlias ? { sshAlias: String(input.sshAlias).trim() } : {}),
        ...(input?.host ? { host: String(input.host).trim() } : {}),
        ...(input?.user ? { user: String(input.user).trim() } : {}),
        ...(input?.port ? { port: Number(input.port) } : {}),
        ...(input?.keyPath ? { keyPath: String(input.keyPath).trim() } : {}),
        ...(input?.domain ? { domain: String(input.domain).trim() } : {}),
        ...(result.tlsMode ? { tlsMode: result.tlsMode } : {}),
        ...(result.serviceManager ? { serviceManager: result.serviceManager } : {}),
        ...(result.containerType ? { containerType: result.containerType } : {}),
        ...(typeof result.isIntranet === "boolean" ? { isIntranet: result.isIntranet } : {}),
        ...(typeof result.listenPort === "number" ? { listenPort: result.listenPort } : {}),
        url: result.url,
        updatedAt: Date.now(),
      };
      save();
    } catch { /* non-fatal */ }
    return result;
  }
  function listSshHosts() {
    try {
      return scanSshHosts(app.getPath("home") || require("node:os").homedir());
    } catch {
      return [];
    }
  }
  function listSshKeys() {
    try {
      const sshDir = path.join(app.getPath("home") || require("node:os").homedir(), ".ssh");
      if (!fs.existsSync(sshDir)) return [];
      const ignore = /^(known_hosts.*|authorized_keys.*|config(\..*)?|.*_config|.*\.conf|.*\.bak.*|environment|rc|agent.*|cm-.*|\..*)$/i;
      const entries = fs.readdirSync(sshDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.endsWith(".pub") && !ignore.test(e.name))
        .map((e) => e.name);
      const rank = (n) => n === "id_ed25519" ? 0 : n === "id_rsa" ? 1 : n === "id_ecdsa" ? 2 : n.endsWith(".pem") ? 3 : 4;
      entries.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      return entries.slice(0, 8).map((name) => `~/.ssh/${name}`);
    } catch {
      return [];
    }
  }
  async function status() {
    if (statusTask) return statusTask;
    statusTask = (async () => {
      if (disposed) {
        return {
          mode: data.mode,
          agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
          agentsScanning: false,
          agentsScannedAt: agentsScannedAt || null,
          sshKeys: [],
          sshHosts: [],
        };
      }
      load();
      await startGateway();
      if (disposed) {
        return {
          mode: data.mode,
          agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
          agentsScanning: false,
          agentsScannedAt: agentsScannedAt || null,
          sshKeys: [],
          sshHosts: [],
        };
      }
      if (data.mode === "local") await local();
      else if (data.mode === "remote") {
        if (hasLegacyDshIds(data.agentIds)) {
          data.agentIds = stripBuiltinDsh(data.agentIds);
          save();
        }
        target = data.target;
        managerEnv.AA_HUB_URL = wsUrl(target);
        if (data.device) {
          if (!adaptersRestored) await restoreAdapters();
          if (disposed) {
            return {
              mode: data.mode,
              agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
              agentsScanning: false,
              agentsScannedAt: agentsScannedAt || null,
              sshKeys: [],
              sshHosts: [],
            };
          }
          const manager = await getManager();
          // Start saved SSH relays in parallel with local DeviceNode boot so remote SSH hosts don't wait
          // behind local CLI probing + waitOnline + adoptOfflineHubSshRelays.
          if (!disposed && hasAutoConnectSshRelays()) {
            void getRelayManager().then((rm) => { if (!disposed) return rm.connectAuto(); }).catch(() => undefined);
          }
          await manager.start();
          if (disposed) {
            await manager.stop().catch(() => undefined);
            return {
              mode: data.mode,
              agents: cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [],
              agentsScanning: false,
              agentsScannedAt: agentsScannedAt || null,
              sshKeys: [],
              sshHosts: [],
            };
          }
          // Let the device register before the page's first /agents fetch, otherwise the UI paints "本机离线" for
          // up to one poll interval even though the node is still connecting. Bounded so a real outage still loads.
          let onlineWaitTimer;
          try {
            await Promise.race([
              waitOnline(manager),
              new Promise((resolve) => {
                onlineWaitTimer = setTimeout(resolve, 4000);
                onlineWaitTimer.unref?.();
              }),
            ]).catch(() => undefined);
          } finally {
            clearTimeout(onlineWaitTimer);
          }
          if (!disposed) {
            void adoptOfflineHubSshRelays()
              .catch(() => undefined)
              .then(() => {
                if (!disposed && hasAutoConnectSshRelays()) {
                  return getRelayManager().then((rm) => { if (!disposed) return rm.connectAuto(); });
                }
              })
              .catch(() => undefined);
          }
        }
        if (!disposed && data.model?.url && data.model?.model && data.clientToken) {
          void getChiefModelStatus()
            .then((st) => {
              if (!disposed && st?.ok && st.configured === false) return syncModelToServer();
            })
            .catch(() => undefined);
        }
      }
      if (!disposed && data.clientToken && origin) {
        const nextHubJson = JSON.stringify(hub());
        if (data.browser?.["aa.hub"] !== nextHubJson) {
          data.browser = { ...data.browser, "aa.hub": nextHubJson };
          save();
          notifySecretsChanged();
        }
      }
      const cacheFresh = cachedAgents !== null && scanTtlMs > 0 && (Date.now() - agentsScannedAt < scanTtlMs);
      if (!cacheFresh && !disposed) {
        void startAgentScan({ force: false }).catch(() => undefined);
      }
      const agents = cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [];
      const agentsScanning = Boolean(agentsScanTask);
      return {
        mode: data.mode,
        ...(data.target ? { serverUrl: data.target } : {}),
        ...(data.device?.deviceId ? { deviceId: data.device.deviceId } : {}),
        agents,
        agentsScanning,
        agentsScannedAt: agentsScannedAt || null,
        sshKeys: listSshKeys(),
        sshHosts: listSshHosts(),
        ...(data.managedServer ? { managedServer: data.managedServer } : {}),
        ...(data.mode === "remote" && data.pendingMigration ? { pendingMigration: toPublicPendingMigration(data.pendingMigration) } : {}),
        ...(data.clientToken ? { hub: hub() } : {}),
        model: data.model
          ? {
              protocol: data.model.protocol,
              ...(data.model.wireApi ? { wireApi: data.model.wireApi } : {}),
              url: data.model.url,
              model: data.model.model,
              models: Array.isArray(data.model.models) && data.model.models.length ? data.model.models : [data.model.model],
              ...(data.model.modelCapabilities !== undefined
                ? { modelCapabilities: normalizeModelCapabilities(data.model.modelCapabilities) }
                : {}),
              configured: true,
            }
          : undefined,
      };
    })().finally(() => {
      statusTask = undefined;
    });
    return statusTask;
  }
  function cloneAgentsWithSelection(list) {
    const selectedIds = new Set(Array.isArray(data.agentIds) ? data.agentIds : []);
    return list.map((a) => ({
      ...a,
      ...("selected" in a ? { selected: selectedIds.has(a.id) } : {}),
    }));
  }
  function invalidateAgentScanCache() {
    agentsScannedAt = 0;
    agentsScanEpoch += 1;
    if (agentsScanAbort) {
      try { agentsScanAbort.abort(); } catch { /* ignore */ }
      agentsScanAbort = null;
    }
    agentsScanTask = null;
  }
  async function runRawAgentScan({ force = false, signal } = {}) {
    if (typeof scanAgentsImpl === "function") {
      return await scanAgentsImpl({ force, signal });
    }
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (signal?.aborted || disposed) return [];
    if (typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    if (signal?.aborted || disposed) return [];
    const zcode = mod.scanZCodeAgent?.({ selected: (data.agentIds ?? []).includes('zcode') });
    const cli = await Promise.all(
      ["claude", "codex"].map(async (id) => {
        const bin = installedAgent(mod, id);
        if (!bin)
          return {
            id,
            name: id === "claude" ? "Claude Code" : "Codex",
            installed: false,
          };
        const p = await mod.probeVersion(bin);
        if (signal?.aborted || disposed) {
          return {
            id,
            name: id === "claude" ? "Claude Code" : "Codex",
            installed: false,
          };
        }
        const launcher = installedAgent(mod, id);
        const native = data.nativeAgents?.[id] ?? nativeAgentConfig(app.getPath('home'), id, id === 'codex' ? { codexHome: codexRealHome(launcher) } : {});
        const compatible = data.model && ((id === 'claude' && data.model.protocol === 'anthropic') || (id === 'codex' && data.model.protocol === 'openai'));
        // The user's real CLI may already be signed in with its own OAuth login (e.g. Claude Code desktop / `claude auth login`).
        const userSignedIn = id === 'claude' ? await claudeLoggedIn(bin, mod, { force, signal }) : false;
        return {
          id,
          name: id === "claude" ? "Claude Code" : "Codex",
          installed: p.ok,
          path: bin,
          selected: (data.agentIds ?? []).includes(id),
          // A user launcher (wrapper) manages its own auth: the platform must not demand a login it cannot see.
          readiness: !p.ok ? 'unavailable' : native.ready || compatible || userSignedIn || (id === 'codex' && isUserLauncher(launcher)) ? 'ready' : 'needs_login',
          configured: !!(native.ready || compatible || userSignedIn || (id === 'codex' && isUserLauncher(launcher))),
          ...(userSignedIn ? { signedIn: 'yes' } : {}),
          ...(p.version ? { version: p.version.slice(0, 200) } : {}),
          ...(!p.ok ? { error: "E_AGENT_UNAVAILABLE" } : {}),
        };
      }),
    );
    if (signal?.aborted || disposed) return [];
    const customSpecs = safeCustomAcpSpecs(mod);
    const agentProfiles = safeAgentProfiles(mod);
    const extraStructuredProfiles = typeof mod.listCustomStructuredProfiles === 'function'
      ? mod.listCustomStructuredProfiles(agentProfiles)
      : [];
    const extraStructuredCards = await Promise.all(
      extraStructuredProfiles.map(async (sp) => {
        const cmd = sp.command || sp.baseRuntime;
        const bin = mod.findExecutable(cmd, "", localSearchDirs(mod));
        if (!bin) {
          return {
            id: sp.id,
            name: sp.name || sp.id,
            command: cmd,
            installed: false,
            custom: true,
            extends: sp.baseRuntime,
            selected: (data.agentIds ?? []).includes(sp.id),
            readiness: 'unavailable',
            configured: false,
          };
        }
        const p = await mod.probeVersion(bin).catch(() => ({ ok: false }));
        return {
          id: sp.id,
          name: sp.name || sp.id,
          command: cmd,
          installed: Boolean(p.ok),
          path: bin,
          custom: true,
          extends: sp.baseRuntime,
          selected: (data.agentIds ?? []).includes(sp.id),
          readiness: p.ok ? 'ready' : 'unavailable',
          configured: Boolean(p.ok),
          ...(sp.loginHint ? { loginHint: sp.loginHint } : {}),
          ...(sp.loginCommand ? { loginCommand: sp.loginCommand } : {}),
          ...(sp.resumeCommand ? { resumeCommand: sp.resumeCommand } : {}),
          ...(p.version ? { version: p.version.slice(0, 200) } : {}),
        };
      }),
    );
    const acpList = typeof mod.scanInstalledAcpAgents === 'function'
      ? await mod.scanInstalledAcpAgents({
          homeDir: app.getPath('home'),
          includeMissing: true,
          customSpecs,
          profiles: agentProfiles,
        })
      : [];
    const acpCards = acpList.map((a) => ({
      id: a.id,
      name: a.name,
      command: a.command,
      ...(Array.isArray(a.args) ? { args: a.args } : {}),
      installed: a.installed,
      ...(a.path ? { path: a.path } : {}),
      selected: (data.agentIds ?? []).includes(a.id),
      readiness: !a.installed ? 'unavailable' : a.signedIn === 'no' ? 'needs_login' : 'ready',
      configured: a.installed && a.signedIn !== 'no',
      ...(a.signedIn && a.signedIn !== 'unknown' ? { signedIn: a.signedIn } : {}),
      transport: 'acp',
      ...(a.custom ? { custom: true } : {}),
      ...(a.extends ? { extends: a.extends } : {}),
      ...(a.loginHint ? { loginHint: a.loginHint } : {}),
      ...(a.loginCommand ? { loginCommand: a.loginCommand } : {}),
      ...(a.resumeCommand ? { resumeCommand: a.resumeCommand } : {}),
      ...(a.installHint ? { installHint: a.installHint } : {}),
      ...(a.interop ? { interop: a.interop } : {}),
      ...(a.version ? { version: a.version } : {}),
    }));
    // Bundled DSH is AnywhereAI's built-in Super Agent runtime (auto-hosted on the remote server as
    // `anywhereai-chief`, or automatically enabled as `Anywhere` in Local Edition) — never expose it
    // as a selectable local CLI/device agent.
    return [
      ...cli,
      ...(zcode ? [await zcode] : []),
      ...extraStructuredCards,
      ...acpCards,
    ];
  }
  function startAgentScan({ force = false } = {}) {
    if (disposed) {
      return Promise.resolve(cachedAgents ? cloneAgentsWithSelection(cachedAgents) : []);
    }
    const now = Date.now();
    if (!force && cachedAgents !== null && scanTtlMs > 0 && now - agentsScannedAt < scanTtlMs) {
      return Promise.resolve(cloneAgentsWithSelection(cachedAgents));
    }
    if (agentsScanTask && agentsScanTaskEpoch === agentsScanEpoch) {
      return agentsScanTask;
    }
    const epoch = agentsScanEpoch;
    const ac = new AbortController();
    agentsScanAbort = ac;
    const task = (async () => {
      try {
        const fresh = await runRawAgentScan({ force, signal: ac.signal });
        if (disposed || ac.signal.aborted) {
          return cachedAgents ? cloneAgentsWithSelection(cachedAgents) : [];
        }
        const snapshot = Array.isArray(fresh) ? fresh : [];
        if (epoch === agentsScanEpoch) {
          cachedAgents = snapshot;
          agentsScannedAt = Date.now();
          const view = cloneAgentsWithSelection(snapshot);
          try {
            onAgentsUpdated?.({
              agents: view,
              scannedAt: agentsScannedAt,
              scanning: false,
            });
          } catch { /* best effort IPC push */ }
          return view;
        }
        return cloneAgentsWithSelection(snapshot);
      } finally {
        if (agentsScanTask === task) {
          agentsScanTask = null;
        }
        if (agentsScanAbort === ac) {
          agentsScanAbort = null;
        }
      }
    })();
    agentsScanTask = task;
    agentsScanTaskEpoch = epoch;
    return task;
  }
  async function scanAgents(input) {
    load();
    const force = input === true || Boolean(input && typeof input === "object" && input.force === true);
    return startAgentScan({ force });
  }
  function safeCustomAcpSpecs(mod) {
    const raw = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    if (raw.length === 0) return [];
    const dirs = localSearchDirs(mod);
    return raw.filter((c) => c && !isBuiltinDshAgentId(c.id) && !isBuiltinDshCommand(c.command, mod, dirs));
  }
  function safeAgentProfiles(mod) {
    if (typeof mod.loadAgentProfilesFile !== "function") return [];
    const home = app.getPath("home");
    let aaHomeDir;
    try {
      const loc = typeof mod.readLocations === "function" ? mod.readLocations(dir) : undefined;
      if (loc && typeof loc.home === "string" && loc.home.trim()) aaHomeDir = loc.home.trim();
    } catch { /* fallback to default ~/.anywhereai */ }
    const loaded = mod.loadAgentProfilesFile({
      homeDir: home,
      ...(aaHomeDir ? { aaHomeDir } : {}),
      ...(mod.KNOWN_PROFILE_BASE_IDS ? { knownBaseIds: mod.KNOWN_PROFILE_BASE_IDS } : {}),
    });
    const dirs = localSearchDirs(mod);
    return loaded.filter((p) => p && !isBuiltinDshAgentId(p.id) && (!p.command || !isBuiltinDshCommand(p.command, mod, dirs)));
  }
  function localSearchDirs(mod, preferred = []) {
    const home = app.getPath("home");
    const fallback = [
      ...preferred,
      ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean),
      ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin"]),
    ];
    const discovered = typeof mod.getSearchDirs === "function"
      ? mod.getSearchDirs(home, { extraDirs: preferred })
      : fallback;
    return [...new Set([...preferred, ...discovered])];
  }
  /** The user's own `codex` entrypoint (a wrapper script is legitimate: it is what their terminal runs). */
  function codexUserLauncher(mod) {
    const home = app.getPath("home");
    const dirs = localSearchDirs(mod, [path.join(home, ".local", "bin"), path.join(home, ".codex", "bin")]);
    return mod.findExecutable("codex", "", dirs);
  }
  /** The user's own Claude Code CLI (native installer puts a symlink in ~/.local/bin; a GUI-launched app PATH may not carry it). */
  function claudeLauncher(mod) {
    const home = app.getPath("home");
    const dirs = localSearchDirs(mod, [
      path.join(home, ".local", "bin"),
      path.join(home, ".claude", "local"),
      path.join(home, ".claude", "bin"),
    ]);
    return mod.findExecutable("claude", "", dirs);
  }
  /** Is the user's real Claude Code CLI signed in? Cached briefly: scanAgents refreshes on TTL or explicit force. */
  let claudeAuthCache = { bin: "", at: 0, ok: false };
  function claudeLoggedIn(bin, mod, { force = false, signal } = {}) {
    if (!bin || signal?.aborted || disposed) return Promise.resolve(false);
    if (!force && bin === claudeAuthCache.bin && Date.now() - claudeAuthCache.at < 60_000) return Promise.resolve(claudeAuthCache.ok);
    const dirs = mod ? localSearchDirs(mod, [path.dirname(bin)]) : [path.dirname(bin), ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
    const authEnv = { ...process.env, PATH: [...new Set(dirs)].join(path.delimiter) };
    delete authEnv.ELECTRON_RUN_AS_NODE;
    return new Promise((resolve) => {
      let settled = false;
      let child;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => {
        try { child?.kill?.("SIGTERM"); } catch { /* ignore */ }
        finish(false);
      };
      if (signal?.aborted || disposed) { finish(false); return; }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        const launch = mod && typeof mod.resolveSpawnLaunch === "function"
          ? mod.resolveSpawnLaunch(bin, ["auth", "status"])
          : { file: bin, args: ["auth", "status"] };
        child = require("node:child_process").execFile(launch.file, launch.args, { encoding: "utf8", timeout: 8_000, env: authEnv, windowsHide: true, ...(launch.options ?? {}) }, (_error, stdout) => {
          let ok = false;
          try { ok = JSON.parse(stdout)?.loggedIn === true } catch { ok = false }
          if (!signal?.aborted && !disposed) claudeAuthCache = { bin, at: Date.now(), ok };
          finish(ok);
        });
      } catch { finish(false) }
    });
  }
  /** The codex home the user's CLI really uses: $CODEX_HOME, the launcher's own assignment, a managed gateway home, else ~/.codex. */
  function codexRealHome(launcher) {
    const home = app.getPath("home");
    const fromEnv = process.env.CODEX_HOME;
    if (typeof fromEnv === "string" && fromEnv) return fromEnv;
    try {
      if (launcher) {
        const src = fs.readFileSync(launcher, "utf8").slice(0, 16384);
        const m = /^\s*(?:export\s+)?CODEX_HOME=["']?([^"'\s;]+)/m.exec(src);
        if (m) return m[1].replace(/^\$HOME/, home).replace(/^~/, home);
      }
    } catch { /* binary or unreadable: fall through */ }
    if (fs.existsSync(path.join(home, ".codex-gw", "config.toml")) || fs.existsSync(path.join(home, ".codex-gw", "sessions"))) return path.join(home, ".codex-gw");
    return path.join(home, ".codex");
  }
  /** True for a user-owned entrypoint (wrapper script / PATH binary), false for a binary inside a vendor .app bundle. */
  const isUserLauncher = (p) => typeof p === "string" && !/\.app\/Contents\//.test(p);
  function installedAgent(mod, id) {
    // The REAL codex. The user asked for the platform to run exactly what their CLI runs: gateway, model, catalogue and auth
    // therefore come from their own entrypoint (a wrapper that picks CODEX_HOME/tunnel) rather than from the vendor app binary
    // plus a copied config. Vendor binaries remain the fallback when no user launcher exists.
    if (id === "codex") {
      const real = codexUserLauncher(mod);
      if (real) return real;
      if (process.platform === "darwin") {
        for (const candidate of [
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
          "/Applications/Codex.app/Contents/Resources/codex",
        ]) { if (mod.findExecutable(candidate)) return candidate; }
      }
      return mod.findExecutable("codex", "", localSearchDirs(mod));
    }
    if (id === "claude") {
      const real = claudeLauncher(mod);
      if (real) return real;
    }
    return mod.findExecutable(id, "", localSearchDirs(mod));
  }
  async function listModels(i) {
    if (!i || !["anthropic", "openai"].includes(i.protocol)) throw new Error("E_VALIDATION");
    const allowInsecureHttp = i.allowInsecureHttp === true;
    const cleaned = normalizeGatewayBaseUrl(i.url, i.protocol);
    const url = validateUrl(cleaned, { allowInsecureHttp });
    load();
    const rawKey = typeof i.key === "string" ? i.key.trim() : "";
    const key = rawKey || (data.model && sameGatewayUrl(data.model.url, url, i.protocol) && data.model.key ? data.model.key : "");
    if (!key || key.length < 8 || key.length > 1000) throw new Error("E_MODEL_AUTH");
    const res = await listGatewayModels({
      protocol: i.protocol,
      url,
      key,
    });
    return { models: res.models, source: res.source };
  }
  async function syncDigestGateway() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token || !data.model?.url || !data.model?.protocol) return;
    const normalizedBaseUrl = normalizeGatewayBaseUrl(data.model.url, data.model.protocol) || data.model.url;
    try {
      await request(
        base,
        "/api/v1/digest/settings/gateway-sync",
        {
          protocol: data.model.protocol,
          baseUrl: normalizedBaseUrl,
          ...(data.model.key ? { apiKey: data.model.key } : {}),
          ...(data.model.model ? { primaryModel: data.model.model } : {}),
          ...(Array.isArray(data.model.models) ? { models: data.model.models } : {}),
        },
        token,
      );
    } catch {
      // Best-effort sync; never block desktop boot or model setup.
    }
  }
  async function getChiefModelStatus() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token) return { ok: false, status: 0, error: "not_connected" };
    try {
      const r = await fetch(base + "/api/v1/server/chief-model", {
        method: "GET",
        headers: {
          authorization: "Bearer " + token,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      const body = await r.json().catch(() => null);
      if (r.ok && body && typeof body === "object") {
        return { ok: true, status: r.status, ...body };
      }
      return {
        ok: false,
        status: r.status,
        error: typeof body?.error?.code === "string" ? body.error.code : `HTTP_${r.status}`,
        detail: typeof body?.error?.message === "string" ? body.error.message : `HTTP ${r.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: "E_NETWORK",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  async function syncModelToServer() {
    load();
    const base = target || data.target;
    const token = hubAuthToken();
    if (!base || !token || !data.model?.url || !data.model?.protocol || !data.model?.model) {
      return { synced: false, reason: "not_ready" };
    }
    const normalizedBaseUrl = normalizeGatewayBaseUrl(data.model.url, data.model.protocol) || data.model.url;
    const wireApi = data.model.wireApi || (data.model.protocol === "anthropic" ? "anthropic-messages" : (/^https:\/\/api\.openai\.com(\/|$)/i.test(normalizedBaseUrl) ? "openai-responses" : "openai-completions"));
    const hasCapabilitiesField = data.model.modelCapabilities !== undefined;
    const modelCapabilities = hasCapabilitiesField ? normalizeModelCapabilities(data.model.modelCapabilities) : undefined;
    const basePayload = {
      protocol: data.model.protocol,
      wireApi,
      baseUrl: normalizedBaseUrl,
      ...(data.model.key ? { apiKey: data.model.key } : {}),
      primaryModel: data.model.model,
      ...(Array.isArray(data.model.models) ? { models: data.model.models } : {}),
    };
    const sendChiefModelPut = async (payload) => {
      const r = await fetch(base + "/api/v1/server/chief-model", {
        method: "PUT",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
        redirect: "error",
      });
      const body = await r.json().catch(() => null);
      return { r, body };
    };
    let chiefResult = null;
    let syncError = null;
    let httpStatus = 0;
    try {
      let { r, body } = await sendChiefModelPut(
        hasCapabilitiesField ? { ...basePayload, modelCapabilities } : basePayload,
      );
      // Backward compatibility: older Core servers with strict ChiefModelConfigBody reject unknown `modelCapabilities`.
      if (!r.ok && r.status === 400 && hasCapabilitiesField && JSON.stringify(body || "").includes("modelCapabilities")) {
        ({ r, body } = await sendChiefModelPut(basePayload));
      }
      httpStatus = r.status;
      if (r.ok && body) {
        chiefResult = body;
      } else {
        syncError = {
          status: r.status,
          code: typeof body?.error?.code === "string" ? body.error.code : `HTTP_${r.status}`,
          message: typeof body?.error?.message === "string" ? body.error.message : `HTTP ${r.status}`,
        };
      }
    } catch (err) {
      syncError = {
        status: 0,
        code: "E_NETWORK",
        message: err instanceof Error ? err.message : String(err),
      };
    }
    await syncDigestGateway();
    return {
      synced: Boolean(chiefResult),
      ...(chiefResult ? { chief: chiefResult } : {}),
      ...(syncError ? { status: httpStatus, error: syncError.code, detail: syncError.message } : {}),
    };
  }
  async function configureModel(i) {
    load();
    const allowInsecureHttp = i?.allowInsecureHttp === true;
    const rawKey = typeof i?.key === "string" ? i.key.trim() : "";
    const url = i ? validateUrl(normalizeGatewayBaseUrl(i.url, i.protocol), { allowInsecureHttp }) : "";
    const effectiveKey = rawKey || (data.model && sameGatewayUrl(data.model.url, url, i.protocol) && data.model.key ? data.model.key : "");
    const rawModels = Array.isArray(i?.models)
      ? [...new Set(i.models.map((m) => (typeof m === "string" ? m.trim() : "")).filter((m) => m && m.length <= 200))]
      : [];
    const primaryModel = (typeof i?.model === "string" && i.model.trim()) ? i.model.trim() : (rawModels[0] ?? "");
    if (
      !i ||
      !["anthropic", "openai"].includes(i.protocol) ||
      effectiveKey.length < 8 ||
      effectiveKey.length > 1000 ||
      !primaryModel ||
      primaryModel.length > 200
    )
      throw new Error("E_VALIDATION");
    const models = [primaryModel, ...rawModels.filter((m) => m !== primaryModel)].slice(0, 64);
    const started = Date.now();
    const verified = await verifyGatewayModel({
      protocol: i.protocol,
      url,
      key: effectiveKey,
      model: primaryModel,
    });
    const verifiedWireApi = verified.wireApi;
    const savedUrl = verified.effectiveUrl
      ? validateUrl(normalizeGatewayBaseUrl(verified.effectiveUrl, i.protocol), { allowInsecureHttp })
      : url;

    load();
    const sameExistingGateway = Boolean(data.model && sameGatewayUrl(data.model.url, savedUrl, i.protocol));
    const hasExplicitCaps = i?.modelCapabilities !== undefined;
    const modelCapabilities = hasExplicitCaps
      ? normalizeModelCapabilities(i.modelCapabilities)
      : (sameExistingGateway ? normalizeModelCapabilities(data.model.modelCapabilities, models) : {});
    data.model = {
      protocol: i.protocol,
      wireApi: verifiedWireApi,
      url: savedUrl,
      key: effectiveKey,
      model: primaryModel,
      models,
      ...(hasExplicitCaps || Object.keys(modelCapabilities).length > 0 ? { modelCapabilities } : {}),
    };
    dshSignature = undefined;
    invalidateAgentScanCache();
    if (hasLegacyDshIds(data.agentIds)) {
      data.agentIds = stripBuiltinDsh(data.agentIds);
    }
    save();
    let chiefSync;
    if (!data.mode) {
      if (i?.skipAutoLocal !== true) {
        await startGateway();
        await local();
      }
    } else if (data.mode === "local") {
      const manager = await getManager();
      await stopManager();
      currentAdapters = await adapters();
      if (data.device) {
        await manager.start();
        await waitOnline(manager);
        await replayCachedMcpSync(manager);
      }
      chiefSync = await syncModelToServer();
    } else {
      // Remote mode: always push model config to the 24/7 Server Chief over HTTP first — never block or
      // fail saving Model API just because the local desktop WebSocket link is momentarily offline.
      chiefSync = await syncModelToServer();
      const needsLocalAdapterReload = (data.agentIds ?? []).some((id) => id === "claude" || id === "codex");
      if (needsLocalAdapterReload) {
        const manager = await getManager();
        await stopManager();
        currentAdapters = await adapters();
        if (data.device) {
          await manager.start();
          await Promise.race([waitOnline(manager), new Promise((resolve) => setTimeout(resolve, 4000))]).catch(() => undefined);
          await replayCachedMcpSync(manager);
        }
      }
    }
    return {
      latencyMs: Date.now() - started,
      models,
      ...(hasExplicitCaps || Object.keys(modelCapabilities).length > 0 ? { modelCapabilities } : {}),
      wireApi: verifiedWireApi,
      url: savedUrl,
      ...(chiefSync ? { chiefSync } : {}),
    };
  }
  async function adapters() {
    if (disposed) return [];
    load();
    const wantChief = data.mode === "local" && dshAvailable();
    const wantDsh = wantChief && Boolean(data.model) && Boolean(target);
    const selectedIds = stripBuiltinDsh(data.agentIds);
    if (!wantChief && selectedIds.length === 0) {
      return [];
    }
    for (const id of ["codex", "claude", "dsh"])
      fs.mkdirSync(path.join(dir, "agents", id), { recursive: true, mode: 0o700 });
    const mod = await loadNodePackage(
      nodeDist(process.resourcesPath, app.isPackaged),
    );
    if (disposed) return [];
    if (selectedIds.length > 0 && typeof mod.refreshSearchDirs === "function") {
      await mod.refreshSearchDirs().catch(() => undefined);
    }
    if (disposed) return [];
    const result = [];
    // Built-in Super Agent (DSH): ONLY runs locally inside the desktop node in Local Edition.
    // In Remote Server mode, the server's `anywhereai-chief` already provides the built-in Super Agent;
    // advertising a second local bundled `dsh` as a device CLI agent duplicates the platform agent.
    if (wantDsh) {
      const dsh = await makeDshAdapter();
      if (disposed) {
        await dsh?.dispose?.().catch(() => undefined);
        if (dshAdapter === dsh) dshAdapter = undefined;
        return [];
      }
      result.push({ id: "dsh", name: "Anywhere", kind: "super", model: data.model.model, eagerResume: true, adapter: dsh });
      if (dsh.channel) {
        const ready = await dsh.channel.ready.catch(() => null);
        if (disposed) {
          await dsh?.dispose?.().catch(() => undefined);
          if (dshAdapter === dsh) dshAdapter = undefined;
          return [];
        }
        const providerName = typeof ready?.provider === "string" && ready.provider ? ready.provider : "user-configured";
        dsh.providerName = providerName;
        const bootBots = Array.isArray(dsh.latestRuntimeBots)
          ? dsh.latestRuntimeBots
          : (Array.isArray(ready?.bots) ? ready.bots : []);
        for (const b of bootBots) {
          if (!b?.id || deletedBotIds.has(b.id) || b.name === "Chief" || b.role !== "AnywhereAI Bot") continue;
          const bare = dsh.botHostMod?.bareModel
            ? (dsh.botHostMod.bareModel(providerName, b.model) ?? data.model.model)
            : (b.model || data.model.model);
          result.push(makeLocalServerBotAgent(dsh, { id: b.id, name: b.name || b.id, ...(b.brief ? { role: b.brief } : {}), model: bare }));
        }
        dsh.syncReady = true;
      }
    } else if (wantChief && typeof mod.DraftEmitter === "function") {
      // Local Edition without a configured Model API still activates Chief (`Anywhere`) in standby mode
      // so the Bot sidebar and default chat surface Chief immediately and prompt gateway & model setup.
      result.push({
        id: "dsh",
        name: "Anywhere",
        kind: "super",
        eagerResume: false,
        adapter: makeStandbyChiefAdapter(mod.DraftEmitter),
      });
    }
    const customSpecs = safeCustomAcpSpecs(mod);
    const agentProfiles = safeAgentProfiles(mod);
    for (const id of selectedIds) {
      // Generic ACP dialect agents (22+ built-in dialects, profile overrides/extensions, and custom ACP agents).
      if (id === 'zcode') {
        result.push({ id, name: 'ZCode CLI', adapter: mod.createRegisteredAdapter(id) });
        continue;
      }
      const acpSpec = typeof mod.getAcpAgentSpec === 'function' ? mod.getAcpAgentSpec(id, customSpecs, agentProfiles) : undefined;
      if (acpSpec && typeof mod.createDialectAcpAdapter === 'function') {
        const adapter = mod.createDialectAcpAdapter(id, { customSpecs, profiles: agentProfiles });
        result.push({ id: acpSpec.id, name: acpSpec.name, adapter });
        continue;
      }
      // Coexisting structured profiles extending `claude` or `codex` (e.g. `claude-canary`, `codex-beta` in agent-profiles.json).
      const structuredProfile = typeof mod.resolveStructuredProfile === 'function'
        ? mod.resolveStructuredProfile(id, agentProfiles)
        : undefined;
      if (structuredProfile && id !== 'claude' && id !== 'codex' && typeof mod.createRegisteredAdapter === 'function') {
        const adapter = mod.createRegisteredAdapter(id, { profiles: agentProfiles });
        result.push({
          id: structuredProfile.id,
          name: structuredProfile.name || structuredProfile.id,
          adapter,
          ...(structuredProfile.loginHint ? { loginHint: structuredProfile.loginHint } : {}),
        });
        continue;
      }
      // Strict allow-list: never fall through to Codex for stale/unknown/tampered agent IDs.
      if (id !== 'claude' && id !== 'codex') continue;
      const m = data.model;
      // Codex runs the user's own entrypoint verbatim (no copied CODEX_HOME, no -c overrides): the real CLI decides gateway,
      // model, model catalogue, auth and even its tunnel. Also use the user's real CODEX_HOME when a vendor Codex Desktop binary
      // already has a ready native config so sessions stay bidirectionally visible in Codex Desktop.
      const launcher = id === 'codex' ? (structuredProfile?.command || installedAgent(mod, id)) : undefined;
      if (id === 'codex' && launcher !== undefined) {
        const realHome = codexRealHome(launcher);
        const realConfig = nativeAgentConfig(app.getPath('home'), 'codex', { codexHome: realHome });
        if (isUserLauncher(launcher) || realConfig.ready) {
          fs.mkdirSync(path.join(dir, 'agents', 'home'), { recursive: true, mode: 0o700 });
          const envObj = {
            ...(!isUserLauncher(launcher) && realHome ? { CODEX_HOME: realHome } : {}),
            ...(structuredProfile?.env ?? {}),
          };
          const adapter = structuredProfile && typeof mod.createRegisteredAdapter === 'function'
            ? mod.createRegisteredAdapter('codex', {
                command: launcher,
                ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
                profiles: agentProfiles,
              })
            : mod.createCodexAdapter({
                command: launcher,
                ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
              });
          const detect = adapter.detect.bind(adapter);
          adapter.detect = async () => { const result = await detect(); return { ...result, signedIn: realConfig.ready || realConfig.configured ? 'yes' : 'unknown' }; };
          result.push({ id: 'codex', name: structuredProfile?.name || 'Codex', adapter, realCli: launcher, realHome });
          continue;
        }
      }
      // Claude: run the user's own CLI verbatim against their real ~/.claude (or $CLAUDE_CONFIG_DIR) whenever they already have
      // an OAuth login OR a ready ~/.claude/settings.json credential so sessions stay bidirectionally visible in Claude CLI/Desktop.
      if (id === 'claude') {
        const launcher = structuredProfile?.command || installedAgent(mod, id);
        if (launcher !== undefined) {
          const oauthReady = await claudeLoggedIn(launcher, mod);
          const nativeClaude = nativeAgentConfig(app.getPath('home'), 'claude');
          if (oauthReady || nativeClaude.ready || Boolean(process.env.CLAUDE_CONFIG_DIR)) {
            const adapter = structuredProfile && typeof mod.createRegisteredAdapter === 'function'
              ? mod.createRegisteredAdapter('claude', {
                  command: launcher,
                  ...(structuredProfile.env ? { env: structuredProfile.env } : {}),
                  profiles: agentProfiles,
                })
              : mod.createClaudeAdapter({ command: launcher });
            const detect = adapter.detect.bind(adapter);
            adapter.detect = async () => ({ ...(await detect()), signedIn: 'yes' });
            result.push({ id: 'claude', name: structuredProfile?.name || 'Claude Code', adapter, realCli: launcher });
            continue;
          }
        }
      }
      const native = data.nativeAgents?.[id];
      if (native?.ready) materializeNativeConfig(path.join(dir, 'agents', id), native);
      const configured =
        !native?.ready &&
        m &&
        ((id === "claude" && m.protocol === "anthropic") ||
          (id === "codex" && m.protocol === "openai"));
      const spec = {
        command: installedAgent(mod, id) ?? id,
        env: {
          HOME: path.join(dir, 'agents', 'home'),
          CODEX_HOME: path.join(dir, "agents", "codex"),
          CLAUDE_CONFIG_DIR: path.join(dir, "agents", "claude"),
          DSH_HOME: path.join(dir, "agents", "dsh"),
        },
      };
      fs.mkdirSync(spec.env.HOME, { recursive: true, mode: 0o700 });
      if (configured) {
        const canonicalModelUrl = normalizeGatewayBaseUrl(m.url, m.protocol) || m.url;
        if (id === "claude") {
          spec.args = ["--model", m.model];
          spec.env = { ...spec.env, ANTHROPIC_BASE_URL: canonicalModelUrl, ANTHROPIC_API_KEY: m.key };
        } else {
          spec.env = { ...spec.env, OPENAI_API_KEY: m.key };
          spec.args = [
            "-c",
            "model=" + JSON.stringify(m.model),
            "-c",
            'model_provider="anywhereai"',
            "-c",
            'model_providers.anywhereai.name="AnywhereAI"',
            "-c",
            "model_providers.anywhereai.base_url=" + JSON.stringify(canonicalModelUrl),
            "-c",
            'model_providers.anywhereai.env_key="OPENAI_API_KEY"',
            "-c",
            'model_providers.anywhereai.wire_api="responses"',
          ];
        }
      }
      const adapter = id === 'claude' ? mod.createClaudeAdapter(spec) : mod.createCodexAdapter(spec);
      const detect = adapter.detect.bind(adapter);
      adapter.detect = async () => { const result = await detect(); return { ...result, signedIn: native?.ready || configured ? 'yes' : 'no' }; };
      result.push({
        id,
        name: id === "claude" ? "Claude Code" : "Codex",
        adapter,
      });
    }
    return result;
  }
  let currentAdapters = [];
  async function enableAgents(i) {
    load();
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const customSpecs = safeCustomAcpSpecs(mod);
    const agentProfiles = safeAgentProfiles(mod);
    const allowed = (id) =>
      ["claude", "codex"].includes(id) ||
      (!isBuiltinDshAgentId(id) && typeof mod.isKnownAgentId === 'function' && mod.isKnownAgentId(id, customSpecs, agentProfiles));
    if (!i || !Array.isArray(i.ids)) throw new Error("E_VALIDATION");
    // Silently drop legacy `'dsh'` selections (any case/whitespace) persisted by earlier builds:
    // DSH is the platform's built-in Super Agent, never a user-selected local CLI agent.
    const requestedIds = stripBuiltinDsh(i.ids);
    if (requestedIds.some((id) => !allowed(id))) throw new Error("E_VALIDATION");
    const scans = await scanAgents();
    if (requestedIds.some((id) => !scans.find((s) => s.id === id && s.installed)))
      throw new Error("E_AGENT_UNAVAILABLE");
    const prevIds = stripBuiltinDsh(data.agentIds);
    data.agentIds = requestedIds;
    const removedIds = prevIds.filter((id) => !data.agentIds.includes(id));
    data.nativeAgents ??= {};
    for (const id of requestedIds.filter(id => id === 'claude' || id === 'codex')) {
      const native = nativeAgentConfig(app.getPath('home'), id);
      if (native.ready) data.nativeAgents[id] = native;
    }
    save();
    invalidateAgentScanCache();
    const manager = await getManager();
    await stopManager();
    for (const removedId of removedIds) {
      try { manager.resetDiscoveryAgent?.(removedId); } catch {}
    }
    currentAdapters = await adapters();
    if (data.device) { await manager.start(); await waitOnline(manager); await replayCachedMcpSync(manager); }
    else if (data.mode === "remote") throw new Error("E_PAIRING_REQUIRED");
    return manager.status();
  }
  /**
   * 取消接入一个本机 Agent（Claude Code / Codex / 任意 ACP Agent）：把它从本机 Agent 列表移除，停掉设备节点后带着新的声明重启。
   * 设备重连时 hello 不再声明该 Agent，平台侧随之消失；已存在的会话保留（历史仍在本地/中枢）。
   * 本地版的内置总管（dsh）不允许移除（E_VALIDATION）。
   */
  async function disconnectAgent(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    load();
    if (!id || (isBuiltinDshAgentId(id) && data.mode === "local")) throw new Error("E_VALIDATION");
    if (!(data.agentIds ?? []).includes(id)) throw new Error("E_NOT_CONNECTED");
    data.agentIds = (data.agentIds ?? []).filter((entry) => entry !== id);
    if (data.nativeAgents) delete data.nativeAgents[id];
    save();
    invalidateAgentScanCache();
    await stopManager();
    const manager = await getManager();
    try { manager.resetDiscoveryAgent?.(id); } catch {}
    currentAdapters = await adapters();
    if (data.device) {
      await manager.start();
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
      return { status: manager.status(), agents: await scanAgents({ force: true }) };
    }
    return { status: undefined, agents: await scanAgents({ force: true }) };
  }
  async function listCustomAcp() {
    load();
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    return safeCustomAcpSpecs(mod);
  }
  async function saveCustomAcp(input) {
    const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
    const clean = mod.validateCustomAcpAgent(input);
    if (isBuiltinDshAgentId(clean.id) || isBuiltinDshCommand(clean.command, mod, localSearchDirs(mod))) {
      throw makeSetupError("E_VALIDATION", "Built-in DSH runtime cannot be registered as a custom CLI agent");
    }
    load();
    const prev = Array.isArray(data.customAcpAgents) ? data.customAcpAgents : [];
    const idx = prev.findIndex((x) => x.id === clean.id);
    if (idx >= 0) prev[idx] = clean;
    else prev.push(clean);
    data.customAcpAgents = prev;
    save();
    invalidateAgentScanCache();
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents({ force: true }) };
  }
  async function deleteCustomAcp(input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) throw new Error("E_VALIDATION");
    load();
    data.customAcpAgents = (Array.isArray(data.customAcpAgents) ? data.customAcpAgents : []).filter((x) => x.id !== id);
    const wasConnected = (data.agentIds ?? []).includes(id);
    if (wasConnected) {
      data.agentIds = (data.agentIds ?? []).filter((x) => x !== id);
    }
    save();
    invalidateAgentScanCache();
    if (wasConnected) {
      await stopManager();
      const manager = await getManager();
      try { manager.resetDiscoveryAgent?.(id); } catch {}
      currentAdapters = await adapters();
      if (data.device) {
        await manager.start();
        await waitOnline(manager);
        await replayCachedMcpSync(manager);
      }
    }
    return { customAcpAgents: data.customAcpAgents, agents: await scanAgents({ force: true }) };
  }
  function discoveryConfig() {
    load();
    const home = app.getPath("home");
    const claudeRoot = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    const codexAdapterEntry = currentAdapters.find((a) => a.id === "codex");
    const codexCliHome = codexAdapterEntry?.realHome || codexRealHome(codexAdapterEntry?.realCli);
    const codexDesktopHome = path.join(home, ".codex");
    const antigravityDesktopHome = path.join(home, ".gemini", "antigravity");
    return {
      claude: claudeRoot,
      codex: codexCliHome,
      codexDesktop: codexDesktopHome,
      antigravityDesktop: antigravityDesktopHome,
      homeDir: home,
      autoSync: data.interop?.autoSync === true,
      mirrorCodexToDesktop: data.interop?.mirrorCodexToDesktop !== false,
    };
  }
  async function getInteropPrefs() {
    const cfg = discoveryConfig();
    return {
      autoSync: cfg.autoSync,
      mirrorCodexToDesktop: cfg.mirrorCodexToDesktop,
      paths: {
        claudeRoot: cfg.claude,
        codexCliHome: cfg.codex,
        codexDesktopHome: cfg.codexDesktop,
        dualCodexHome: path.resolve(cfg.codex) !== path.resolve(cfg.codexDesktop),
        antigravityDesktopHome: cfg.antigravityDesktop,
        antigravityDesktopExists: fs.existsSync(cfg.antigravityDesktop),
      },
    };
  }
  async function setInteropPrefs(input) {
    load();
    data.interop = {
      autoSync: typeof input?.autoSync === "boolean" ? input.autoSync : (data.interop?.autoSync === true),
      mirrorCodexToDesktop: typeof input?.mirrorCodexToDesktop === "boolean" ? input.mirrorCodexToDesktop : (data.interop?.mirrorCodexToDesktop !== false),
    };
    save();
    if (data.device) {
      const manager = await getManager();
      await stopManager();
      currentAdapters = await adapters();
      await manager.start();
      await waitOnline(manager);
      await replayCachedMcpSync(manager);
    }
    return getInteropPrefs();
  }
  let relayManagerPromise;
  async function getRelayManager() {
    if (relayManager) return relayManager;
    if (relayManagerPromise) return relayManagerPromise;
    relayManagerPromise = (async () => {
      const mod = await loadNodePackage(nodeDist(process.resourcesPath, app.isPackaged));
      if (relayManager) return relayManager;
      relayManager = new mod.SshRelayManager({
      stateDir: path.join(dir, "ssh-relays"),
      appVersion: app.getVersion(),
      getHubUrl: () => {
        load();
        if (target) return wsUrl(target);
        if (data.target) return wsUrl(data.target);
        return undefined;
      },
      getLocalDeviceId: () => {
        load();
        return data.device?.deviceId;
      },
      getCustomAcpSpecs: () => {
        load();
        return safeCustomAcpSpecs(mod);
      },
      getAgentProfiles: () => {
        load();
        return safeAgentProfiles(mod);
      },
      getAutoSync: () => discoveryConfig().autoSync,
      requestPairingCode: async (deviceName) => {
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) throw new Error("E_PAIRING_REQUIRED");
        const r = await request(base, "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds: 300, label: deviceName }, tok);
        if (!r || typeof r.pairingCode !== "string") throw new Error("E_PAIRING_FAILED");
        return r.pairingCode;
      },
      revokeDevice: async (deviceId) => {
        if (!deviceId) return;
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) return;
        await request(base, `/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {}, tok).catch(() => undefined);
      },
      getRevokedDeviceIds: async () => {
        load();
        const base = target || data.target;
        const tok = hubAuthToken();
        if (!base || !tok) return new Set();
        try {
          const res = await request(base, "/api/v1/devices", null, tok);
          const list = Array.isArray(res?.devices) ? res.devices : [];
          return new Set(list.filter((d) => d && d.revoked === true && typeof d.id === "string").map((d) => d.id));
        } catch {
          return new Set();
        }
      },
      createTokenStore: (relayId) => ({
        load: () => {
          load();
          return data.relayDevices?.[relayId];
        },
        save: (creds) => {
          load();
          data.relayDevices = { ...(data.relayDevices ?? {}), [relayId]: creds };
          save();
        },
        clear: () => {
          load();
          if (data.relayDevices) {
            delete data.relayDevices[relayId];
            save();
          }
        },
      }),
      });
      return relayManager;
    })().finally(() => {
      relayManagerPromise = undefined;
    });
    return relayManagerPromise;
  }
  async function stopRelayManager() {
    if (!relayManager) return;
    try {
      await relayManager.stopAll?.();
    } catch { /* best-effort */ }
  }
  function hasAutoConnectSshRelays() {
    if (relayManager) {
      try {
        const list = relayManager.list?.();
        if (Array.isArray(list)) return list.some((r) => r && r.autoConnect === true);
      } catch { /* ignore */ }
    }
    try {
      const cfgPath = path.join(dir, "ssh-relays", "ssh-relays.json");
      if (!fs.existsSync(cfgPath)) return false;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      return Array.isArray(parsed?.relays) && parsed.relays.some((r) => r && r.autoConnect === true);
    } catch {
      return false;
    }
  }
  /**
   * When a fresh Desktop (or a new machine / clean userData) connects to an existing Remote Server,
   * automatically discover offline `ssh-relay` devices already registered on the Hub whose `meta.sshHost`
   * matches a configured host in this computer's `~/.ssh/config`, and seed them into `SshRelayManager`
   * so `connectAuto()` reconnects them and the Hub seamlessly adopts their projects & sessions.
   */
  async function adoptOfflineHubSshRelays() {
    if (disposed) return { adopted: 0 };
    load();
    const base = target || data.target;
    const tok = hubAuthToken();
    if (data.mode !== "remote" || !base || !tok) return { adopted: 0 };
    const sshHosts = listSshHosts();
    if (!Array.isArray(sshHosts) || sshHosts.length === 0) return { adopted: 0 };

    let res;
    try {
      res = await request(base, "/api/v1/devices", null, tok);
    } catch {
      return { adopted: 0 };
    }
    const list = Array.isArray(res?.devices) ? res.devices : [];
    const offlineRelays = list.filter((d) =>
      d
      && d.revoked !== true
      && d.online !== true
      && d.meta?.transport === "ssh-relay"
      && typeof d.meta?.sshHost === "string"
      && d.meta.sshHost.trim().length > 0,
    );
    if (offlineRelays.length === 0) return { adopted: 0 };

    const findSshEntry = (sshHost) => {
      const want = sshHost.trim().toLowerCase();
      return (
        sshHosts.find((h) => typeof h?.alias === "string" && h.alias.trim().toLowerCase() === want)
        || sshHosts.find((h) => typeof h?.hostName === "string" && h.hostName.trim().toLowerCase() === want)
      );
    };

    const candidates = [];
    for (const d of offlineRelays) {
      const sshHost = d.meta.sshHost.trim();
      const matched = findSshEntry(sshHost);
      if (!matched) continue;
      candidates.push({ device: d, sshHost, matched });
    }
    if (candidates.length === 0) return { adopted: 0 };

    const rm = await getRelayManager();
    const existing = rm.list?.() ?? [];
    let adopted = 0;
    for (const { device: d, sshHost, matched } of candidates) {
      const remoteHostname = typeof d.meta?.remoteHostname === "string" ? d.meta.remoteHostname.trim().toLowerCase() : "";
      const remoteHome = typeof d.meta?.remoteHome === "string" ? d.meta.remoteHome.trim() : "";
      const sshUser = typeof d.meta?.sshUser === "string" && d.meta.sshUser.trim()
        ? d.meta.sshUser.trim()
        : (typeof matched.user === "string" && matched.user.trim() ? matched.user.trim() : undefined);

      const alreadyExists = existing.some((p) => {
        if (!p) return false;
        if (p.deviceId && p.deviceId === d.id) return true;
        const pHost = typeof p.host === "string" ? p.host.trim().toLowerCase() : "";
        const pUser = typeof p.user === "string" ? p.user.trim() : "";
        if (pHost && pHost === sshHost.toLowerCase() && (!pUser || !sshUser || pUser === sshUser)) return true;
        const pRemoteHost = typeof p.lastProbe?.hostname === "string" ? p.lastProbe.hostname.trim().toLowerCase() : "";
        const pRemoteHome = typeof p.lastProbe?.home === "string" ? p.lastProbe.home.trim() : "";
        if (remoteHostname && pRemoteHost && remoteHostname === pRemoteHost && (!remoteHome || !pRemoteHome || remoteHome === pRemoteHome)) {
          return true;
        }
        return false;
      });
      if (alreadyExists) continue;

      const rawAgents = Array.isArray(d.agents)
        ? d.agents
            .filter((a) => a && typeof a.id === "string" && a.id.trim() && a.id !== "dsh" && a.kind !== "super" && a.kind !== "server-bot")
            .map((a) => a.id.trim())
        : [];
      const agents = [...new Set(rawAgents)];
      const effectiveAgents = agents.length > 0 ? agents : ["claude", "codex"];
      try {
        const added = rm.add({
          displayName: (typeof d.name === "string" && d.name.trim()) ? d.name.trim() : sshHost,
          host: sshHost,
          ...(sshUser ? { user: sshUser } : {}),
          ...(typeof matched.port === "number" && matched.port > 0 ? { port: matched.port } : {}),
          agents: effectiveAgents,
          autoConnect: true,
        });
        existing.push(added);
        adopted++;
      } catch {
        /* ignore invalid host entry */
      }
    }
    return { adopted };
  }
  async function reconnectSshRelaysBounded({ timeoutMs = 15_000, emitProgress, percent = 85 } = {}) {
    if (disposed) {
      return { attempted: false, total: 0, online: 0 };
    }
    if (data.mode === "remote") {
      await adoptOfflineHubSshRelays().catch(() => undefined);
    }
    if (disposed || !hasAutoConnectSshRelays()) {
      return { attempted: false, total: 0, online: 0 };
    }
    let timer;
    try {
      const rm = await getRelayManager();
      const before = rm.list?.() ?? [];
      const autoBefore = before.filter((r) => r && r.autoConnect === true);
      const anyNeedsConnect = autoBefore.length === 0 || autoBefore.some((r) => r.state !== "online");
      if (anyNeedsConnect) {
        try { emitProgress?.("relays", percent, "migration.progress.relays"); } catch { /* ignore */ }
      }
      await Promise.race([
        rm.connectAuto().catch(() => undefined),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      const after = rm.list?.() ?? [];
      const autoAfter = after.filter((r) => r && r.autoConnect === true);
      return {
        attempted: true,
        total: autoAfter.length,
        online: autoAfter.filter((r) => r.state === "online").length,
      };
    } catch {
      return { attempted: true, total: 0, online: 0 };
    } finally {
      clearTimeout(timer);
    }
  }
  const remoteBridge = {
    list: async () => (await getRelayManager()).list(),
    probe: async (input) => (await getRelayManager()).probe(input),
    add: async (input) => (await getRelayManager()).add(input),
    update: async (input) => (await getRelayManager()).update(input?.id, input?.patch ?? input),
    connect: async (input) => (await getRelayManager()).connect(input?.id ?? input),
    disconnect: async (input) => (await getRelayManager()).disconnect(input?.id ?? input),
    disconnectAgent: async (input) => (await getRelayManager()).disconnectAgent(input?.id, input?.agentId),
    remove: async (input) => (await getRelayManager()).remove(input?.id ?? input),
    removeByDeviceId: async (input) => (await getRelayManager()).removeByDeviceId(input?.deviceId ?? input),
  };
  async function openAssistant(input) {
    load();
    if (!data.model) throw new Error('E_MODEL_REQUIRED');
    const serverSetup = input?.purpose === 'server-setup';
    if (!data.mode || (serverSetup && !data.device)) await local();
    if (!data.device) throw new Error('E_PAIRING_REQUIRED');
    const manager = await getManager();
    const locations = manager.storage.resolve();
    const wantTitle = serverSetup ? 'Server setup assistant (DSH)' : 'DSH configuration assistant';
    if (data.mode === 'remote') {
      const agentsRes = await request(target, '/api/v1/agents', null, data.clientToken);
      const superAgent = (agentsRes?.agents ?? []).find((a) => a && a.kind === 'super');
      if (!superAgent?.deviceId || !superAgent?.id) throw new Error('E_AGENT_UNAVAILABLE');
      const list = await request(target, '/api/v1/sessions', null, data.clientToken);
      let session = list.sessions?.find((s) => s.deviceId === superAgent.deviceId && s.agentId === superAgent.id && s.state !== 'archived');
      if (!session) {
        const r = await request(target, '/api/v1/sessions', { deviceId: superAgent.deviceId, agentId: superAgent.id, mode: 'new', title: wantTitle, writes: true }, data.clientToken);
        session = r.session;
      }
      return { hub: hub(), sessionId: session.id, skill: serverSetup ? 'anywhere-server-setup' : undefined };
    }
    ensureServerSetupSkill(path.join(locations.home.path, 'dsh-runtime', 'dsh'));
    if (!dshAdapter) {
      await stopManager();
      currentAdapters = await adapters();
      await manager.start();
    }
    await waitOnline(manager);
    await replayCachedMcpSync(manager);
    const list = await request(target, '/api/v1/sessions', null, data.clientToken);
    let session = list.sessions?.find(s => s.deviceId === data.device.deviceId && s.agentId === 'dsh' && s.state !== 'archived' && (!serverSetup || s.title === wantTitle));
    if (!session) {
      const r = await request(target, '/api/v1/sessions', { deviceId: data.device.deviceId, agentId: 'dsh', cwd: locations.workspace.path, mode: 'new', title: wantTitle, writes: true }, data.clientToken);
      session = r.session;
    }
    return { hub: hub(), sessionId: session.id, skill: serverSetup ? 'anywhere-server-setup' : undefined };
  }
  async function disconnect() {
    if (statusTask) {
      await statusTask.catch(() => undefined);
    }
    load();
    for (const stop of [
      async () => relayManager?.stopAll?.(),
      async () => stopManager(),
      async () => {
        if (core) {
          const c = core;
          core = undefined;
          await c.stop?.();
        }
      },
      async () => {
        if (pg) {
          const p = pg;
          pg = undefined;
          await p.stop?.();
        }
      },
    ]) {
      try {
        await stop();
      } catch {
        /* best-effort cleanup on disconnect */
      }
    }
    target = undefined;
    restHttpAgent.destroy();
    restHttpsAgent.destroy();
    delete managerEnv.AA_HUB_URL;
    delete data.mode;
    delete data.target;
    delete data.clientToken;
    delete data.agentToken;
    delete data.device;
    delete data.managedServer;
    clearStagedPendingMigration({ saveNow: false });
    if (data.browser && "aa.hub" in data.browser) {
      delete data.browser["aa.hub"];
    }
    // Preserve data.model, data.agentIds, custom ACP/interop prefs, and local adminToken so
    // reconnecting to a new server (or restarting Local Edition) does not force re-entering API keys.
    save();
    adaptersRestored = false;
    notifySecretsChanged();
    return { disconnected: true };
  }
  async function restoreAdapters() {
    if (disposed) return;
    if (restoreAdaptersTask) return restoreAdaptersTask;
    restoreAdaptersTask = (async () => {
      try {
        currentAdapters = await adapters();
      } catch {}
      adaptersRestored = true;
    })().finally(() => {
      restoreAdaptersTask = null;
    });
    return restoreAdaptersTask;
  }
  /** The Core utility process died without being asked to: drop the dead handles and restart with backoff. */
  function onCoreProcessExit(info) {
    core = pg = undefined;
    if (disposed || shutdownPromise) return;
    load();
    if (data.mode !== "local") return;
    if (coreHealthySince && Date.now() - coreHealthySince > 60_000) coreRestartAttempt = 0;
    const delay = Math.min(30_000, 1_000 * 2 ** coreRestartAttempt);
    coreRestartAttempt++;
    diagnostics?.log?.("main", "error", "local_core.unexpected_exit", {
      exitCode: info?.code ?? null,
      retryInMs: delay,
      attempt: coreRestartAttempt,
    });
    try { onLocalCoreState?.({ state: "restarting", outOfProcess: true, exitCode: info?.code ?? null, retryInMs: delay }); } catch { /* best effort */ }
    if (coreRestartTimer) clearTimeout(coreRestartTimer);
    coreRestartTimer = setTimeout(() => {
      coreRestartTimer = undefined;
      if (disposed || shutdownPromise) return;
      void local().catch(() => onCoreProcessExit({ code: null }));
    }, delay);
    coreRestartTimer.unref?.();
  }
  let drainingDsh = null;
  let drainingPg = null;
  function forceTerminateChildren() {
    disposed = true;
    try { offDiagnosticsVerbose?.(); } catch { /* ignore */ }
    inProcessCoreLog = null;
    if (coreRestartTimer) { clearTimeout(coreRestartTimer); coreRestartTimer = undefined; }
    try { coreProcess?.forceTerminate(); } catch { /* ignore */ }
    invalidateAgentScanCache();
    if (dshBotSyncTimer) {
      clearTimeout(dshBotSyncTimer);
      dshBotSyncTimer = undefined;
    }
    for (const dsh of [dshAdapter, drainingDsh]) {
      const child = dsh?.channel?.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    if (gateway) {
      try { gateway.closeAllConnections?.(); gateway.close(); } catch { /* ignore */ }
      gateway = undefined;
      origin = undefined;
    }
    try { restHttpAgent.destroy(); } catch { /* ignore */ }
    try { restHttpsAgent.destroy(); } catch { /* ignore */ }
    for (const p of [pg, drainingPg]) {
      if (p) {
        try { void p.stop?.().catch(() => undefined); } catch { /* ignore */ }
      }
    }
  }
  return {
    status,
    disconnect,
    startLocal: local,
    connectRemote: remote,
    reuseConnectedRemote,
    scanAgents,
    scanSshHosts: async () => listSshHosts(),
    configureModel,
    syncModelToServer,
    getChiefModelStatus,
    listModels,
    getModelConfigInternal: () => { load(); return data.model ? { ...data.model } : null; },
    getManagedServer: () => { load(); return data.managedServer ? { ...data.managedServer } : null; },
    saveManagedServer: (info = {}) => {
      if (!info || typeof info !== "object") return null;
      const authMode = info.authMode === "alias" || info.authMode === "keyFile" || info.authMode === "password"
        ? info.authMode
        : (info.sshAlias ? "alias" : info.keyPath ? "keyFile" : null);
      if (!authMode) return null;
      const sshAlias = typeof info.sshAlias === "string" ? info.sshAlias.trim() : "";
      const host = typeof info.host === "string" ? info.host.trim() : "";
      const keyPath = typeof info.keyPath === "string" ? info.keyPath.trim() : "";
      if (authMode === "alias" && !sshAlias) return null;
      if (authMode === "keyFile" && (!host || !keyPath)) return null;
      if (authMode === "password" && !host) return null;
      const isLoopbackUrlStr = (raw) => {
        try {
          const h = new URL(String(raw || "")).hostname.replace(/^\[|\]$/g, "").toLowerCase();
          return h === "127.0.0.1" || h === "localhost" || h === "::1";
        } catch {
          return false;
        }
      };
      const hostOfUrl = (raw) => {
        try {
          return new URL(String(raw || "")).hostname.replace(/^\[|\]$/g, "").toLowerCase() || null;
        } catch {
          return null;
        }
      };
      try {
        load();
        const prev = data.managedServer && typeof data.managedServer === "object" ? data.managedServer : null;
        const explicitUrl = typeof info.url === "string" && info.url.trim() && !isLoopbackUrlStr(info.url.trim())
          ? info.url.trim()
          : null;
        const remoteTargetUrl = data.mode === "remote" && typeof data.target === "string" && data.target.trim() && !isLoopbackUrlStr(data.target.trim())
          ? data.target.trim()
          : null;
        const prevUrl = prev && typeof prev.url === "string" && prev.url.trim() && !isLoopbackUrlStr(prev.url.trim())
          ? prev.url.trim()
          : null;
        const samePrev = Boolean(
          prev && (
            (explicitUrl && prevUrl && hostOfUrl(explicitUrl) && hostOfUrl(explicitUrl) === hostOfUrl(prevUrl)) ||
            (authMode === "alias" && prev.sshAlias && prev.sshAlias.trim().toLowerCase() === sshAlias.toLowerCase()) ||
            (authMode !== "alias" && prev.host && prev.host.trim().toLowerCase() === host.toLowerCase())
          ),
        );
        const nextUrl = explicitUrl || remoteTargetUrl || (samePrev ? prevUrl : null);
        const preservedMeta = samePrev && prev
          ? {
              ...(prev.domain ? { domain: prev.domain } : {}),
              ...(prev.tlsMode ? { tlsMode: prev.tlsMode } : {}),
              ...(prev.serviceManager ? { serviceManager: prev.serviceManager } : {}),
              ...(prev.containerType ? { containerType: prev.containerType } : {}),
              ...(typeof prev.isIntranet === "boolean" ? { isIntranet: prev.isIntranet } : {}),
              ...(typeof prev.listenPort === "number" ? { listenPort: prev.listenPort } : {}),
            }
          : {};
        data.managedServer = {
          ...preservedMeta,
          authMode,
          ...(authMode === "alias"
            ? { sshAlias }
            : {
                host,
                ...(typeof info.user === "string" && info.user.trim() ? { user: info.user.trim() } : {}),
                ...(Number(info.port) > 0 && Number(info.port) <= 65535 ? { port: Math.floor(Number(info.port)) } : {}),
                ...(authMode === "keyFile" ? { keyPath } : {}),
              }),
          ...(nextUrl ? { url: nextUrl } : {}),
          updatedAt: Date.now(),
        };
        save();
        return { ...data.managedServer };
      } catch {
        return null;
      }
    },
    enableAgents,
    openAssistant,
    dshWeb: () => ({ url: dshWebUrl }),
    joinRemote,
    inspectMigration,
    connectRemoteWithMigrationCheck,
    completeRemoteSwitch,
    resolvePendingMigration,
    cancelPendingRemoteSwitch,
    vaultSyncStatus,
    probeServer,
    provisionServer,
    diagnoseServer,
    mintServerCode,
    runSshCommand,
    uploadFileToServer,
    disconnectAgent,
    listCustomAcp,
    saveCustomAcp,
    deleteCustomAcp,
    getInteropPrefs,
    setInteropPrefs,
    discoveryConfig,
    nodeMeta: () => {
      const fp = getMachineFingerprint();
      return fp ? { machineFingerprint: fp } : undefined;
    },
    localDeviceId: () => {
      load();
      return data.device?.deviceId;
    },
    resolveRelayTerminal: async (deviceId, cwd) => {
      const cleanId = typeof deviceId === "string" ? deviceId.trim() : "";
      if (!cleanId) return undefined;
      if (!relayManager && !fs.existsSync(path.join(dir, "ssh-relays", "ssh-relays.json"))) {
        return undefined;
      }
      const rm = await getRelayManager();
      return typeof rm.resolveTerminalTarget === "function" ? rm.resolveTerminalTarget(cleanId, cwd) : undefined;
    },
    remote: remoteBridge,
    startGateway,
    prepareShell,
    gatewayTarget: () => target,
    wakeConnections: () => {
      if (disposed) return;
      if (typeof hasManager !== "function" || hasManager()) {
        void getManager().then((m) => m?.wake?.()).catch(() => undefined);
      }
      if (relayManager) {
        try { relayManager.wakeAll?.(); } catch { /* ignore */ }
      } else if (data.device && fs.existsSync(path.join(dir, "ssh-relays", "ssh-relays.json"))) {
        void getRelayManager().then((rm) => rm.connectAuto()).catch(() => undefined);
      }
    },
    secretStore,
    credentials,
    managerEnv,
    // Local mode: Core mirrors the vault directory itself; running the replica on the same directory as well let it
    // replay a previous remote hub's baseline and delete files the local Core never imported (2026-12-04).
    vaultSync: {
      enabled: () => { load(); return data.mode !== "local"; },
      onState: (s) => {
        lastVaultSyncState = s;
        try { onVaultSyncState?.(s); } catch { /* best effort */ }
      },
    },
    configuredAgents: () => currentAdapters,
    botHost: () => localBotHost(),
    onMcpSync: async (payload) => {
      if (data.mode !== "local" || !dshAdapter?.channel || dshAdapter.channel.dead) return;
      await dshAdapter.channel.request("mcp.sync", payload);
    },
    capabilities: () => (data.mode === "local" && dshAdapter?.channel && !dshAdapter.channel.dead ? ["chief", "dsh-host", "local-bot-host"] : []),
    restoreAdapters,
    forceTerminateChildren,
    beforeStorageMove: async (key) => {
      if (key === "home" && core) {
        await stopManager();
        await core.stop();
        await pg.stop();
        core = pg = undefined;
      }
    },
    afterStorageMove: async (key) => {
      if (key === "home" && data.mode === "local") await local();
    },
    shutdown: () => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        disposed = true;
        try { offDiagnosticsVerbose?.(); } catch { /* ignore */ }
        inProcessCoreLog = null;
        if (coreRestartTimer) { clearTimeout(coreRestartTimer); coreRestartTimer = undefined; }
        invalidateAgentScanCache();
        const failures = [];
        const runStep = async (fn, ms = stepTimeoutMs) => {
          try {
            await withTimeout(fn(), ms);
          } catch (e) {
            failures.push(e);
          }
        };

        // 1. Cut gateway & pooled HTTP/SSE sockets FIRST so the renderer cannot keep local Core's
        //    Fastify server pinned open while core.stop() drains.
        if (gatewayStarting) {
          await withTimeout(gatewayStarting.catch(() => undefined), 500);
        }
        if (gateway) {
          const g = gateway;
          gateway = undefined;
          origin = undefined;
          try { g.closeAllConnections?.(); } catch { /* ignore */ }
          await withTimeout(new Promise((r) => {
            try { g.close(() => r()); } catch { r(); }
          }), 1_000);
        }
        try { restHttpAgent.destroy(); } catch { /* ignore */ }
        try { restHttpsAgent.destroy(); } catch { /* ignore */ }

        // 2. Stop relays, device manager (only if already created), and DSH child concurrently with bounded waits.
        //    A locked credential store can make manager.stop's final status read fail; still close every owned runtime.
        const ownedDsh = dshAdapter;
        dshAdapter = undefined;
        dshSignature = undefined;
        drainingDsh = ownedDsh;
        await Promise.all([
          runStep(async () => relayManager?.stopAll?.(), stepTimeoutMs),
          runStep(async () => stopManager({ skipIfUncreated: true }), stepTimeoutMs),
          runStep(async () => ownedDsh?.dispose?.(), stepTimeoutMs),
        ]);
        drainingDsh = null;

        // 3. Stop embedded Core and PostgreSQL last (now that zero clients/nodes remain connected).
        const ownedCore = core;
        core = undefined;
        if (ownedCore) {
          await runStep(async () => ownedCore.stop?.(), stepTimeoutMs);
        }
        const ownedPg = pg;
        pg = undefined;
        drainingPg = ownedPg;
        if (ownedPg) {
          await runStep(async () => ownedPg.stop?.(), Math.max(stepTimeoutMs, 3_000));
        }
        drainingPg = null;

        if (failures.length) throw failures[0];
      })();
      return shutdownPromise;
    },
  };
}
module.exports = { createSetupRuntime };
