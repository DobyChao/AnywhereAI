"use strict";

/**
 * Guided server probe & installation over SSH.
 *
 * Security invariants:
 * - Passwords, passphrases, and pasted private keys are NEVER written to logs, error messages,
 *   progress events, CLI argv, or persistent files.
 * - Password / passphrase delivery uses OpenSSH SSH_ASKPASS + SSH_ASKPASS_REQUIRE=force with an
 *   ephemeral 0700 askpass helper script that reads the secret strictly from a child-only env var.
 * - Pasted private keys live only in a 0600 temp file inside a 0700 temp directory, overwritten
 *   with zeroes and deleted in `finally`.
 * - Non-root `sudo -S` reads the password over stdin only; it never appears in remote shell argv.
 * - `provisionServer` refuses to mutate the server unless `input.confirmed === true`.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dns = require("node:dns");
const { spawn } = require("node:child_process");

const {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  DEFAULT_MIRROR_PREFIX,
  DEFAULT_MIRROR_FALLBACKS,
  normalizeMirrorPrefix,
} = require("./release-config.cjs");

const SUPPORTED_ARCHES = new Set(["x86_64", "amd64", "aarch64", "arm64"]);

function isIpv4(s) {
  const str = String(s || "").trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(str)) return false;
  return str.split(".").every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isPrivateIpv4(ip) {
  if (!isIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPublicIpv4(ip) {
  return isIpv4(ip) && !isPrivateIpv4(ip);
}

function parseLocalIps(raw) {
  const out = [];
  for (const tok of String(raw || "").split(/[\s,]+/)) {
    const t = tok.trim();
    if (!t || !isIpv4(t) || t.startsWith("127.")) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

async function resolveHostIpv4(host, hooks = {}) {
  const clean = String(host || "").trim().replace(/^\[|\]$/g, "");
  if (!clean) return "";
  if (isIpv4(clean)) return clean;
  if (typeof hooks.dnsLookup === "function") {
    try {
      const res = await hooks.dnsLookup(clean);
      return typeof res === "string" && isIpv4(res) ? res : "";
    } catch {
      return "";
    }
  }
  try {
    const lookupPromise = dns.promises.lookup(clean, { family: 4 }).then((r) => r?.address || "");
    const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(""), 2000));
    const ip = await Promise.race([lookupPromise, timeoutPromise]);
    return isIpv4(ip) ? ip : "";
  } catch {
    return "";
  }
}

async function resolveSshTargetHost(cfg, hooks = {}) {
  const sshBin = hooks.sshBin || "ssh";
  let targetHost = cfg.host;
  let targetPort = cfg.port || 22;
  let viaProxy = false;

  if (cfg.authMode === "alias") {
    try {
      const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
      const gArgs = [
        ...(fs.existsSync(sshConfigPath) ? ["-F", sshConfigPath] : []),
        "-G",
        cfg.sshAlias,
      ];
      const resolved = await runCommand(sshBin, gArgs, { timeoutMs: 5000, signal: hooks.signal });
      if (resolved.code === 0) {
        const lines = resolved.stdout.split(/\r?\n/);
        for (const line of lines) {
          const [k, ...rest] = line.trim().split(/\s+/);
          const v = rest.join(" ");
          if (k === "hostname" && v) targetHost = v;
          if (k === "port" && Number(v)) targetPort = Number(v);
          if ((k === "proxyjump" || k === "proxycommand") && v && v !== "none") {
            viaProxy = true;
          }
        }
      }
    } catch (err) {
      if (hooks.signal?.aborted || err?.code === "E_ABORTED") throw err;
      /* fallback to alias */
    }
  }
  return {
    targetHost: targetHost || cfg.host || cfg.sshAlias || "",
    targetPort,
    viaProxy,
  };
}

function classifyNetworkTopology({
  cfg,
  targetHost,
  targetIp,
  viaProxy = false,
  localIps = [],
  hostname = "",
  containerType = "none",
}) {
  const isContainer = containerType !== "none";
  const targetIsPrivateIp = Boolean(targetIp && isPrivateIpv4(targetIp));
  const targetIsPublicIp = Boolean(targetIp && isPublicIpv4(targetIp));
  const hasPublicLocalIp = localIps.some((ip) => isPublicIpv4(ip));

  const detectedIntranet = Boolean(
    targetIsPrivateIp ||
      viaProxy ||
      (isContainer && !hasPublicLocalIp && !targetIsPublicIp),
  );

  const isIntranet =
    cfg.domain || (cfg.tunnel && cfg.tunnel !== "none")
      ? false
      : typeof cfg.intranet === "boolean"
        ? cfg.intranet
        : detectedIntranet;

  const usableTargetHost =
    targetHost && !/^(localhost|127\.0\.0\.1|::1)$/i.test(targetHost) ? targetHost : "";
  const advertiseHost = cfg.advertiseHost || usableTargetHost || localIps[0] || "";

  let recommendedAccessMode = "public-ip-https";
  if (cfg.domain && !cfg.noTls) recommendedAccessMode = "domain-https";
  else if (cfg.tunnel && cfg.tunnel !== "none") recommendedAccessMode = "tunnel";
  else if (isIntranet || cfg.noTls) recommendedAccessMode = "intranet-http";

  return {
    isIntranet,
    detectedIntranet,
    targetHost: targetHost || cfg.target,
    ...(targetIp ? { targetIp } : {}),
    localIps,
    ...(hostname ? { hostname } : {}),
    viaProxy: Boolean(viaProxy),
    recommendedAccessMode,
    listenPort: cfg.servicePort,
    ...(advertiseHost ? { advertiseHost } : {}),
  };
}

const PRIVATE_KEY_HEADERS = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----",
  "-----BEGIN EC PRIVATE KEY-----",
  "-----BEGIN DSA PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----",
  "-----BEGIN ENCRYPTED PRIVATE KEY-----",
];

const PUBLIC_KEY_PREFIXES = [
  "ssh-rsa ",
  "ssh-ed25519 ",
  "ecdsa-sha2-",
  "sk-ssh-",
  "sk-ecdsa-",
];

