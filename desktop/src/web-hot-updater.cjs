"use strict";

/**
 * AnywhereAI Desktop Lightweight Web UI Hot-Update Engine.
 *
 * Enables zero-restart, ~6 MB frontend updates (`anywhereai-web-bundle.tar.gz`) served directly
 * by `setup.cjs`'s local loopback static server without re-downloading a 200+ MB native installer.
 *
 * Security & reliability invariants:
 * - Never activates a bundle without exact archive SHA-256 verification AND per-file manifest SHA-256
 *   verification (plus Ed25519 signature check when a public key is configured).
 * - Rejects tar path traversal (`..`), absolute paths, symlinks, hardlinks, unexpected extra files,
 *   and oversized archives (> 100 MB).
 * - Strict native compatibility gate: `compareSemver(nativeVersion, bundle.minNativeVersion) >= 0`.
 * - Strict anti-downgrade: `isNewerVersion(bundle.webVersion, activeWebVersion)`.
 * - Automatic crash rollback: if the reloaded renderer fails to call `confirmBoot()` within
 *   `confirmTimeoutMs` (default 15s), or fails 2 consecutive cold boots, immediately reverts to the
 *   previous good bundle / built-in `resources/web` and reloads!
 * - Native upgrade auto-pruning: when the native Electron app itself is upgraded to a version >=
 *   the active hot bundle version, automatically switches back to built-in `resources/web`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { pipeline } = require("node:stream/promises");
const { Readable } = require("node:stream");

const { GITHUB_REPO, PINNED_RELEASE_PUBLIC_KEY_PEM, buildMirrorCandidateUrls } = require("./release-config.cjs");

const execFileAsync = promisify(execFile);

const MAX_WEB_BUNDLE_BYTES = 100 * 1024 * 1024; // 100 MB compressed ceiling
const MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES = 150 * 1024 * 1024; // 150 MB uncompressed ceiling (gzip-bomb guard)
const MAX_WEB_BUNDLE_ENTRIES = 5_000;
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 15_000;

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
  if (a.prerelease.length === 0) return 1;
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
    if (aNum !== bNum) return aNum ? -1 : 1;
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

function canonicalManifestPayload(manifest) {
  const sortedFiles = Object.keys(manifest.files || {})
    .sort()
    .map((k) => [k, manifest.files[k]]);
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    webVersion: manifest.webVersion,
    minNativeVersion: manifest.minNativeVersion,
    entry: manifest.entry,
    files: sortedFiles,
  });
}

function isSafeTarEntryPath(entry) {
  const raw = String(entry ?? "").trim();
  if (!raw || raw.includes("\0") || raw.includes("\\")) return false;
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return false;
  const normalized = raw.replace(/^\.\//, "");
  if (!normalized || normalized === ".") return true;
  const parts = normalized.split("/");
  for (const seg of parts) {
    if (seg === "..") return false;
  }
  return true;
}

function readTarString(buf, start, len) {
  let end = start;
  const max = start + len;
  while (end < max && buf[end] !== 0) end++;
  return buf.subarray(start, end).toString("utf8");
}

function parseTarOctal(buf, start, len) {
  const s = readTarString(buf, start, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) return NaN;
  return parseInt(s, 8);
}

function parsePaxPath(dataBuf) {
  let idx = 0;
  let paxPath = null;
  let paxSize = null;
  while (idx < dataBuf.length) {
    const sp = dataBuf.indexOf(0x20, idx);
    if (sp <= idx) break;
    const recLen = Number(dataBuf.subarray(idx, sp).toString("ascii"));
    if (!Number.isFinite(recLen) || recLen <= 0 || idx + recLen > dataBuf.length) break;
    let end = idx + recLen;
    if (end > sp + 1 && dataBuf[end - 1] === 0x0a) end -= 1;
    const eq = dataBuf.indexOf(0x3d, sp + 1);
    if (eq > sp + 1 && eq < end) {
      const key = dataBuf.subarray(sp + 1, eq).toString("utf8");
      const val = dataBuf.subarray(eq + 1, end).toString("utf8");
      if (key === "path") paxPath = val;
      else if (key === "size" && /^\d+$/.test(val)) paxSize = Number(val);
    }
    idx += recLen;
  }
  return { paxPath, paxSize };
}

/**
 * Inspect tar.gz stream BEFORE extraction (no external binary, zero disk writes):
 * - Rejects symlinks ('2'), hardlinks ('1'), char/block devices ('3'/'4'), FIFOs ('6'), etc.
 * - Rejects path traversal (`..`), absolute paths, Windows paths, and null bytes.
 * - Rejects gzip decompression bombs (> 150 MB uncompressed or > 5,000 entries).
 */
