"use strict";

/**
 * AnywhereAI Desktop In-App Updater & Atomic Restart Engine.
 *
 * Capabilities by platform:
 * - macOS (.app bundle, signed & notarized .zip):
 *     Check -> top-right tag -> release notes & progress -> stream download (with GitHub mirror
 *     fallback) -> SHA-256 verification -> `ditto` extract -> Info.plist bundle ID & version
 *     verification -> `codesign --verify --deep --strict` + TeamIdentifier parity check ->
 *     graceful quit (flushing stores, DeviceNode, Core, embedded PG) -> detached atomic swap
 *     (with automatic rollback if swap fails) -> in-app relaunch!
 * - Linux AppImage (`process.env.APPIMAGE` writable):
 *     Same full in-app flow: stream download -> SHA-256 + ELF verification -> chmod +x ->
 *     graceful quit -> detached atomic AppImage swap (with rollback) -> relaunch!
 * - Windows (NSIS .exe installer):
 *     Check -> stream download with mirror fallback + connect/stall timeouts -> strict SHA-256 &
 *     PE header verification -> graceful quit -> detached PowerShell helper waits for exit and
 *     launches the verified installer interactively (transparent UAC/SmartScreen, no silent bypass).
 * - Linux .deb / system package, or macOS running from read-only DMG / AppTranslocation:
 *     Check -> paced non-nagging reminder cadence (24h -> 72h -> 7d backoff, skippable) +
 *     1-click jump to download installer / release page.
 * - Lightweight Web UI Hot-Update (cross-platform Desktop):
 *     When a compatible `webBundle` (~6 MB) is published, downloads, verifies archive + per-file
 *     SHA-256, hot-reloads the renderer without restarting Electron, and auto-rolls back on crash.
 *
 * Security invariants:
 * - Never writes secrets or tokens into logs, state files, or updater helper env.
 * - Never interpolates untrusted filenames/URLs into shell commands (helper receives paths via env).
 * - Never installs an update without verified SHA-256 (and codesign + TeamID parity on macOS).
 * - Never silently downgrades (strict semver comparison: target must be > current).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");
const { execFile, execFileSync, spawn } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const {
  GITHUB_REPO,
  DEFAULT_UPDATE_MANIFEST_URL,
  DEFAULT_GITHUB_RELEASES_API_URL,
  DEFAULT_RELEASES_PAGE_URL,
  DEFAULT_IOS_TESTFLIGHT_URL,
  PINNED_RELEASE_PUBLIC_KEY_PEM,
  normalizeMirrorPrefix,
  buildMirrorCandidateUrls,
} = require("./release-config.cjs");

const EXPECTED_MAC_BUNDLE_ID = "app.anywhereai.desktop";
const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const INITIAL_CHECK_DELAY_MS = 12_000;
const ACTIVITY_CHECK_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes throttle for window focus / OS wake
const WAKE_CHECK_DELAY_MS = 3_000; // brief settle delay after OS wake so network/DNS recovers
const MIN_ENV_CHECK_INTERVAL_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const DOWNLOAD_CONNECT_TIMEOUT_MS = 20_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 5;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB safety ceiling
const REMINDER_BACKOFF_MS = [
  24 * 60 * 60 * 1000, // 1st snooze: 24h
  72 * 60 * 60 * 1000, // 2nd snooze: 72h
  7 * 24 * 60 * 60 * 1000, // 3rd+ snooze: 7d
];

const SAFE_POSIX_HELPER_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
];

const SAFE_WIN_HELPER_ENV_KEYS = [
  "SystemRoot",
  "SystemDrive",
  "WINDIR",
  "ComSpec",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "USERDOMAIN",
  "USERDOMAIN_ROAMINGPROFILE",
  "COMPUTERNAME",
  "PATH",
  "PATHEXT",
  "PSModulePath",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "CommonProgramFiles",
  "CommonProgramFiles(x86)",
  "CommonProgramW6432",
  "PUBLIC",
  "ALLUSERSPROFILE",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "OneDrive",
];

function getEnvValueCaseInsensitive(sourceEnv = {}, targetKey = "") {
  if (!sourceEnv || typeof sourceEnv !== "object" || !targetKey) return "";
  if (typeof sourceEnv[targetKey] === "string" && sourceEnv[targetKey].length > 0) {
    return sourceEnv[targetKey];
  }
  const want = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toUpperCase() === want && typeof v === "string" && v.length > 0) {
      return v;
    }
  }
  return "";
}

function buildSafeHelperEnv(sourceEnv = {}, platform = process.platform) {
  if (platform === "win32") {
    // Windows process.env is case-insensitive on lookup, so iterating duplicate-cased keys
    // (like SystemRoot + SYSTEMROOT or PATH + Path) injects duplicate entries into CreateProcessW,
    // which crashes Windows PowerShell 5.1 / .NET Start-Process with
    // "Item has already been added". Deduplicate strictly by uppercase key name!
    const byUpper = new Map();
    if (sourceEnv && typeof sourceEnv === "object") {
      for (const [k, v] of Object.entries(sourceEnv)) {
        if (typeof v === "string" && v.length > 0) {
          const upper = k.toUpperCase();
          if (!byUpper.has(upper)) byUpper.set(upper, v);
        }
      }
    }
    const out = {};
    const emittedUpper = new Set();
    for (const canonical of SAFE_WIN_HELPER_ENV_KEYS) {
      const upper = canonical.toUpperCase();
      if (emittedUpper.has(upper)) continue;
      let val = byUpper.get(upper);
      if (!val && sourceEnv && typeof sourceEnv[canonical] === "string" && sourceEnv[canonical].length > 0) {
        val = sourceEnv[canonical];
      }
      if (typeof val === "string" && val.length > 0) {
        out[canonical] = val;
        emittedUpper.add(upper);
      }
    }
    return out;
  }

  const out = {};
  for (const k of SAFE_POSIX_HELPER_ENV_KEYS) {
    if (typeof sourceEnv[k] === "string" && sourceEnv[k].length > 0) {
      out[k] = sourceEnv[k];
    }
  }
  if (!out.PATH) {
    out.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  }
  return out;
}

function resolveWindowsPowerShellPath(sourceEnv = {}, fsImpl = fs) {
  const sysRoot =
    getEnvValueCaseInsensitive(sourceEnv, "SystemRoot") ||
    getEnvValueCaseInsensitive(sourceEnv, "WINDIR");
  if (sysRoot) {
    const candidate = path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {
      /* fall back below */
    }
  }
  return "powershell.exe";
}

function resolveWindowsCmdPath(sourceEnv = {}, fsImpl = fs) {
  const comSpec = getEnvValueCaseInsensitive(sourceEnv, "ComSpec");
  if (comSpec) {
    try {
      if (fsImpl.existsSync(comSpec)) return comSpec;
    } catch {
      /* fall back below */
    }
  }
  const sysRoot =
    getEnvValueCaseInsensitive(sourceEnv, "SystemRoot") ||
    getEnvValueCaseInsensitive(sourceEnv, "WINDIR");
  if (sysRoot) {
    const candidate = path.win32.join(sysRoot, "System32", "cmd.exe");
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {
      /* fall back below */
    }
  }
  return "cmd.exe";
}

function canonicalUpdateManifestPayload(manifest) {
  const sortDeep = (val) => {
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val && typeof val === "object") {
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (k === "signature" || k === "signatureAlg") continue;
        out[k] = sortDeep(val[k]);
      }
      return out;
    }
    return val;
  };
  return JSON.stringify(sortDeep(manifest));
}

function verifyReleaseManifestSignature(raw, publicKeyPem) {
  if (!publicKeyPem) return { checked: false, valid: false };
  if (!raw || typeof raw !== "object") return { checked: true, valid: false };
  if (raw.signatureAlg !== "ed25519" || typeof raw.signature !== "string" || !raw.signature.trim()) {
    return { checked: true, valid: false };
  }
  try {
    const payload = Buffer.from(canonicalUpdateManifestPayload(raw), "utf8");
    const ok = crypto.verify(null, payload, publicKeyPem, Buffer.from(raw.signature, "base64"));
    return { checked: true, valid: Boolean(ok) };
  } catch {
    return { checked: true, valid: false };
  }
}

function isDirectGithubHostUrl(rawUrl, allowLoopbackHttp = false) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    const h = u.hostname.toLowerCase();
    if (u.protocol === "https:") {
      return (
        h === "github.com" ||
        h === "api.github.com" ||
        h === "raw.githubusercontent.com" ||
        h === "objects.githubusercontent.com" ||
        h === "release-assets.githubusercontent.com"
      );
    }
    if (allowLoopbackHttp && u.protocol === "http:") {
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

async function fetchWithSafeRedirects(fetchImpl, startUrl, opts = {}) {
  const { headers = {}, signal, allowLoopbackHttp = false, maxRedirects = MAX_REDIRECT_HOPS } = opts;
  let currentUrl = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafeDownloadUrl(currentUrl, { allowLoopbackHttp })) {
      throw Object.assign(new Error(`Unsafe URL or redirect blocked: ${currentUrl.slice(0, 120)}`), {
        code: "E_UPDATE_URL_INVALID",
      });
    }
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal,
    });
    const status = Number(res?.status) || 0;
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      const loc = res?.headers?.get?.("location");
      try { res?.body?.cancel?.(); } catch { /* ignore */ }
      if (!loc || typeof loc !== "string") {
        throw Object.assign(new Error("Redirect missing Location header"), { code: "E_UPDATE_DOWNLOAD_HTTP" });
      }
      currentUrl = new URL(loc.trim(), currentUrl).toString();
      continue;
    }
    return res;
  }
  throw Object.assign(new Error("Too many HTTP redirects"), { code: "E_UPDATE_DOWNLOAD_HTTP" });
}

async function readBoundedText(res, maxBytes = MAX_MANIFEST_BYTES) {
  if (!res?.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw Object.assign(new Error("Response exceeds maximum allowed size"), { code: "E_UPDATE_RESPONSE_TOO_LARGE" });
    }
    return txt;
  }
  const stream = typeof res.body.getReader === "function" ? Readable.fromWeb(res.body) : res.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try { stream.destroy(); } catch { /* ignore */ }
      throw Object.assign(new Error("Response exceeds maximum allowed size"), { code: "E_UPDATE_RESPONSE_TOO_LARGE" });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// =========================================================================
// Pure helpers (exported for exhaustive unit testing)
// =========================================================================

function parseSemver(raw) {
  const s = String(raw ?? "").trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? "-" + m[4] : ""}`,
  };
}

function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1; // release > prerelease
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === "number";
    const bNum = typeof bi === "number";
    if (aNum && bNum) return ai > bi ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1; // numeric identifiers have lower precedence
    return String(ai).localeCompare(String(bi)) > 0 ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(candidate, current) {
  const c = parseSemver(candidate);
  const cur = parseSemver(current);
  if (!c || !cur) return false;
  return compareSemver(c.raw, cur.raw) > 0;
}

function isSafeDownloadUrl(rawUrl, { allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (allowLoopbackHttp && u.protocol === "http:") {
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  }
  return false;
}

function isLoopbackFeedUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    return u.protocol === "http:" && (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]");
  } catch {
    return false;
  }
}

function isAllowedReleaseAssetUrl(
  rawUrl,
  { repo = GITHUB_REPO, allowLoopbackHttp = false, allowCustomFeedHost = false } = {},
) {
  if (!isSafeDownloadUrl(rawUrl, { allowLoopbackHttp })) return false;
  if (allowCustomFeedHost) return true;
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (h === "github.com") {
      return u.pathname.toLowerCase().startsWith(`/${String(repo || GITHUB_REPO).toLowerCase()}/releases/`);
    }
    return h === "objects.githubusercontent.com" || h === "release-assets.githubusercontent.com";
  } catch {
    return false;
  }
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^\s*([0-9a-fA-F]{64})\s+\*?([^\s].*?)\s*$/.exec(line);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

function extractReleaseNotesBody(markdown, maxChars = 12_000) {
  const raw = String(markdown || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "";
  const cutRe = /\n---\s*\n+###\s+(?:Downloads|安装包下载|1-Line)/i;
  const m = cutRe.exec(raw);
  const trimmed = (m ? raw.slice(0, m.index) : raw).trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}\n…` : trimmed;
}

function resolveMacAppBundlePath(execPath) {
  if (typeof execPath !== "string" || !execPath) return null;
  const normalized = path.resolve(execPath);
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return null;
  const bundle = normalized.slice(0, idx);
  return bundle.endsWith(".app") ? bundle : null;
}

function isWritablePath(targetPath, fsImpl = fs) {
  try {
    fsImpl.accessSync(targetPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine whether the running desktop client supports verified in-app install + restart,
 * or should operate in paced reminder + download-link mode.
 */
function detectInstallCapability(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const isPackaged = opts.isPackaged === true;
  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const fsImpl = opts.fs ?? fs;

  if (platform === "win32") {
    // Verified in-app download (with mirror fallback + mandatory SHA-256 + PE header check)
    // followed by clean exit & interactive NSIS installer handoff (never silent unsigned bypass).
    if (!isPackaged) {
      return {
        platform,
        arch,
        platformKey: "win32-x64",
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "unpackaged",
        targetPath: null,
      };
    }
    return {
      platform,
      arch,
      platformKey: "win32-x64",
      mode: "in-app",
      canInstallInApp: true,
      installKind: "installer",
      reason: null,
      targetPath: execPath || "AnywhereAI.exe",
    };
  }

  if (platform === "darwin") {
    const platformKey = arch === "arm64" ? "darwin-arm64" : "darwin-x64";
    if (!isPackaged) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "unpackaged",
        targetPath: null,
      };
    }
    const appPath = resolveMacAppBundlePath(execPath);
    if (!appPath) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "unpackaged",
        targetPath: null,
      };
    }
    if (appPath.includes("/AppTranslocation/")) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "app_translocated",
        targetPath: appPath,
      };
    }
    if (appPath.startsWith("/Volumes/")) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "read_only_volume",
        targetPath: appPath,
      };
    }
    const parentDir = path.dirname(appPath);
    if (!isWritablePath(parentDir, fsImpl) || !isWritablePath(appPath, fsImpl)) {
      return {
        platform,
        arch,
        platformKey,
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "permission_denied",
        targetPath: appPath,
      };
    }
    return {
      platform,
      arch,
      platformKey,
      mode: "in-app",
      canInstallInApp: true,
      installKind: "swap",
      reason: null,
      targetPath: appPath,
    };
  }

  if (platform === "linux") {
    const appImagePath = typeof env.APPIMAGE === "string" ? env.APPIMAGE.trim() : "";
    if (isPackaged && appImagePath && fsImpl.existsSync(appImagePath)) {
      const parentDir = path.dirname(appImagePath);
      if (isWritablePath(parentDir, fsImpl) && isWritablePath(appImagePath, fsImpl)) {
        return {
          platform,
          arch,
          platformKey: "linux-x64-appimage",
          mode: "in-app",
          canInstallInApp: true,
          installKind: "swap",
          reason: null,
          targetPath: appImagePath,
        };
      }
      return {
        platform,
        arch,
        platformKey: "linux-x64-appimage",
        mode: "remind",
        canInstallInApp: false,
        installKind: null,
        reason: "permission_denied",
        targetPath: appImagePath,
      };
    }
    return {
      platform,
      arch,
      platformKey: "linux-x64-deb",
      mode: "remind",
      canInstallInApp: false,
      installKind: null,
      reason: isPackaged ? "system_package" : "unpackaged",
      targetPath: null,
    };
  }

  return {
    platform,
    arch,
    platformKey: `${platform}-${arch}`,
    mode: "remind",
    canInstallInApp: false,
    installKind: null,
    reason: "unsupported_platform",
    targetPath: null,
  };
}