function makeError(code, extra = {}) {
  const err = new Error(code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function throwIfAborted(signal, phase) {
  if (signal?.aborted) {
    throw makeError("E_ABORTED", {
      ...(phase ? { phase } : {}),
      detail: "Operation aborted by user",
    });
  }
}

function scrubSecrets(text, secrets = []) {
  let out = String(text ?? "");
  if (!out) return "";
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    out = out.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed && trimmed !== secret && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  // Always strip PEM/OpenSSH private key blocks (closed or truncated) and admin/bearer tokens if any ever appear.
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(/AA_ADMIN_TOKEN=[^\s'"]+/g, "AA_ADMIN_TOKEN=[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]");
  return out;
}

function inspectKeyContent(raw, filePath = "") {
  const content = String(raw ?? "").trim();
  if (!content) return { ok: false, code: "E_SSH_KEY_MISSING" };
  if (
    filePath.endsWith(".pub") ||
    PUBLIC_KEY_PREFIXES.some((p) => content.startsWith(p))
  ) {
    return { ok: false, code: "E_SSH_KEY_PUBLIC" };
  }
  if (content.startsWith("PuTTY-User-Key-File-")) {
    return { ok: false, code: "E_SSH_KEY_PPK" };
  }
  const hasHeader = PRIVATE_KEY_HEADERS.some((h) => content.includes(h));
  if (!hasHeader) {
    return { ok: false, code: "E_SSH_KEY_FORMAT" };
  }
  const encrypted =
    content.includes("-----BEGIN ENCRYPTED PRIVATE KEY-----") ||
    content.includes("Proc-Type: 4,ENCRYPTED") ||
    (content.includes("-----BEGIN OPENSSH PRIVATE KEY-----") &&
      detectOpenSshEncrypted(content));
  return { ok: true, encrypted };
}

function detectOpenSshEncrypted(pem) {
  try {
    const body = pem
      .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/, "")
      .replace(/-----END OPENSSH PRIVATE KEY-----/, "")
      .replace(/\s+/g, "");
    const buf = Buffer.from(body, "base64");
    // OpenSSH private key v1 magic: "openssh-key-v1\0" followed by ciphername string
    const magic = "openssh-key-v1\0";
    if (buf.subarray(0, magic.length).toString("latin1") !== magic) return false;
    const len = buf.readUInt32BE(magic.length);
    const cipher = buf
      .subarray(magic.length + 4, magic.length + 4 + len)
      .toString("ascii");
    return Boolean(cipher && cipher !== "none");
  } catch {
    return false;
  }
}

function inspectLocalKeyFile(keyPath, homeDir = os.homedir()) {
  const expanded = String(keyPath || "")
    .trim()
    .replace(/^~(?=[/\\]|$)/, homeDir);
  if (!expanded) return { ok: false, code: "E_SSH_KEY_MISSING", path: "" };
  if (expanded.endsWith(".pub")) {
    return { ok: false, code: "E_SSH_KEY_PUBLIC", path: expanded };
  }
  if (!fs.existsSync(expanded)) {
    return { ok: false, code: "E_SSH_KEY_MISSING", path: expanded };
  }
  let stat;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return { ok: false, code: "E_SSH_KEY_MISSING", path: expanded };
  }
  if (!stat.isFile()) {
    return { ok: false, code: "E_SSH_KEY_FORMAT", path: expanded };
  }
  let content;
  try {
    content = fs.readFileSync(expanded, "utf8");
  } catch {
    return { ok: false, code: "E_SSH_KEY_UNREADABLE", path: expanded };
  }
  const checked = inspectKeyContent(content, expanded);
  if (!checked.ok) return { ...checked, path: expanded };
  let permissionsTooOpen = false;
  if (process.platform !== "win32") {
    permissionsTooOpen = (stat.mode & 0o077) !== 0;
  }
  return {
    ok: true,
    path: expanded,
    encrypted: checked.encrypted,
    permissionsTooOpen,
  };
}

function validateServerInput(input, homeDir = os.homedir()) {
  const rawAuthMode = typeof input?.authMode === "string" ? input.authMode.trim() : "";
  const sshAlias = typeof input?.sshAlias === "string" ? input.sshAlias.trim() : "";
  const host = typeof input?.host === "string" ? input.host.trim() : "";
  const keyPath = typeof input?.keyPath === "string" ? input.keyPath.trim() : "";
  const keyContent = typeof input?.keyContent === "string" ? input.keyContent : "";
  const password = typeof input?.password === "string" ? input.password : "";
  const passphrase = typeof input?.passphrase === "string" ? input.passphrase : "";
  const sudoPassword =
    typeof input?.sudoPassword === "string" ? input.sudoPassword : "";

  let authMode = rawAuthMode;
  if (!authMode) {
    if (sshAlias) authMode = "alias";
    else if (password) authMode = "password";
    else if (keyContent.trim()) authMode = "keyPaste";
    else if (keyPath) authMode = "keyFile";
    else authMode = "agent";
  }
  if (!["alias", "keyFile", "keyPaste", "password", "agent"].includes(authMode)) {
    throw makeError("E_VALIDATION");
  }

  const rawUser = typeof input?.user === "string" ? input.user.trim() : "";
  const user = rawUser || (authMode === "alias" ? "" : "root");
  const hasPort =
    input?.port !== undefined &&
    input?.port !== null &&
    String(input.port).trim() !== "";
  const port = hasPort
    ? Number(input.port)
    : authMode === "alias"
      ? undefined
      : 22;

  if (authMode === "alias") {
    if (
      !sshAlias ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(sshAlias) ||
      sshAlias.startsWith("-")
    ) {
      throw makeError("E_SERVER_ADDRESS");
    }
  } else {
    if (
      !host ||
      !/^[A-Za-z0-9.:[\]-]{1,253}$/.test(host) ||
      host.startsWith("-")
    ) {
      throw makeError("E_SERVER_ADDRESS");
    }
  }

  if (user && !/^(root|[A-Za-z_][A-Za-z0-9._-]{0,63})$/.test(user)) {
    throw makeError("E_SSH_USER");
  }
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw makeError("E_VALIDATION");
  }

  let resolvedKey = "";
  let keyEncrypted = false;
  let keyPermissionsTooOpen = false;
  if (authMode === "keyFile") {
    const info = inspectLocalKeyFile(keyPath, homeDir);
    if (!info.ok) {
      throw makeError(info.code, {
        detail: info.path ? `Key file check failed (${path.basename(info.path)})` : undefined,
      });
    }
    resolvedKey = info.path;
    keyEncrypted = Boolean(info.encrypted);
    keyPermissionsTooOpen = Boolean(info.permissionsTooOpen);
    if (keyPermissionsTooOpen) {
      throw makeError("E_SSH_KEY_PERMS", {
        detail: `chmod 600 ${keyPath || info.path}`,
      });
    }
  } else if (authMode === "keyPaste") {
    const info = inspectKeyContent(keyContent);
    if (!info.ok) throw makeError(info.code);
    keyEncrypted = Boolean(info.encrypted);
  } else if (authMode === "password") {
    if (!password) throw makeError("E_SSH_PASSWORD_REQUIRED");
  } else if (authMode === "alias" && keyPath) {
    const info = inspectLocalKeyFile(keyPath, homeDir);
    if (!info.ok) throw makeError(info.code);
    resolvedKey = info.path;
    keyEncrypted = Boolean(info.encrypted);
    if (info.permissionsTooOpen) {
      throw makeError("E_SSH_KEY_PERMS", {
        detail: `chmod 600 ${keyPath || info.path}`,
      });
    }
  }

  const installerUrl = String(
    input?.installerUrl ?? DEFAULT_SERVER_INSTALLER_URL,
  ).trim();
  const bundleUrl = String(
    input?.bundleUrl ?? DEFAULT_SERVER_BUNDLE_URL,
  ).trim();
  const domain = String(input?.domain ?? "").trim();
  const publicIp = String(input?.publicIp ?? "").trim();
  const tunnel = String(input?.tunnel ?? "none").trim().toLowerCase();
  const publicUrl = String(input?.publicUrl ?? "").trim();
  const mirror = normalizeMirrorPrefix(input?.mirror ?? DEFAULT_MIRROR_PREFIX);
  const noTls = input?.noTls === true;
  const behindNginx = input?.behindNginx === true || input?.behindProxy === true;
  const lan = input?.lan === true;
  const intranet = typeof input?.intranet === "boolean" ? input.intranet : undefined;
  const hasServicePort =
    input?.servicePort !== undefined &&
    input?.servicePort !== null &&
    String(input.servicePort).trim() !== "";
  const servicePort = hasServicePort ? Number(input.servicePort) : 8787;
  const advertiseHost = String(input?.advertiseHost ?? "").trim();
  const withBrowser = input?.withBrowser === true;
  const withoutBrowser = input?.withoutBrowser === true || input?.withBrowser === false;

  const urlish = (v) => /^https?:\/\/[^\s"'`]{4,2048}$/.test(v);
  if (!urlish(installerUrl)) throw makeError("E_VALIDATION");
  if (bundleUrl && !urlish(bundleUrl)) throw makeError("E_VALIDATION");
  if (!["none", "tailscale", "cloudflare"].includes(tunnel)) {
    throw makeError("E_VALIDATION");
  }
  if (publicUrl && !urlish(publicUrl)) throw makeError("E_VALIDATION");
  if (
    domain &&
    (!/^[A-Za-z0-9.-]{1,253}$/.test(domain) || domain.startsWith("-"))
  ) {
    throw makeError("E_VALIDATION");
  }
  if (publicIp && !isPublicIpv4(publicIp)) {
    throw makeError("E_VALIDATION");
  }
  if (!Number.isInteger(servicePort) || servicePort < 1 || servicePort > 65535) {
    throw makeError("E_VALIDATION");
  }
  if (
    advertiseHost &&
    (!/^[A-Za-z0-9.:[\]-]{1,253}$/.test(advertiseHost) || advertiseHost.startsWith("-"))
  ) {
    throw makeError("E_VALIDATION");
  }

  const secrets = [password, passphrase, sudoPassword, keyContent].filter(
    (s) => typeof s === "string" && s.length > 0,
  );

  return {
    authMode,
    sshAlias,
    host,
    user,
    port,
    keyPath,
    resolvedKey,
    keyContent,
    keyEncrypted,
    password,
    passphrase,
    sudoPassword: sudoPassword || password || "",
    installerUrl,
    bundleUrl,
    domain,
    publicIp,
    tunnel,
    publicUrl,
    mirror,
    noTls,
    behindNginx,
    lan,
    intranet,
    servicePort,
    advertiseHost,
    withBrowser,
    withoutBrowser,
    confirmed: input?.confirmed === true,
    target: authMode === "alias" ? sshAlias : `${user}@${host}`,
    secrets,
    homeDir,
  };
}

function createEphemeralSshContext(cfg) {
  let tmpDir = null;
  let tempKeyPath = null;
  let askpassPath = null;

  const ensureDir = () => {
    if (!tmpDir) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ssh-"));
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        /* windows */
      }
    }
    return tmpDir;
  };

  if (cfg.authMode === "keyPaste") {
    const dir = ensureDir();
    tempKeyPath = path.join(dir, "id_key");
    const normalized = cfg.keyContent.replace(/\r\n/g, "\n").trimEnd() + "\n";
    fs.writeFileSync(tempKeyPath, normalized, { mode: 0o600 });
    try {
      fs.chmodSync(tempKeyPath, 0o600);
    } catch {
      /* windows */
    }
  }

  const askpassSecret =
    cfg.authMode === "password"
      ? cfg.password
      : cfg.authMode === "alias" && cfg.password
        ? cfg.password
        : cfg.passphrase || "";

  if (askpassSecret) {
    const dir = ensureDir();
    if (process.platform === "win32") {
      askpassPath = path.join(dir, "askpass.cmd");
      fs.writeFileSync(
        askpassPath,
        "@echo off\r\n<nul set /p=%AA_SSH_ASKPASS_SECRET%\r\necho.\r\n",
        { mode: 0o700 },
      );
    } else {
      askpassPath = path.join(dir, "askpass.sh");
      fs.writeFileSync(
        askpassPath,
        "#!/bin/sh\nprintf '%s\\n' \"$AA_SSH_ASKPASS_SECRET\"\n",
        { mode: 0o700 },
      );
      fs.chmodSync(askpassPath, 0o700);
    }
  }

  const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
  const knownHostsPath = path.join(cfg.homeDir, ".ssh", "known_hosts");
  const customHome = path.resolve(cfg.homeDir) !== path.resolve(os.homedir());
  const knownHostsOpt = /\s/.test(knownHostsPath) ? `"${knownHostsPath}"` : knownHostsPath;
  const identityFile = tempKeyPath || cfg.resolvedKey;
  const sshArgs = [
    ...(cfg.authMode === "alias" && fs.existsSync(sshConfigPath)
      ? ["-F", sshConfigPath]
      : []),
    ...(identityFile ? ["-i", identityFile] : []),
    ...(cfg.port !== undefined ? ["-p", String(cfg.port)] : []),
    ...(cfg.authMode === "alias" && cfg.user ? ["-l", cfg.user] : []),
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    ...(customHome ? ["-o", `UserKnownHostsFile=${knownHostsOpt}`] : []),
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];

  if (cfg.authMode === "password") {
    sshArgs.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive",
      "-o",
      "NumberOfPasswordPrompts=1",
    );
  } else if (cfg.authMode === "alias" && cfg.password) {
    sshArgs.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PreferredAuthentications=publickey,password,keyboard-interactive",
      "-o",
      "NumberOfPasswordPrompts=1",
    );
  } else if (askpassSecret) {
    sshArgs.push(
      "-o",
      "BatchMode=no",
      "-o",
      "PasswordAuthentication=no",
      "-o",
      "KbdInteractiveAuthentication=no",
      "-o",
      "IdentitiesOnly=yes",
    );
  } else {
    sshArgs.push("-o", "BatchMode=yes");
    if (identityFile) sshArgs.push("-o", "IdentitiesOnly=yes");
  }

  const env = { ...process.env };
  if (askpassPath) {
    env.SSH_ASKPASS = askpassPath;
    env.SSH_ASKPASS_REQUIRE = "force";
    env.DISPLAY = env.DISPLAY || "aa-askpass:0";
    env.AA_SSH_ASKPASS_SECRET = askpassSecret;
  }

  const cleanup = () => {
    if (tempKeyPath) {
      try {
        const size = fs.statSync(tempKeyPath).size;
        fs.writeFileSync(tempKeyPath, Buffer.alloc(Math.max(size, 64), 0));
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(tempKeyPath);
      } catch {
        /* ignore */
      }
    }
    if (askpassPath) {
      try {
        fs.unlinkSync(askpassPath);
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };

  return {
    sshArgs,
    env,
    detached: Boolean(askpassPath) && process.platform !== "win32",
    cleanup,
  };
}

function createBoundedOutput(headLimit = 256 * 1024, tailLimit = 1536 * 1024) {
  let head = "";
  let tail = "";
  let overflowed = false;
  let dropped = 0;

  return {
    append(chunk) {
      const text = String(chunk || "");
      if (!text) return;
      if (!overflowed) {
        if (head.length + text.length <= headLimit) {
          head += text;
          return;
        }
        const need = Math.max(0, headLimit - head.length);
        head += text.slice(0, need);
        overflowed = true;
        tail = text.slice(need);
      } else {
        tail += text;
      }
      if (tail.length > tailLimit) {
        const excess = tail.length - tailLimit;
        dropped += excess;
        tail = tail.slice(excess);
      }
    },
    toString() {
      if (!overflowed) return head;
      if (dropped === 0) return head + tail;
      return `${head}\n... [truncated ${dropped} chars] ...\n${tail}`;
    },
  };
}

function isProcessGroupAlive(pid) {
  if (!pid || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function runCommand(bin, args, opts = {}) {
  const {
    env = process.env,
    stdinData = null,
    timeoutMs = 30_000,
    detached = false,
    secrets = [],
    signal = null,
    onStdoutLine,
    onStderrLine,
  } = opts;

  if (signal?.aborted) {
    return Promise.reject(makeError("E_ABORTED", { detail: "Operation aborted by user" }));
  }

  return new Promise((resolve, reject) => {
    const useProcessGroup = Boolean(detached) || process.platform !== "win32";
    const child = spawn(bin, args, {
      env,
      detached: useProcessGroup,
      stdio: [stdinData !== null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const stdoutAcc = createBoundedOutput();
    const stderrAcc = createBoundedOutput();
    let outBuf = "";
    let errBuf = "";
    let settled = false;
    let killFallbackTimer = null;

    const killChild = () => {
      try {
        if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      killFallbackTimer = setTimeout(() => {
        killFallbackTimer = null;
        try {
          if (useProcessGroup && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, 1200);
      killFallbackTimer.unref?.();
    };

    const maybeClearKillFallback = () => {
      if (!killFallbackTimer) return;
      // Keep the SIGKILL fallback armed if any grandchild in the process group survived SIGTERM.
      if (useProcessGroup && child.pid && isProcessGroupAlive(child.pid)) return;
      clearTimeout(killFallbackTimer);
      killFallbackTimer = null;
    };

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          /* ignore */
        }
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      killChild();
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      reject(makeError("E_ABORTED", { detail: "Operation aborted by user" }));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      killChild();
      reject(
        makeError("E_SSH_TIMEOUT", {
          detail: scrubSecrets(stderrAcc.toString(), secrets).slice(-800),
        }),
      );
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdoutAcc.append(text);
      if (onStdoutLine) {
        outBuf += text;
        let idx;
        while ((idx = outBuf.indexOf("\n")) >= 0) {
          const line = outBuf.slice(0, idx).replace(/\r$/, "");
          outBuf = outBuf.slice(idx + 1);
          onStdoutLine(scrubSecrets(line, secrets));
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = String(chunk);
      stderrAcc.append(text);
      if (onStderrLine) {
        errBuf += text;
        let idx;
        while ((idx = errBuf.indexOf("\n")) >= 0) {
          const line = errBuf.slice(0, idx).replace(/\r$/, "");
          errBuf = errBuf.slice(idx + 1);
          onStderrLine(scrubSecrets(line, secrets));
        }
      }
    });

    child.on("error", (err) => {
      maybeClearKillFallback();
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(
        makeError(err?.code === "ENOENT" ? "E_SSH_BIN_MISSING" : "E_SSH_FAILED", {
          detail: scrubSecrets(err?.message || "spawn error", secrets),
        }),
      );
    });

    child.on("close", (code) => {
      maybeClearKillFallback();
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (outBuf && onStdoutLine) onStdoutLine(scrubSecrets(outBuf, secrets));
      if (errBuf && onStderrLine) onStderrLine(scrubSecrets(errBuf, secrets));
      resolve({
        code: typeof code === "number" ? code : 1,
        stdout: scrubSecrets(stdoutAcc.toString(), secrets),
        stderr: scrubSecrets(stderrAcc.toString(), secrets),
      });
    });

    if (stdinData !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinData);
    }
  });
}

function classifySshError(stderr, stdout = "", fallbackCode = "E_SSH_FAILED") {
  const combined = `${stderr || ""}\n${stdout || ""}`;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(combined)) {
    return "E_SSH_HOST_KEY_CHANGED";
  }
  if (/UNPROTECTED PRIVATE KEY FILE|bad permissions/i.test(combined)) {
    return "E_SSH_KEY_PERMS";
  }
  if (/invalid format|error in libcrypto|Load key .* invalid/i.test(combined)) {
    return "E_SSH_KEY_FORMAT";
  }
  if (
    /Permission denied|Authentication failed|Too many authentication failures|incorrect passphrase/i.test(
      combined,
    )
  ) {
    return "E_SSH_AUTH";
  }
  if (
    /Connection refused|No route to host|Network is unreachable|Could not resolve hostname|Temporary failure in name resolution/i.test(
      combined,
    )
  ) {
    return "E_SSH_UNREACHABLE";
  }
  if (/Operation timed out|Connection timed out|timed out/i.test(combined)) {
    return "E_SSH_TIMEOUT";
  }
  if (/sudo:.*password|a password is required|is not in the sudoers|incorrect password attempts/i.test(combined)) {
    return "E_SSH_SUDO";
  }
  if (/curl:.*Failed|Could not resolve host|download|404 Not Found/i.test(combined)) {
    return "E_INSTALL_DOWNLOAD";
  }
  if (/core did not become healthy|healthz/i.test(combined)) {
    return "E_INSTALL_HEALTH";
  }
  return fallbackCode;
}

async function checkHostKeyFingerprint(cfg, hooks = {}) {
  throwIfAborted(hooks.signal, "ssh");
  const sshBin = hooks.sshBin || "ssh";
  const keyscanBin = hooks.keyscanBin || "ssh-keyscan";
  const keygenBin = hooks.keygenBin || "ssh-keygen";
  let scanHost = cfg.host;
  let scanPort = cfg.port || 22;

  if (cfg.authMode === "alias") {
    try {
      const sshConfigPath = path.join(cfg.homeDir, ".ssh", "config");
      const gArgs = [
        ...(fs.existsSync(sshConfigPath) ? ["-F", sshConfigPath] : []),
        "-G",
        cfg.sshAlias,
      ];
      const resolved = await runCommand(sshBin, gArgs, { timeoutMs: 5000, signal: hooks.signal });
      if (resolved.code === 0) {
        const lines = resolved.stdout.split(/\r?\n/);
        let viaProxy = false;
        for (const line of lines) {
          const [k, ...rest] = line.trim().split(/\s+/);
          const v = rest.join(" ");
          if (k === "hostname" && v) scanHost = v;
          if (k === "port" && Number(v)) scanPort = Number(v);
          if ((k === "proxyjump" || k === "proxycommand") && v && v !== "none") {
            viaProxy = true;
          }
        }
        if (viaProxy) {
          return { status: "unknown", host: scanHost || cfg.sshAlias, port: scanPort, viaProxy: true };
        }
      }
    } catch (err) {
      if (hooks.signal?.aborted || err?.code === "E_ABORTED") throw err;
      return { status: "unknown", host: cfg.sshAlias, port: scanPort };
    }
  }

  if (!scanHost) {
    return { status: "unknown", host: cfg.target, port: scanPort };
  }

  const cleanScanHost = String(scanHost).replace(/^\[|\]$/g, "");
  const lookupHost = scanPort === 22 ? cleanScanHost : `[${cleanScanHost}]:${scanPort}`;
  const knownHostsPath = path.join(cfg.homeDir, ".ssh", "known_hosts");
  const customHome = path.resolve(cfg.homeDir) !== path.resolve(os.homedir());
  const keygenLookupArgs = ["-F", lookupHost, "-l"];
  if (customHome || fs.existsSync(knownHostsPath)) {
    keygenLookupArgs.push("-f", knownHostsPath);
  }
  let knownFingerprints = [];
  try {
    const known = await runCommand(keygenBin, keygenLookupArgs, {
      timeoutMs: 5000,
      signal: hooks.signal,
    });
    if (known.code === 0 && known.stdout.trim()) {
      knownFingerprints = known.stdout
        .split(/\r?\n/)
        .map((l) => l.match(/SHA256:[A-Za-z0-9+/=]+/)?.[0])
        .filter(Boolean);
    }
  } catch (err) {
    if (hooks.signal?.aborted || err?.code === "E_ABORTED") throw err;
    /* known_hosts missing or ssh-keygen unavailable */
  }

  try {
    const scanned = await runCommand(
      keyscanBin,
      ["-T", "5", "-p", String(scanPort), cleanScanHost],
      { timeoutMs: 8000, signal: hooks.signal },
    );
    const keyLines = scanned.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.startsWith("#"));
    if (keyLines.length === 0) {
      return {
        status: knownFingerprints.length > 0 ? "known" : "unknown",
        host: scanHost,
        port: scanPort,
        fingerprint: knownFingerprints[0],
      };
    }
    const fpRes = await runCommand(keygenBin, ["-lf", "-"], {
      stdinData: keyLines.join("\n") + "\n",
      timeoutMs: 5000,
      signal: hooks.signal,
    });
    const scannedLines = fpRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const preferred =
      scannedLines.find((l) => /\(ED25519\)/i.test(l)) || scannedLines[0] || "";
    const scannedFps = scannedLines
      .map((l) => l.match(/SHA256:[A-Za-z0-9+/=]+/)?.[0])
      .filter(Boolean);
    const keyType = preferred.match(/\(([A-Z0-9-]+)\)/i)?.[1] || "SSH";
    const primaryFp = scannedFps[0] || "";

    if (knownFingerprints.length > 0 && scannedFps.length > 0) {
      const matched = scannedFps.some((fp) => knownFingerprints.includes(fp));
      return {
        status: matched ? "known" : "changed",
        host: scanHost,
        port: scanPort,
        fingerprint: primaryFp,
        knownFingerprint: knownFingerprints[0],
        keyType,
        resetCommand: `ssh-keygen -R ${lookupHost}`,
      };
    }
    return {
      status: primaryFp ? "new" : "unknown",
      host: scanHost,
      port: scanPort,
      fingerprint: primaryFp || undefined,
      keyType,
    };
  } catch (err) {
    if (hooks.signal?.aborted || err?.code === "E_ABORTED") throw err;
    return {
      status: knownFingerprints.length > 0 ? "known" : "unknown",
      host: scanHost,
      port: scanPort,
      fingerprint: knownFingerprints[0],
    };
  }
}

const PROBE_SCRIPT = [
  "sh -c '",
  "echo AA_OS=$(uname -s 2>/dev/null || echo unknown);",
  "echo AA_ARCH=$(uname -m 2>/dev/null || echo unknown);",
  "DISTRO=$(sed -n \"s/^PRETTY_NAME=//p\" /etc/os-release 2>/dev/null | head -1 | tr -d \"\\\"\");",
  "echo AA_DISTRO=$DISTRO;",
  "MEM_KB=$(awk \"/^MemTotal:/{print \\$2}\" /proc/meminfo 2>/dev/null || echo 0);",
  "echo AA_MEM_MB=$((MEM_KB / 1024));",
  "DISK_MB=$(df -Pm / 2>/dev/null | awk \"NR==2{print \\$4}\" || echo 0);",
  "echo AA_DISK_MB=$DISK_MB;",
  "echo AA_USER=$(id -un 2>/dev/null || echo unknown);",
  "echo AA_UID=$(id -u 2>/dev/null || echo 1000);",
  "echo AA_HAS_SYSTEMD=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0);",
  "CONT=none; if [ -f /.dockerenv ]; then CONT=docker; elif [ -f /run/.containerenv ]; then CONT=podman; elif grep -qiE \"microsoft|wsl\" /proc/version 2>/dev/null; then CONT=wsl; elif grep -qaE \"docker|kubepods|containerd|lxc|podman\" /proc/1/cgroup 2>/dev/null; then CONT=container; fi;",
  "echo AA_CONTAINER=$CONT;",
  "echo AA_PID1=$(cat /proc/1/comm 2>/dev/null | tr -d \"\\r\\n\" || echo unknown);",
  "echo AA_HOSTNAME=$(hostname -f 2>/dev/null || hostname 2>/dev/null || echo \"\");",
  "LOCAL_IPS=$(hostname -I 2>/dev/null || ip -4 -o addr show scope global 2>/dev/null | awk \"{print \\$4}\" | cut -d/ -f1 | tr \"\\n\" \" \");",
  "echo AA_LOCAL_IPS=$LOCAL_IPS;",
  "echo AA_HAS_CURL=$(command -v curl >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_TAR=$(command -v tar >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_XZ=$(command -v xz >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_SUDO=$(command -v sudo >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_SUDO_NOPASS=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_INSTALLED=$(test -e /opt/anywhereai/current && echo 1 || echo 0);",
  "HAS_SVC=0; SVC_ACT=inactive; if [ -f /etc/systemd/system/anywhereai-core.service ]; then HAS_SVC=1; SVC_ACT=$(systemctl is-active anywhereai-core 2>/dev/null || echo inactive); elif [ -x /opt/anywhereai/bin/anywhereai-ctl ]; then HAS_SVC=1; PIDF=/var/lib/anywhereai/run/core.sup.pid; if [ -s \"$PIDF\" ] && kill -0 \"$(cat \"$PIDF\" 2>/dev/null)\" 2>/dev/null; then SVC_ACT=active; fi; fi;",
  "echo AA_HAS_SERVICE=$HAS_SVC;",
  "echo AA_SERVICE_ACTIVE=$SVC_ACT;",
  "echo AA_HAS_DATA=$(test -d /var/lib/anywhereai/data && echo 1 || echo 0);",
  "echo AA_HAS_CADDY=$(command -v caddy >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_HAS_CADDYFILE=$(test -s /etc/caddy/Caddyfile && echo 1 || echo 0);",
  "P80=\"\"; if command -v ss >/dev/null 2>&1; then P80=$(ss -tlnp 2>/dev/null | awk \"NR>1 && (\\$3 ~ /:80\\$/ || \\$4 ~ /:80\\$/) { if (match(\\$0, /users:\\(\\(\\\"[^\\\"]+\\\"/)) { s=substr(\\$0, RSTART+9, RLENGTH-10); if (s != \\\"caddy\\\") { print s; exit } } }\" || true); fi;",
  "echo AA_PORT80_OWNER=$P80;",
  "FW=none; FW_ACTIVE=0;",
  "if command -v ufw >/dev/null 2>&1; then FW=ufw; ufw status 2>/dev/null | grep -qi \"Status: active\" && FW_ACTIVE=1; elif command -v firewall-cmd >/dev/null 2>&1; then FW=firewalld; firewall-cmd --state >/dev/null 2>&1 && FW_ACTIVE=1; fi;",
  "echo AA_FW=$FW;",
  "echo AA_FW_ACTIVE=$FW_ACTIVE;",
  "'",
].join(" ");

function parseProbeOutput(stdout) {
  const map = {};
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!key.startsWith("AA_")) continue;
    map[key] = line.slice(idx + 1).trim();
  }
  return map;
}

function buildPlannedActions(info, cfg) {
  const actions = [];
  actions.push({
    id: "install_runtime",
    severity: info.existingInstall.installed ? "destructive" : "install",
    target: "/opt/anywhereai",
    params: {
      existing: info.existingInstall.installed,
    },
  });
  if (info.system.hasSystemd) {
    actions.push({
      id: "systemd_service",
      severity: info.existingInstall.hasService ? "destructive" : "modify",
      target: "/etc/systemd/system/anywhereai-core.service",
      params: {
        existing: info.existingInstall.hasService,
      },
    });
  } else {
    actions.push({
      id: "supervisor_service",
      severity: info.existingInstall.hasService ? "destructive" : "modify",
      target: "/opt/anywhereai/bin/anywhereai-ctl",
      params: {
        existing: info.existingInstall.hasService,
        containerType: info.system.containerType,
      },
    });
  }
  actions.push({
    id: "data_dir",
    severity: "install",
    target: "/var/lib/anywhereai/data",
    params: {
      preserved: info.existingInstall.hasDataDir,
    },
  });
  if (cfg.behindNginx) {
    actions.push({
      id: "behind_nginx",
      severity: "modify",
      target: "/etc/anywhereai/nginx-anywhereai.conf",
      params: {
        port: cfg.servicePort,
        domain: cfg.domain || "",
      },
    });
  } else if (cfg.domain && !cfg.noTls) {
    if (!info.existingInstall.hasCaddy) {
      actions.push({
        id: "install_caddy",
        severity: "destructive",
        target: "caddy",
        params: { domain: cfg.domain },
      });
    }
    actions.push({
      id: "edit_caddyfile",
      severity: info.existingInstall.hasCaddyfile ? "destructive" : "modify",
      target: "/etc/caddy/Caddyfile",
      params: {
        domain: cfg.domain,
        backup: info.existingInstall.hasCaddyfile,
      },
    });
  } else if (info.network?.isIntranet && (!cfg.tunnel || cfg.tunnel === "none")) {
    actions.push({
      id: "intranet_http",
      severity: "modify",
      target: `0.0.0.0:${cfg.servicePort}`,
      params: {
        port: cfg.servicePort,
        host: info.network.advertiseHost || info.network.targetHost || "",
      },
    });
  }
  return actions;
}

/**
 * Read-only server preflight probe. Never modifies remote state.
 */
async function probeServer(input, hooks = {}) {
  throwIfAborted(hooks.signal, "ssh");
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  const sshBin = hooks.sshBin || "ssh";
  const hostKey = await checkHostKeyFingerprint(cfg, hooks);
  if (hostKey.status === "changed") {
    throw makeError("E_SSH_HOST_KEY_CHANGED", {
      phase: "ssh",
      detail: hostKey.resetCommand,
      hostKey,
    });
  }

  const targetHost = hostKey.host || cfg.host || cfg.sshAlias || "";
  const targetIpPromise = resolveHostIpv4(targetHost, hooks);

  const ctx = createEphemeralSshContext(cfg);
  try {
    const res = await runCommand(
      sshBin,
      [...ctx.sshArgs, cfg.target, PROBE_SCRIPT],
      {
        env: ctx.env,
        detached: ctx.detached,
        timeoutMs: hooks.probeTimeoutMs || 30_000,
        secrets: cfg.secrets,
        signal: hooks.signal,
      },
    );
    if (res.code !== 0) {
      const errCode = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: "ssh",
        detail: res.stderr.slice(-600) || res.stdout.slice(-600),
      });
    }

    const kv = parseProbeOutput(res.stdout);
    const osName = kv.AA_OS || "unknown";
    const arch = kv.AA_ARCH || "unknown";
    const uid = Number(kv.AA_UID ?? "1000");
    const isRoot = uid === 0;
    const hasSudo = kv.AA_HAS_SUDO === "1";
    const sudoNopass = kv.AA_SUDO_NOPASS === "1";

    let sudoMode = "none";
    if (isRoot) {
      sudoMode = "root";
    } else if (sudoNopass) {
      sudoMode = "nopasswd";
    } else if (hasSudo) {
      if (cfg.sudoPassword) {
        // Test sudo -S with provided password (read-only `true`).
        const sudoCheck = await runCommand(
          sshBin,
          [...ctx.sshArgs, cfg.target, "sudo -S -k -p '' true"],
          {
            env: ctx.env,
            detached: ctx.detached,
            stdinData: cfg.sudoPassword + "\n",
            timeoutMs: 15_000,
            secrets: cfg.secrets,
            signal: hooks.signal,
          },
        );
        sudoMode = sudoCheck.code === 0 ? "password_verified" : "password_invalid";
      } else {
        sudoMode = "password_needed";
      }
    }

    const hasSystemd = kv.AA_HAS_SYSTEMD === "1";
    const rawContainer = String(kv.AA_CONTAINER || "none").toLowerCase();
    const containerType = ["docker", "podman", "wsl", "container"].includes(rawContainer)
      ? rawContainer
      : "none";
    const isContainer = containerType !== "none";
    const pid1 = kv.AA_PID1 || (hasSystemd ? "systemd" : "unknown");
    const serviceManager = hasSystemd ? "systemd" : "supervisor";
    const localIps = parseLocalIps(kv.AA_LOCAL_IPS);
    const targetIp = await targetIpPromise;

    const system = {
      os: osName,
      distro: kv.AA_DISTRO || osName,
      arch,
      archSupported:
        osName.toLowerCase() === "linux" &&
        SUPPORTED_ARCHES.has(arch.toLowerCase()),
      memMb: Number(kv.AA_MEM_MB || "0"),
      diskFreeMb: Number(kv.AA_DISK_MB || "0"),
      hasSystemd,
      serviceManager,
      containerType,
      isContainer,
      pid1,
      hasCurl: kv.AA_HAS_CURL === "1",
      hasTar: kv.AA_HAS_TAR === "1",
      hasXz: kv.AA_HAS_XZ === "1",
    };

    const network = classifyNetworkTopology({
      cfg,
      targetHost,
      targetIp,
      viaProxy: Boolean(hostKey.viaProxy),
      localIps,
      hostname: kv.AA_HOSTNAME || "",
      containerType,
    });

    const existingInstall = {
      installed: kv.AA_INSTALLED === "1",
      hasService: kv.AA_HAS_SERVICE === "1",
      serviceActive: kv.AA_SERVICE_ACTIVE === "active",
      hasDataDir: kv.AA_HAS_DATA === "1",
      hasCaddy: kv.AA_HAS_CADDY === "1",
      hasCaddyfile: kv.AA_HAS_CADDYFILE === "1",
      port80Owner: kv.AA_PORT80_OWNER || null,
    };

    const portsNeeded =
      cfg.behindNginx
        ? [22, 80]
        : network.isIntranet || cfg.noTls
          ? [22, cfg.servicePort]
          : cfg.tunnel && cfg.tunnel !== "none"
            ? [22]
            : [22, 80, 443];
    const firewall = {
      tool: kv.AA_FW || "none",
      active: kv.AA_FW_ACTIVE === "1",
      portsNeeded,
    };

    const blockers = [];
    const warnings = [];

    if (osName.toLowerCase() !== "linux") blockers.push("E_OS_NOT_LINUX");
    else if (!system.archSupported) blockers.push("E_ARCH_UNSUPPORTED");
    if (!system.hasCurl) blockers.push("E_NO_CURL");
    if (!system.hasTar) blockers.push("E_NO_TAR");
    if (sudoMode === "none") blockers.push("E_NO_SUDO");
    if (sudoMode === "password_needed") blockers.push("E_SUDO_PASSWORD_NEEDED");
    if (sudoMode === "password_invalid") blockers.push("E_SUDO_PASSWORD_INVALID");

    if (!system.hasSystemd) {
      warnings.push(system.isContainer ? "W_NO_SYSTEMD_CONTAINER" : "W_NO_SYSTEMD");
    }
    if (system.memMb > 0 && system.memMb < 1024) warnings.push("W_LOW_MEMORY");
    if (system.diskFreeMb > 0 && system.diskFreeMb < 1536) warnings.push("W_LOW_DISK");
    if (existingInstall.installed) warnings.push("W_EXISTING_INSTALL");
    if (existingInstall.port80Owner && !cfg.behindNginx && !cfg.noTls && !network.isIntranet && (!cfg.tunnel || cfg.tunnel === "none")) {
      warnings.push("W_PORT_80_OCCUPIED");
    }
    if (network.isIntranet && !cfg.domain && (!cfg.tunnel || cfg.tunnel === "none")) {
      warnings.push("W_INTRANET_HOST");
    } else if (!cfg.behindNginx && !cfg.domain && !cfg.noTls && (!cfg.tunnel || cfg.tunnel === "none")) {
      warnings.push("W_NO_DOMAIN");
    }
    if (firewall.active) warnings.push("W_FIREWALL_ACTIVE");
    if (hostKey.status === "new") warnings.push("W_HOST_KEY_NEW");

    const info = {
      ok: true,
      target: cfg.target,
      authMode: cfg.authMode,
      domain: cfg.domain || undefined,
      hostKey,
      system,
      network,
      access: {
        user: kv.AA_USER || cfg.user || "root",
        isRoot,
        sudoMode,
      },
      existingInstall,
      firewall,
      blockers,
      warnings,
    };
    info.plannedActions = buildPlannedActions(info, cfg);
    return info;
  } finally {
    ctx.cleanup();
  }
}

async function verifyRemoteHealth(url, fetchImpl = globalThis.fetch, signal = null) {
  throwIfAborted(signal, "verify");
  const started = Date.now();
  const checkedUrl = String(url || "").replace(/\/$/, "") + "/healthz";
  try {
    const timeoutSig = AbortSignal.timeout(8000);
    const combinedSig = signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([timeoutSig, signal])
      : signal || timeoutSig;
    const res = await fetchImpl(checkedUrl, {
      method: "GET",
      signal: combinedSig,
      redirect: "error",
    });
    if (res.ok) {
      return {
        reachable: true,
        remoteHealthy: true,
        checkedUrl,
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    return {
      reachable: false,
      remoteHealthy: true,
      checkedUrl,
      status: res.status,
      reason: "E_HEALTH_NON_200",
    };
  } catch (err) {
    if (signal?.aborted || err?.code === "E_ABORTED") {
      throw makeError("E_ABORTED", { phase: "verify", detail: "Operation aborted by user" });
    }
    return {
      reachable: false,
      remoteHealthy: true,
      checkedUrl,
      reason: err?.name === "TimeoutError" ? "E_HEALTH_TIMEOUT" : "E_HEALTH_UNREACHABLE",
    };
  }
}

function buildInstallCommand(cfg, useSudo, useSudoStdin, hooks = {}, runtimeOpts = {}) {
  if (typeof hooks.buildInstallCommand === "function") {
    return hooks.buildInstallCommand(cfg, { useSudo, useSudoStdin, runtimeOpts });
  }
  const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const argList = [];
  if (cfg.bundleUrl) argList.push("--bundle", sq(cfg.bundleUrl));
  if (cfg.domain) argList.push("--domain", sq(cfg.domain));
  if (cfg.tunnel && cfg.tunnel !== "none") {
    argList.push("--tunnel", sq(cfg.tunnel));
  }
  if (cfg.publicUrl) argList.push("--public-url", sq(cfg.publicUrl));
  if (cfg.mirror) argList.push("--mirror", sq(cfg.mirror));
  const useIntranet = Boolean(runtimeOpts.intranet) && !cfg.behindNginx;
  if (cfg.behindNginx) {
    argList.push("--behind-nginx");
  } else if (useIntranet) {
    argList.push("--intranet");
  } else {
    if (cfg.noTls) argList.push("--no-tls");
    if (cfg.lan) argList.push("--lan");
    const resolvedPublicIp = cfg.publicIp || (isPublicIpv4(runtimeOpts.publicIp) ? runtimeOpts.publicIp : "");
    if (resolvedPublicIp && !cfg.domain && !cfg.noTls && (!cfg.tunnel || cfg.tunnel === "none")) {
      argList.push("--public-ip", sq(resolvedPublicIp));
    }
  }
  if (cfg.servicePort && cfg.servicePort !== 8787) {
    argList.push("--port", String(cfg.servicePort));
  }
  const advertiseHost = runtimeOpts.advertiseHost || cfg.advertiseHost;
  if (advertiseHost && (useIntranet || cfg.noTls || cfg.lan || cfg.behindNginx)) {
    argList.push("--advertise-host", sq(advertiseHost));
  }
  if (cfg.withoutBrowser) argList.push("--without-browser");
  else if (cfg.withBrowser) argList.push("--with-browser");
  argList.push("--print-json");
  const installArgs = argList.join(" ");

  const runner = useSudo
    ? useSudoStdin
      ? `sudo -S -p '' bash /tmp/aa-install.sh ${installArgs}`
      : `sudo -n bash /tmp/aa-install.sh ${installArgs}`
    : `bash /tmp/aa-install.sh ${installArgs}`;

  // Support automatic mirror fallback when downloading install-server.sh from GitHub on restricted networks.
  const dlCandidates = [];
  if (cfg.mirror && cfg.installerUrl.startsWith("https://github.com/")) {
    dlCandidates.push(`${cfg.mirror}${cfg.installerUrl}`, cfg.installerUrl);
  } else if (cfg.installerUrl.startsWith("https://github.com/")) {
    dlCandidates.push(cfg.installerUrl);
    for (const m of DEFAULT_MIRROR_FALLBACKS) {
      dlCandidates.push(`${m}${cfg.installerUrl}`);
    }
  } else {
    dlCandidates.push(cfg.installerUrl);
  }
  const downloadStep = dlCandidates
    .map((u) => `curl -fsSL --connect-timeout 10 --max-time 30 ${sq(u)} -o /tmp/aa-install.sh`)
    .join(" || ");

  // Use POSIX-safe `set -eu` so hosts whose default login shell is /bin/sh (dash) never fail on pipefail.
  return [
    "set -eu",
    "echo '[aa-progress:download] Downloading server installer...'",
    `( ${downloadStep} )`,
    "echo '[aa-progress:install] Running server installer...'",
    runner,
  ].join(" && ");
}

function detectPhaseFromLine(line, currentPhase) {
  const s = String(line || "");
  if (/\[aa-progress:download\]/i.test(s)) return { phase: "download", step: 2, percent: 25 };
  if (/\[aa-progress:install\]|unpack|postgresql|systemd|supervisor|anywhereai-core/i.test(s)) {
    return currentPhase === "tls" || currentPhase === "verify"
      ? null
      : { phase: "install", step: 3, percent: 55 };
  }
  if (/caddy|https:\/\/|tailscale|cloudflared|Caddyfile|intranet direct HTTP|behind-nginx|nginx-anywhereai/i.test(s)) {
    return currentPhase === "verify" ? null : { phase: "tls", step: 4, percent: 80 };
  }
  if (/"ok"\s*:\s*true/i.test(s)) {
    return { phase: "verify", step: 5, percent: 92 };
  }
  return null;
}

/**
 * Provision AnywhereAI server over SSH with real progress events, secret hygiene,
 * mandatory pre-change confirmation, container/intranet auto-detection, and
 * post-install connectivity verification.
 */
async function provisionServer(input, hooks = {}) {
  throwIfAborted(hooks.signal, "ssh");
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  if (!cfg.confirmed) {
    throw makeError("E_CONFIRMATION_REQUIRED", {
      phase: "confirm",
      detail: "Explicit confirmation of server changes is required before installation.",
    });
  }

  const onProgress = typeof hooks.onProgress === "function" ? hooks.onProgress : () => {};
  const sshBin = hooks.sshBin || "ssh";
  let currentPhase = "ssh";
  const emit = (phase, step, percent, messageKey, logLine) => {
    if (hooks.signal?.aborted) return;
    currentPhase = phase;
    try {
      onProgress({
        phase,
        step,
        totalSteps: 5,
        percent,
        messageKey,
        ...(logLine ? { logLine: scrubSecrets(logLine, cfg.secrets).slice(0, 300) } : {}),
      });
    } catch {
      /* never fail install on UI progress listener error */
    }
  };

  emit("ssh", 1, 10, "setup.agentSetup.progressSsh");

  const resolvedTarget = await resolveSshTargetHost(cfg, hooks);
  throwIfAborted(hooks.signal, "ssh");
  const targetIpPromise = resolveHostIpv4(resolvedTarget.targetHost, hooks);

  const ctx = createEphemeralSshContext(cfg);
  try {
    // Step 1: verify privilege + lightweight runtime/network check in a single SSH round-trip
    let useSudo = false;
    let useSudoStdin = false;

    const who = await runCommand(
      sshBin,
      [
        ...ctx.sshArgs,
        cfg.target,
        "sh -c 'echo UID=$(id -u); echo SUDO_NP=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0); echo HAS_SYSTEMD=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0); CONT=none; if [ -f /.dockerenv ]; then CONT=docker; elif [ -f /run/.containerenv ]; then CONT=podman; elif grep -qiE \"microsoft|wsl\" /proc/version 2>/dev/null; then CONT=wsl; elif grep -qaE \"docker|kubepods|containerd|lxc|podman\" /proc/1/cgroup 2>/dev/null; then CONT=container; fi; echo CONTAINER=$CONT; echo LOCAL_IPS=$(hostname -I 2>/dev/null || ip -4 -o addr show scope global 2>/dev/null | awk \"{print \\$4}\" | cut -d/ -f1 | tr \"\\n\" \" \")'",
      ],
      {
        env: ctx.env,
        detached: ctx.detached,
        timeoutMs: hooks.checkTimeoutMs || 45_000,
        secrets: cfg.secrets,
        signal: hooks.signal,
      },
    );
    if (who.code !== 0) {
      const errCode = classifySshError(who.stderr, who.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: "ssh",
        detail: who.stderr.slice(-600) || who.stdout.slice(-600),
      });
    }

    const uid = Number((who.stdout.match(/UID=(\d+)/) || [])[1] ?? "1000");
    const sudoNp = /SUDO_NP=1/.test(who.stdout);
    const hasSystemdMatch = who.stdout.match(/HAS_SYSTEMD=([01])/);
    const detectedHasSystemd = hasSystemdMatch ? hasSystemdMatch[1] === "1" : true;
    const detectedContainerRaw = ((who.stdout.match(/CONTAINER=([a-z]+)/i) || [])[1] || "none").toLowerCase();
    const detectedContainerType = ["docker", "podman", "wsl", "container"].includes(detectedContainerRaw)
      ? detectedContainerRaw
      : "none";
    const detectedLocalIps = parseLocalIps((who.stdout.match(/LOCAL_IPS=(.*)/) || [])[1] || "");
    const targetIp = await targetIpPromise;
    const netTopology = classifyNetworkTopology({
      cfg,
      targetHost: resolvedTarget.targetHost,
      targetIp,
      viaProxy: resolvedTarget.viaProxy,
      localIps: detectedLocalIps,
      containerType: detectedContainerType,
    });

    if (uid === 0) {
      useSudo = false;
    } else if (sudoNp) {
      useSudo = true;
      useSudoStdin = false;
    } else if (cfg.sudoPassword) {
      const verifySudo = await runCommand(
        sshBin,
        [...ctx.sshArgs, cfg.target, "sudo -S -k -p '' true"],
        {
          env: ctx.env,
          detached: ctx.detached,
          stdinData: cfg.sudoPassword + "\n",
          timeoutMs: 20_000,
          secrets: cfg.secrets,
          signal: hooks.signal,
        },
      );
      if (verifySudo.code !== 0) {
        throw makeError("E_SSH_SUDO", {
          phase: "ssh",
          detail: verifySudo.stderr.slice(-400),
        });
      }
      useSudo = true;
      useSudoStdin = true;
    } else {
      throw makeError("E_SSH_SUDO", {
        phase: "ssh",
        detail: "Non-root user requires passwordless sudo or a sudo password.",
      });
    }

    throwIfAborted(hooks.signal, "download");
    emit("download", 2, 25, "setup.agentSetup.progressDownload");

    const cmd = buildInstallCommand(cfg, useSudo, useSudoStdin, hooks, {
      intranet: netTopology.isIntranet,
      advertiseHost: netTopology.advertiseHost,
      publicIp: isPublicIpv4(targetIp) ? targetIp : "",
    });
    const res = await runCommand(sshBin, [...ctx.sshArgs, cfg.target, cmd], {
      env: ctx.env,
      detached: ctx.detached,
      stdinData: useSudoStdin ? cfg.sudoPassword + "\n" : null,
      timeoutMs: hooks.installTimeoutMs || 30 * 60_000,
      secrets: cfg.secrets,
      signal: hooks.signal,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        const next = detectPhaseFromLine(line, currentPhase);
        if (next) {
          const msgKey =
            next.phase === "download"
              ? "setup.agentSetup.progressDownload"
              : next.phase === "install"
                ? "setup.agentSetup.progressInstall"
                : next.phase === "tls"
                  ? "setup.agentSetup.progressTls"
                  : "setup.agentSetup.progressVerify";
          emit(next.phase, next.step, next.percent, msgKey, line);
        } else if (!line.trim().startsWith("{")) {
          // Stream non-JSON lines (JSON card contains connection codes)
          emit(
            currentPhase,
            currentPhase === "download" ? 2 : currentPhase === "install" ? 3 : currentPhase === "tls" ? 4 : 5,
            currentPhase === "download" ? 30 : currentPhase === "install" ? 60 : currentPhase === "tls" ? 82 : 92,
            "setup.agentSetup.progressInstall",
            line,
          );
        }
      },
      onStderrLine: (line) => {
        if (!line.trim()) return;
        emit(
          currentPhase,
          currentPhase === "download" ? 2 : currentPhase === "install" ? 3 : currentPhase === "tls" ? 4 : 5,
          currentPhase === "download" ? 30 : currentPhase === "install" ? 60 : currentPhase === "tls" ? 82 : 92,
          "setup.agentSetup.progressInstall",
          line,
        );
      },
    });

    if (res.code !== 0) {
      const errCode = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: currentPhase,
        detail: (res.stderr || res.stdout).slice(-800),
      });
    }

    let card = null;
    const lines = res.stdout.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line.trim());
        if (
          parsed &&
          parsed.ok === true &&
          typeof parsed.url === "string" &&
          typeof parsed.deviceCode === "string" &&
          typeof parsed.clientCode === "string"
        ) {
          card = parsed;
          break;
        }
      } catch {
        /* keep scanning */
      }
    }
    if (!card) {
      throw makeError("E_INSTALL_NO_CARD", {
        phase: "verify",
        detail: res.stdout.slice(-600),
      });
    }

    const serviceManager =
      card.serviceManager === "supervisor" || card.serviceManager === "systemd"
        ? card.serviceManager
        : detectedHasSystemd
          ? "systemd"
          : "supervisor";
    const containerType =
      typeof card.containerType === "string" && card.containerType
        ? card.containerType
        : detectedContainerType;
    const isIntranet =
      typeof card.isIntranet === "boolean"
        ? card.isIntranet
        : card.tlsMode === "intranet-http" || netTopology.isIntranet;
    const listenPort =
      typeof card.listenPort === "number" && Number.isInteger(card.listenPort)
        ? card.listenPort
        : cfg.servicePort;
    const listenHost =
      typeof card.listenHost === "string" && card.listenHost
        ? card.listenHost
        : isIntranet
          ? "0.0.0.0"
          : "127.0.0.1";
    const manageCommand =
      typeof card.manageCommand === "string" && card.manageCommand
        ? card.manageCommand
        : serviceManager === "supervisor"
          ? "/opt/anywhereai/bin/anywhereai-ctl status"
          : "systemctl status anywhereai-core anywhereai-chief";
    const logPath =
      typeof card.logPath === "string" && card.logPath
        ? card.logPath
        : serviceManager === "supervisor"
          ? "/var/log/anywhereai/core.log"
          : "journalctl -u anywhereai-core -n 60";

    const noticeSet = new Set(Array.isArray(card.notices) ? card.notices.map(String) : []);
    if (serviceManager === "supervisor") {
      noticeSet.add(containerType !== "none" ? "container_supervisor_mode" : "non_systemd_supervisor_mode");
    }
    if (isIntranet) {
      noticeSet.add("intranet_direct_http_mode");
    }

    emit("verify", 5, 95, "setup.agentSetup.progressVerify");
    const healthCheck = await verifyRemoteHealth(card.url, hooks.fetch, hooks.signal);
    const isPlainHttpRemote =
      card.url.startsWith("http://") &&
      !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(card.url);
    const isBehindProxy =
      card.tlsMode === "behind-nginx" ||
      card.tlsMode === "behind-existing-proxy" ||
      Boolean(card.nginxSnippetPath);
    if (!healthCheck.reachable && isBehindProxy) {
      healthCheck.pendingNginxConfig = true;
      noticeSet.add("behind_reverse_proxy_mode");
    } else if (!healthCheck.reachable && isPlainHttpRemote) {
      if (isIntranet) {
        // Never suggest SSH -L port forwarding or VPN tunnels on corporate / private intranet hosts.
        healthCheck.intranetPortBlocked = true;
        noticeSet.add("intranet_port_blocked");
      } else {
        const sshPortFlag = cfg.port && cfg.port !== 22 ? ` -p ${cfg.port}` : "";
        healthCheck.tunnelCommand = `ssh -N -L ${listenPort}:127.0.0.1:${listenPort}${sshPortFlag} ${cfg.target}`;
        healthCheck.tunnelUrl = `http://127.0.0.1:${listenPort}`;
        healthCheck.desktopOnlyTunnel = true;
      }
    }

    if (card.chiefInstalled === false || card.chiefStatus === "error") {
      throw makeError("E_INSTALL_CHIEF_FAILED", {
        phase: "verify",
        detail: "Server Core started, but Chief (Super Agent) failed to install or start cleanly. Inspect anywhereai-chief logs and re-run installer.",
      });
    }

    const tlsError = typeof card.tlsError === "string" && card.tlsError.trim() ? card.tlsError.trim() : "";
    const httpsRemediation =
      card.tlsMode === "http-local-only"
        ? "Public-IP Let's Encrypt shortlived HTTPS did not complete. Do NOT silently work around this with an SSH -L tunnel to 127.0.0.1 (mobile apps cannot connect to 127.0.0.1). Inspect tlsError, verify host firewall (ufw/firewalld) and cloud security group allow inbound TCP 80 & 443, then re-run install_remote_server; or if ports 80/443 cannot be opened (e.g. unfiled mainland China VPS / NAT), re-run with tunnel='tailscale'."
        : card.tlsMode === "behind-existing-proxy" && !String(card.url || "").startsWith("https://")
          ? "Port 80 is occupied by an existing reverse proxy (e.g. nginx). Configure HTTPS (for a public IP without a domain, issue a Let's Encrypt shortlived IP cert via acme.sh --server letsencrypt --cert-profile shortlived --days 3 and serve 443 ssl) so both desktop and mobile apps can connect."
          : "";

    const notices = [...noticeSet];
    emit("verify", 5, 100, "setup.agentSetup.progressDone");
    return {
      ok: true,
      url: card.url,
      deviceCode: card.deviceCode,
      clientCode: card.clientCode,
      ...(typeof card.deepLink === "string" && card.deepLink ? { deepLink: card.deepLink } : {}),
      ...(typeof card.tlsMode === "string" && card.tlsMode ? { tlsMode: card.tlsMode } : {}),
      ...(typeof card.tlsWarning === "string" && card.tlsWarning ? { tlsWarning: card.tlsWarning } : {}),
      ...(tlsError ? { tlsError } : {}),
      ...(httpsRemediation ? { httpsRemediation } : {}),
      ...(typeof card.nginxSnippetPath === "string" && card.nginxSnippetPath ? { nginxSnippetPath: card.nginxSnippetPath } : {}),
      ...(typeof card.port80Owner === "string" && card.port80Owner ? { port80Owner: card.port80Owner } : {}),
      ...(typeof card.chiefInstalled === "boolean" ? { chiefInstalled: card.chiefInstalled } : {}),
      ...(typeof card.chiefStatus === "string" && card.chiefStatus ? { chiefStatus: card.chiefStatus } : {}),
      serviceManager,
      containerType,
      isIntranet,
      listenHost,
      listenPort,
      manageCommand,
      logPath,
      codeCommand: typeof card.codeCommand === "string" && card.codeCommand ? card.codeCommand : "sudo anywhereai-code",
      ...(notices.length ? { notices } : {}),
      dataDir: card.dataDir || "/var/lib/anywhereai/data",
      installRoot: card.installRoot || "/opt/anywhereai",
      healthCheck,
    };
  } finally {
    ctx.cleanup();
  }
}