async function validateTarEntries(tarballPath, opts = {}) {
  const maxUncompressed = opts.maxUncompressedBytes ?? MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES;
  const maxEntries = opts.maxEntries ?? MAX_WEB_BUNDLE_ENTRIES;
  const maxDecompressed = maxUncompressed + Math.min(maxUncompressed, maxEntries * 1024) + 64 * 1024;

  return await new Promise((resolve, reject) => {
    const entries = [];
    let totalUncompressed = 0;
    let totalDecompressedBytes = 0;
    let settled = false;
    const fail = (code, message) => {
      if (settled) return;
      settled = true;
      try { gunzip.destroy(); } catch { /* ignore */ }
      try { fileStream.destroy(); } catch { /* ignore */ }
      reject(Object.assign(new Error(message), { code }));
    };

    const fileStream = fs.createReadStream(tarballPath);
    const gunzip = zlib.createGunzip();

    let buf = Buffer.alloc(0);
    let skipBytes = 0;
    let captureKind = null; // 'pax' | 'gnu-longname' | null
    let captureNeed = 0;
    let capturePad = 0;
    let captureChunks = [];
    let pendingPaxPath = null;
    let pendingPaxSize = null;
    let pendingGnuName = null;
    let zeroBlocks = 0;

    const processBuffer = () => {
      while (!settled) {
        if (captureKind) {
          if (buf.length < captureNeed + capturePad) return;
          const payload = buf.subarray(0, captureNeed);
          buf = buf.subarray(captureNeed + capturePad);
          if (captureKind === "pax") {
            const parsed = parsePaxPath(payload);
            if (parsed.paxPath !== null) pendingPaxPath = parsed.paxPath;
            if (parsed.paxSize !== null) pendingPaxSize = parsed.paxSize;
          } else if (captureKind === "gnu-longname") {
            pendingGnuName = payload.toString("utf8").replace(/\0+$/, "");
          }
          captureKind = null;
          captureNeed = 0;
          capturePad = 0;
          captureChunks = [];
          continue;
        }
        if (skipBytes > 0) {
          if (buf.length < skipBytes) {
            skipBytes -= buf.length;
            buf = Buffer.alloc(0);
            return;
          }
          buf = buf.subarray(skipBytes);
          skipBytes = 0;
          continue;
        }
        if (buf.length < 512) return;
        const header = buf.subarray(0, 512);
        buf = buf.subarray(512);

        // Two consecutive 512-byte zero blocks mark end-of-archive
        let allZero = true;
        for (let i = 0; i < 512; i++) {
          if (header[i] !== 0) { allZero = false; break; }
        }
        if (allZero) {
          zeroBlocks += 1;
          continue;
        }
        zeroBlocks = 0;

        const typeByte = header[156];
        const typeChar = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
        let size = parseTarOctal(header, 124, 12);
        if (pendingPaxSize !== null && typeChar !== "x" && typeChar !== "g") {
          size = pendingPaxSize;
        }
        if (!Number.isFinite(size) || size < 0) {
          fail("E_WEB_BUNDLE_INVALID", "Malformed tar header size");
          return;
        }
        const padded = Math.ceil(size / 512) * 512;

        if (typeChar === "x" || typeChar === "g") {
          if (size > 1024 * 1024) {
            fail("E_WEB_BUNDLE_INVALID", "Oversized PAX extended header");
            return;
          }
          captureKind = "pax";
          captureNeed = size;
          capturePad = padded - size;
          continue;
        }
        if (typeChar === "L") {
          if (size > 65536) {
            fail("E_WEB_BUNDLE_INVALID", "Oversized GNU longname header");
            return;
          }
          captureKind = "gnu-longname";
          captureNeed = size;
          capturePad = padded - size;
          continue;
        }
        // Only regular files ('0') and directories ('5') are permitted — reject symlinks ('2'), hardlinks ('1'), devices, FIFOs!
        if (typeChar !== "0" && typeChar !== "5") {
          fail("E_WEB_BUNDLE_UNSAFE_PATH", `Disallowed tar entry type '${typeChar}' in web bundle`);
          return;
        }

        const rawName = readTarString(header, 0, 100);
        const prefix = readTarString(header, 345, 155);
        const entryPath = pendingPaxPath || pendingGnuName || (prefix ? `${prefix}/${rawName}` : rawName);
        pendingPaxPath = null;
        pendingPaxSize = null;
        pendingGnuName = null;

        if (!isSafeTarEntryPath(entryPath)) {
          fail("E_WEB_BUNDLE_UNSAFE_PATH", `Unsafe path in web bundle archive: ${String(entryPath).slice(0, 120)}`);
          return;
        }

        entries.push(entryPath);
        if (entries.length > maxEntries) {
          fail("E_WEB_BUNDLE_TOO_LARGE", `Web bundle exceeds maximum entry count (${maxEntries})`);
          return;
        }
        totalUncompressed += size;
        if (totalUncompressed > maxUncompressed) {
          fail("E_WEB_BUNDLE_TOO_LARGE", "Web bundle exceeds maximum uncompressed size");
          return;
        }

        skipBytes = padded;
      }
    };

    gunzip.on("data", (chunk) => {
      if (settled) return;
      totalDecompressedBytes += chunk.length;
      if (totalDecompressedBytes > maxDecompressed) {
        fail("E_WEB_BUNDLE_TOO_LARGE", "Web bundle exceeds maximum uncompressed size");
        return;
      }
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      processBuffer();
    });
    gunzip.on("end", () => {
      if (settled) return;
      processBuffer();
      if (settled) return;
      if (entries.length === 0) {
        fail("E_WEB_BUNDLE_INVALID", "Web bundle archive is empty");
        return;
      }
      settled = true;
      resolve(entries);
    });
    gunzip.on("error", (err) => fail("E_WEB_BUNDLE_INVALID", `Corrupt web bundle gzip stream: ${err.message}`));
    fileStream.on("error", (err) => fail("E_WEB_BUNDLE_INVALID", `Failed to read web bundle: ${err.message}`));
    fileStream.pipe(gunzip);
  });
}