/**
 * Normalize either `update-manifest.json` (schema v1) or a GitHub Releases API payload
 * into a single canonical release descriptor.
 */
function normalizeReleaseManifest(raw, opts = {}) {
  if (!raw || typeof raw !== "object") return null;

  // Format 1: update-manifest.json
  if (raw.schemaVersion === 1 && typeof raw.version === "string" && raw.platforms && typeof raw.platforms === "object" && !Array.isArray(raw.platforms)) {
    const parsed = parseSemver(raw.version);
    if (!parsed) return null;
    const tag = typeof raw.tag === "string" && raw.tag.trim() ? raw.tag.trim() : `v${parsed.raw}`;
    const urlCheckOpts = {
      repo: opts.repo || GITHUB_REPO,
      allowLoopbackHttp: Boolean(opts.allowLoopbackHttp),
      allowCustomFeedHost: Boolean(opts.allowCustomFeedHost),
    };
    const safeReleaseUrl =
      typeof raw.releaseUrl === "string" && isSafeDownloadUrl(raw.releaseUrl, { allowLoopbackHttp: urlCheckOpts.allowLoopbackHttp })
        ? raw.releaseUrl
        : DEFAULT_RELEASES_PAGE_URL;
    const cleanPlatforms = {};
    for (const [k, v] of Object.entries(raw.platforms)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = { ...v };
      const isRemind = rec.strategy === "remind";
      if (typeof rec.url === "string") {
        const ok = isRemind
          ? isSafeDownloadUrl(rec.url, { allowLoopbackHttp: urlCheckOpts.allowLoopbackHttp })
          : isAllowedReleaseAssetUrl(rec.url, urlCheckOpts);
        if (!ok) continue;
      }
      if (typeof rec.fallbackUrl === "string" && !isSafeDownloadUrl(rec.fallbackUrl, { allowLoopbackHttp: urlCheckOpts.allowLoopbackHttp })) {
        delete rec.fallbackUrl;
      }
      if (typeof rec.releaseUrl === "string" && !isSafeDownloadUrl(rec.releaseUrl, { allowLoopbackHttp: urlCheckOpts.allowLoopbackHttp })) {
        delete rec.releaseUrl;
      }
      cleanPlatforms[k] = rec;
    }
    let cleanWebBundle = null;
    if (raw.webBundle && typeof raw.webBundle === "object" && !Array.isArray(raw.webBundle)) {
      if (typeof raw.webBundle.url === "string" && isAllowedReleaseAssetUrl(raw.webBundle.url, urlCheckOpts)) {
        cleanWebBundle = raw.webBundle;
      }
    }
    let cleanServer = null;
    if (raw.server && typeof raw.server === "object" && !Array.isArray(raw.server)) {
      const srvOut = {};
      for (const key of ["linux-x64", "linux-arm64", "upgradeScript", "installScript"]) {
        const entry = raw.server[key];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (typeof entry.url === "string" && isAllowedReleaseAssetUrl(entry.url, urlCheckOpts)) {
          srvOut[key] = entry;
        }
      }
      if (typeof raw.server.migrationCount === "number") srvOut.migrationCount = raw.server.migrationCount;
      if (typeof raw.server.latestMigration === "string" || raw.server.latestMigration === null) {
        srvOut.latestMigration = raw.server.latestMigration;
      }
      if (Object.keys(srvOut).length > 0) cleanServer = srvOut;
    }
    return {
      schemaVersion: 1,
      version: parsed.raw,
      tag,
      publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
      releaseUrl: safeReleaseUrl,
      releaseNotes: extractReleaseNotesBody(raw.releaseNotes || ""),
      platforms: cleanPlatforms,
      webBundle: cleanWebBundle,
      server: cleanServer,
    };
  }

  // Format 2: GitHub Releases API (`/repos/.../releases/latest`)
  if (typeof raw.tag_name === "string" && Array.isArray(raw.assets)) {
    const parsed = parseSemver(raw.tag_name);
    if (!parsed) return null;
    const checksums = opts.checksums instanceof Map ? opts.checksums : new Map();
    const byName = new Map();
    for (const asset of raw.assets) {
      if (asset && typeof asset.name === "string" && typeof asset.browser_download_url === "string") {
        byName.set(asset.name, {
          filename: asset.name,
          url: asset.browser_download_url,
          size: typeof asset.size === "number" ? asset.size : 0,
          sha256: checksums.get(asset.name) || null,
        });
      }
    }
    const pick = (name, extra = {}) => {
      const a = byName.get(name);
      return a ? { ...a, ...extra } : null;
    };
    const platforms = {};
    const macArmDmg = pick("AnywhereAI-mac-arm64.dmg");
    const macX64Dmg = pick("AnywhereAI-mac-x64.dmg");
    const macArmZip = pick("AnywhereAI-mac-arm64.zip", {
      strategy: "in-app",
      ...(macArmDmg ? { fallbackUrl: macArmDmg.url, fallbackFilename: macArmDmg.filename } : {}),
    });
    const macX64Zip = pick("AnywhereAI-mac-x64.zip", {
      strategy: "in-app",
      ...(macX64Dmg ? { fallbackUrl: macX64Dmg.url, fallbackFilename: macX64Dmg.filename } : {}),
    });
    if (macArmZip) platforms["darwin-arm64"] = macArmZip;
    else if (macArmDmg) platforms["darwin-arm64"] = { ...macArmDmg, strategy: "remind" };
    if (macX64Zip) platforms["darwin-x64"] = macX64Zip;
    else if (macX64Dmg) platforms["darwin-x64"] = { ...macX64Dmg, strategy: "remind" };

    const appImg = pick("AnywhereAI-linux-x64.AppImage", { strategy: "in-app", installKind: "swap" });
    if (appImg) platforms["linux-x64-appimage"] = appImg;
    const deb = pick("AnywhereAI-linux-x64.deb", { strategy: "remind" });
    if (deb) platforms["linux-x64-deb"] = deb;
    const exe = pick("AnywhereAI-win-x64.exe", { strategy: "in-app", installKind: "installer", signed: false });
    if (exe) platforms["win32-x64"] = exe;
    const apk = pick("AnywhereAI-android.apk", { strategy: "in-app", installKind: "apk" });
    if (apk) platforms["android"] = apk;
    platforms["ios"] = {
      strategy: "remind",
      url: DEFAULT_IOS_TESTFLIGHT_URL || raw.html_url || DEFAULT_RELEASES_PAGE_URL,
      releaseUrl: raw.html_url || DEFAULT_RELEASES_PAGE_URL,
    };

    const webBundleAsset = pick("anywhereai-web-bundle.tar.gz", {
      strategy: "hot-reload",
      webVersion: parsed.raw,
      minNativeVersion: `${parsed.major}.${parsed.minor}.0`,
    });

    const serverX64 = pick("anywhereai-server-linux-x64.tar.gz");
    const serverArm64 = pick("anywhereai-server-linux-arm64.tar.gz");
    const upgradeScript = pick("upgrade-server.sh");
    const installScript = pick("install-server.sh");
    const server =
      serverX64 || serverArm64 || upgradeScript || installScript
        ? {
            ...(serverX64 ? { "linux-x64": serverX64 } : {}),
            ...(serverArm64 ? { "linux-arm64": serverArm64 } : {}),
            ...(upgradeScript ? { upgradeScript } : {}),
            ...(installScript ? { installScript } : {}),
          }
        : null;

    return {
      schemaVersion: 1,
      version: parsed.raw,
      tag: raw.tag_name,
      publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
      releaseUrl: typeof raw.html_url === "string" ? raw.html_url : DEFAULT_RELEASES_PAGE_URL,
      releaseNotes: extractReleaseNotesBody(raw.body || ""),
      platforms,
      webBundle: webBundleAsset || null,
      server,
    };
  }

  return null;
}

function parseCodesignInfo(stderrText) {
  const out = { identifier: null, teamId: null, authorities: [] };
  for (const rawLine of String(stderrText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Identifier=")) {
      out.identifier = line.slice("Identifier=".length).trim() || null;
    } else if (line.startsWith("TeamIdentifier=")) {
      const val = line.slice("TeamIdentifier=".length).trim();
      out.teamId = val && val.toLowerCase() !== "not set" ? val : null;
    } else if (line.startsWith("Authority=")) {
      const val = line.slice("Authority=".length).trim();
      if (val) out.authorities.push(val);
    }
  }
  return out;
}

function verifyStagedMacApp({
  stagedAppPath,
  currentAppPath,
  expectedVersion,
  expectedBundleId = EXPECTED_MAC_BUNDLE_ID,
  execFn = execFileSync,
  fsImpl = fs,
}) {
  if (!stagedAppPath || !fsImpl.existsSync(stagedAppPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_MISSING", message: "Staged .app bundle not found" };
  }
  const plistPath = path.join(stagedAppPath, "Contents", "Info.plist");
  if (!fsImpl.existsSync(plistPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: "Staged .app is missing Contents/Info.plist" };
  }

  let plist;
  try {
    const raw = execFn("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8", stdio: "pipe" });
    plist = JSON.parse(raw);
  } catch (err) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: `Failed to read staged Info.plist: ${err.message}` };
  }

  const bundleId = typeof plist?.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier.trim() : "";
  if (expectedBundleId && bundleId !== expectedBundleId) {
    return {
      ok: false,
      code: "E_UPDATE_BUNDLE_ID_MISMATCH",
      message: `Bundle identifier mismatch: got ${bundleId || "empty"}, expected ${expectedBundleId}`,
    };
  }

  const bundleVer = typeof plist?.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString.trim() : "";
  if (expectedVersion && (!parseSemver(bundleVer) || !parseSemver(expectedVersion) || compareSemver(bundleVer, expectedVersion) !== 0)) {
    return {
      ok: false,
      code: "E_UPDATE_VERSION_MISMATCH",
      message: `Version mismatch in staged bundle: got ${bundleVer || "empty"}, expected ${expectedVersion}`,
    };
  }

  // Strict deep signature verification on staged .app
  try {
    execFn("codesign", ["--verify", "--deep", "--strict", "--verbose=1", stagedAppPath], { stdio: "pipe" });
  } catch (err) {
    const detail = (err.stderr?.toString?.() || err.message || "codesign verification failed").trim().split("\n")[0];
    return { ok: false, code: "E_UPDATE_SIGNATURE_INVALID", message: `Code signature verification failed: ${detail}` };
  }

  // TeamIdentifier & Identifier parity: fail closed if codesign -dvv fails on current or staged bundle.
  let currentInfo = { ok: true, teamId: null, identifier: null, authorities: [] };
  if (currentAppPath && fsImpl.existsSync(currentAppPath)) {
    currentInfo = readCodesignMetadata(currentAppPath, execFn);
    if (!currentInfo.ok) {
      return {
        ok: false,
        code: "E_UPDATE_SIGNATURE_INVALID",
        message: "Failed to inspect code signing identity of currently installed app",
      };
    }
  }
  const stagedInfo = readCodesignMetadata(stagedAppPath, execFn);
  if (!stagedInfo.ok) {
    return {
      ok: false,
      code: "E_UPDATE_SIGNATURE_INVALID",
      message: "Failed to inspect code signing identity of staged update",
    };
  }
  if (expectedBundleId && stagedInfo.identifier && stagedInfo.identifier !== expectedBundleId) {
    return {
      ok: false,
      code: "E_UPDATE_BUNDLE_ID_MISMATCH",
      message: `Signed identifier mismatch: got ${stagedInfo.identifier}, expected ${expectedBundleId}`,
    };
  }

  if (currentInfo.teamId && stagedInfo.teamId !== currentInfo.teamId) {
    return {
      ok: false,
      code: "E_UPDATE_TEAM_MISMATCH",
      message: `Signing Team ID mismatch: running app is signed by ${currentInfo.teamId}, update is signed by ${stagedInfo.teamId || "none"}`,
    };
  }

  return {
    ok: true,
    bundleId,
    version: bundleVer,
    teamId: stagedInfo.teamId,
  };
}

function readCodesignMetadata(appPath, execFn = execFileSync) {
  try {
    // Capture both stdout and stderr without shell interpolation.
    if (execFn === execFileSync) {
      const { spawnSync } = require("node:child_process");
      const r = spawnSync("codesign", ["-dvv", appPath], { encoding: "utf8" });
      return { ok: r.status === 0, ...parseCodesignInfo(`${r.stdout || ""}\n${r.stderr || ""}`) };
    }
    const res = execFn("codesign", ["-dvv", appPath], { encoding: "utf8", stdio: "pipe" });
    return { ok: true, ...parseCodesignInfo(res) };
  } catch (err) {
    return { ok: false, ...parseCodesignInfo(`${err.stdout?.toString?.() || ""}\n${err.stderr?.toString?.() || ""}`) };
  }
}