function scrubDiagnosticText(text, secrets = []) {
  let out = scrubSecrets(String(text ?? ""), secrets);
  out = out.replace(/\b(aa-admin-[A-Za-z0-9_-]{8,})/g, "[REDACTED]");
  out = out.replace(/(AA_ADMIN_TOKEN|ANYWHERE_AGENT_TOKEN|AA_PAIR_CODE)\s*=\s*\S+/g, "$1=[REDACTED]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1[REDACTED]");
  return out;
}

const DIAGNOSE_SCRIPT = [
  "sh -c '",
  "if [ \"$(id -u)\" != 0 ] && ! sudo -n true >/dev/null 2>&1; then sudo -S -p \"\" -v >/dev/null 2>&1 || true; fi;",
  "RUN_PRIV() { if [ \"$(id -u)\" = 0 ]; then \"$@\"; elif sudo -n true >/dev/null 2>&1; then sudo -n \"$@\"; else \"$@\"; fi; };",
  "HAS_SYS=$(command -v systemctl >/dev/null 2>&1 && test -d /run/systemd/system && echo 1 || echo 0);",
  "SM=$([ \"$HAS_SYS\" = 1 ] && echo systemd || echo supervisor);",
  "CONT=none; if [ -f /.dockerenv ]; then CONT=docker; elif [ -f /run/.containerenv ]; then CONT=podman; elif grep -qiE \"microsoft|wsl\" /proc/version 2>/dev/null; then CONT=wsl; elif grep -qaE \"docker|kubepods|containerd|lxc|podman\" /proc/1/cgroup 2>/dev/null; then CONT=container; fi;",
  "echo AA_SERVICE_MANAGER=$SM;",
  "echo AA_CONTAINER=$CONT;",
  "echo AA_INSTALLED=$(test -e /opt/anywhereai/current && echo 1 || echo 0);",
  "echo AA_HAS_CODE_CLI=$( (test -x /usr/local/bin/anywhereai-code || test -x /opt/anywhereai/bin/anywhereai-code) && echo 1 || echo 0);",
  "MEM_AVAIL=$(awk \"/^MemAvailable:/{print \\$2}\" /proc/meminfo 2>/dev/null || echo 0);",
  "echo AA_MEM_AVAIL_MB=$((MEM_AVAIL / 1024));",
  "echo AA_DISK_MB=$(df -Pm / 2>/dev/null | awk \"NR==2{print \\$4}\" || echo 0);",
  "ENV_SAFE=$(RUN_PRIV grep -E \"^(AA_HOST|AA_PORT|AA_PUBLIC_URL|AA_ADVERTISE_URL|AA_LOG_LEVEL)=\" /etc/anywhereai/core.env 2>/dev/null || true);",
  "AA_PORT_VAL=$(printf \"%s\\n\" \"$ENV_SAFE\" | sed -n \"s/^AA_PORT=//p\" | head -1);",
  "AA_PORT_VAL=${AA_PORT_VAL:-8787};",
  "echo AA_ENV_HOST=$(printf \"%s\\n\" \"$ENV_SAFE\" | sed -n \"s/^AA_HOST=//p\" | head -1);",
  "echo AA_ENV_PORT=$AA_PORT_VAL;",
  "echo AA_ENV_PUBLIC_URL=$(printf \"%s\\n\" \"$ENV_SAFE\" | sed -n \"s/^AA_PUBLIC_URL=//p\" | head -1);",
  "echo AA_ENV_ADVERTISE_URL=$(printf \"%s\\n\" \"$ENV_SAFE\" | sed -n \"s/^AA_ADVERTISE_URL=//p\" | head -1);",
  "if [ \"$SM\" = systemd ]; then",
  "  echo AA_CORE_STATUS=$(systemctl is-active anywhereai-core 2>/dev/null || echo inactive);",
  "  echo AA_CHIEF_STATUS=$(systemctl is-active anywhereai-chief 2>/dev/null || echo inactive);",
  "  echo AA_CADDY_STATUS=$(systemctl is-active caddy 2>/dev/null || echo inactive);",
  "else",
  "  CHK_SUP() { F=\"/var/lib/anywhereai/run/$1.sup.pid\"; if [ -s \"$F\" ] && kill -0 \"$(cat \"$F\" 2>/dev/null)\" 2>/dev/null; then echo active; else echo inactive; fi; };",
  "  echo AA_CORE_STATUS=$(CHK_SUP core);",
  "  echo AA_CHIEF_STATUS=$(CHK_SUP chief);",
  "  echo AA_CADDY_STATUS=$(CHK_SUP caddy);",
  "fi;",
  "H_OUT=$(curl -fsS --max-time 4 --noproxy \"*\" \"http://127.0.0.1:${AA_PORT_VAL}/healthz\" 2>&1 && echo \"|OK\" || echo \"|FAIL\");",
  "echo AA_LOCAL_HEALTH=$(printf \"%s\" \"$H_OUT\" | tr \"\\r\\n\" \"  \" | cut -c1-160);",
  "CHIEF_ENV_OK=$(RUN_PRIV test -f /etc/anywhereai/chief.env && echo 1 || echo 0);",
  "CHIEF_TOK_OK=$(RUN_PRIV test -s /var/lib/anywhereai-chief/node/device-token.json && echo 1 || echo 0);",
  "CHIEF_STALE_PAIR=$([ \"$CHIEF_TOK_OK\" = 0 ] && RUN_PRIV grep -q \"^AA_PAIR_CODE=\" /etc/anywhereai/chief.env 2>/dev/null && echo 1 || echo 0);",
  "echo AA_CHIEF_ENV_EXISTS=$CHIEF_ENV_OK;",
  "echo AA_CHIEF_HAS_DEVICE_TOKEN=$CHIEF_TOK_OK;",
  "echo AA_CHIEF_STALE_PAIR_CODE=$CHIEF_STALE_PAIR;",
  "CHIEF_EXEC=$(RUN_PRIV sed -n \"s/^ExecStart=//p\" /etc/systemd/system/anywhereai-chief.service 2>/dev/null | head -1 | awk \"{print \\$1}\" || true);",
  "echo AA_CHIEF_NODE_BIN=$CHIEF_EXEC;",
  "NB_STATE=na; if [ -d /opt/anywhereai/current/node_modules/node-addon-require-builtin ]; then if find /opt/anywhereai/current/node_modules/node-addon-require-builtin-linux-* -type f -name \"*.node\" 2>/dev/null | grep -q .; then NB_STATE=1; else NB_STATE=0; fi; fi;",
  "echo AA_CHIEF_NATIVE_BINDING=$NB_STATE;",
  "echo AA_NGINX_SNIPPET=$(RUN_PRIV test -f /etc/anywhereai/nginx-anywhereai.conf && echo 1 || echo 0);",
  "echo AA_NGINX_STALE_ACME=$(test -f /etc/nginx/default.d/anywhereai-acme.conf && echo 1 || echo 0);",
  "CHIEF_ST_LINE=$(RUN_PRIV cat /var/lib/anywhereai-chief/node/status.json 2>/dev/null | tr \"\\r\\n\" \"  \" | cut -c1-240 || true);",
  "echo AA_CHIEF_STATUS_JSON=$CHIEF_ST_LINE;",
  "ADMIN_TOK=$(RUN_PRIV sed -n \"s/^AA_ADMIN_TOKEN=//p\" /etc/anywhereai/core.env 2>/dev/null | head -1 || true);",
  "if [ -n \"$ADMIN_TOK\" ]; then CM_RESP=$(curl -sS --max-time 4 --noproxy \"*\" -w \"\\n%{http_code}\" -H \"authorization: Bearer $ADMIN_TOK\" \"http://127.0.0.1:${AA_PORT_VAL}/api/v1/server/chief-model\" 2>/dev/null || true); CM_CODE=$(printf \"%s\" \"$CM_RESP\" | tail -n 1); CM_BODY=$(printf \"%s\" \"$CM_RESP\" | sed \"\\$d\" | tr \"\\r\\n\" \"  \" | cut -c1-220); echo \"AA_CHIEF_MODEL_API=http=${CM_CODE} body=${CM_BODY}\"; fi;",
  "GH_OK=$(curl -fsSI --max-time 5 https://github.com >/dev/null 2>&1 && echo 1 || echo 0);",
  "echo AA_GITHUB_OK=$GH_OK;",
  "echo \"---AA_PORTS_START---\";",
  "if command -v ss >/dev/null 2>&1; then ss -tlnp 2>/dev/null | grep -E \":(80|443|8787|${AA_PORT_VAL})\\b\" | head -20 || true; elif command -v netstat >/dev/null 2>&1; then netstat -tlnp 2>/dev/null | grep -E \":(80|443|8787|${AA_PORT_VAL})\\b\" | head -20 || true; fi;",
  "echo \"---AA_PORTS_END---\";",
  "echo \"---AA_CORE_LOGS_START---\";",
  "if [ \"$SM\" = systemd ]; then RUN_PRIV journalctl -u anywhereai-core -n 40 --no-pager 2>/dev/null || true; else RUN_PRIV tail -n 40 /var/log/anywhereai/core.log 2>/dev/null || true; fi;",
  "echo \"---AA_CORE_LOGS_END---\";",
  "echo \"---AA_CHIEF_LOGS_START---\";",
  "if [ \"$SM\" = systemd ]; then RUN_PRIV journalctl -u anywhereai-chief -n 40 --no-pager 2>/dev/null || true; else RUN_PRIV tail -n 40 /var/log/anywhereai/chief.log 2>/dev/null || true; fi;",
  "echo \"---AA_CHIEF_LOGS_END---\";",
  "echo \"---AA_CADDY_LOGS_START---\";",
  "if [ \"$SM\" = systemd ]; then RUN_PRIV journalctl -u caddy -n 20 --no-pager 2>/dev/null || true; else RUN_PRIV tail -n 20 /var/log/anywhereai/caddy.log 2>/dev/null || true; fi;",
  "echo \"---AA_CADDY_LOGS_END---\";",
  "'",
].join(" ");