async function fetchWithSafeRedirects(fetchImpl, startUrl, opts = {}) {
  const { headers = {}, signal, allowLoopbackHttp = false, maxRedirects = MAX_REDIRECT_HOPS } = opts;
  let currentUrl = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafeDownloadUrl(currentUrl, { allowLoopbackHttp })) {
      throw Object.assign(new Error(`Unsafe URL or redirect blocked: ${currentUrl.slice(0, 120)}`), {
        code: "E_WEB_BUNDLE_URL_INVALID",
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
        throw Object.assign(new Error("Redirect missing Location header"), { code: "E_WEB_BUNDLE_DOWNLOAD_FAILED" });
      }
      currentUrl = new URL(loc.trim(), currentUrl).toString();
      continue;
    }
    return res;
  }
  throw Object.assign(new Error("Too many HTTP redirects"), { code: "E_WEB_BUNDLE_DOWNLOAD_FAILED" });
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * Post-extraction strict verification:
 * - Rejects symlinks, hardlinks (nlink > 1), non-regular files, and files outside rootDir
 * - Validates `web-bundle-manifest.json` schema, native compatibility, optional Ed25519 signature,
 *   and exact SHA-256 of EVERY file in the bundle (no missing files, no unverified extra files).
 */
function verifyExtractedWebBundle({
  bundleDir,
  expectedVersion,
  nativeVersion,
  publicKeyPem = "",
}) {
  const resolvedRoot = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedRoot, "web-bundle-manifest.json");
  let manifestStat;
  try {
    manifestStat = fs.lstatSync(manifestPath);
  } catch {
    return { ok: false, code: "E_WEB_BUNDLE_MANIFEST_MISSING", message: "Missing web-bundle-manifest.json" };
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.nlink > 1) {
    return { ok: false, code: "E_WEB_BUNDLE_UNSAFE_PATH", message: "web-bundle-manifest.json must be a regular non-linked file" };
  }
  if (manifestStat.size > 4 * 1024 * 1024) {
    return { ok: false, code: "E_WEB_BUNDLE_INVALID", message: "web-bundle-manifest.json exceeds size limit" };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, code: "E_WEB_BUNDLE_INVALID", message: "Invalid web-bundle-manifest.json JSON syntax" };
  }

  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    typeof manifest.webVersion !== "string" ||
    typeof manifest.minNativeVersion !== "string" ||
    !parseSemver(manifest.webVersion) ||
    !parseSemver(manifest.minNativeVersion) ||
    manifest.entry !== "index.html" ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    return { ok: false, code: "E_WEB_BUNDLE_INVALID", message: "Malformed web-bundle-manifest.json schema" };
  }

  if (expectedVersion && (!parseSemver(expectedVersion) || compareSemver(manifest.webVersion, expectedVersion) !== 0)) {
    return {
      ok: false,
      code: "E_WEB_BUNDLE_VERSION_MISMATCH",
      message: `Web bundle version mismatch: got ${manifest.webVersion}, expected ${expectedVersion}`,
    };
  }

  if (nativeVersion && (!parseSemver(nativeVersion) || compareSemver(nativeVersion, manifest.minNativeVersion) < 0)) {
    return {
      ok: false,
      code: "E_WEB_BUNDLE_INCOMPATIBLE",
      message: `Web bundle v${manifest.webVersion} requires native app >= v${manifest.minNativeVersion} (current v${nativeVersion})`,
    };
  }

  if (publicKeyPem) {
    if (manifest.signatureAlg !== "ed25519" || typeof manifest.signature !== "string" || !manifest.signature) {
      return { ok: false, code: "E_WEB_BUNDLE_SIGNATURE_INVALID", message: "Missing required Ed25519 signature" };
    }
    try {
      const payload = Buffer.from(canonicalManifestPayload(manifest), "utf8");
      const okSig = crypto.verify(null, payload, publicKeyPem, Buffer.from(manifest.signature, "base64"));
      if (!okSig) {
        return { ok: false, code: "E_WEB_BUNDLE_SIGNATURE_INVALID", message: "Ed25519 signature verification failed" };
      }
    } catch (err) {
      return { ok: false, code: "E_WEB_BUNDLE_SIGNATURE_INVALID", message: `Signature error: ${err.message}` };
    }
  }

  // Walk extracted files strictly
  const actualFiles = new Map();
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw Object.assign(new Error(`Symlink not permitted in web bundle: ${name}`), { code: "E_WEB_BUNDLE_UNSAFE_PATH" });
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          throw Object.assign(new Error(`Hardlink not permitted in web bundle: ${name}`), { code: "E_WEB_BUNDLE_UNSAFE_PATH" });
        }
        const rel = path.relative(resolvedRoot, full).split(path.sep).join("/");
        if (rel === "web-bundle-manifest.json") continue;
        actualFiles.set(rel, full);
      } else {
        throw Object.assign(new Error(`Special file type not permitted in web bundle: ${name}`), { code: "E_WEB_BUNDLE_UNSAFE_PATH" });
      }
    }
  };

  try {
    walk(resolvedRoot);
  } catch (err) {
    return {
      ok: false,
      code: err?.code || "E_WEB_BUNDLE_UNSAFE_PATH",
      message: err?.message || "Unsafe web bundle contents",
    };
  }

  const expectedEntries = Object.entries(manifest.files);
  if (!manifest.files["index.html"] || !actualFiles.has("index.html")) {
    return { ok: false, code: "E_WEB_BUNDLE_INVALID", message: "Web bundle missing index.html" };
  }
  if (actualFiles.size !== expectedEntries.length) {
    return {
      ok: false,
      code: "E_WEB_BUNDLE_CHECKSUM_MISMATCH",
      message: `Web bundle file count mismatch (expected ${expectedEntries.length}, found ${actualFiles.size})`,
    };
  }

  for (const [rel, expectedHash] of expectedEntries) {
    if (!isSafeTarEntryPath(rel) || typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
      return { ok: false, code: "E_WEB_BUNDLE_INVALID", message: `Invalid manifest entry: ${rel}` };
    }
    const full = actualFiles.get(rel);
    if (!full) {
      return { ok: false, code: "E_WEB_BUNDLE_CHECKSUM_MISMATCH", message: `Missing file in web bundle: ${rel}` };
    }
    const actualHash = sha256FileSync(full).toLowerCase();
    if (actualHash !== expectedHash.toLowerCase()) {
      return {
        ok: false,
        code: "E_WEB_BUNDLE_CHECKSUM_MISMATCH",
        message: `Checksum mismatch for ${rel}`,
      };
    }
  }

  return {
    ok: true,
    webVersion: manifest.webVersion,
    minNativeVersion: manifest.minNativeVersion,
    fileCount: expectedEntries.length,
  };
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