async function readCodesignMetadataAsync(appPath, execAsyncFn = execFileAsync, signal) {
  try {
    const res = await execAsyncFn("codesign", ["-dvv", appPath], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    const out = typeof res === "string" ? res : `${res?.stdout || ""}\n${res?.stderr || ""}`;
    return { ok: true, ...parseCodesignInfo(out) };
  } catch (err) {
    return { ok: false, ...parseCodesignInfo(`${err?.stdout?.toString?.() || ""}\n${err?.stderr?.toString?.() || ""}`) };
  }
}

/**
 * Non-blocking async macOS bundle verification (never freezes the Electron main thread).
 */
async function verifyStagedMacAppAsync({
  stagedAppPath,
  currentAppPath,
  expectedVersion,
  expectedBundleId = EXPECTED_MAC_BUNDLE_ID,
  execAsyncFn = execFileAsync,
  fsImpl = fs,
  signal,
}) {
  if (!stagedAppPath || !fsImpl.existsSync(stagedAppPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_MISSING", message: "Staged .app bundle not found" };
  }
  try {
    const st = fsImpl.lstatSync(stagedAppPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: "Staged .app bundle must be a regular directory" };
    }
  } catch {
    return { ok: false, code: "E_UPDATE_BUNDLE_MISSING", message: "Staged .app bundle not found" };
  }
  const plistPath = path.join(stagedAppPath, "Contents", "Info.plist");
  if (!fsImpl.existsSync(plistPath)) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: "Staged .app is missing Contents/Info.plist" };
  }

  let plist;
  try {
    const res = await execAsyncFn("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    const raw = typeof res === "string" ? res : String(res?.stdout || "");
    plist = JSON.parse(raw);
  } catch (err) {
    return { ok: false, code: "E_UPDATE_BUNDLE_INVALID", message: `Failed to read staged Info.plist: ${err.message}` };
  }

  const bundleId = typeof plist?.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier.trim() : "";
  if (expectedBundleId && bundleId !== expectedBundleId) {
    return {
      ok: false,
      code: "E_UPDATE_BUNDLE_ID_MISMATCH",
      message: `Bundle identifier mismatch: got ${bundleId || "empty"}, expected ${expectedBundleId}`,
    };
  }

  const bundleVer = typeof plist?.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString.trim() : "";
  if (expectedVersion && (!parseSemver(bundleVer) || !parseSemver(expectedVersion) || compareSemver(bundleVer, expectedVersion) !== 0)) {
    return {
      ok: false,
      code: "E_UPDATE_VERSION_MISMATCH",
      message: `Version mismatch in staged bundle: got ${bundleVer || "empty"}, expected ${expectedVersion}`,
    };
  }

  try {
    await execAsyncFn("codesign", ["--verify", "--deep", "--strict", "--verbose=1", stagedAppPath], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    const detail = (err?.stderr?.toString?.() || err?.message || "codesign verification failed").trim().split("\n")[0];
    return { ok: false, code: "E_UPDATE_SIGNATURE_INVALID", message: `Code signature verification failed: ${detail}` };
  }

  let currentInfo = { ok: true, teamId: null, identifier: null, authorities: [] };
  if (currentAppPath && fsImpl.existsSync(currentAppPath)) {
    currentInfo = await readCodesignMetadataAsync(currentAppPath, execAsyncFn, signal);
    if (!currentInfo.ok) {
      return {
        ok: false,
        code: "E_UPDATE_SIGNATURE_INVALID",
        message: "Failed to inspect code signing identity of currently installed app",
      };
    }
  }
  const stagedInfo = await readCodesignMetadataAsync(stagedAppPath, execAsyncFn, signal);
  if (!stagedInfo.ok) {
    return {
      ok: false,
      code: "E_UPDATE_SIGNATURE_INVALID",
      message: "Failed to inspect code signing identity of staged update",
    };
  }
  if (expectedBundleId && stagedInfo.identifier && stagedInfo.identifier !== expectedBundleId) {
    return {
      ok: false,
      code: "E_UPDATE_BUNDLE_ID_MISMATCH",
      message: `Signed identifier mismatch: got ${stagedInfo.identifier}, expected ${expectedBundleId}`,
    };
  }

  if (currentInfo.teamId && stagedInfo.teamId !== currentInfo.teamId) {
    return {
      ok: false,
      code: "E_UPDATE_TEAM_MISMATCH",
      message: `Signing Team ID mismatch: running app is signed by ${currentInfo.teamId}, update is signed by ${stagedInfo.teamId || "none"}`,
    };
  }

  return {
    ok: true,
    bundleId,
    version: bundleVer,
    teamId: stagedInfo.teamId,
  };
}

function verifyWindowsPeHeader(filePath, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, "r");
  try {
    const header = Buffer.alloc(2);
    const bytes = fsImpl.readSync(fd, header, 0, 2, 0);
    return bytes === 2 && header[0] === 0x4d && header[1] === 0x5a; // 'MZ'
  } finally {
    fsImpl.closeSync(fd);
  }
}

function evaluateReminderCadence(prefs = {}, latestVersion, currentVersion, nowMs = Date.now()) {
  const skippedVersion = typeof prefs.skippedVersion === "string" ? prefs.skippedVersion : null;
  const snoozeUntil = typeof prefs.snoozeUntil === "number" && Number.isFinite(prefs.snoozeUntil) ? prefs.snoozeUntil : 0;
  const snoozeCount = typeof prefs.snoozeCount === "number" && Number.isFinite(prefs.snoozeCount) ? Math.max(0, Math.floor(prefs.snoozeCount)) : 0;

  if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
    return {
      skippedVersion,
      snoozeUntil: 0,
      snoozeCount: 0,
      shouldPrompt: false,
      isSkipped: false,
    };
  }

  const isSkipped = Boolean(
    skippedVersion && parseSemver(skippedVersion) && parseSemver(latestVersion) && compareSemver(latestVersion, skippedVersion) <= 0,
  );
  if (isSkipped) {
    return {
      skippedVersion,
      snoozeUntil,
      snoozeCount,
      shouldPrompt: false,
      isSkipped: true,
    };
  }

  const snoozedForThisVersion = !prefs.lastSnoozedVersion || prefs.lastSnoozedVersion === latestVersion;
  const inSnooze = snoozedForThisVersion && snoozeUntil > nowMs;
  return {
    skippedVersion,
    snoozeUntil,
    snoozeCount,
    shouldPrompt: !inSnooze,
    isSkipped: false,
  };
}

function nextSnoozeState(prevPrefs = {}, action = "later", latestVersion = null, nowMs = Date.now()) {
  if (action === "skip" && latestVersion) {
    return {
      ...prevPrefs,
      skippedVersion: latestVersion,
      snoozeUntil: 0,
    };
  }
  const sameVersion = prevPrefs.lastSnoozedVersion === latestVersion;
  const count = sameVersion ? (Number(prevPrefs.snoozeCount) || 0) + 1 : 1;
  const idx = Math.min(count - 1, REMINDER_BACKOFF_MS.length - 1);
  const durationMs = REMINDER_BACKOFF_MS[idx];
  return {
    ...prevPrefs,
    snoozeCount: count,
    snoozeUntil: nowMs + durationMs,
    lastSnoozedVersion: latestVersion || prevPrefs.lastSnoozedVersion || null,
  };
}

/**
 * Generates the detached POSIX helper script for macOS `.app` atomic swap & relaunch.
 * All paths arrive through environment variables (never interpolated into script text).
 */
function buildMacSwapScript() {
  return `#!/bin/sh
set -u
trap 'rm -f "$0" 2>/dev/null || true' EXIT

log() {
  printf '[%s] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$AA_UPD_LOG" 2>/dev/null || true
}

log "macOS atomic updater helper started (oldPid=$AA_UPD_OLD_PID target=$AA_UPD_TARGET)"

# 1. Wait cleanly for old Electron app process to exit (up to 35s)
i=0
while [ "$i" -lt 350 ]; do
  if ! kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
  i=$((i + 1))
done

if kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
  log "ERROR: old process $AA_UPD_OLD_PID did not exit within timeout; aborting swap"
  exit 1
fi

# Give OS/PG a brief moment to release remaining file handles
sleep 0.3

PARENT_DIR=$(dirname "$AA_UPD_TARGET")
STAGE_SIBLING="$PARENT_DIR/.AnywhereAI.new.$$.app"
BACKUP_SIBLING="$PARENT_DIR/.AnywhereAI.bak.$$.app"

rm -rf "$STAGE_SIBLING" "$BACKUP_SIBLING" 2>/dev/null || true

# 2. Place new bundle on the same filesystem beside target so final mv is atomic
log "staging new bundle to $STAGE_SIBLING"
if ! mv "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "cross-device move detected; copying with ditto"
  if ! ditto "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
    log "ERROR: failed to stage new bundle"
    rm -rf "$STAGE_SIBLING" 2>/dev/null || true
    exit 1
  fi
fi

# 3. Atomic swap with immediate rollback if the second mv fails
log "swapping $AA_UPD_TARGET (backup -> $BACKUP_SIBLING)"
if ! mv "$AA_UPD_TARGET" "$BACKUP_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "ERROR: failed to move existing bundle to backup"
  rm -rf "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

if ! mv "$STAGE_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
  log "ERROR: swap failed; rolling back $BACKUP_SIBLING -> $AA_UPD_TARGET"
  mv "$BACKUP_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG" || true
  rm -rf "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

# Refresh bundle mtime so LaunchServices picks up the updated Info.plist immediately
touch "$AA_UPD_TARGET" 2>/dev/null || true

# Clean up old backup and staging parent dir
rm -rf "$BACKUP_SIBLING" 2>/dev/null || true
if [ -n "\${AA_UPD_STAGING_ROOT:-}" ] && [ -d "$AA_UPD_STAGING_ROOT" ]; then
  rm -rf "$AA_UPD_STAGING_ROOT" 2>/dev/null || true
fi

# 4. Relaunch updated application
log "swap succeeded; relaunching $AA_UPD_TARGET (mode=\${AA_UPD_RELAUNCH_MODE:-open})"
if [ "\${AA_UPD_RELAUNCH_MODE:-open}" = "direct" ] && [ -x "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" ]; then
  set --
  [ -n "\${AA_UPD_DIRECT_DEBUG_ARG:-}" ] && set -- "$@" "$AA_UPD_DIRECT_DEBUG_ARG"
  [ "\${AA_UPD_DIRECT_MOCK_KEYCHAIN:-}" = "1" ] && set -- "$@" "--use-mock-keychain"
  "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" "$@" >/dev/null 2>&1 &
else
  if ! open -n "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
    log "open -n returned non-zero; falling back to direct binary launch"
    "$AA_UPD_TARGET/Contents/MacOS/\${AA_UPD_EXEC_NAME:-AnywhereAI}" >/dev/null 2>&1 &
  fi
fi

log "relaunch dispatched"
rm -f "$0" 2>/dev/null || true
exit 0
`;
}

/**
 * Generates the detached POSIX helper script for Linux `.AppImage` atomic swap & relaunch.
 */
function buildLinuxAppImageSwapScript() {
  return `#!/bin/sh
set -u
trap 'rm -f "$0" 2>/dev/null || true' EXIT

log() {
  printf '[%s] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$AA_UPD_LOG" 2>/dev/null || true
}

log "Linux AppImage atomic updater helper started (oldPid=$AA_UPD_OLD_PID target=$AA_UPD_TARGET)"

i=0
while [ "$i" -lt 350 ]; do
  if ! kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
  i=$((i + 1))
done

if kill -0 "$AA_UPD_OLD_PID" 2>/dev/null; then
  log "ERROR: old process $AA_UPD_OLD_PID did not exit within timeout"
  exit 1
fi

sleep 0.25

PARENT_DIR=$(dirname "$AA_UPD_TARGET")
STAGE_SIBLING="$PARENT_DIR/.AnywhereAI.new.$$.AppImage"
BACKUP_SIBLING="$PARENT_DIR/.AnywhereAI.bak.$$.AppImage"

rm -f "$STAGE_SIBLING" "$BACKUP_SIBLING" 2>/dev/null || true

if ! mv "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
  if ! cp -p "$AA_UPD_STAGED" "$STAGE_SIBLING" 2>>"$AA_UPD_LOG"; then
    log "ERROR: failed to stage new AppImage"
    rm -f "$STAGE_SIBLING" 2>/dev/null || true
    exit 1
  fi
fi
chmod 0755 "$STAGE_SIBLING" 2>>"$AA_UPD_LOG" || true

if ! mv "$AA_UPD_TARGET" "$BACKUP_SIBLING" 2>>"$AA_UPD_LOG"; then
  log "ERROR: failed to move existing AppImage to backup"
  rm -f "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

if ! mv "$STAGE_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG"; then
  log "ERROR: swap failed; rolling back AppImage"
  mv "$BACKUP_SIBLING" "$AA_UPD_TARGET" 2>>"$AA_UPD_LOG" || true
  rm -f "$STAGE_SIBLING" 2>/dev/null || true
  exit 1
fi

rm -f "$BACKUP_SIBLING" 2>/dev/null || true
log "swap succeeded; relaunching $AA_UPD_TARGET"
"$AA_UPD_TARGET" >/dev/null 2>&1 &
rm -f "$0" 2>/dev/null || true
exit 0
`;
}

/**
 * Generates the detached PowerShell helper script for Windows NSIS installer handoff.
 * All paths arrive strictly via environment variables (never interpolated into script text).
 * 1. Writes an immediate ready handshake (`AA_UPD_READY_FILE`) so Electron confirms helper boot before quitting.
 * 2. Waits cleanly for the main Electron PID AND any lingering child/sibling processes inside `AA_UPD_INSTALL_DIR`
 *    (renderer/GPU/utility/embedded postgres) to exit and release file locks before NSIS touches `$INSTDIR`.
 * 3. Launches the SHA-256 + PE verified NSIS installer visibly (`-WindowStyle Normal`, `--updated`) and waits for it.
 * 4. Records structured JSON outcome in `AA_UPD_RESULT_FILE`; if launch fails, UAC is canceled, or NSIS exits
 *    non-zero, relaunches the previous app (`AA_UPD_TARGET`) so the user sees an actionable error instead of a silent exit.
 */