function extractSection(text, startMarker, endMarker) {
  const s = text.indexOf(startMarker);
  if (s < 0) return "";
  const bodyStart = s + startMarker.length;
  const e = text.indexOf(endMarker, bodyStart);
  if (e < 0) return text.slice(bodyStart).trim();
  return text.slice(bodyStart, e).trim();
}

/**
 * Strictly read-only remote server diagnostics over SSH (for troubleshooting installs,
 * service crashes, port conflicts, container restarts, or connectivity issues).
 * Never reads or returns secrets (AA_ADMIN_TOKEN, tokens, keys, passwords).
 */
async function diagnoseServer(input, hooks = {}) {
  throwIfAborted(hooks.signal, "diagnose");
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  const sshBin = hooks.sshBin || "ssh";
  const ctx = createEphemeralSshContext(cfg);
  try {
    const res = await runCommand(sshBin, [...ctx.sshArgs, cfg.target, DIAGNOSE_SCRIPT], {
      env: ctx.env,
      detached: ctx.detached,
      stdinData: cfg.sudoPassword ? cfg.sudoPassword + "\n" : null,
      timeoutMs: hooks.diagnoseTimeoutMs || 35_000,
      secrets: cfg.secrets,
      signal: hooks.signal,
    });
    if (res.code !== 0 && !res.stdout.includes("AA_SERVICE_MANAGER=")) {
      const errCode = classifySshError(res.stderr, res.stdout, "E_SSH_FAILED");
      throw makeError(errCode, {
        phase: "diagnose",
        detail: scrubDiagnosticText(res.stderr.slice(-600) || res.stdout.slice(-600), cfg.secrets),
      });
    }
    const cleanOut = scrubDiagnosticText(res.stdout, cfg.secrets);
    const kv = parseProbeOutput(cleanOut);
    const serviceManager = kv.AA_SERVICE_MANAGER === "systemd" ? "systemd" : "supervisor";
    const containerType = kv.AA_CONTAINER || "none";
    const listenPort = Number(kv.AA_ENV_PORT || "8787") || 8787;
    const localHealthRaw = kv.AA_LOCAL_HEALTH || "";
    const localHealthy = localHealthRaw.endsWith("|OK");
    let chiefStatusParsed = null;
    if (kv.AA_CHIEF_STATUS_JSON) {
      try { chiefStatusParsed = JSON.parse(kv.AA_CHIEF_STATUS_JSON); } catch {}
    }
    const chiefNodeBin = kv.AA_CHIEF_NODE_BIN || null;
    const chiefNodeInHome = Boolean(chiefNodeBin && /^\/(root|home)\//.test(chiefNodeBin));
    const chiefModelApiRaw = kv.AA_CHIEF_MODEL_API || "";
    const chiefModelHttpMatch = chiefModelApiRaw.match(/^http=(\d+)/);
    const chiefModelHttp = chiefModelHttpMatch ? Number(chiefModelHttpMatch[1]) : null;
    return {
      ok: true,
      target: cfg.target,
      installed: kv.AA_INSTALLED === "1",
      hasCodeCli: kv.AA_HAS_CODE_CLI === "1",
      serviceManager,
      containerType,
      resources: {
        memAvailableMb: Number(kv.AA_MEM_AVAIL_MB || 0) || 0,
        diskFreeMb: Number(kv.AA_DISK_MB || 0) || 0,
      },
      config: {
        host: kv.AA_ENV_HOST || null,
        port: listenPort,
        publicUrl: kv.AA_ENV_PUBLIC_URL || null,
        advertiseUrl: kv.AA_ENV_ADVERTISE_URL || null,
      },
      services: {
        core: kv.AA_CORE_STATUS || "unknown",
        chief: kv.AA_CHIEF_STATUS || "unknown",
        caddy: kv.AA_CADDY_STATUS || "unknown",
      },
      chief: {
        envExists: kv.AA_CHIEF_ENV_EXISTS === "1",
        hasDeviceToken: kv.AA_CHIEF_HAS_DEVICE_TOKEN === "1",
        hasStalePairCode: kv.AA_CHIEF_STALE_PAIR_CODE === "1",
        hasNativeBinding:
          kv.AA_CHIEF_NATIVE_BINDING === "1"
            ? true
            : kv.AA_CHIEF_NATIVE_BINDING === "0"
              ? false
              : null,
        nodeBin: chiefNodeBin,
        nodeBinBlockedByProtectHome: chiefNodeInHome,
        runtimeState: chiefStatusParsed?.state || null,
        runtimeError: chiefStatusParsed?.error || null,
        modelApiHttpStatus: chiefModelHttp,
        modelApiRaw: chiefModelApiRaw || null,
      },
      nginx: {
        hasSnippet: kv.AA_NGINX_SNIPPET === "1",
        hasStaleAcmeConf: kv.AA_NGINX_STALE_ACME === "1",
      },
      localHealth: {
        ok: localHealthy,
        summary: localHealthRaw.replace(/\|(OK|FAIL)$/, "").trim(),
      },
      githubReachable: kv.AA_GITHUB_OK === "1",
      listeningPorts: extractSection(cleanOut, "---AA_PORTS_START---", "---AA_PORTS_END---").slice(0, 1500),
      logs: {
        core: extractSection(cleanOut, "---AA_CORE_LOGS_START---", "---AA_CORE_LOGS_END---").slice(-3000),
        chief: extractSection(cleanOut, "---AA_CHIEF_LOGS_START---", "---AA_CHIEF_LOGS_END---").slice(-3000),
        caddy: extractSection(cleanOut, "---AA_CADDY_LOGS_START---", "---AA_CADDY_LOGS_END---").slice(-1500),
      },
    };
  } finally {
    ctx.cleanup();
  }
}

function shellQuote(s) {
  return "'" + String(s ?? "").replace(/'/g, "'\\''") + "'";
}

/**
 * Mint a fresh connection code (desktop/mobile/both) or client token from an already-installed
 * AnywhereAI server over SSH using `/usr/local/bin/anywhereai-code` (with inline Node fallback
 * for servers installed before `anywhereai-code` existed). Never returns `AA_ADMIN_TOKEN`.
 */
async function mintServerCode(input, hooks = {}) {
  throwIfAborted(hooks.signal, "mint");
  const cfg = validateServerInput(input, hooks.homeDir || os.homedir());
  const mode = ["both", "desktop", "mobile", "token"].includes(input?.mode) ? input.mode : "both";
  const ttlSeconds = Number.isInteger(Number(input?.ttlSeconds))
    ? Math.min(86400, Math.max(60, Number(input.ttlSeconds)))
    : 3600;
  const urlOverride = typeof input?.urlOverride === "string" ? input.urlOverride.trim() : "";
  if (urlOverride && !/^https?:\/\/[^\s'"\\`$;|&<>]+$/i.test(urlOverride)) {
    throw makeError("E_VALIDATION", { phase: "mint", detail: "Invalid urlOverride." });
  }

  const sshBin = hooks.sshBin || "ssh";
  const ctx = createEphemeralSshContext(cfg);
  try {
    const who = await runCommand(
      sshBin,
      [...ctx.sshArgs, cfg.target, "sh -c 'echo UID=$(id -u); echo SUDO_NP=$(sudo -n true >/dev/null 2>&1 && echo 1 || echo 0)'"],
      { env: ctx.env, detached: ctx.detached, timeoutMs: 25_000, secrets: cfg.secrets, signal: hooks.signal },
    );
    if (who.code !== 0) {
      throw makeError(classifySshError(who.stderr, who.stdout, "E_SSH_FAILED"), {
        phase: "mint",
        detail: scrubDiagnosticText(who.stderr.slice(-500) || who.stdout.slice(-500), cfg.secrets),
      });
    }
    const uid = Number((who.stdout.match(/UID=(\d+)/) || [])[1] ?? "1000");
    const sudoNp = /SUDO_NP=1/.test(who.stdout);
    let sudoPrefix = "";
    let useSudoStdin = false;
    if (uid === 0) {
      sudoPrefix = "";
    } else if (sudoNp) {
      sudoPrefix = "sudo -n ";
    } else if (cfg.sudoPassword) {
      sudoPrefix = "sudo -S -p '' ";
      useSudoStdin = true;
    } else {
      throw makeError("E_SSH_SUDO", {
        phase: "mint",
        detail: "Non-root user requires passwordless sudo or a sudo password to mint a server code.",
      });
    }

    const cliFlags = [mode, "--json", "--ttl", String(ttlSeconds), ...(urlOverride ? ["--url", shellQuote(urlOverride)] : [])].join(" ");
    const fallbackScript = [
      'const fs=require("node:fs"),http=require("node:http");',
      'const env={};for(const l of fs.readFileSync("/etc/anywhereai/core.env","utf8").split(/\\r?\\n/)){const i=l.indexOf("=");if(i>0)env[l.slice(0,i).trim()]=l.slice(i+1).trim();}',
      'const port=Number(env.AA_PORT||"8787"),tok=env.AA_ADMIN_TOKEN||"";',
      'if(!tok)throw new Error("missing AA_ADMIN_TOKEN");',
      'const post=(p,b,auth)=>new Promise((res,rej)=>{const d=JSON.stringify(b);const h={"content-type":"application/json","content-length":Buffer.byteLength(d)};if(auth)h.authorization="Bearer "+auth;const q=http.request({host:"127.0.0.1",port,path:p,method:"POST",headers:h,timeout:10000},r=>{let s="";r.on("data",c=>s+=c);r.on("end",()=>{let j=null;try{j=JSON.parse(s)}catch{}if(r.statusCode>=200&&r.statusCode<300&&j)res(j);else rej(new Error(s||String(r.statusCode)));});});q.on("error",rej);q.end(d);});',
      '(async()=>{',
      'const mode=process.env.AA_MINT_MODE||"both",ttl=Number(process.env.AA_MINT_TTL||"3600");',
      'const url=(process.env.AA_MINT_URL||env.AA_PUBLIC_URL||env.AA_ADVERTISE_URL||("http://"+(process.env.AA_MINT_IP||"127.0.0.1")+":"+port)).replace(/\\/+$/,"");',
      'const out={ok:true,mode,url,ttlSeconds:ttl};',
      'if(mode==="desktop"||mode==="both"){const r=await post("/api/v1/pairing",{role:"device",scope:"full",ttlSeconds:ttl,label:"agent mint"},tok);out.deviceCode=r.pairingCode;out.deepLink="anywhereai://connect?url="+encodeURIComponent(url)+"&code="+encodeURIComponent(r.pairingCode);}',
      'if(mode==="mobile"||mode==="both"){const r=await post("/api/v1/pairing",{role:"client",scope:"full",ttlSeconds:ttl,label:"agent mint"},tok);out.clientCode=r.pairingCode;}',
      'if(mode==="token"){const r=await post("/api/v1/pairing",{role:"client",scope:"full",ttlSeconds:300,label:"agent token"},tok);const j=await post("/api/v1/join",{code:r.pairingCode,deviceName:"Agent Client Token",platform:"web",appVersion:"0.1.5"});out.clientToken=j.deviceToken;out.deviceId=j.deviceId||"";delete out.ttlSeconds;}',
      'process.stdout.write(JSON.stringify(out)+"\\n");',
      '})().catch(e=>{console.error(e.message);process.exit(1);});',
    ].join("");

    const innerCmd = [
      `if [ -x /usr/local/bin/anywhereai-code ]; then ${sudoPrefix}/usr/local/bin/anywhereai-code ${cliFlags};`,
      `elif [ -x /opt/anywhereai/bin/anywhereai-code ]; then ${sudoPrefix}/opt/anywhereai/bin/anywhereai-code ${cliFlags};`,
      `else`,
      `  NBIN=$(if [ -x /opt/anywhereai/node/bin/node ]; then echo /opt/anywhereai/node/bin/node; else ls -1 /opt/anywhereai/runtime/node-*/bin/node 2>/dev/null | head -n 1 || true; fi); [ -x "$NBIN" ] || NBIN=$(command -v node);`,
      `  LIP=$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\\./ && $i ~ /^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$/) {print $i; exit}}' || echo 127.0.0.1);`,
      `  ${sudoPrefix}env AA_MINT_MODE=${shellQuote(mode)} AA_MINT_TTL=${shellQuote(String(ttlSeconds))} AA_MINT_URL=${shellQuote(urlOverride)} AA_MINT_IP="$LIP" "$NBIN" -e ${shellQuote(fallbackScript)};`,
      `fi`,
    ].join(" ");

    const res = await runCommand(sshBin, [...ctx.sshArgs, cfg.target, `sh -c ${shellQuote(innerCmd)}`], {
      env: ctx.env,
      detached: ctx.detached,
      stdinData: useSudoStdin ? cfg.sudoPassword + "\n" : null,
      timeoutMs: hooks.mintTimeoutMs || 30_000,
      secrets: cfg.secrets,
      signal: hooks.signal,
    });
    if (res.code !== 0) {
      throw makeError(classifySshError(res.stderr, res.stdout, "E_SSH_FAILED"), {
        phase: "mint",
        detail: scrubDiagnosticText(res.stderr.slice(-600) || res.stdout.slice(-600), cfg.secrets),
      });
    }
    const lines = res.stdout.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line.trim());
        if (parsed && parsed.ok === true && typeof parsed.url === "string") {
          return parsed;
        }
      } catch {
        /* keep scanning */
      }
    }
    throw makeError("E_MINT_NO_OUTPUT", {
      phase: "mint",
      detail: scrubDiagnosticText(res.stdout.slice(-500), cfg.secrets),
    });
  } finally {
    ctx.cleanup();
  }
}