function isAllowedWebBundleUrl(rawUrl, { repo = GITHUB_REPO, allowLoopbackHttp = false, allowCustomFeedHost = false } = {}) {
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

function evaluateWebBundleCandidate(
  webBundle,
  { nativeVersion, activeWebVersion, allowLoopbackHttp = false, allowCustomFeedHost = false, repo = GITHUB_REPO } = {},
) {
  if (!webBundle || typeof webBundle !== "object") {
    return { available: false, reason: "missing" };
  }
  const webVersion = typeof webBundle.webVersion === "string" ? webBundle.webVersion.trim() : "";
  const minNativeVersion = typeof webBundle.minNativeVersion === "string" ? webBundle.minNativeVersion.trim() : "";
  const url = typeof webBundle.url === "string" ? webBundle.url.trim() : "";
  const sha256 = typeof webBundle.sha256 === "string" ? webBundle.sha256.trim().toLowerCase() : "";
  const size = Number(webBundle.size) || 0;

  if (!parseSemver(webVersion) || !parseSemver(minNativeVersion)) {
    return { available: false, reason: "invalid_version" };
  }
  if (!isAllowedWebBundleUrl(url, { repo, allowLoopbackHttp, allowCustomFeedHost }) || !/^[0-9a-f]{64}$/.test(sha256)) {
    return { available: false, reason: "invalid_asset" };
  }
  if (size > MAX_WEB_BUNDLE_BYTES) {
    return { available: false, reason: "too_large" };
  }
  if (compareSemver(nativeVersion, minNativeVersion) < 0) {
    return {
      available: false,
      reason: "native_too_old",
      webVersion,
      minNativeVersion,
    };
  }
  const effectiveCurrent = activeWebVersion && compareSemver(activeWebVersion, nativeVersion) > 0
    ? activeWebVersion
    : nativeVersion;
  if (!isNewerVersion(webVersion, effectiveCurrent)) {
    return {
      available: false,
      reason: "up_to_date",
      webVersion,
      minNativeVersion,
    };
  }

  return {
    available: true,
    reason: null,
    webVersion,
    minNativeVersion,
    url,
    sha256,
    size,
    filename: typeof webBundle.filename === "string" && webBundle.filename ? webBundle.filename : "anywhereai-web-bundle.tar.gz",
  };
}

function createWebHotUpdater(deps = {}) {
  const {
    userDataDir: explicitUserDataDir,
    app,
    builtinWebDir,
    nativeVersion: explicitNativeVersion,
    env = process.env,
    fetchImpl = globalThis.fetch,
    execFileAsyncImpl = execFileAsync,
    onReloadWindow,
    onStateChange,
    publicKeyPem = env.AA_WEB_BUNDLE_PUBLIC_KEY || env.AA_RELEASE_PUBLIC_KEY || PINNED_RELEASE_PUBLIC_KEY_PEM || "",
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
    confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    nowFn = () => Date.now(),
  } = deps;

  const nativeVersion = String(explicitNativeVersion || app?.getVersion?.() || "0.1.2").trim();
  const resolvedBuiltinDir = path.resolve(builtinWebDir || path.join(__dirname, "..", "..", "web", "dist"));
  const getUserDataDir = () => explicitUserDataDir || app?.getPath?.("userData") || os.tmpdir();
  const rootDir = () => path.join(getUserDataDir(), "web-bundles");
  const stateFile = () => path.join(rootDir(), "state.json");
  const customFeedUrl = typeof env.AA_UPDATE_FEED_URL === "string" ? env.AA_UPDATE_FEED_URL.trim() : "";
  const allowLoopbackHttp = isLoopbackFeedUrl(customFeedUrl);
  const allowCustomFeedHost = Boolean(customFeedUrl);
  const githubRepo = String(env.AA_GITHUB_REPO || GITHUB_REPO).trim();

  const readJsonSafe = (file, fallback) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch {
      return fallback;
    }
  };
  const writeJsonAtomic = (file, obj) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  let persisted = readJsonSafe(stateFile(), null);
  let activeDownloadAbort = null;
  let activeDownloadPromise = null;
  let confirmTimer = null;

  const runtime = {
    phase: "idle", // idle | available | downloading | verifying | staged | applying | applied | rolled-back | error
    nativeVersion,
    activeWebVersion: nativeVersion,
    activeWebDir: resolvedBuiltinDir,
    stagedWebVersion: null,
    stagedWebDir: null,
    usingHotBundle: false,
    pendingConfirm: false,
    pendingReload: false,
    backgroundDownloading: false,
    availableBundle: null,
    progress: null,
    error: null,
    lastAppliedAt: null,
    lastRollbackReason: null,
  };

  function pruneOldBundles(keepDirs = []) {
    try {
      const base = rootDir();
      if (!fs.existsSync(base)) return;
      const keepSet = new Set(keepDirs.filter(Boolean).map((d) => path.resolve(d)));
      for (const ent of fs.readdirSync(base)) {
        if (!ent.startsWith("bundle-")) continue;
        const full = path.resolve(path.join(base, ent));
        if (!keepSet.has(full)) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  // Reconcile persisted hot-bundle state on cold boot
  function reconcileStartupState() {
    if (!persisted || typeof persisted.activeVersion !== "string" || typeof persisted.activeDir !== "string") {
      return;
    }
    const candidateDir = path.resolve(persisted.activeDir);
    const insideRoot = candidateDir.startsWith(path.resolve(rootDir()) + path.sep);

    // Invalid persisted version or native app upgraded to >= hot bundle version -> deactivate!
    if (!parseSemver(persisted.activeVersion) || !parseSemver(nativeVersion) || compareSemver(nativeVersion, persisted.activeVersion) >= 0) {
      persisted = null;
      try { fs.unlinkSync(stateFile()); } catch { /* ignore */ }
      pruneOldBundles([]);
      return;
    }

    // Missing or tampered directory -> fall back to built-in
    if (!insideRoot || !fs.existsSync(path.join(candidateDir, "index.html"))) {
      persisted = null;
      try { fs.unlinkSync(stateFile()); } catch { /* ignore */ }
      return;
    }

    // Repeated unconfirmed crash on cold boot -> automatic rollback!
    if (persisted.pendingConfirm) {
      const failures = (Number(persisted.bootFailures) || 0) + 1;
      if (failures >= 2) {
        runtime.phase = "rolled-back";
        runtime.lastRollbackReason = `Hot bundle v${persisted.activeVersion} failed to confirm boot; reverted to built-in v${nativeVersion}.`;
        persisted = null;
        try { fs.unlinkSync(stateFile()); } catch { /* ignore */ }
        pruneOldBundles([]);
        return;
      }
      persisted = { ...persisted, bootFailures: failures };
      try { writeJsonAtomic(stateFile(), persisted); } catch { /* ignore */ }
    }

    runtime.activeWebVersion = persisted.activeVersion;
    runtime.activeWebDir = candidateDir;
    runtime.usingHotBundle = true;
    runtime.pendingConfirm = Boolean(persisted.pendingConfirm);
    runtime.lastAppliedAt = persisted.appliedAt || null;
  }

  reconcileStartupState();

  const getPublicState = () => ({
    phase: runtime.phase,
    nativeVersion: runtime.nativeVersion,
    activeWebVersion: runtime.activeWebVersion,
    stagedVersion: runtime.stagedWebVersion,
    usingHotBundle: runtime.usingHotBundle,
    pendingConfirm: runtime.pendingConfirm,
    pendingReload: runtime.pendingReload,
    backgroundDownloading: Boolean(runtime.backgroundDownloading),
    available: Boolean(runtime.availableBundle?.available),
    availableVersion: runtime.availableBundle?.webVersion || null,
    minNativeVersion: runtime.availableBundle?.minNativeVersion || null,
    downloadSize: runtime.availableBundle?.size || 0,
    unavailableReason: runtime.availableBundle && !runtime.availableBundle.available ? runtime.availableBundle.reason : null,
    progress: runtime.progress ? { ...runtime.progress } : null,
    error: runtime.error ? { ...runtime.error } : null,
    lastAppliedAt: runtime.lastAppliedAt,
    lastRollbackReason: runtime.lastRollbackReason,
  });

  const emit = () => {
    try {
      onStateChange?.(getPublicState());
    } catch {
      /* ignore listener errors */
    }
  };

  function getActiveWebDir() {
    if (runtime.usingHotBundle && fs.existsSync(path.join(runtime.activeWebDir, "index.html"))) {
      return runtime.activeWebDir;
    }
    return resolvedBuiltinDir;
  }

  function evaluateManifest(webBundle) {
    const effectiveActive =
      runtime.stagedWebVersion && compareSemver(runtime.stagedWebVersion, runtime.activeWebVersion) > 0
        ? runtime.stagedWebVersion
        : runtime.activeWebVersion;
    const evalRes = evaluateWebBundleCandidate(webBundle, {
      nativeVersion,
      activeWebVersion: effectiveActive,
      allowLoopbackHttp,
      allowCustomFeedHost,
      repo: githubRepo,
    });
    runtime.availableBundle = evalRes;
    if (
      runtime.phase !== "downloading" &&
      runtime.phase !== "verifying" &&
      runtime.phase !== "staged" &&
      runtime.phase !== "applying"
    ) {
      if (evalRes.available) {
        runtime.phase = "available";
        runtime.error = null;
      } else if (runtime.phase === "available") {
        runtime.phase = "idle";
      }
    }
    emit();
    return getPublicState();
  }

  function clearConfirmWatchdog() {
    if (confirmTimer) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  }

  function armBootWatchdog(versionLabel) {
    clearConfirmWatchdog();
    if (confirmTimeoutMs > 0 && runtime.pendingConfirm) {
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        if (runtime.pendingConfirm) {
          rollback(`Hot bundle v${versionLabel || runtime.activeWebVersion} did not confirm boot within ${Math.round(confirmTimeoutMs / 1000)}s`);
        }
      }, confirmTimeoutMs);
      confirmTimer.unref?.();
    }
  }

  function rollback(reason = "Manual rollback to built-in UI", opts = {}) {
    clearConfirmWatchdog();
    cancelDownload();
    const forceBuiltin = opts?.toBuiltin === true;
    const baseRoot = path.resolve(rootDir()) + path.sep;
    const rawPrevDir = !forceBuiltin && typeof persisted?.previousDir === "string" ? path.resolve(persisted.previousDir) : null;
    const prevDir =
      rawPrevDir && rawPrevDir.startsWith(baseRoot) && fs.existsSync(path.join(rawPrevDir, "index.html"))
        ? rawPrevDir
        : null;
    const prevVer =
      prevDir &&
      typeof persisted?.previousVersion === "string" &&
      parseSemver(persisted.previousVersion) &&
      isNewerVersion(persisted.previousVersion, nativeVersion)
        ? persisted.previousVersion
        : null;

    if (prevDir && prevVer) {
      runtime.activeWebDir = prevDir;
      runtime.activeWebVersion = prevVer;
      runtime.usingHotBundle = true;
      runtime.pendingConfirm = false;
      persisted = {
        activeVersion: prevVer,
        activeDir: prevDir,
        pendingConfirm: false,
        bootFailures: 0,
        appliedAt: nowFn(),
      };
      try { writeJsonAtomic(stateFile(), persisted); } catch { /* ignore */ }
      pruneOldBundles([prevDir]);
    } else {
      runtime.activeWebDir = resolvedBuiltinDir;
      runtime.activeWebVersion = nativeVersion;
      runtime.usingHotBundle = false;
      runtime.pendingConfirm = false;
      persisted = null;
      try { fs.unlinkSync(stateFile()); } catch { /* ignore */ }
      pruneOldBundles([]);
    }

    runtime.phase = "rolled-back";
    runtime.pendingReload = false;
    runtime.stagedWebDir = null;
    runtime.stagedWebVersion = null;
    runtime.lastRollbackReason = reason;
    runtime.progress = null;
    emit();
    try { onReloadWindow?.(); } catch { /* ignore */ }
    return getPublicState();
  }

  function confirmBoot() {
    // Never prematurely confirm a bundle that has only been staged and has not reloaded yet!
    if (runtime.pendingReload || runtime.phase === "staged") {
      return getPublicState();
    }
    clearConfirmWatchdog();
    if (!runtime.usingHotBundle && !runtime.pendingConfirm) {
      return getPublicState();
    }
    runtime.pendingConfirm = false;
    if (persisted) {
      persisted = { ...persisted, pendingConfirm: false, bootFailures: 0 };
      try { writeJsonAtomic(stateFile(), persisted); } catch { /* ignore */ }
      pruneOldBundles([persisted.activeDir, persisted.previousDir]);
    }
    if (runtime.phase === "applying") {
      runtime.phase = "applied";
    }
    emit();
    return getPublicState();
  }

  function reloadWindow() {
    if (!runtime.pendingReload && runtime.phase !== "staged") {
      return getPublicState();
    }
    const targetDir = runtime.stagedWebDir || (runtime.usingHotBundle ? runtime.activeWebDir : null);
    const targetVer = runtime.stagedWebVersion || runtime.activeWebVersion;
    if (!targetDir || !fs.existsSync(path.join(targetDir, "index.html"))) {
      runtime.pendingReload = false;
      runtime.stagedWebDir = null;
      runtime.stagedWebVersion = null;
      runtime.phase = "idle";
      emit();
      return getPublicState();
    }
    runtime.activeWebDir = targetDir;
    runtime.activeWebVersion = targetVer;
    runtime.usingHotBundle = true;
    runtime.stagedWebDir = null;
    runtime.stagedWebVersion = null;
    runtime.pendingReload = false;
    runtime.pendingConfirm = true;
    runtime.phase = "applying";
    emit();
    armBootWatchdog(runtime.activeWebVersion);
    try {
      onReloadWindow?.();
    } catch {
      /* ignore reload errors; watchdog will roll back if renderer doesn't confirm */
    }
    return getPublicState();
  }

  function downloadAndApply(webBundleOverride = null, opts = {}) {
    const isBackground = opts?.background === true;
    if (activeDownloadPromise) {
      if (!isBackground && runtime.backgroundDownloading) {
        runtime.backgroundDownloading = false;
        emit();
      }
      return activeDownloadPromise;
    }
    if (runtime.phase === "staged") {
      const effectiveStaged = runtime.stagedWebVersion || runtime.activeWebVersion;
      const newerCand = webBundleOverride
        ? evaluateWebBundleCandidate(webBundleOverride, {
            nativeVersion,
            activeWebVersion: effectiveStaged,
            allowLoopbackHttp,
            allowCustomFeedHost,
            repo: githubRepo,
          })
        : runtime.availableBundle;
      if (newerCand?.available && newerCand.webVersion && isNewerVersion(newerCand.webVersion, effectiveStaged)) {
        // Newer release arrived while an older bundle was staged -> proceed to download & replace it.
      } else if (opts?.deferReload !== true) {
        return Promise.resolve(reloadWindow());
      } else {
        return Promise.resolve(getPublicState());
      }
    }
    if (
      runtime.phase === "downloading" ||
      runtime.phase === "verifying" ||
      runtime.phase === "applying"
    ) {
      return Promise.resolve(getPublicState());
    }
    const p = runDownloadAndApplyInternal(webBundleOverride, opts).finally(() => {
      if (activeDownloadPromise === p) activeDownloadPromise = null;
    });
    activeDownloadPromise = p;
    return p;
  }

  async function runDownloadAndApplyInternal(webBundleOverride = null, opts = {}) {
    const effectiveActive =
      runtime.stagedWebVersion && compareSemver(runtime.stagedWebVersion, runtime.activeWebVersion) > 0
        ? runtime.stagedWebVersion
        : runtime.activeWebVersion;
    const candidate = webBundleOverride
      ? evaluateWebBundleCandidate(webBundleOverride, {
          nativeVersion,
          activeWebVersion: effectiveActive,
          allowLoopbackHttp,
          allowCustomFeedHost,
          repo: githubRepo,
        })
      : runtime.availableBundle;

    if (!candidate || !candidate.available) {
      runtime.phase = "error";
      runtime.backgroundDownloading = false;
      runtime.error = {
        code: "E_WEB_BUNDLE_UNAVAILABLE",
        message: "No compatible Web UI hot-update bundle is available.",
        detail: candidate?.reason || "unavailable",
      };
      emit();
      return getPublicState();
    }

    const userAbort = new AbortController();
    activeDownloadAbort = userAbort;
    runtime.phase = "downloading";
    runtime.backgroundDownloading = opts?.background === true;
    runtime.error = null;
    runtime.lastRollbackReason = null;
    runtime.progress = {
      percent: 0,
      receivedBytes: 0,
      totalBytes: candidate.size || 0,
      bytesPerSecond: 0,
      source: "",
    };
    emit();

    const dlDir = path.join(rootDir(), "downloads");
    fs.mkdirSync(dlDir, { recursive: true });
    const safeVer = candidate.webVersion.replace(/[^0-9A-Za-z._-]/g, "_");
    const partPath = path.join(dlDir, `web-${safeVer}.${process.pid}.part`);
    const finalTarPath = path.join(dlDir, `web-${safeVer}.tar.gz`);
    let stageDir = null;

    try {
      const urls = buildMirrorCandidateUrls(candidate.url, { mirrorPrefix: opts.mirrorPrefix })
        .filter((u) => isSafeDownloadUrl(u, { allowLoopbackHttp }));
      if (urls.length === 0) {
        throw Object.assign(new Error("No valid web bundle URL"), { code: "E_WEB_BUNDLE_URL_INVALID" });
      }

      let downloadedOk = false;
      let actualSha = "";
      let lastErr = null;

      for (const candidateUrl of urls) {
        if (userAbort.signal.aborted) break;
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
        }, totalTimeoutMs);
        totalTimer.unref?.();

        const sourceHost = (() => {
          try { return new URL(candidateUrl).host; } catch { return ""; }
        })();

        try {
          try { fs.unlinkSync(partPath); } catch { /* ignore */ }
          const res = await fetchWithSafeRedirects(fetchImpl, candidateUrl, {
            headers: { "user-agent": `AnywhereAI-Desktop/${nativeVersion}` },
            signal: attemptCtl.signal,
            allowLoopbackHttp,
          });
          clearTimeout(connectTimer);
          connectTimer = null;
          if (!res.ok || !res.body) {
            throw Object.assign(new Error(`HTTP ${res.status}`), { code: "E_WEB_BUNDLE_DOWNLOAD_FAILED" });
          }

          const contentLength = Number(res.headers?.get?.("content-length")) || candidate.size || 0;
          if (contentLength > MAX_WEB_BUNDLE_BYTES) {
            throw Object.assign(new Error("Web bundle exceeds maximum allowed size"), { code: "E_WEB_BUNDLE_TOO_LARGE" });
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
            if (receivedBytes > MAX_WEB_BUNDLE_BYTES) {
              attemptCtl.abort();
              bodyStream.destroy(Object.assign(new Error("Web bundle exceeds maximum allowed size"), { code: "E_WEB_BUNDLE_TOO_LARGE" }));
              return;
            }
            hasher.update(chunk);
            const now = nowFn();
            if (now - lastEmitAt >= 120 || (contentLength > 0 && receivedBytes >= contentLength)) {
              lastEmitAt = now;
              const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
              runtime.progress = {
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
          actualSha = hasher.digest("hex").toLowerCase();
          downloadedOk = true;
          break;
        } catch (err) {
          lastErr = attemptTimedOut
            ? Object.assign(new Error(`Download timed out from ${sourceHost || "mirror"}`), { code: "E_WEB_BUNDLE_TIMEOUT" })
            : err;
          try { fs.unlinkSync(partPath); } catch { /* ignore */ }
          if (userAbort.signal.aborted) break;
        } finally {
          if (connectTimer) clearTimeout(connectTimer);
          if (stallTimer) clearTimeout(stallTimer);
          clearTimeout(totalTimer);
          userAbort.signal.removeEventListener("abort", onUserAbort);
        }
      }

      if (userAbort.signal.aborted) {
        runtime.phase = "available";
        runtime.progress = null;
        runtime.error = null;
        emit();
        return getPublicState();
      }
      if (!downloadedOk) {
        throw lastErr || Object.assign(new Error("Web bundle download failed"), { code: "E_WEB_BUNDLE_DOWNLOAD_FAILED" });
      }

      runtime.phase = "verifying";
      runtime.progress = { ...(runtime.progress || {}), percent: 100 };
      emit();

      if (actualSha !== candidate.sha256) {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        throw Object.assign(
          new Error(`SHA-256 mismatch (expected ${candidate.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…)`),
          { code: "E_WEB_BUNDLE_CHECKSUM_MISMATCH" },
        );
      }
      fs.renameSync(partPath, finalTarPath);

      // Validate tar entry headers, types (no symlinks/hardlinks), and uncompressed size BEFORE extracting
      await validateTarEntries(finalTarPath);
      if (userAbort.signal.aborted) {
        try { fs.unlinkSync(finalTarPath); } catch { /* ignore */ }
        runtime.phase = "available";
        runtime.progress = null;
        runtime.error = null;
        emit();
        return getPublicState();
      }

      fs.mkdirSync(rootDir(), { recursive: true });
      stageDir = fs.mkdtempSync(path.join(rootDir(), `bundle-${safeVer}-`));
      await execFileAsyncImpl("tar", ["-xzf", finalTarPath, "-C", stageDir], {
        maxBuffer: 8 * 1024 * 1024,
        signal: userAbort.signal,
      });

      if (userAbort.signal.aborted) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
        try { fs.unlinkSync(finalTarPath); } catch { /* ignore */ }
        stageDir = null;
        runtime.phase = "available";
        runtime.progress = null;
        runtime.error = null;
        emit();
        return getPublicState();
      }

      const verified = verifyExtractedWebBundle({
        bundleDir: stageDir,
        expectedVersion: candidate.webVersion,
        nativeVersion,
        publicKeyPem,
      });
      if (!verified.ok) {
        throw Object.assign(new Error(verified.message), { code: verified.code });
      }

      // Clean up tarball after successful extraction & verification
      try { fs.unlinkSync(finalTarPath); } catch { /* ignore */ }

      const prevDir = runtime.usingHotBundle ? runtime.activeWebDir : null;
      const prevVer = runtime.usingHotBundle ? runtime.activeWebVersion : null;
      const appliedAt = nowFn();

      persisted = {
        activeVersion: verified.webVersion,
        activeDir: stageDir,
        previousVersion: prevVer,
        previousDir: prevDir,
        pendingConfirm: true,
        bootFailures: 0,
        nativeVersion,
        appliedAt,
      };
      writeJsonAtomic(stateFile(), persisted);

      const deferReload = opts?.deferReload === true;
      const replacedStagedDir = runtime.stagedWebDir && runtime.stagedWebDir !== stageDir ? runtime.stagedWebDir : null;
      if (deferReload) {
        // Keep `activeWebDir` / `activeWebVersion` on the currently-loaded UI until `reloadWindow()`
        // so lazy Vite chunks in the running window never hit HTTP 404 while waiting for server upgrade.
        runtime.stagedWebDir = stageDir;
        runtime.stagedWebVersion = verified.webVersion;
        runtime.pendingReload = true;
        runtime.availableBundle = null;
        runtime.lastAppliedAt = appliedAt;
        runtime.phase = "staged";
        runtime.backgroundDownloading = false;
        runtime.progress = null;
        runtime.error = null;
        stageDir = null; // ownership transferred to persisted activeDir / stagedWebDir
        if (replacedStagedDir) {
          try { fs.rmSync(replacedStagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        emit();
      } else {
        runtime.activeWebVersion = verified.webVersion;
        runtime.activeWebDir = stageDir;
        runtime.stagedWebDir = null;
        runtime.stagedWebVersion = null;
        runtime.usingHotBundle = true;
        runtime.pendingConfirm = true;
        runtime.pendingReload = false;
        runtime.backgroundDownloading = false;
        runtime.availableBundle = null;
        runtime.lastAppliedAt = appliedAt;
        runtime.phase = "applying";
        runtime.progress = null;
        runtime.error = null;
        stageDir = null; // ownership transferred to persisted activeDir
        if (replacedStagedDir) {
          try { fs.rmSync(replacedStagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        emit();

        // Start boot-confirmation watchdog: auto-rollback if reloaded UI fails to mount cleanly
        armBootWatchdog(verified.webVersion);

        try {
          onReloadWindow?.();
        } catch {
          /* ignore reload errors; watchdog will roll back if renderer doesn't confirm */
        }
      }

      return getPublicState();
    } catch (err) {
      try { fs.unlinkSync(partPath); } catch { /* ignore */ }
      try { fs.unlinkSync(finalTarPath); } catch { /* ignore */ }
      if (stageDir) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      const wasBackground = Boolean(runtime.backgroundDownloading);
      runtime.backgroundDownloading = false;
      if (userAbort.signal.aborted || wasBackground) {
        runtime.phase = "available";
        runtime.progress = null;
        runtime.error = null;
        emit();
        return getPublicState();
      }
      runtime.phase = "error";
      runtime.progress = null;
      runtime.error = {
        code: typeof err?.code === "string" && /^E_/.test(err.code) ? err.code : "E_WEB_BUNDLE_FAILED",
        message: String(err?.message || "Web UI hot-update failed").slice(0, 300),
      };
      emit();
      return getPublicState();
    } finally {
      if (activeDownloadAbort === userAbort) activeDownloadAbort = null;
    }
  }

  function cancelDownload() {
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
    }
    return getPublicState();
  }

  function dispose() {
    clearConfirmWatchdog();
    cancelDownload();
  }

  return {
    getActiveWebDir,
    getState: getPublicState,
    evaluateManifest,
    downloadAndApply,
    reloadWindow,
    cancelDownload,
    confirmBoot,
    armBootWatchdog,
    rollback,
    dispose,
  };
}

module.exports = {
  MAX_WEB_BUNDLE_BYTES,
  MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES,
  MAX_WEB_BUNDLE_ENTRIES,
  isSafeTarEntryPath,
  validateTarEntries,
  verifyExtractedWebBundle,
  evaluateWebBundleCandidate,
  createWebHotUpdater,
};