function buildWindowsInstallerHelperScript() {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$logPath = $env:AA_UPD_LOG",
    "$readyPath = $env:AA_UPD_READY_FILE",
    "$resultPath = $env:AA_UPD_RESULT_FILE",
    "$targetApp = $env:AA_UPD_TARGET",
    "$installDir = $env:AA_UPD_INSTALL_DIR",
    "$staged = $env:AA_UPD_STAGED",
    "",
    "function Write-Log([string]$msg) {",
    "  if ($logPath) {",
    "    try {",
    "      $ts = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    "      Add-Content -LiteralPath $logPath -Value \"[$ts] $msg\" -Encoding UTF8 -ErrorAction SilentlyContinue",
    "    } catch {}",
    "  }",
    "}",
    "",
    "function Write-Result([string]$status, $exitCodeVal, $nativeCodeVal, [string]$message) {",
    "  if (-not $resultPath) { return }",
    "  try {",
    "    $payload = @{",
    "      status = $status",
    "      exitCode = $exitCodeVal",
    "      nativeErrorCode = $nativeCodeVal",
    "      message = $message",
    "      stagedPath = $staged",
    "      updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    "    } | ConvertTo-Json -Compress",
    "    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
    "    [System.IO.File]::WriteAllText($resultPath, $payload, $utf8NoBom)",
    "  } catch {}",
    "}",
    "",
    "function Get-InstallDirProcesses([string]$dirPath, [string]$excludePath) {",
    "  $found = @()",
    "  if (-not $dirPath) { return $found }",
    "  $normDir = $dirPath.TrimEnd('\\', '/') + '\\'",
    "  if ($normDir.Length -le 3) { return $found }",
    "  $normExclude = if ($excludePath) { $excludePath.ToLowerInvariant() } else { '' }",
    "  try {",
    "    $cimProcs = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop",
    "    foreach ($p in $cimProcs) {",
    "      if ($p.ProcessId -eq $PID) { continue }",
    "      $exe = $p.ExecutablePath",
    "      if (-not $exe) { continue }",
    "      if ($normExclude -and $exe.ToLowerInvariant() -eq $normExclude) { continue }",
    "      if ($exe.StartsWith($normDir, [System.StringComparison]::OrdinalIgnoreCase)) {",
    "        $found += [PSCustomObject]@{ Id = [int]$p.ProcessId; Name = [string]$p.Name; Path = [string]$exe }",
    "      }",
    "    }",
    "    return $found",
    "  } catch {}",
    "  try {",
    "    foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) {",
    "      if ($p.Id -eq $PID) { continue }",
    "      $exe = $null",
    "      try { $exe = $p.Path } catch { continue }",
    "      if (-not $exe) { continue }",
    "      if ($normExclude -and $exe.ToLowerInvariant() -eq $normExclude) { continue }",
    "      if ($exe.StartsWith($normDir, [System.StringComparison]::OrdinalIgnoreCase)) {",
    "        $found += [PSCustomObject]@{ Id = [int]$p.Id; Name = [string]$p.ProcessName; Path = [string]$exe }",
    "      }",
    "    }",
    "  } catch {}",
    "  return $found",
    "}",
    "",
    "function Relaunch-ExistingApp() {",
    "  if (-not $targetApp -or -not (Test-Path -LiteralPath $targetApp -PathType Leaf)) { return }",
    "  try {",
    "    $appDir = Split-Path -Parent $targetApp",
    "    Write-Log \"Relaunching existing app after incomplete install: $targetApp\"",
    "    Start-Process -FilePath $targetApp -WorkingDirectory $appDir -WindowStyle Normal -ErrorAction SilentlyContinue | Out-Null",
    "  } catch {}",
    "}",
    "",
    "$exitCode = 0",
    "try {",
    "  if ($readyPath) {",
    "    try { Set-Content -LiteralPath $readyPath -Value \"ready:$PID\" -Encoding UTF8 -ErrorAction SilentlyContinue } catch {}",
    "  }",
    "  $oldPid = 0",
    "  [int]::TryParse($env:AA_UPD_OLD_PID, [ref]$oldPid) | Out-Null",
    "  Write-Log \"Windows installer helper started (helperPid=$PID oldPid=$oldPid installDir=$installDir staged=$staged)\"",
    "",
    "  if ($oldPid -gt 0) {",
    "    for ($i = 0; $i -lt 350; $i++) {",
    "      $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue",
    "      if (-not $proc) { break }",
    "      Start-Sleep -Milliseconds 100",
    "    }",
    "    $stillAlive = Get-Process -Id $oldPid -ErrorAction SilentlyContinue",
    "    if ($stillAlive) {",
    "      Write-Log \"ERROR: old process $oldPid did not exit within timeout; aborting installer launch\"",
    "      Write-Result 'old_process_timeout' 1 $null \"Previous app process ($oldPid) did not exit within timeout.\"",
    "      $exitCode = 1",
    "      return",
    "    }",
    "  }",
    "",
    "  # Wait for lingering Electron child processes & embedded postgres under installDir to release file locks",
    "  if ($installDir) {",
    "    $lockCleared = $false",
    "    for ($w = 0; $w -lt 80; $w++) {",
    "      $remaining = @(Get-InstallDirProcesses -dirPath $installDir -excludePath $staged)",
    "      if ($remaining.Count -eq 0) { $lockCleared = $true; break }",
    "      Start-Sleep -Milliseconds 100",
    "    }",
    "    if (-not $lockCleared) {",
    "      $stuck = @(Get-InstallDirProcesses -dirPath $installDir -excludePath $staged)",
    "      if ($stuck.Count -gt 0) {",
    "        $desc = ($stuck | ForEach-Object { \"$($_.Name):$($_.Id)\" }) -join ', '",
    "        Write-Log \"Terminating lingering child processes holding installDir locks: $desc\"",
    "        foreach ($sp in $stuck) {",
    "          try { Stop-Process -Id $sp.Id -Force -ErrorAction SilentlyContinue } catch {}",
    "        }",
    "        for ($w2 = 0; $w2 -lt 50; $w2++) {",
    "          $afterStop = @(Get-InstallDirProcesses -dirPath $installDir -excludePath $staged)",
    "          if ($afterStop.Count -eq 0) { break }",
    "          Start-Sleep -Milliseconds 100",
    "        }",
    "      }",
    "    }",
    "  }",
    "",
    "  Start-Sleep -Milliseconds 400",
    "  if (-not $staged -or -not (Test-Path -LiteralPath $staged -PathType Leaf)) {",
    "    Write-Log \"ERROR: verified installer file missing at $staged\"",
    "    Write-Result 'installer_missing' 1 $null \"Verified installer file was not found on disk.\"",
    "    Relaunch-ExistingApp",
    "    $exitCode = 1",
    "    return",
    "  }",
    "",
    "  $stageDir = Split-Path -Parent $staged",
    "  Write-Log \"Launching verified installer: $staged --updated (cwd=$stageDir)\"",
    "  $instProc = Start-Process -FilePath $staged -ArgumentList '--updated' -WorkingDirectory $stageDir -WindowStyle Normal -PassThru -Wait -ErrorAction Stop",
    "  $instCode = if ($null -ne $instProc -and $null -ne $instProc.ExitCode) { [int]$instProc.ExitCode } else { 0 }",
    "  Write-Log \"Installer exited with code $instCode\"",
    "  if ($instCode -eq 0) {",
    "    Write-Result 'completed' 0 $null 'Installer finished successfully.'",
    "  } elseif ($instCode -eq 1) {",
    "    Write-Result 'installer_canceled' $instCode $null 'Installer wizard was canceled before completion.'",
    "    Relaunch-ExistingApp",
    "    $exitCode = $instCode",
    "  } else {",
    "    Write-Result 'installer_failed' $instCode $null \"Installer exited with error code $instCode.\"",
    "    Relaunch-ExistingApp",
    "    $exitCode = $instCode",
    "  }",
    "} catch {",
    "  $errMsg = $_.Exception.Message",
    "  $nativeCode = $null",
    "  if ($null -ne $_.Exception.PSObject.Properties['NativeErrorCode']) {",
    "    $nativeCode = [int]$_.Exception.NativeErrorCode",
    "  } elseif ($null -ne $_.Exception.InnerException -and $null -ne $_.Exception.InnerException.PSObject.Properties['NativeErrorCode']) {",
    "    $nativeCode = [int]$_.Exception.InnerException.NativeErrorCode",
    "  }",
    "  $status = if ($nativeCode -eq 1223) { 'uac_canceled' } else { 'launch_failed' }",
    "  Write-Log \"ERROR: failed to launch installer (status=$status nativeCode=$nativeCode): $errMsg\"",
    "  Write-Result $status 1 $nativeCode $errMsg",
    "  Relaunch-ExistingApp",
    "  $exitCode = 1",
    "} finally {",
    "  if ($readyPath -and (Test-Path -LiteralPath $readyPath)) {",
    "    Remove-Item -LiteralPath $readyPath -Force -ErrorAction SilentlyContinue",
    "  }",
    "  if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {",
    "    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "exit $exitCode",
  ];
  return lines.join("\r\n") + "\r\n";
}

/**
 * Minimal detached `cmd.exe` fallback helper used ONLY if Windows PowerShell itself is unavailable
 * or blocked by Group Policy / AppLocker. Uses environment variables exclusively (no path interpolation).
 */
function buildWindowsCmdInstallerHelperScript() {
  const lines = [
    "@echo off",
    "setlocal EnableExtensions EnableDelayedExpansion",
    "chcp 65001 >nul 2>&1",
    "if defined AA_UPD_READY_FILE (>\"!AA_UPD_READY_FILE!\" echo ready:cmd)",
    "if defined AA_UPD_LOG (>>\"!AA_UPD_LOG!\" echo [cmd-helper] started oldPid=!AA_UPD_OLD_PID! staged=!AA_UPD_STAGED!)",
    "set /a WAIT_COUNT=0",
    ":wait_loop",
    "if not defined AA_UPD_OLD_PID goto wait_done",
    "tasklist /FO CSV /NH /FI \"PID eq !AA_UPD_OLD_PID!\" 2>nul | findstr /C:\",\\\"!AA_UPD_OLD_PID!\\\",\" >nul 2>&1",
    "if errorlevel 1 goto wait_done",
    "set /a WAIT_COUNT+=1",
    "if !WAIT_COUNT! GEQ 35 (",
    "  if defined AA_UPD_LOG (>>\"!AA_UPD_LOG!\" echo [cmd-helper] ERROR: old process !AA_UPD_OLD_PID! did not exit within timeout)",
    "  if defined AA_UPD_RESULT_FILE (>\"!AA_UPD_RESULT_FILE!\" echo {\"status\":\"old_process_timeout\",\"exitCode\":1,\"message\":\"Previous app process did not exit within timeout.\"})",
    "  goto cleanup",
    ")",
    "ping -n 2 127.0.0.1 >nul 2>&1",
    "goto wait_loop",
    ":wait_done",
    "ping -n 2 127.0.0.1 >nul 2>&1",
    "if not exist \"!AA_UPD_STAGED!\" (",
    "  if defined AA_UPD_LOG (>>\"!AA_UPD_LOG!\" echo [cmd-helper] ERROR: staged installer missing)",
    "  if defined AA_UPD_RESULT_FILE (>\"!AA_UPD_RESULT_FILE!\" echo {\"status\":\"installer_missing\",\"exitCode\":1,\"message\":\"Verified installer file was not found on disk.\"})",
    "  if exist \"!AA_UPD_TARGET!\" start \"\" \"!AA_UPD_TARGET!\"",
    "  goto cleanup",
    ")",
    "if defined AA_UPD_LOG (>>\"!AA_UPD_LOG!\" echo [cmd-helper] launching installer)",
    "start \"\" /D \"!AA_UPD_STAGED_DIR!\" /WAIT \"!AA_UPD_STAGED!\" --updated",
    "set \"INST_RC=!ERRORLEVEL!\"",
    "if defined AA_UPD_LOG (>>\"!AA_UPD_LOG!\" echo [cmd-helper] installer exited with code !INST_RC!)",
    "if \"!INST_RC!\"==\"0\" (",
    "  if defined AA_UPD_RESULT_FILE (>\"!AA_UPD_RESULT_FILE!\" echo {\"status\":\"completed\",\"exitCode\":0,\"message\":\"Installer finished successfully.\"})",
    ") else (",
    "  if defined AA_UPD_RESULT_FILE (>\"!AA_UPD_RESULT_FILE!\" echo {\"status\":\"installer_failed\",\"exitCode\":!INST_RC!,\"message\":\"Windows installer did not complete.\"})",
    "  if exist \"!AA_UPD_TARGET!\" start \"\" \"!AA_UPD_TARGET!\"",
    ")",
    ":cleanup",
    "if defined AA_UPD_READY_FILE (del /f /q \"!AA_UPD_READY_FILE!\" >nul 2>&1)",
    "del /f /q \"%~f0\" >nul 2>&1",
    "exit /b 0",
  ];
  return lines.join("\r\n") + "\r\n";
}

// =========================================================================
// Main-process App Updater controller
// =========================================================================