function truncateMiddle(text, maxChars = 16_000) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return { text: s, truncated: false };
  const head = Math.floor(maxChars * 0.45);
  const tail = maxChars - head;
  return {
    text: `${s.slice(0, head)}\n... [truncated ${s.length - maxChars} chars] ...\n${s.slice(-tail)}`,
    truncated: true,
  };
}

/**
 * Execute an arbitrary shell command on a remote Linux server over SSH.
 * Reuses validateServerInput + createEphemeralSshContext (alias / keyFile / keyPaste / password / ssh-agent,
 * SSH_ASKPASS, 0600 ephemeral key cleanup, host-key change protection, and optional sudo -S / sudo -n).
 */
async function runSshCommand(input, hooks = {}) {
  throwIfAborted(hooks.signal, "ssh");
  const homeDir = hooks.homeDir || os.homedir();
  const sshBin = hooks.sshBin || "ssh";
  const command = String(input?.command ?? "").trim();
  if (!command) throw makeError("E_VALIDATION", { detail: "command is required" });

  const cfg = validateServerInput(input, homeDir);
  const hostCheck = await checkHostKeyFingerprint(cfg, hooks);
  if (hostCheck.status === "changed") {
    throw makeError("E_SSH_HOST_KEY_CHANGED", {
      phase: "ssh",
      detail: hostCheck.resetCommand,
      hostKey: hostCheck,
    });
  }

  const useSudo = input?.sudo === true;
  const timeoutSec = Math.max(5, Math.min(600, Number(input?.timeoutSec) || 60));
  const ctx = createEphemeralSshContext(cfg);
  try {
    let remoteCmd;
    let stdinData = null;
    if (useSudo) {
      if (cfg.sudoPassword) {
        remoteCmd = `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(command)} </dev/null; elif sudo -n true >/dev/null 2>&1; then sudo -n sh -c ${shellQuote(command)} </dev/null; else sudo -S -p '' sh -c ${shellQuote(command)}; fi`;
        stdinData = cfg.sudoPassword + "\n";
      } else {
        remoteCmd = `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(command)}; else sudo -n sh -c ${shellQuote(command)}; fi`;
      }
    } else {
      remoteCmd = `sh -c ${shellQuote(command)}`;
    }

    const res = await runCommand(sshBin, [...ctx.sshArgs, cfg.target, remoteCmd], {
      env: ctx.env,
      detached: ctx.detached,
      stdinData,
      timeoutMs: hooks.commandTimeoutMs || timeoutSec * 1000,
      secrets: cfg.secrets,
      signal: hooks.signal,
    });

    const out = truncateMiddle(res.stdout, 16_000);
    const err = truncateMiddle(res.stderr, 8_000);
    return {
      ok: res.code === 0,
      exitCode: res.code,
      target: cfg.target,
      stdout: out.text,
      stderr: err.text,
      truncated: out.truncated || err.truncated,
    };
  } finally {
    ctx.cleanup();
  }
}

