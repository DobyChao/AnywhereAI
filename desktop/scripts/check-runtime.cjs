"use strict";

// Reject a cross-architecture, stale, or incomplete desktop runtime before electron-builder packs it.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Arch } = require("builder-util");

const REQUIRED_RUNTIME_PACKAGES = Object.freeze([
  "@anywhereai/core",
  "@anywhereai/node",
  "@anywhereai/docs",
  "@anywhereai/protocol",
  "@anywhereai/agents",
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-web-app",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-win32-process",
  "@deepseek-ai/dsh-sandbox-windows-acl",
  "@deepseek-ai/libreoffice-kit",
  "@xmldom/xmldom",
  "ds-bot",
  "playwright-core",
  "node-pty",
]);

function digestFile(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function collectRuntimeFiles(dir, baseDir = dir, out = new Map()) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectRuntimeFiles(full, baseDir, out);
    } else if (ent.isFile()) {
      if (ent.name.endsWith(".tsbuildinfo") || ent.name === ".DS_Store") continue;
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      out.set(rel, full);
    }
  }
  return out;
}

function assertDirTreeFresh(label, repoDir, runtimeDir) {
  if (!fs.existsSync(runtimeDir)) {
    throw new Error(
      `Desktop runtime is missing ${label} (${runtimeDir}). Run \`node desktop/scripts/runtime.mjs\` before packaging.`,
    );
  }
  if (!fs.existsSync(repoDir)) return;
  const repoFiles = collectRuntimeFiles(repoDir);
  if (repoFiles.size === 0) return;
  for (const [rel, repoFull] of repoFiles) {
    const rtFull = path.join(runtimeDir, rel);
    if (!fs.existsSync(rtFull)) {
      throw new Error(
        `Desktop runtime is missing ${label}/${rel}. Run \`node desktop/scripts/runtime.mjs\` before packaging.`,
      );
    }
    if (digestFile(repoFull) !== digestFile(rtFull)) {
      throw new Error(
        `Desktop runtime is stale (${label}/${rel}). Run \`node desktop/scripts/runtime.mjs\` before packaging.`,
      );
    }
  }
}

function findDanglingSymlinks(dir, rootDir = dir, found = []) {
  if (!fs.existsSync(dir)) return found;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      if (!fs.existsSync(full)) {
        found.push(path.relative(rootDir, full).replace(/\\/g, "/"));
      }
      continue;
    }
    if (ent.isDirectory()) {
      findDanglingSymlinks(full, rootDir, found);
    }
  }
  return found;
}