function createAppUpdater(deps = {}) {
  const {
    app,
    userDataDir: explicitUserDataDir,
    currentVersion: explicitVersion,
    platform = process.platform,
    arch = process.arch,
    isPackaged: explicitPackaged,
    execPath = process.execPath,
    env = process.env,
    fetchImpl = globalThis.fetch,
    execFileSyncImpl,
    execFileAsyncImpl,
    spawnImpl = spawn,
    openExternal,
    requestGracefulQuit,
    isServerUpgrading = null,
    webHotUpdater = null,
    hubManifestFetcher = null,
    autoDownload = false,
    publicKeyPem: explicitPublicKeyPem,
    onStateChange,
    diagnostics = null,
    connectTimeoutMs = DOWNLOAD_CONNECT_TIMEOUT_MS,
    stallTimeoutMs = DOWNLOAD_STALL_TIMEOUT_MS,
    downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
    checkIntervalMs: explicitCheckIntervalMs,
    initialCheckDelayMs: explicitInitialCheckDelayMs,
    activityCheckCooldownMs: explicitActivityCheckCooldownMs,
    wakeCheckDelayMs: explicitWakeCheckDelayMs,
    helperReadyTimeoutMs: explicitHelperReadyTimeoutMs,
    waitForHelperReady: explicitWaitForHelperReady,
    nowFn = () => Date.now(),
  } = deps;

  const manifestPublicKeyPem = String(
    explicitPublicKeyPem ?? env.AA_RELEASE_PUBLIC_KEY ?? PINNED_RELEASE_PUBLIC_KEY_PEM ?? "",
  ).trim();

  const runExecAsync =
    execFileAsyncImpl ||
    (execFileSyncImpl
      ? async (cmd, args, opts) => {
          const out = execFileSyncImpl(cmd, args, opts);
          return { stdout: typeof out === "string" ? out : (out?.toString?.("utf8") || ""), stderr: "" };
        }
      : execFileAsync);

  const currentVersion = String(explicitVersion || app?.getVersion?.() || "0.1.2").trim();
  const isPackaged = typeof explicitPackaged === "boolean" ? explicitPackaged : Boolean(app?.isPackaged);
  const getUserDataDir = () => explicitUserDataDir || app?.getPath?.("userData") || os.tmpdir();
  const updatesDir = () => path.join(getUserDataDir(), "updates");
  const prefsFile = () => path.join(updatesDir(), "update-prefs.json");
  const pendingFile = () => path.join(updatesDir(), "pending-update.json");
  const helperLogFile = () => path.join(updatesDir(), "updater.log");
  const helperResultFile = () => path.join(updatesDir(), "updater-result.json");

  const effectiveHelperReadyTimeoutMs =
    typeof explicitHelperReadyTimeoutMs === "number" && Number.isFinite(explicitHelperReadyTimeoutMs) && explicitHelperReadyTimeoutMs > 0
      ? explicitHelperReadyTimeoutMs
      : 4_000;
  const shouldWaitForHelperReady =
    typeof explicitWaitForHelperReady === "boolean"
      ? explicitWaitForHelperReady
      : platform === "win32" && spawnImpl === spawn;

  const appendUpdaterLog = (msg) => {
    try {
      const logPath = helperLogFile();
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      try {
        const st = fs.statSync(logPath);
        if (st.size > 512 * 1024) {
          const tail = fs.readFileSync(logPath, "utf8").slice(-64 * 1024);
          fs.writeFileSync(logPath, tail, { encoding: "utf8", mode: 0o600 });
        }
      } catch {
        /* absent */
      }
      const ts = new Date(nowFn()).toISOString();
      fs.appendFileSync(logPath, `[${ts}] [main] ${String(msg || "")}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      /* best effort */
    }
  };

  const readUpdaterLogTail = (maxLines = 8) => {
    try {
      const logPath = helperLogFile();
      if (!fs.existsSync(logPath)) return "";
      return fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).slice(-maxLines).join("\n");
    } catch {
      return "";
    }
  };

  const hashFileSha256 = (filePath) =>
    new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    });

  const capability = detectInstallCapability({ platform, arch, isPackaged, execPath, env });
  const customFeedUrl = typeof env.AA_UPDATE_FEED_URL === "string" ? env.AA_UPDATE_FEED_URL.trim() : "";
  const allowLoopbackHttp = isLoopbackFeedUrl(customFeedUrl);
  const allowCustomFeedHost = Boolean(customFeedUrl);
  const githubRepo = String(env.AA_GITHUB_REPO || GITHUB_REPO).trim();

  const readJsonSafe = (file, fallback) => {
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJsonAtomic = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  let prefs = readJsonSafe(prefsFile(), {});
  let latestManifest = null;
  let activeDownloadAbort = null;
  let activeDownloadPromise = null;
  let downloadRunSeq = 0;
  let activeDownloadRunId = 0;
  let activeCheckPromise = null;
  let canceledAutoDownloadVersion = null;
  let failedInstallVersion = null;
  let checkTimer = null;
  let initialTimer = null;
  let activityCheckTimer = null;
  let lastCheckAttemptAt = 0;

  const envIntervalMs = Number(env.AA_UPDATE_CHECK_INTERVAL_MS);
  const effectiveCheckIntervalMs =
    typeof explicitCheckIntervalMs === "number" && Number.isFinite(explicitCheckIntervalMs) && explicitCheckIntervalMs > 0
      ? explicitCheckIntervalMs
      : Number.isFinite(envIntervalMs) && envIntervalMs >= MIN_ENV_CHECK_INTERVAL_MS
        ? envIntervalMs
        : CHECK_INTERVAL_MS;
  const effectiveInitialDelayMs =
    typeof explicitInitialCheckDelayMs === "number" && Number.isFinite(explicitInitialCheckDelayMs) && explicitInitialCheckDelayMs > 0
      ? explicitInitialCheckDelayMs
      : Number(env.AA_UPDATE_INITIAL_DELAY_MS) > 0
        ? Number(env.AA_UPDATE_INITIAL_DELAY_MS)
        : INITIAL_CHECK_DELAY_MS;
  const effectiveActivityCooldownMs =
    typeof explicitActivityCheckCooldownMs === "number" && Number.isFinite(explicitActivityCheckCooldownMs) && explicitActivityCheckCooldownMs >= 0
      ? explicitActivityCheckCooldownMs
      : ACTIVITY_CHECK_COOLDOWN_MS;
  const effectiveWakeDelayMs =
    typeof explicitWakeCheckDelayMs === "number" && Number.isFinite(explicitWakeCheckDelayMs) && explicitWakeCheckDelayMs >= 0
      ? explicitWakeCheckDelayMs
      : WAKE_CHECK_DELAY_MS;

  const isAutoDownloadEnabled = () => Boolean(autoDownload && prefs.autoDownload !== false);

  const state = {
    phase: "idle",
    currentVersion,
    platform,
    arch,
    platformKey: capability.platformKey,
    mode: capability.mode,
    canInstallInApp: capability.canInstallInApp,
    installKind: capability.installKind || null,
    inAppUnavailableReason: capability.reason,
    backgroundDownloading: false,
    latestVersion: null,
    tag: null,
    publishedAt: null,
    releaseNotes: "",
    releaseUrl: DEFAULT_RELEASES_PAGE_URL,
    downloadUrl: null,
    downloadFilename: null,
    downloadSize: 0,
    downloadSha256: null,
    checkedAt: null,
    progress: null,
    downloadedFile: null,
    stagedPath: null,
    stagedVersion: null,
    stagingRoot: null,
    error: null,
    justUpdated: null,
    reminder: evaluateReminderCadence(prefs, null, currentVersion, nowFn()),
    serverManifest: null,
    webBundleManifest: null,
  };

  const getEffectiveMirrorPrefix = (overridePrefix) => {
    if (typeof overridePrefix === "string") return normalizeMirrorPrefix(overridePrefix);
    return normalizeMirrorPrefix(prefs.mirrorPrefix || "");
  };

  const getPublicState = () => ({
    phase: state.phase,
    currentVersion: state.currentVersion,
    platform: state.platform,
    arch: state.arch,
    platformKey: state.platformKey,
    mode: state.mode,
    canInstallInApp: state.canInstallInApp,
    installKind: state.installKind,
    inAppUnavailableReason: state.inAppUnavailableReason,
    backgroundDownloading: Boolean(state.backgroundDownloading),
    autoDownloadEnabled: isAutoDownloadEnabled(),
    latestVersion: state.latestVersion,
    tag: state.tag,
    publishedAt: state.publishedAt,
    releaseNotes: state.releaseNotes,
    releaseUrl: state.releaseUrl,
    downloadUrl: state.downloadUrl,
    downloadFilename: state.downloadFilename,
    downloadSize: state.downloadSize,
    downloadSha256: state.downloadSha256,
    checkedAt: state.checkedAt,
    progress: state.progress ? { ...state.progress } : null,
    error: state.error ? { ...state.error } : null,
    justUpdated: state.justUpdated ? { ...state.justUpdated } : null,
    reminder: evaluateReminderCadence(prefs, state.latestVersion, state.currentVersion, nowFn()),
    mirrorPrefix: normalizeMirrorPrefix(prefs.mirrorPrefix || ""),
    serverManifest: state.serverManifest,
    webHotUpdate: webHotUpdater
      ? {
          ...webHotUpdater.getState(),
          webOnly: Boolean(state.webBundleManifest?.webOnly === true),
        }
      : null,
  });

  const emit = () => {
    try {
      onStateChange?.(getPublicState());
    } catch {
      /* ignore listener errors */
    }
  };

  // Reconcile any pending-update.json (and Windows updater-result.json) left from an in-app restart
  const MAX_PENDING_SERVER_UPGRADE_AGE_MS = 60 * 60 * 1000; // 1 hour freshness TTL
  function reconcilePendingUpdate() {
    const pending = readJsonSafe(pendingFile(), null);
    const helperResult = readJsonSafe(helperResultFile(), null);
    if (!pending || typeof pending.toVersion !== "string") {
      try { if (fs.existsSync(helperResultFile())) fs.unlinkSync(helperResultFile()); } catch { /* ignore */ }
      return;
    }
    try {
      fs.unlinkSync(pendingFile());
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(helperResultFile())) fs.unlinkSync(helperResultFile());
    } catch {
      /* ignore */
    }
    if (parseSemver(currentVersion) && parseSemver(pending.toVersion) && compareSemver(currentVersion, pending.toVersion) >= 0) {
      const startedAt = typeof pending.startedAt === "number" && Number.isFinite(pending.startedAt) ? pending.startedAt : 0;
      const serverUpgradeFresh = startedAt > 0 && nowFn() - startedAt <= MAX_PENDING_SERVER_UPGRADE_AGE_MS;
      const su =
        serverUpgradeFresh &&
        pending.serverUpgrade &&
        typeof pending.serverUpgrade === "object" &&
        pending.serverUpgrade.triggered === true
          ? {
              triggered: true,
              fromVersion: typeof pending.serverUpgrade.fromVersion === "string" ? pending.serverUpgrade.fromVersion : null,
              toVersion: typeof pending.serverUpgrade.toVersion === "string" ? pending.serverUpgrade.toVersion : null,
            }
          : null;
      state.justUpdated = {
        fromVersion: String(pending.fromVersion || ""),
        toVersion: currentVersion,
        completedAt: nowFn(),
        ...(su ? { serverUpgrade: su } : {}),
      };
      diagnostics?.log?.("main", "info", "updater.reconcile_ok", {
        fromVersion: pending.fromVersion || "",
        toVersion: currentVersion,
        installKind: pending.installKind || null,
      });
      // Clean up downloaded archives & staging directories after successful upgrade
      try {
        const dlDir = path.join(updatesDir(), "downloads");
        if (fs.existsSync(dlDir)) fs.rmSync(dlDir, { recursive: true, force: true });
        for (const ent of fs.readdirSync(updatesDir())) {
          if (ent.startsWith("staging-")) {
            fs.rmSync(path.join(updatesDir(), ent), { recursive: true, force: true });
          }
        }
      } catch {
        /* best effort cleanup */
      }
    } else {
      const logTail = readUpdaterLogTail(8);
      const preservedInstaller = (() => {
        if (pending.installKind !== "installer") return null;
        const cand =
          (typeof helperResult?.stagedPath === "string" && helperResult.stagedPath.trim()) ||
          (typeof pending.stagedPath === "string" && pending.stagedPath.trim()) ||
          "";
        if (!cand || !fs.existsSync(cand)) return null;
        try {
          if (verifyWindowsPeHeader(cand)) return cand;
        } catch {
          /* ignore */
        }
        return null;
      })();
      if (preservedInstaller) {
        state.downloadedFile = preservedInstaller;
      }

      const detailParts = [];
      if (pending.installKind === "installer") {
        const st = typeof helperResult?.status === "string" ? helperResult.status : "";
        if (st === "uac_canceled") {
          detailParts.push("Administrator elevation (UAC) was canceled before the installer could run.");
        } else if (st === "installer_canceled") {
          detailParts.push("The Windows installer wizard was canceled before completion.");
        } else if (st === "old_process_timeout") {
          detailParts.push("Previous AnywhereAI process did not exit in time for the installer to start.");
        } else if (st === "installer_missing") {
          detailParts.push("Verified installer file could not be found after restart.");
        } else if (st === "completed") {
          detailParts.push(
            `Installer exited cleanly (code 0), but this window is still running v${currentVersion} instead of v${pending.toVersion} (check if another copy was installed to a different folder).`,
          );
        } else if (typeof helperResult?.message === "string" && helperResult.message.trim()) {
          detailParts.push(helperResult.message.trim());
        } else {
          detailParts.push("The Windows installer helper did not finish upgrading the application.");
        }
        if (preservedInstaller) {
          detailParts.push(`Verified installer is preserved at: ${preservedInstaller}`);
        }
        if (logTail) {
          detailParts.push(logTail);
        }
      } else {
        detailParts.push(logTail || "The updater helper rolled back or exited before replacing the application bundle.");
      }

      failedInstallVersion = pending.toVersion;
      state.latestVersion = pending.toVersion;
      state.tag = `v${pending.toVersion}`;
      state.phase = "error";
      state.error = {
        code: "E_UPDATE_INSTALL_ROLLBACK",
        message: `Previous update to v${pending.toVersion} did not complete; kept v${currentVersion}.`,
        detail: detailParts.join("\n").slice(0, 800),
      };
      diagnostics?.log?.("main", "warn", "updater.reconcile_incomplete", {
        fromVersion: pending.fromVersion || currentVersion,
        toVersion: pending.toVersion,
        installKind: pending.installKind || null,
        helperStatus: helperResult?.status || null,
        helperExitCode: helperResult?.exitCode ?? null,
        nativeErrorCode: helperResult?.nativeErrorCode ?? null,
        preservedInstaller: Boolean(preservedInstaller),
      });
    }
  }

  function cleanupStaleArtifacts() {
    try {
      const base = updatesDir();
      if (!fs.existsSync(base)) return;
      for (const ent of fs.readdirSync(base)) {
        if (ent.startsWith("staging-")) {
          fs.rmSync(path.join(base, ent), { recursive: true, force: true });
        }
      }
      const dlDir = path.join(base, "downloads");
      if (fs.existsSync(dlDir)) {
        for (const ent of fs.readdirSync(dlDir)) {
          if (ent.endsWith(".part")) {
            try { fs.unlinkSync(path.join(dlDir, ent)); } catch { /* ignore */ }
          }
        }
      }
    } catch {
      /* best-effort startup cleanup */
    }
  }

  reconcilePendingUpdate();
  cleanupStaleArtifacts();

  async function fetchJsonWithTimeout(url, timeoutMs = MANIFEST_TIMEOUT_MS, headers = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchWithSafeRedirects(fetchImpl, url, {
        headers: {
          "user-agent": `AnywhereAI-Desktop/${currentVersion} (${platform}; ${arch})`,
          accept: "application/json",
          ...headers,
        },
        signal: ctl.signal,
        allowLoopbackHttp,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      if (typeof res.body?.getReader === "function" || typeof res.body?.on === "function") {
        const rawText = await readBoundedText(res, MAX_MANIFEST_BYTES);
        return JSON.parse(rawText);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTextWithTimeout(url, timeoutMs = MANIFEST_TIMEOUT_MS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchWithSafeRedirects(fetchImpl, url, {
        headers: { "user-agent": `AnywhereAI-Desktop/${currentVersion}` },
        signal: ctl.signal,
        allowLoopbackHttp,
      });
      if (!res.ok) return "";
      return await readBoundedText(res, MAX_MANIFEST_BYTES);
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLatestManifest(opts = {}) {
    const manifestBaseUrl = customFeedUrl || DEFAULT_UPDATE_MANIFEST_URL;
    const mirrorPrefix = getEffectiveMirrorPrefix(opts.mirrorPrefix);
    const mirrorCandidates = buildMirrorCandidateUrls(manifestBaseUrl, {
      mirrorPrefix,
    });

    const normalizeOpts = { repo: githubRepo, allowLoopbackHttp, allowCustomFeedHost };
    let lastErr = null;
    let signatureErr = null;
    let fallbackUnsignedMirror = null;
    for (const candidateUrl of mirrorCandidates) {
      if (!isSafeDownloadUrl(candidateUrl, { allowLoopbackHttp })) continue;
      try {
        const raw = await fetchJsonWithTimeout(candidateUrl, MANIFEST_TIMEOUT_MS);
        const sigCheck = verifyReleaseManifestSignature(raw, manifestPublicKeyPem);
        if (sigCheck.checked && !sigCheck.valid) {
          throw Object.assign(new Error("Release manifest Ed25519 signature verification failed"), {
            code: "E_UPDATE_SIGNATURE_INVALID",
          });
        }
        const normalized = normalizeReleaseManifest(raw, normalizeOpts);
        if (normalized) {
          const trust = sigCheck.valid
            ? "signed"
            : isDirectGithubHostUrl(candidateUrl, allowLoopbackHttp) || allowCustomFeedHost
              ? "direct-github"
              : "mirror-unsigned";
          if (trust === "mirror-unsigned") {
            // Keep unsigned mirror as last-resort fallback, but ALWAYS attempt direct GitHub & authenticated Hub first!
            if (!fallbackUnsignedMirror) fallbackUnsignedMirror = { ...normalized, manifestTrust: trust };
            continue;
          }
          return { ...normalized, manifestTrust: trust };
        }
      } catch (err) {
        if (err?.code === "E_UPDATE_SIGNATURE_INVALID") signatureErr = err;
        lastErr = err;
      }
    }

    // Authenticated Remote Hub fallback: if direct GitHub failed locally (e.g. restricted network)
    // and the connected Hub fetched a trusted manifest directly from GitHub or signed, accept it!
    if (!customFeedUrl && !signatureErr && typeof hubManifestFetcher === "function") {
      try {
        const hubRes = await hubManifestFetcher({ refresh: opts.silent !== true });
        if (hubRes && hubRes.raw) {
          const sigCheck = verifyReleaseManifestSignature(hubRes.raw, manifestPublicKeyPem);
          if (sigCheck.checked && !sigCheck.valid) {
            signatureErr = Object.assign(new Error("Release manifest Ed25519 signature verification failed"), {
              code: "E_UPDATE_SIGNATURE_INVALID",
            });
          } else {
            const normalized = normalizeReleaseManifest(hubRes.raw, normalizeOpts);
            if (normalized) {
              const trust = sigCheck.valid
                ? "signed"
                : hubRes.trust === "signed" || hubRes.trust === "direct-github"
                  ? "direct-github"
                  : "mirror-unsigned";
              if (trust !== "mirror-unsigned") {
                return { ...normalized, manifestTrust: trust };
              }
              if (!fallbackUnsignedMirror) fallbackUnsignedMirror = { ...normalized, manifestTrust: trust };
            }
          }
        }
      } catch (err) {
        lastErr = err;
      }
    }

    // Backwards-compatible fallback when a release has not published `update-manifest.json` yet.
    // Disabled whenever an Ed25519 public key is pinned so unsigned API responses can never bypass signature enforcement!
    if (!customFeedUrl && !signatureErr && !manifestPublicKeyPem) {
      try {
        const ghRaw = await fetchJsonWithTimeout(DEFAULT_GITHUB_RELEASES_API_URL, MANIFEST_TIMEOUT_MS, {
          accept: "application/vnd.github+json",
        });
        let checksums = new Map();
        const shaAsset = Array.isArray(ghRaw?.assets)
          ? ghRaw.assets.find((a) => a?.name === "SHA256SUMS.txt" && typeof a.browser_download_url === "string")
          : null;
        if (shaAsset) {
          // Only trust checksums fetched directly from official GitHub TLS (never unsigned from a 3rd-party mirror)
          if (isAllowedReleaseAssetUrl(shaAsset.browser_download_url, { repo: githubRepo, allowLoopbackHttp: false, allowCustomFeedHost: false })) {
            try {
              const txt = await fetchTextWithTimeout(shaAsset.browser_download_url, 10_000);
              if (txt) checksums = parseSha256Sums(txt);
            } catch {
              /* checksum fetch best-effort */
            }
          }
        }
        const normalized = normalizeReleaseManifest(ghRaw, { ...normalizeOpts, checksums });
        if (normalized) {
          return { ...normalized, manifestTrust: "direct-github" };
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (fallbackUnsignedMirror && !signatureErr) {
      return fallbackUnsignedMirror;
    }

    throw signatureErr || lastErr || new Error("Unable to fetch update metadata");
  }

  function applyManifestToState(manifest, applyOpts = {}) {
    latestManifest = manifest;
    const manifestTrust = manifest.manifestTrust || "direct-github";
    const manifestTrustedForUnsignedPayloads = manifestTrust === "signed" || manifestTrust === "direct-github";

    state.checkedAt = nowFn();
    state.latestVersion = manifest.version;
    state.tag = manifest.tag;
    state.publishedAt = manifest.publishedAt;
    state.releaseNotes = manifest.releaseNotes;
    state.releaseUrl = manifest.releaseUrl || DEFAULT_RELEASES_PAGE_URL;
    // Only offer Web UI hot-update when manifest authenticity is verified (Ed25519 signature or direct GitHub TLS)
    state.webBundleManifest = manifestTrustedForUnsignedPayloads ? (manifest.webBundle || null) : null;
    if (webHotUpdater) {
      try {
        webHotUpdater.evaluateManifest(state.webBundleManifest);
      } catch {
        /* non-fatal */
      }
    }
    state.serverManifest = manifestTrustedForUnsignedPayloads && manifest.server
      ? {
          version: manifest.version,
          tag: manifest.tag,
          releaseNotes: manifest.releaseNotes,
          releaseUrl: manifest.releaseUrl,
          migrationCount: manifest.server.migrationCount ?? null,
          latestMigration: manifest.server.latestMigration ?? null,
          assets: {
            ...(manifest.server["linux-x64"] ? { "linux-x64": manifest.server["linux-x64"] } : {}),
            ...(manifest.server["linux-arm64"] ? { "linux-arm64": manifest.server["linux-arm64"] } : {}),
          },
          upgradeScript: manifest.server.upgradeScript || null,
        }
      : null;

    const platformAsset = manifest.platforms?.[capability.platformKey] || null;
    state.downloadUrl = platformAsset?.url || manifest.releaseUrl || DEFAULT_RELEASES_PAGE_URL;
    state.downloadFilename = platformAsset?.filename || null;
    state.downloadSize = Number(platformAsset?.size) || 0;
    state.downloadSha256 = typeof platformAsset?.sha256 === "string" ? platformAsset.sha256.toLowerCase() : null;

    // Platform binary OS-level trust: macOS enforces codesign --verify --deep --strict + TeamID parity.
    // Windows unsigned .exe and Linux AppImage rely on manifest authenticity, so refuse unsigned third-party mirror manifests!
    const platformEnforcesOsCodeSign = platform === "darwin";
    const manifestTrustSufficient = manifestTrustedForUnsignedPayloads || platformEnforcesOsCodeSign;

    // In-app install requires BOTH platform capability AND an in-app strategy asset with a valid SHA-256!
    const assetSupportsInApp = Boolean(
      capability.canInstallInApp &&
        manifestTrustSufficient &&
        platformAsset &&
        platformAsset.strategy === "in-app" &&
        typeof platformAsset.url === "string" &&
        typeof platformAsset.sha256 === "string" &&
        /^[0-9a-f]{64}$/i.test(platformAsset.sha256),
    );

    if (!platformAsset) {
      state.mode = "remind";
      state.canInstallInApp = false;
      state.installKind = null;
      state.inAppUnavailableReason = capability.canInstallInApp ? "asset_missing" : capability.reason;
    } else if (capability.canInstallInApp && !manifestTrustSufficient) {
      state.mode = "remind";
      state.canInstallInApp = false;
      state.installKind = null;
      state.inAppUnavailableReason = "untrusted_mirror_manifest";
    } else if (capability.canInstallInApp && !assetSupportsInApp) {
      state.mode = "remind";
      state.canInstallInApp = false;
      state.installKind = null;
      state.inAppUnavailableReason = platformAsset.strategy !== "in-app" ? "asset_not_in_app" : "missing_checksum";
    } else {
      state.mode = capability.mode;
      state.canInstallInApp = capability.canInstallInApp && assetSupportsInApp;
      state.installKind = state.canInstallInApp ? (platformAsset.installKind || capability.installKind || "swap") : null;
      state.inAppUnavailableReason = capability.reason;
    }

    if (!isNewerVersion(manifest.version, currentVersion)) {
      failedInstallVersion = null;
      state.phase = "up-to-date";
      state.error = null;
      return;
    }

    // Keep an unacknowledged post-restart install-failure banner visible across silent auto-checks
    // for the same version (while still hydrating releaseNotes/downloadUrl so Retry works immediately).
    if (
      applyOpts.silent === true &&
      failedInstallVersion &&
      manifest.version === failedInstallVersion &&
      state.phase === "error" &&
      state.error?.code === "E_UPDATE_INSTALL_ROLLBACK"
    ) {
      return;
    }
    if (failedInstallVersion && manifest.version !== failedInstallVersion) {
      failedInstallVersion = null;
    }

    // Preserve downloaded/installing state ONLY if we already downloaded THIS EXACT target version
    if (
      (state.phase === "downloaded" || state.phase === "installing") &&
      state.stagedVersion === manifest.version &&
      state.stagedPath &&
      fs.existsSync(state.stagedPath)
    ) {
      return;
    }

    // Newer version arrived after an older package was staged -> discard stale stage so user fetches latest
    if (state.phase === "downloaded" && state.stagedVersion && state.stagedVersion !== manifest.version) {
      if (state.stagingRoot) {
        try {
          fs.rmSync(state.stagingRoot, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      state.stagedPath = null;
      state.stagedVersion = null;
      state.stagingRoot = null;
      state.downloadedFile = null;
    }

    state.phase = "available";
    state.error = null;
  }

  async function check(opts = {}) {
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") {
      return getPublicState();
    }
    if (activeCheckPromise) return activeCheckPromise;

    const prevPhase = state.phase;
    const isSilent = opts.silent === true;
    lastCheckAttemptAt = nowFn();
    if (activityCheckTimer) {
      clearTimeout(activityCheckTimer);
      activityCheckTimer = null;
    }
    if (!isSilent && prevPhase !== "downloaded") {
      failedInstallVersion = null;
      state.phase = "checking";
      state.error = null;
      emit();
    }

    activeCheckPromise = (async () => {
      try {
        const manifest = await fetchLatestManifest(opts);
        applyManifestToState(manifest, { silent: isSilent });
        emit();
        const pub = getPublicState();
        if (opts.autoStage === true && isAutoDownloadEnabled()) {
          maybeTriggerBackgroundStage(opts);
        }
        return pub;
      } catch (err) {
        const isSigErr = err?.code === "E_UPDATE_SIGNATURE_INVALID";
        if (
          isSilent &&
          !isSigErr &&
          (prevPhase === "idle" || prevPhase === "up-to-date" || prevPhase === "available" || prevPhase === "downloaded")
        ) {
          // Silent background check failures must not disrupt the user with noisy errors or clobber a staged update
          state.phase = prevPhase;
        } else {
          const errCode = isSigErr ? "E_UPDATE_SIGNATURE_INVALID" : "E_UPDATE_CHECK_FAILED";
          state.phase = "error";
          state.error = {
            code: errCode,
            message: errCode === "E_UPDATE_SIGNATURE_INVALID" ? "Release manifest signature verification failed" : "Failed to check for updates",
            detail: String(err?.message || err).slice(0, 300),
          };
        }
        emit();
        return getPublicState();
      } finally {
        activeCheckPromise = null;
      }
    })();

    return activeCheckPromise;
  }

  function maybeTriggerBackgroundStage(opts = {}) {
    if (!isAutoDownloadEnabled()) return;
    if (activeDownloadPromise) return;
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "downloaded" || state.phase === "installing") {
      return;
    }
    const rem = evaluateReminderCadence(prefs, state.latestVersion, state.currentVersion, nowFn());
    if (rem.isSkipped) return;
    if (state.latestVersion && canceledAutoDownloadVersion === state.latestVersion) return;
    if (state.latestVersion && failedInstallVersion === state.latestVersion) return;

    const webOnly = Boolean(state.webBundleManifest?.webOnly === true);
    const hotSt = webHotUpdater ? webHotUpdater.getState() : null;
    const shouldStageWebHot = Boolean(
      webHotUpdater &&
      hotSt?.available &&
      (webOnly || !state.canInstallInApp),
    );
    if (shouldStageWebHot) {
      void applyWebHotUpdate({ deferReload: true, background: true, mirrorPrefix: opts.mirrorPrefix }).catch(() => undefined);
      return;
    }

    if (state.phase === "available" && state.canInstallInApp && state.downloadUrl && state.downloadSha256) {
      void download({ background: true, mirrorPrefix: opts.mirrorPrefix }).catch(() => undefined);
    }
  }

  function download(opts = {}) {
    const isBackground = opts?.background === true;
    if (activeDownloadPromise && activeDownloadAbort && !activeDownloadAbort.signal.aborted) {
      // Promote a silent background download to visible foreground progress if user explicitly clicked download.
      if (!isBackground && state.backgroundDownloading) {
        state.backgroundDownloading = false;
        emit();
      }
      return activeDownloadPromise;
    }
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") {
      return Promise.resolve(getPublicState());
    }
    if (!isBackground) {
      canceledAutoDownloadVersion = null;
      failedInstallVersion = null;
    }
    const runId = ++downloadRunSeq;
    const userAbort = new AbortController();
    activeDownloadRunId = runId;
    activeDownloadAbort = userAbort;
    const p = runDownloadInternal({ ...opts, runId, userAbort }).finally(() => {
      if (activeDownloadPromise === p) activeDownloadPromise = null;
      if (activeDownloadAbort === userAbort) activeDownloadAbort = null;
      if (activeDownloadRunId === runId) activeDownloadRunId = 0;
    });
    activeDownloadPromise = p;
    return p;
  }

  async function runDownloadInternal(opts = {}) {
    const runId = opts.runId || 0;
    const userAbort = opts.userAbort || new AbortController();
    const isStaleRun = () => userAbort.signal.aborted || activeDownloadRunId !== runId;

    if (!state.latestVersion || !isNewerVersion(state.latestVersion, currentVersion)) {
      await check({ silent: false, mirrorPrefix: opts.mirrorPrefix });
    }
    if (isStaleRun()) {
      return getPublicState();
    }
    if (!state.latestVersion || !isNewerVersion(state.latestVersion, currentVersion)) {
      return getPublicState();
    }
    if (!state.canInstallInApp || !state.downloadUrl || !state.downloadSha256) {
      state.phase = "error";
      state.backgroundDownloading = false;
      state.error = {
        code: "E_UPDATE_INAPP_UNSUPPORTED",
        message: "In-app download is unavailable for this installation; please download from the release page.",
        detail: state.inAppUnavailableReason || "unsupported",
      };
      emit();
      return getPublicState();
    }

    const isBackground = opts?.background === true;
    state.phase = "downloading";
    state.backgroundDownloading = isBackground;
    state.error = null;
    state.progress = {
      percent: 0,
      receivedBytes: 0,
      totalBytes: state.downloadSize || 0,
      bytesPerSecond: 0,
      source: "",
    };
    emit();

    const dlDir = path.join(updatesDir(), "downloads");
    fs.mkdirSync(dlDir, { recursive: true, mode: 0o700 });
    const safeFileName = path.basename(state.downloadFilename || `AnywhereAI-${state.latestVersion}.bin`).replace(/[^A-Za-z0-9._-]/g, "_");
    const finalPath = path.join(dlDir, `${state.latestVersion}-${safeFileName}`);
    const partPath = `${finalPath}.${process.pid}.${runId}.part`;
    let renamedFinalPath = false;
    let reusedCachedFile = false;

    try {
      // Fast-path verified local cache reuse (e.g. retrying Windows installer after UAC cancel without re-downloading 150MB)
      let downloadedOk = false;
      let actualSha256 = "";
      let lastErr = null;
      if (fs.existsSync(finalPath)) {
        try {
          const cachedHash = await hashFileSha256(finalPath);
          if (cachedHash === state.downloadSha256) {
            actualSha256 = cachedHash;
            downloadedOk = true;
            reusedCachedFile = true;
          } else {
            try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
          }
        } catch {
          try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
        }
      }

      if (!downloadedOk) {
      const mirrorPrefix = getEffectiveMirrorPrefix(opts.mirrorPrefix);
      const candidates = buildMirrorCandidateUrls(state.downloadUrl, { mirrorPrefix })
        .filter((u) => isSafeDownloadUrl(u, { allowLoopbackHttp }));
      if (candidates.length === 0) {
        throw Object.assign(new Error("No valid download URL"), { code: "E_UPDATE_URL_INVALID" });
      }

      for (const candidateUrl of candidates) {
        if (userAbort.signal.aborted) break;
        const sourceHost = (() => {
          try {
            return new URL(candidateUrl).host;
          } catch {
            return "";
          }
        })();

        // Per-candidate AbortController so a stalled/timed-out source cleanly falls back to the next mirror
        // without tripping user cancellation (`userAbort`).
        const attemptCtl = new AbortController();
        const onUserAbort = () => attemptCtl.abort();
        userAbort.signal.addEventListener("abort", onUserAbort, { once: true });

        let attemptTimedOut = false;
        let connectTimer = setTimeout(() => {
          attemptTimedOut = true;
          attemptCtl.abort();
        }, connectTimeoutMs);
        connectTimer.unref?.();
        let stallTimer = null;
        const resetStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            attemptTimedOut = true;
            attemptCtl.abort();
          }, stallTimeoutMs);
          stallTimer.unref?.();
        };
        const totalTimer = setTimeout(() => {
          attemptTimedOut = true;
          attemptCtl.abort();
        }, downloadTimeoutMs);
        totalTimer.unref?.();

        try {
          try {
            fs.unlinkSync(partPath);
          } catch {
            /* ignore */
          }
          const res = await fetchWithSafeRedirects(fetchImpl, candidateUrl, {
            headers: { "user-agent": `AnywhereAI-Desktop/${currentVersion}` },
            signal: attemptCtl.signal,
            allowLoopbackHttp,
          });
          clearTimeout(connectTimer);
          connectTimer = null;
          if (!res.ok || !res.body) {
            throw Object.assign(new Error(`HTTP ${res.status}`), { code: "E_UPDATE_DOWNLOAD_HTTP" });
          }

          const contentLength = Number(res.headers?.get?.("content-length")) || state.downloadSize || 0;
          if (contentLength > MAX_DOWNLOAD_BYTES) {
            throw Object.assign(new Error("Update archive exceeds maximum allowed size"), { code: "E_UPDATE_DOWNLOAD_FAILED" });
          }
          const hasher = crypto.createHash("sha256");
          const writer = fs.createWriteStream(partPath, { mode: 0o600 });
          let receivedBytes = 0;
          let lastEmitAt = 0;
          const startedAt = nowFn();
          resetStallTimer();

          const bodyStream = typeof res.body.getReader === "function" ? Readable.fromWeb(res.body) : res.body;
          bodyStream.on("data", (chunk) => {
            resetStallTimer();
            receivedBytes += chunk.length;
            if (receivedBytes > MAX_DOWNLOAD_BYTES) {
              attemptCtl.abort();
              bodyStream.destroy(Object.assign(new Error("Update archive exceeds maximum allowed size"), { code: "E_UPDATE_DOWNLOAD_FAILED" }));
              return;
            }
            hasher.update(chunk);
            const now = nowFn();
            if (!isStaleRun() && (now - lastEmitAt >= 120 || (contentLength > 0 && receivedBytes >= contentLength))) {
              lastEmitAt = now;
              const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
              state.progress = {
                percent: contentLength > 0 ? Math.min(99, Math.round((receivedBytes / contentLength) * 100)) : 0,
                receivedBytes,
                totalBytes: contentLength,
                bytesPerSecond: Math.round(receivedBytes / elapsedSec),
                source: sourceHost,
              };
              emit();
            }
          });

          await pipeline(bodyStream, writer);
          actualSha256 = hasher.digest("hex").toLowerCase();
          downloadedOk = true;
          break;
        } catch (err) {
          lastErr = attemptTimedOut
            ? Object.assign(new Error(`Download timed out or stalled from ${sourceHost || "source"}`), {
                code: "E_UPDATE_DOWNLOAD_TIMEOUT",
              })
            : err;
          try {
            fs.unlinkSync(partPath);
          } catch {
            /* ignore */
          }
          if (userAbort.signal.aborted) break;
        } finally {
          if (connectTimer) clearTimeout(connectTimer);
          if (stallTimer) clearTimeout(stallTimer);
          clearTimeout(totalTimer);
          userAbort.signal.removeEventListener("abort", onUserAbort);
        }
      }
      }

      if (isStaleRun()) {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        if (activeDownloadRunId === 0 && (state.phase === "downloading" || state.phase === "verifying")) {
          state.phase = "available";
          state.backgroundDownloading = false;
          state.progress = null;
          state.error = null;
          emit();
        }
        return getPublicState();
      }

      if (!downloadedOk) {
        throw lastErr || Object.assign(new Error("Download failed"), { code: "E_UPDATE_DOWNLOAD_FAILED" });
      }

      // 1. Verify SHA-256 integrity
      state.phase = "verifying";
      state.progress = {
        ...(state.progress || {}),
        percent: 100,
      };
      emit();

      if (actualSha256 !== state.downloadSha256) {
        try {
          fs.unlinkSync(partPath);
        } catch {
          /* ignore */
        }
        throw Object.assign(
          new Error(`SHA-256 mismatch (expected ${state.downloadSha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…)`),
          { code: "E_UPDATE_CHECKSUM_MISMATCH" },
        );
      }

      if (!reusedCachedFile) {
        fs.renameSync(partPath, finalPath);
        renamedFinalPath = true;
      }
      state.downloadedFile = finalPath;

      // 2. Stage & verify platform package (strictly async so Electron main thread never blocks)
      if (platform === "darwin") {
        const stagingRoot = fs.mkdtempSync(path.join(updatesDir(), `staging-${state.latestVersion}-`));
        try {
          await runExecAsync("ditto", ["-x", "-k", finalPath, stagingRoot], {
            maxBuffer: 8 * 1024 * 1024,
            signal: userAbort.signal,
          });
        } catch (err) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          if (isStaleRun()) {
            try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
            if (activeDownloadRunId === 0 && (state.phase === "downloading" || state.phase === "verifying")) {
              state.phase = "available";
              state.backgroundDownloading = false;
              state.progress = null;
              state.error = null;
              emit();
            }
            return getPublicState();
          }
          throw Object.assign(
            new Error(`Failed to extract update archive: ${err.stderr?.toString?.() || err.message}`),
            { code: "E_UPDATE_EXTRACT_FAILED" },
          );
        }

        const appEntries = fs.readdirSync(stagingRoot).filter((f) => f.endsWith(".app"));
        if (appEntries.length !== 1) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          throw Object.assign(new Error(`Expected exactly one .app bundle inside zip, found ${appEntries.length}`), {
            code: "E_UPDATE_BUNDLE_INVALID",
          });
        }
        const stagedAppPath = path.join(stagingRoot, appEntries[0]);
        const verified = await verifyStagedMacAppAsync({
          stagedAppPath,
          currentAppPath: capability.targetPath,
          expectedVersion: state.latestVersion,
          expectedBundleId: EXPECTED_MAC_BUNDLE_ID,
          execAsyncFn: runExecAsync,
          signal: userAbort.signal,
        });
        if (isStaleRun()) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
          if (activeDownloadRunId === 0 && (state.phase === "downloading" || state.phase === "verifying")) {
            state.phase = "available";
            state.backgroundDownloading = false;
            state.progress = null;
            state.error = null;
            emit();
          }
          return getPublicState();
        }
        if (!verified.ok) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
          throw Object.assign(new Error(verified.message), { code: verified.code });
        }

        // Clean up any older staging dir
        if (state.stagingRoot && state.stagingRoot !== stagingRoot) {
          try {
            fs.rmSync(state.stagingRoot, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
        state.stagedPath = stagedAppPath;
        state.stagedVersion = state.latestVersion;
        state.stagingRoot = stagingRoot;
      } else if (platform === "linux" && capability.platformKey === "linux-x64-appimage") {
        // Verify ELF magic header
        const fd = fs.openSync(finalPath, "r");
        try {
          const header = Buffer.alloc(4);
          fs.readSync(fd, header, 0, 4, 0);
          if (header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
            throw Object.assign(new Error("Downloaded AppImage is not a valid ELF executable"), {
              code: "E_UPDATE_BUNDLE_INVALID",
            });
          }
        } finally {
          fs.closeSync(fd);
        }
        fs.chmodSync(finalPath, 0o755);
        state.stagedPath = finalPath;
        state.stagedVersion = state.latestVersion;
        state.stagingRoot = null;
      } else if (platform === "win32") {
        // Verify Windows PE ('MZ') executable header
        if (!verifyWindowsPeHeader(finalPath)) {
          throw Object.assign(new Error("Downloaded Windows installer is not a valid PE executable"), {
            code: "E_UPDATE_BUNDLE_INVALID",
          });
        }
        state.stagedPath = finalPath;
        state.stagedVersion = state.latestVersion;
        state.stagingRoot = null;
      }

      if (isStaleRun()) {
        if (state.stagingRoot) {
          try { fs.rmSync(state.stagingRoot, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        try { fs.unlinkSync(finalPath); } catch { /* ignore */ }
        if (activeDownloadRunId === 0) {
          state.stagedPath = null;
          state.stagedVersion = null;
          state.stagingRoot = null;
          state.downloadedFile = null;
          state.phase = "available";
          state.backgroundDownloading = false;
          state.progress = null;
          state.error = null;
          emit();
        }
        return getPublicState();
      }

      state.phase = "downloaded";
      state.backgroundDownloading = false;
      state.error = null;
      emit();
      return getPublicState();
    } catch (err) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        /* ignore */
      }
      if (renamedFinalPath || reusedCachedFile) {
        try {
          fs.unlinkSync(finalPath);
        } catch {
          /* ignore */
        }
        if (state.downloadedFile === finalPath) state.downloadedFile = null;
      }
      if (isStaleRun()) {
        if (activeDownloadRunId === 0 && (state.phase === "downloading" || state.phase === "verifying")) {
          state.phase = "available";
          state.backgroundDownloading = false;
          state.progress = null;
          state.error = null;
          emit();
        }
        return getPublicState();
      }
      const wasBackground = Boolean(state.backgroundDownloading);
      state.backgroundDownloading = false;
      if (wasBackground) {
        // Silent background download failure must never flash a jarring error pill; revert cleanly to available.
        state.phase = "available";
        state.progress = null;
        state.error = null;
        emit();
        return getPublicState();
      }
      state.phase = "error";
      state.progress = null;
      state.error = {
        code: typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_UPDATE_DOWNLOAD_FAILED",
        message: String(err?.message || "Update download failed").slice(0, 300),
      };
      emit();
      return getPublicState();
    } finally {
      if (activeDownloadAbort === userAbort) activeDownloadAbort = null;
    }
  }

  function cancelDownload() {
    if (state.latestVersion) {
      canceledAutoDownloadVersion = state.latestVersion;
    }
    const hadActive = Boolean(activeDownloadAbort || activeDownloadPromise || state.phase === "downloading" || state.phase === "verifying");
    downloadRunSeq += 1;
    activeDownloadRunId = 0;
    const prevAbort = activeDownloadAbort;
    activeDownloadAbort = null;
    activeDownloadPromise = null;
    if (prevAbort) {
      try { prevAbort.abort(); } catch { /* ignore */ }
    }
    if (hadActive && (state.phase === "downloading" || state.phase === "verifying")) {
      state.phase = "available";
      state.backgroundDownloading = false;
      state.progress = null;
      state.error = null;
      emit();
    } else if (state.backgroundDownloading) {
      state.backgroundDownloading = false;
      emit();
    }
    return getPublicState();
  }

  async function installAndRestart(opts = {}) {
    if (state.phase === "installing") return getPublicState();
    if (typeof isServerUpgrading === "function" && isServerUpgrading()) {
      throw Object.assign(
        new Error("Remote server upgrade is in progress; wait for it to finish before restarting."),
        { code: "E_SERVER_UPGRADE_IN_PROGRESS" },
      );
    }
    if (
      state.phase !== "downloaded" ||
      !state.stagedPath ||
      !fs.existsSync(state.stagedPath) ||
      (state.stagedVersion && state.latestVersion && state.stagedVersion !== state.latestVersion)
    ) {
      throw Object.assign(new Error("No verified update ready to install"), { code: "E_UPDATE_NOT_READY" });
    }
    if (!capability.canInstallInApp || !capability.targetPath) {
      throw Object.assign(new Error("In-app installation is not supported for this package"), {
        code: "E_UPDATE_INAPP_UNSUPPORTED",
      });
    }

    async function spawnDetachedHelper(cmd, args, spawnOpts = {}, { readyFile = null, requireReady = false } = {}) {
      const child = spawnImpl(cmd, args, spawnOpts);
      if (!child || typeof child.once !== "function") {
        // Minimal mock object in unit tests (e.g. `{ unref() {} }`)
        child?.unref?.();
        return child;
      }

      let spawned = false;
      let exitedEarly = null;
      let spawnErr = null;
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(val);
        };
        const timer = setTimeout(() => {
          done(resolve, undefined);
        }, Math.min(effectiveHelperReadyTimeoutMs, 1_500));
        timer.unref?.();
        child.once("error", (err) => {
          spawnErr = err;
          done(reject, err);
        });
        child.once("spawn", () => {
          spawned = true;
          done(resolve, undefined);
        });
        child.once("exit", (code, signal) => {
          exitedEarly = { code, signal };
          if (!spawned) {
            done(
              reject,
              Object.assign(
                new Error(`Updater helper exited before starting (code=${code ?? "null"} signal=${signal ?? "none"})`),
                { code: "E_UPDATE_INSTALL_FAILED" },
              ),
            );
          }
        });
      });

      if (spawnErr) throw spawnErr;
      if (
        (exitedEarly || child.exitCode !== null || child.signalCode !== null) &&
        ((exitedEarly?.code ?? child.exitCode) !== 0 || Boolean(exitedEarly?.signal || child.signalCode) || requireReady)
      ) {
        const c = exitedEarly ? exitedEarly.code : child.exitCode;
        const s = exitedEarly ? exitedEarly.signal : child.signalCode;
        throw Object.assign(
          new Error(`Updater helper exited immediately after launch (code=${c ?? "null"} signal=${s ?? "none"})`),
          { code: "E_UPDATE_INSTALL_FAILED" },
        );
      }

      if (requireReady && readyFile) {
        const deadline = Date.now() + effectiveHelperReadyTimeoutMs;
        const onEarlyExit = (code, signal) => {
          exitedEarly = { code, signal };
        };
        child.once("exit", onEarlyExit);
        try {
          while (Date.now() < deadline) {
            if (fs.existsSync(readyFile)) break;
            if (exitedEarly || child.exitCode !== null || child.signalCode !== null) {
              const c = exitedEarly ? exitedEarly.code : child.exitCode;
              const s = exitedEarly ? exitedEarly.signal : child.signalCode;
              throw Object.assign(
                new Error(`Updater helper exited before ready handshake (code=${c ?? "null"} signal=${s ?? "none"})`),
                { code: "E_UPDATE_INSTALL_FAILED" },
              );
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          if (!fs.existsSync(readyFile)) {
            try { child.kill?.(); } catch { /* ignore */ }
            throw Object.assign(
              new Error(`Updater helper did not confirm startup within ${effectiveHelperReadyTimeoutMs}ms`),
              { code: "E_UPDATE_INSTALL_FAILED" },
            );
          }
        } finally {
          child.removeListener?.("exit", onEarlyExit);
        }
      }

      child.on?.("error", () => {});
      child.unref?.();
      return child;
    }

    if (platform === "win32" && !verifyWindowsPeHeader(state.stagedPath)) {
      throw Object.assign(new Error("Staged Windows installer is not a valid PE executable"), {
        code: "E_UPDATE_BUNDLE_INVALID",
      });
    }

    state.phase = "installing";
    state.backgroundDownloading = false;
    state.error = null;
    emit();

    const targetVer = state.stagedVersion || state.latestVersion;
    const installKind = state.installKind || capability.installKind || "swap";

    const rawServerUpgrade = opts && typeof opts === "object" ? opts.serverUpgrade : null;
    const sanitizedServerUpgrade =
      rawServerUpgrade && typeof rawServerUpgrade === "object" && rawServerUpgrade.triggered === true
        ? {
            triggered: true,
            fromVersion: typeof rawServerUpgrade.fromVersion === "string" && parseSemver(rawServerUpgrade.fromVersion)
              ? parseSemver(rawServerUpgrade.fromVersion).raw
              : null,
            toVersion: typeof rawServerUpgrade.toVersion === "string" && parseSemver(rawServerUpgrade.toVersion)
              ? parseSemver(rawServerUpgrade.toVersion).raw
              : null,
          }
        : null;

    const helperNonce = crypto.randomBytes(6).toString("hex");
    const readyPath = platform === "win32" ? path.join(updatesDir(), `anywhereai-updater-${process.pid}-${helperNonce}.ready`) : "";
    const installDir = platform === "win32" ? path.win32.dirname(capability.targetPath) : path.dirname(capability.targetPath);
    const stagedDir = path.dirname(state.stagedPath);

    // Strict allow-listed helper env: NEVER leak parent process secrets/tokens into detached helper,
    // and on Windows strictly deduplicate case-insensitive keys so .NET/PowerShell never crashes!
    const childEnv = {
      ...buildSafeHelperEnv(env, platform),
      AA_UPD_OLD_PID: String(process.pid),
      AA_UPD_TARGET: capability.targetPath,
      AA_UPD_INSTALL_DIR: installDir,
      AA_UPD_STAGED: state.stagedPath,
      AA_UPD_STAGED_DIR: stagedDir,
      AA_UPD_STAGING_ROOT: state.stagingRoot || "",
      AA_UPD_LOG: helperLogFile(),
      ...(platform === "win32"
        ? {
            AA_UPD_READY_FILE: readyPath,
            AA_UPD_RESULT_FILE: helperResultFile(),
          }
        : {}),
    };
    const createdHelperFiles = [];
    let wrotePending = false;

    try {
      fs.mkdirSync(updatesDir(), { recursive: true, mode: 0o700 });
      try { if (fs.existsSync(helperResultFile())) fs.unlinkSync(helperResultFile()); } catch { /* ignore */ }
      if (readyPath) {
        try { if (fs.existsSync(readyPath)) fs.unlinkSync(readyPath); } catch { /* ignore */ }
      }

      writeJsonAtomic(pendingFile(), {
        fromVersion: currentVersion,
        toVersion: targetVer,
        installKind,
        startedAt: nowFn(),
        targetPath: capability.targetPath,
        stagedPath: state.stagedPath,
        ...(state.downloadSha256 ? { stagedSha256: state.downloadSha256 } : {}),
        ...(sanitizedServerUpgrade ? { serverUpgrade: sanitizedServerUpgrade } : {}),
      });
      wrotePending = true;

      if (platform === "win32") {
        const psHelperPath = path.join(updatesDir(), `anywhereai-updater-${process.pid}-${helperNonce}.ps1`);
        // Prefix UTF-8 BOM (\uFEFF) so Windows PowerShell 5.1 always decodes as UTF-8 regardless of locale.
        fs.writeFileSync(psHelperPath, `\uFEFF${buildWindowsInstallerHelperScript()}`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        createdHelperFiles.push(psHelperPath);

        const psExe = resolveWindowsPowerShellPath(env);
        appendUpdaterLog(`Spawning Windows PowerShell updater helper (${psExe}) for v${targetVer} staged=${state.stagedPath}`);
        try {
          await spawnDetachedHelper(
            psExe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", psHelperPath],
            {
              detached: true,
              stdio: "ignore",
              windowsHide: true,
              cwd: updatesDir(),
              env: childEnv,
            },
            { readyFile: readyPath, requireReady: shouldWaitForHelperReady },
          );
        } catch (psErr) {
          appendUpdaterLog(`PowerShell updater helper failed (${psErr?.message || psErr}); attempting cmd.exe fallback`);
          diagnostics?.log?.("main", "warn", "updater.win_ps_helper_failed", {
            message: String(psErr?.message || psErr).slice(0, 300),
          });
          try { fs.unlinkSync(psHelperPath); } catch { /* ignore */ }
          if (readyPath) {
            try { if (fs.existsSync(readyPath)) fs.unlinkSync(readyPath); } catch { /* ignore */ }
          }

          const cmdHelperPath = path.join(updatesDir(), `anywhereai-updater-${process.pid}-${helperNonce}.cmd`);
          fs.writeFileSync(cmdHelperPath, buildWindowsCmdInstallerHelperScript(), { encoding: "utf8", mode: 0o600, flag: "wx" });
          createdHelperFiles.push(cmdHelperPath);

          const cmdExe = resolveWindowsCmdPath(env);
          try {
            await spawnDetachedHelper(
              cmdExe,
              ["/d", "/c", cmdHelperPath],
              {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
                cwd: updatesDir(),
                env: childEnv,
              },
              { readyFile: readyPath, requireReady: shouldWaitForHelperReady },
            );
            appendUpdaterLog(`Windows cmd.exe fallback helper confirmed startup (${cmdExe})`);
          } catch (cmdErr) {
            throw Object.assign(
              new Error(`Failed to launch Windows updater helper (PowerShell: ${psErr?.message || psErr}; cmd.exe: ${cmdErr?.message || cmdErr})`),
              {
                code: "E_UPDATE_INSTALL_FAILED",
                detail: `Could not launch the installer automatically. The verified installer is preserved at: ${state.stagedPath}`,
              },
            );
          }
        }
      } else {
        const helperPath = path.join(updatesDir(), `anywhereai-updater-${process.pid}-${helperNonce}.sh`);
        const scriptBody = platform === "darwin" ? buildMacSwapScript() : buildLinuxAppImageSwapScript();
        fs.writeFileSync(helperPath, scriptBody, { mode: 0o700, flag: "wx" });
        createdHelperFiles.push(helperPath);

        const execName = path.basename(execPath);
        const relaunchMode = env.AA_UPDATER_RELAUNCH_MODE === "direct" ? "direct" : "open";
        const directDebugArg =
          relaunchMode === "direct"
            ? (process.argv.find((a) => /^--remote-debugging-port=\d{4,5}$/.test(a)) || "")
            : "";
        const directMockKeychain =
          relaunchMode === "direct" && process.argv.includes("--use-mock-keychain") ? "1" : "";

        await spawnDetachedHelper(
          "/bin/sh",
          [helperPath],
          {
            detached: true,
            stdio: "ignore",
            env: {
              ...childEnv,
              AA_UPD_EXEC_NAME: execName,
              AA_UPD_RELAUNCH_MODE: relaunchMode,
              ...(directDebugArg ? { AA_UPD_DIRECT_DEBUG_ARG: directDebugArg } : {}),
              ...(directMockKeychain ? { AA_UPD_DIRECT_MOCK_KEYCHAIN: directMockKeychain } : {}),
            },
          },
          { requireReady: false },
        );
      }
    } catch (err) {
      if (wrotePending) {
        try { fs.unlinkSync(pendingFile()); } catch { /* ignore */ }
      }
      for (const f of createdHelperFiles) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
      }
      if (readyPath) {
        try { if (fs.existsSync(readyPath)) fs.unlinkSync(readyPath); } catch { /* ignore */ }
      }
      appendUpdaterLog(`installAndRestart aborted before quit: ${err?.message || err}`);
      diagnostics?.log?.("main", "error", "updater.install_launch_failed", {
        platform,
        targetVersion: targetVer,
        code: err?.code || "E_UPDATE_INSTALL_FAILED",
        message: String(err?.message || err).slice(0, 300),
      });
      state.phase = "downloaded";
      const detail =
        typeof err?.detail === "string" && err.detail
          ? err.detail
          : platform === "win32" && state.stagedPath
            ? `${String(err?.message || "Failed to launch installer").slice(0, 260)}\nVerified installer is preserved at: ${state.stagedPath}`
            : undefined;
      state.error = {
        code: typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_UPDATE_INSTALL_FAILED",
        message: String(err?.message || "Failed to launch updater helper").slice(0, 300),
        ...(detail ? { detail: detail.slice(0, 800) } : {}),
      };
      emit();
      if (detail && !err.detail) {
        try { err.detail = detail; } catch { /* ignore */ }
      }
      throw err;
    }

    // Hand off to the main process graceful quit coordinator (flushes stores, DeviceNode, Core, embedded PG)
    setTimeout(() => {
      try {
        if (typeof requestGracefulQuit === "function") {
          requestGracefulQuit();
        } else {
          app?.quit?.();
        }
      } catch {
        app?.quit?.();
      }
    }, 80);

    return getPublicState();
  }

  function setMirrorPrefix(rawPrefix) {
    const trimmed = String(rawPrefix ?? "").trim();
    if (trimmed && !normalizeMirrorPrefix(trimmed)) {
      throw Object.assign(new Error("Mirror prefix must be a valid https:// URL without credentials"), {
        code: "E_UPDATE_MIRROR_INVALID",
      });
    }
    const normalized = normalizeMirrorPrefix(trimmed);
    prefs = { ...prefs, mirrorPrefix: normalized };
    try {
      writeJsonAtomic(prefsFile(), prefs);
    } catch {
      /* non-fatal */
    }
    emit();
    return getPublicState();
  }

  async function applyWebHotUpdate(opts = {}) {
    if (!webHotUpdater) {
      throw Object.assign(new Error("Web UI hot-updater is not configured"), { code: "E_WEB_BUNDLE_UNAVAILABLE" });
    }
    const mirrorPrefix = getEffectiveMirrorPrefix(opts.mirrorPrefix);
    await webHotUpdater.downloadAndApply(state.webBundleManifest || null, {
      mirrorPrefix,
      deferReload: opts?.deferReload === true,
      background: opts?.background === true,
    });
    return getPublicState();
  }

  function reloadWebBundle() {
    webHotUpdater?.reloadWindow?.();
    return getPublicState();
  }

  function cancelWebHotUpdate() {
    webHotUpdater?.cancelDownload?.();
    return getPublicState();
  }

  function confirmWebBundle() {
    webHotUpdater?.confirmBoot?.();
    return getPublicState();
  }

  function rollbackWebHotUpdate() {
    webHotUpdater?.rollback?.("User requested rollback to built-in UI", { toBuiltin: true });
    return getPublicState();
  }

  function dismissReminder(opts = {}) {
    const action = opts?.action === "skip" ? "skip" : "later";
    prefs = nextSnoozeState(prefs, action, state.latestVersion, nowFn());
    try {
      writeJsonAtomic(prefsFile(), prefs);
    } catch {
      /* non-fatal */
    }
    emit();
    return getPublicState();
  }

  function clearJustUpdated() {
    state.justUpdated = null;
    emit();
    return getPublicState();
  }

  function openDownload(opts = {}) {
    const rawTarget =
      (opts?.preferReleasePage ? state.releaseUrl : state.downloadUrl) ||
      state.releaseUrl ||
      DEFAULT_RELEASES_PAGE_URL;
    const mirrorPrefix = getEffectiveMirrorPrefix(opts?.mirrorPrefix);
    const targetUrl =
      !opts?.preferReleasePage && mirrorPrefix
        ? buildMirrorCandidateUrls(rawTarget, { mirrorPrefix })[0] || rawTarget
        : rawTarget;
    if (isSafeDownloadUrl(targetUrl, { allowLoopbackHttp })) {
      openExternal?.(targetUrl);
      return { opened: true, url: targetUrl };
    }
    return { opened: false, url: null };
  }

  function setAutoDownload(enabled) {
    prefs = { ...prefs, autoDownload: Boolean(enabled) };
    try {
      writeJsonAtomic(prefsFile(), prefs);
    } catch {
      /* non-fatal */
    }
    if (prefs.autoDownload) {
      canceledAutoDownloadVersion = null;
      maybeTriggerBackgroundStage({});
    } else {
      if (state.backgroundDownloading) {
        cancelDownload();
      }
      if (webHotUpdater?.getState?.().backgroundDownloading) {
        webHotUpdater.cancelDownload?.();
      }
    }
    emit();
    return getPublicState();
  }

  function maybeCheckOnActivity(opts = {}) {
    if (env.AA_DISABLE_AUTO_UPDATE_CHECK === "1") {
      return { scheduled: false, reason: "disabled" };
    }
    if (state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") {
      return { scheduled: false, reason: "busy" };
    }
    if (activeCheckPromise) {
      return { scheduled: false, reason: "in_flight" };
    }
    if (initialTimer) {
      return { scheduled: false, reason: "initial_pending" };
    }
    const cooldownMs =
      typeof opts.minGapMs === "number" && Number.isFinite(opts.minGapMs) && opts.minGapMs >= 0
        ? opts.minGapMs
        : effectiveActivityCooldownMs;
    const lastAt = Math.max(lastCheckAttemptAt, state.checkedAt || 0);
    if (lastAt > 0 && nowFn() - lastAt < cooldownMs) {
      return { scheduled: false, reason: "cooldown" };
    }
    const reason = typeof opts.reason === "string" && opts.reason ? opts.reason : "focus";
    const delayMs =
      typeof opts.delayMs === "number" && Number.isFinite(opts.delayMs) && opts.delayMs >= 0
        ? opts.delayMs
        : reason === "wake"
          ? effectiveWakeDelayMs
          : 0;
    if (delayMs > 0) {
      if (activityCheckTimer) {
        return { scheduled: true, delayed: true, reason };
      }
      activityCheckTimer = setTimeout(() => {
        activityCheckTimer = null;
        if (env.AA_DISABLE_AUTO_UPDATE_CHECK === "1") return;
        if (activeCheckPromise || state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing") return;
        const curLast = Math.max(lastCheckAttemptAt, state.checkedAt || 0);
        if (curLast > 0 && nowFn() - curLast < cooldownMs) return;
        void check({ silent: true, autoStage: true }).catch(() => undefined);
      }, delayMs);
      activityCheckTimer.unref?.();
      return { scheduled: true, delayed: true, reason };
    }
    void check({ silent: true, autoStage: true }).catch(() => undefined);
    return { scheduled: true, delayed: false, reason };
  }

  function startAutoCheck() {
    if (env.AA_DISABLE_AUTO_UPDATE_CHECK === "1") return;
    stopAutoCheck();
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void check({ silent: true, autoStage: true }).catch(() => undefined);
    }, effectiveInitialDelayMs);
    initialTimer.unref?.();
    const minPeriodicGap = Math.min(effectiveActivityCooldownMs, Math.floor(effectiveCheckIntervalMs * 0.5));
    checkTimer = setInterval(() => {
      const lastAt = Math.max(lastCheckAttemptAt, state.checkedAt || 0);
      if (minPeriodicGap > 0 && lastAt > 0 && nowFn() - lastAt < minPeriodicGap) return;
      void check({ silent: true, autoStage: true }).catch(() => undefined);
    }, effectiveCheckIntervalMs);
    checkTimer.unref?.();
  }

  function stopAutoCheck() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
    if (activityCheckTimer) {
      clearTimeout(activityCheckTimer);
      activityCheckTimer = null;
    }
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
  }

  function shutdown() {
    stopAutoCheck();
    webHotUpdater?.dispose?.();
  }

  return {
    getState: getPublicState,
    getLatestManifest: () => latestManifest,
    check,
    maybeCheckOnActivity,
    download,
    cancelDownload,
    installAndRestart,
    setMirrorPrefix,
    setAutoDownload,
    applyWebHotUpdate,
    reloadWebBundle,
    cancelWebHotUpdate,
    confirmWebBundle,
    rollbackWebHotUpdate,
    dismissReminder,
    clearJustUpdated,
    openDownload,
    startAutoCheck,
    stopAutoCheck,
    shutdown,
  };
}

module.exports = {
  EXPECTED_MAC_BUNDLE_ID,
  CHECK_INTERVAL_MS,
  INITIAL_CHECK_DELAY_MS,
  ACTIVITY_CHECK_COOLDOWN_MS,
  WAKE_CHECK_DELAY_MS,
  REMINDER_BACKOFF_MS,
  parseSemver,
  compareSemver,
  isNewerVersion,
  isSafeDownloadUrl,
  parseSha256Sums,
  extractReleaseNotesBody,
  resolveMacAppBundlePath,
  detectInstallCapability,
  normalizeReleaseManifest,
  canonicalUpdateManifestPayload,
  verifyReleaseManifestSignature,
  fetchWithSafeRedirects,
  buildSafeHelperEnv,
  resolveWindowsPowerShellPath,
  resolveWindowsCmdPath,
  parseCodesignInfo,
  verifyStagedMacApp,
  verifyStagedMacAppAsync,
  verifyWindowsPeHeader,
  evaluateReminderCadence,
  nextSnoozeState,
  buildMacSwapScript,
  buildLinuxAppImageSwapScript,
  buildWindowsInstallerHelperScript,
  buildWindowsCmdInstallerHelperScript,
  createAppUpdater,
};