/**
 * Upload a local file to a remote Linux server via SCP using the same SSH auth context
 * (supports alias, keyFile, keyPaste, password via SSH_ASKPASS, and ssh-agent).
 */
async function uploadFileToServer(input, hooks = {}) {
  throwIfAborted(hooks.signal, "scp");
  const homeDir = hooks.homeDir || os.homedir();
  const scpBin = hooks.scpBin || "scp";
  const rawLocal = String(input?.localPath ?? "").trim();
  const remotePath = String(input?.remotePath ?? "").trim();
  if (!rawLocal || !remotePath) {
    throw makeError("E_VALIDATION", { detail: "localPath and remotePath are required" });
  }
  const localPath = rawLocal.replace(/^~(?=[/\\]|$)/, homeDir);
  if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) {
    throw makeError("E_FILE_NOT_FOUND", { detail: `Local file not found: ${localPath}` });
  }
  const bytes = fs.statSync(localPath).size;

  const cfg = validateServerInput(input, homeDir);
  const hostCheck = await checkHostKeyFingerprint(cfg, hooks);
  if (hostCheck.status === "changed") {
    throw makeError("E_SSH_HOST_KEY_CHANGED", {
      phase: "scp",
      detail: hostCheck.resetCommand,
      hostKey: hostCheck,
    });
  }

  const timeoutSec = Math.max(10, Math.min(600, Number(input?.timeoutSec) || 120));
  const ctx = createEphemeralSshContext(cfg);
  try {
    // Translate ssh flags to scp flags: `-p <port>` -> `-P <port>`, `-l <user>` -> `-o User=<user>`.
    const scpArgs = [];
    for (let i = 0; i < ctx.sshArgs.length; i++) {
      const arg = ctx.sshArgs[i];
      if (arg === "-p" && i + 1 < ctx.sshArgs.length) {
        scpArgs.push("-P", ctx.sshArgs[++i]);
      } else if (arg === "-l" && i + 1 < ctx.sshArgs.length) {
        scpArgs.push("-o", `User=${ctx.sshArgs[++i]}`);
      } else {
        scpArgs.push(arg);
      }
    }

    const scpTarget =
      cfg.authMode === "alias"
        ? cfg.sshAlias
        : cfg.host.includes(":") && !cfg.host.startsWith("[")
          ? `${cfg.user}@[${cfg.host}]`
          : cfg.target;

    const res = await runCommand(scpBin, [...scpArgs, localPath, `${scpTarget}:${remotePath}`], {
      env: ctx.env,
      detached: ctx.detached,
      timeoutMs: hooks.uploadTimeoutMs || timeoutSec * 1000,
      secrets: cfg.secrets,
      signal: hooks.signal,
    });
    if (res.code !== 0) {
      throw makeError(classifySshError(res.stderr, res.stdout, "E_SSH_FAILED"), {
        phase: "scp",
        detail: truncateMiddle(res.stderr || res.stdout, 1000).text,
      });
    }
    return {
      ok: true,
      target: cfg.target,
      localPath,
      remotePath,
      bytes,
    };
  } finally {
    ctx.cleanup();
  }
}

module.exports = {
  DEFAULT_SERVER_INSTALLER_URL,
  DEFAULT_SERVER_BUNDLE_URL,
  isIpv4,
  isPrivateIpv4,
  isPublicIpv4,
  scrubSecrets,
  inspectKeyContent,
  inspectLocalKeyFile,
  validateServerInput,
  checkHostKeyFingerprint,
  classifySshError,
  probeServer,
  provisionServer,
  diagnoseServer,
  mintServerCode,
  runSshCommand,
  uploadFileToServer,
};