async function verifyDesktopRuntime(context, opts = {}) {
  const desktopDir = opts.desktopDir ?? path.join(__dirname, "..");
  const repoRoot = opts.repoRoot ?? path.join(desktopDir, "..");
  const runtimeDir = path.join(desktopDir, "runtime");
  const nmDir = path.join(runtimeDir, "node_modules");

  // The packaged app resolves @anywhereai/node under resources/runtime; forgetting to ship it makes every device
  // unloadable and the UI silently shows the local computer as offline. Guard the build config itself.
  const extra = context?.packager?.config?.extraResources ?? [];
  if (!extra.some((r) => r && r.from === "runtime")) {
    throw new Error(
      "Desktop build must include desktop/runtime as extraResources (device node + DSH host live there)",
    );
  }

  // Validate pinned DSH/ds-bot versions against desktop/runtime-package.json (single source of truth).
  const manifestPath = path.join(desktopDir, "runtime-package.json");
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : { dependencies: {} };
  const deps = manifest.dependencies || {};
  const expectedDsh = deps["@deepseek-ai/dsh"] || "0.2.2-rc.1";
  const expectedDsBot = deps["ds-bot"] || "0.3.8";

  for (const [pkgName, expectedVersion] of [
    ["@deepseek-ai/dsh", expectedDsh],
    ["@deepseek-ai/dsh-web-app", expectedDsh],
    ["ds-bot", expectedDsBot],
  ]) {
    const pkgJson = path.join(nmDir, pkgName, "package.json");
    if (!fs.existsSync(pkgJson) || JSON.parse(fs.readFileSync(pkgJson, "utf8")).version !== expectedVersion) {
      throw new Error(`Desktop installer requires pinned ${pkgName}@${expectedVersion}`);
    }
  }

  // Ensure every critical workspace & DSH JS/native dependency resolves in runtime/node_modules.
  for (const pkgName of REQUIRED_RUNTIME_PACKAGES) {
    const pkgJson = path.join(nmDir, pkgName, "package.json");
    if (!fs.existsSync(pkgJson)) {
      throw new Error(`Desktop runtime is missing required package: ${pkgName}`);
    }
  }

  if (!fs.existsSync(path.join(nmDir, "@anywhereai", "agents", "runtime", "host.mjs"))) {
    throw new Error("Desktop installer is missing the AnywhereAI DSH host");
  }
  if (!fs.existsSync(path.join(runtimeDir, "packages", "agents", "cordis.patch.yml"))) {
    throw new Error("Desktop runtime is missing packages/agents/cordis.patch.yml");
  }
  if (!fs.existsSync(path.join(runtimeDir, "packages", "core", "dist", "main.js"))) {
    throw new Error("Desktop runtime is missing packages/core/dist/main.js");
  }

  // Guard against stale runtime copies across ALL five workspace packages (not just barrel index.js files).
  for (const [label, repoSub, rtSub] of [
    ["core/dist", path.join(repoRoot, "server", "core", "dist"), path.join(runtimeDir, "packages", "core", "dist")],
    ["core/migrations", path.join(repoRoot, "server", "core", "migrations"), path.join(runtimeDir, "packages", "core", "migrations")],
    ["node/dist", path.join(repoRoot, "node", "dist"), path.join(runtimeDir, "packages", "node", "dist")],
    ["docs/dist", path.join(repoRoot, "packages", "docs", "dist"), path.join(runtimeDir, "packages", "docs", "dist")],
    ["protocol/dist", path.join(repoRoot, "packages", "protocol", "dist"), path.join(runtimeDir, "packages", "protocol", "dist")],
    ["agents/dist", path.join(repoRoot, "agents", "dist"), path.join(runtimeDir, "packages", "agents", "dist")],
    ["agents/runtime", path.join(repoRoot, "agents", "runtime"), path.join(runtimeDir, "packages", "agents", "runtime")],
  ]) {
    assertDirTreeFresh(label, repoSub, rtSub);
  }

  // Reject dangling symlinks inside desktop/runtime/node_modules (breaks macOS codesign / module loading).
  const dangling = findDanglingSymlinks(nmDir);
  if (dangling.length > 0) {
    throw new Error(
      `Desktop runtime contains ${dangling.length} dangling symlink(s): ${dangling.slice(0, 5).join(", ")}`,
    );
  }

  // Verify target-platform embedded-postgres binaries actually exist (not just an empty bin/ directory).
  const targetPlatform = context.electronPlatformName;
  const pgPlatform = targetPlatform === "win32" ? "windows" : targetPlatform;
  const targetArch = Arch[context.arch] || String(context.arch);
  const expected = `${pgPlatform}-${targetArch}`;
  const binExt = targetPlatform === "win32" ? ".exe" : "";
  const pgBinDir = path.join(nmDir, "@embedded-postgres", expected, "native", "bin");
  for (const binName of [`postgres${binExt}`, `initdb${binExt}`, `pg_ctl${binExt}`]) {
    const binPath = path.join(pgBinDir, binName);
    if (!fs.existsSync(binPath)) {
      throw new Error(
        `Desktop runtime needs ${expected} PostgreSQL binary (${binName}). Build on that target platform/architecture; refusing a broken installer.`,
      );
    }
    if (targetPlatform !== "win32" && process.platform !== "win32") {
      try {
        fs.accessSync(binPath, fs.constants.X_OK);
      } catch {
        throw new Error(`Desktop runtime PostgreSQL binary is not executable: ${binPath}`);
      }
    }
  }
}

async function checkRuntime(context) {
  return verifyDesktopRuntime(context);
}

checkRuntime.verifyDesktopRuntime = verifyDesktopRuntime;
module.exports = checkRuntime;
