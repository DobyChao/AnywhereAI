// Verifies the packaged macOS .app (and .dmg if built) contains valid icon.icns, Info.plist metadata,
// web/node/core/agents resources, matching-arch thinned embedded-postgres & native addons, zero dangling symlinks,
// and a valid code signature.
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { isFatMachO } = require("./pg-dedupe.cjs");

function findNodeAddon(dir) {
  if (!existsSync(dir)) return false;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isFile() && ent.name.endsWith(".node")) return true;
    if (ent.isDirectory() && findNodeAddon(full)) return true;
  }
  return false;
}

function findDanglingSymlinks(dir, rootDir = dir, found = []) {
  if (!existsSync(dir)) return found;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      if (!existsSync(full)) {
        found.push(relative(rootDir, full));
      }
      continue;
    }
    if (ent.isDirectory()) findDanglingSymlinks(full, rootDir, found);
  }
  return found;
}

function findFatMachOFiles(dir, rootDir = dir, found = []) {
  if (!existsSync(dir)) return found;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      findFatMachOFiles(full, rootDir, found);
    } else if (st.isFile() && st.size > 4096 && isFatMachO(full)) {
      found.push(relative(rootDir, full));
    }
  }
  return found;
}

function isExecutable(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function verifyMacPackage(opts = {}) {
  const desktopDir = opts.desktopDir ?? fileURLToPath(new URL("../", import.meta.url));
  const distDir = opts.distDir ?? join(desktopDir, "dist");
  const requireDmg = opts.requireDmg === true;
  const requireZip = opts.requireZip === true;
  const requireStapled = opts.requireStapled === true;
  const skipIconutil = opts.skipIconutil === true;
  const skipCodesign = opts.skipCodesign === true;
  const silent = opts.silent === true;
  const expectedVersion =
    opts.expectedVersion ??
    (() => {
      const pkgPath = join(desktopDir, "package.json");
      return existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")).version : undefined;
    })();

  let arch = opts.arch ?? null;
  if (!arch) {
    const hostArch = process.arch === "arm64" ? "arm64" : "x64";
    if (existsSync(join(distDir, `mac-${hostArch}`, "AnywhereAI.app"))) {
      arch = hostArch;
    } else if (existsSync(join(distDir, "mac-arm64", "AnywhereAI.app"))) {
      arch = "arm64";
    } else if (existsSync(join(distDir, "mac-x64", "AnywhereAI.app")) || existsSync(join(distDir, "mac", "AnywhereAI.app"))) {
      arch = "x64";
    } else {
      arch = hostArch;
    }
  }

  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!silent) {
      console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
    }
  };

  const appCandidates = [
    join(distDir, `mac-${arch}`, "AnywhereAI.app"),
    ...(arch === "x64" ? [join(distDir, "mac", "AnywhereAI.app")] : []),
  ];
  const appPath = opts.appPath ?? appCandidates.find((p) => existsSync(p)) ?? appCandidates[0];
  check("macOS .app bundle exists", existsSync(appPath), appPath);

  if (!existsSync(appPath)) {
    return { ok: false, checks, arch, appPath };
  }

  const contentsDir = join(appPath, "Contents");
  const resourcesDir = join(contentsDir, "Resources");

  // 1. Verify Info.plist metadata (CFBundleIconFile, CFBundleShortVersionString, anywhereai URL scheme)
  const plistPath = join(contentsDir, "Info.plist");
  let plist = null;
  if (existsSync(plistPath)) {
    try {
      const raw = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
        encoding: "utf8",
      });
      plist = JSON.parse(raw);
    } catch (err) {
      if (!silent) console.error("Failed to parse Info.plist:", err.message);
    }
  }
  const iconFileProp = typeof plist?.CFBundleIconFile === "string" ? plist.CFBundleIconFile.trim() : "";
  check("Info.plist has CFBundleIconFile", iconFileProp.length > 0, `CFBundleIconFile=${JSON.stringify(iconFileProp)}`);

  if (expectedVersion) {
    const bundleVer = typeof plist?.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString.trim() : "";
    check(
      "Info.plist CFBundleShortVersionString matches desktop/package.json",
      bundleVer === expectedVersion,
      `got=${JSON.stringify(bundleVer)} expected=${JSON.stringify(expectedVersion)}`,
    );
  }

  const schemes = Array.isArray(plist?.CFBundleURLTypes)
    ? plist.CFBundleURLTypes.flatMap((t) => (Array.isArray(t?.CFBundleURLSchemes) ? t.CFBundleURLSchemes : []))
    : [];
  check(
    "Info.plist registers anywhereai:// URL scheme",
    schemes.includes("anywhereai"),
    `schemes=[${schemes.join(", ")}]`,
  );

  const expectedPlistIcon = iconFileProp.endsWith(".icns") ? iconFileProp : `${iconFileProp}.icns`;
  const icnsPath = join(resourcesDir, "icon.icns");
  check(
    "Contents/Resources/icon.icns exists and matches CFBundleIconFile",
    existsSync(icnsPath) &&
      statSync(icnsPath).size > 0 &&
      Boolean(iconFileProp) &&
      existsSync(join(resourcesDir, expectedPlistIcon)),
    existsSync(icnsPath) ? `${statSync(icnsPath).size} bytes` : "missing",
  );

  // 2. Validate icon.icns via iconutil -c iconset in isolated temp dir
  if (!skipIconutil) {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "aa-verify-icns-")));
    try {
      const iconsetDir = join(tmp, "icon.iconset");
      let iconsetFiles = [];
      let iconutilOk = false;
      try {
        execFileSync("iconutil", ["-c", "iconset", icnsPath, "-o", iconsetDir], {
          stdio: "pipe",
        });
        iconsetFiles = readdirSync(iconsetDir).filter((f) => f.endsWith(".png"));
        iconutilOk = iconsetFiles.length >= 6 && iconsetFiles.includes("icon_512x512@2x.png");
      } catch (err) {
        if (!silent) console.error("iconutil failed:", err.stderr?.toString?.() || err.message);
      }
      check(
        "iconutil -c iconset extracts valid PNG layers",
        iconutilOk,
        `${iconsetFiles.length} layers (${iconsetFiles.slice(0, 4).join(", ")}${iconsetFiles.length > 4 ? ", …" : ""})`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  const runtimeDir = join(resourcesDir, "runtime");
  const nmDir = join(runtimeDir, "node_modules");

  // 3. Verify embedded-postgres darwin-<arch> binaries are executable and thinned to single-arch
  const pgNativeDir = join(nmDir, "@embedded-postgres", `darwin-${arch}`, "native");
  const pgBinDir = join(pgNativeDir, "bin");
  const postgresBin = join(pgBinDir, "postgres");
  const initdbBin = join(pgBinDir, "initdb");
  check(
    `embedded-postgres darwin-${arch} binaries executable`,
    isExecutable(postgresBin) && isExecutable(initdbBin),
    postgresBin,
  );
  const fatPgFiles = findFatMachOFiles(pgNativeDir);
  check(
    `embedded-postgres darwin-${arch} binaries thinned to single arch`,
    existsSync(pgNativeDir) && fatPgFiles.length === 0,
    fatPgFiles.length === 0 ? "0 fat Mach-O files" : `leftover fat files: ${fatPgFiles.slice(0, 5).join(", ")}`,
  );

  // 4. Verify core web, workspace packages, DSH/ds-bot & darwin-<arch> native helpers
  check("packaged web/index.html exists", existsSync(join(resourcesDir, "web", "index.html")));
  check(
    "packaged runtime workspace entries exist (core/node/agents/migrations/cordis.patch.yml)",
    existsSync(join(runtimeDir, "packages", "node", "dist", "index.js")) &&
      existsSync(join(runtimeDir, "packages", "core", "dist", "index.js")) &&
      existsSync(join(runtimeDir, "packages", "core", "dist", "main.js")) &&
      existsSync(join(runtimeDir, "packages", "core", "migrations")) &&
      existsSync(join(runtimeDir, "packages", "agents", "runtime", "host.mjs")) &&
      existsSync(join(runtimeDir, "packages", "agents", "cordis.patch.yml")),
  );
  const requiredPkgs = [
    "@anywhereai/core",
    "@anywhereai/node",
    "@anywhereai/docs",
    "@anywhereai/protocol",
    "@anywhereai/agents",
    "@deepseek-ai/dsh",
    "@deepseek-ai/dsh-web-app",
    "ds-bot",
  ];
  const missingPkgs = requiredPkgs.filter((p) => !existsSync(join(nmDir, p, "package.json")));
  check(
    "packaged runtime required packages resolve",
    missingPkgs.length === 0,
    missingPkgs.length === 0 ? `${requiredPkgs.length} packages OK` : `missing: ${missingPkgs.join(", ")}`,
  );

  const ptyNode = join(nmDir, "node-pty", "prebuilds", `darwin-${arch}`, "pty.node");
  const ptyHelper = join(nmDir, "node-pty", "prebuilds", `darwin-${arch}`, "spawn-helper");
  const rgBin = join(nmDir, "@vscode", `ripgrep-darwin-${arch}`, "bin", "rg");
  const requireBuiltinDir = join(nmDir, `node-addon-require-builtin-darwin-${arch}`);
  check(
    `packaged darwin-${arch} native helpers ready (node-pty, ripgrep, require-builtin)`,
    existsSync(ptyNode) && isExecutable(ptyHelper) && isExecutable(rgBin) && findNodeAddon(requireBuiltinDir),
    `pty=${existsSync(ptyNode)} helper=${isExecutable(ptyHelper)} rg=${isExecutable(rgBin)} builtin=${findNodeAddon(requireBuiltinDir)}`,
  );

  // 5. Verify zero dangling symlinks across packaged runtime/node_modules
  const dangling = findDanglingSymlinks(nmDir);
  check(
    "packaged runtime has zero dangling symlinks",
    dangling.length === 0,
    dangling.length === 0 ? "0 dangling" : `dangling: ${dangling.slice(0, 5).join(", ")}`,
  );

  // 6. Verify macOS code signature (both Developer ID and clean ad-hoc builds pass --verify --deep --strict)
  if (!skipCodesign && process.platform === "darwin") {
    let csOk = false;
    let csDetail = "valid";
    try {
      execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=1", appPath], {
        stdio: "pipe",
      });
      csOk = true;
    } catch (err) {
      csDetail = (err.stderr?.toString?.() || err.message || "codesign verify failed").trim().split("\n")[0];
    }
    check("macOS .app passes codesign --verify --deep --strict", csOk, csDetail);
  }

  if (requireStapled && process.platform === "darwin") {
    let stapleOk = false;
    let stapleDetail = "valid";
    try {
      execFileSync("xcrun", ["stapler", "validate", appPath], { stdio: "pipe" });
      stapleOk = true;
    } catch (err) {
      stapleDetail = (err.stderr?.toString?.() || err.message || "stapler validate failed").trim().split("\n")[0];
    }
    check("macOS .app has stapled Apple notarization ticket", stapleOk, stapleDetail);
  }

  // 7. Verify .dmg if built (or required)
  const dmgCandidates = existsSync(distDir)
    ? readdirSync(distDir)
        .filter((f) => f.endsWith(".dmg"))
        .filter((f) => (arch === "arm64" ? f.includes("arm64") : !f.includes("arm64") || f.includes("x64")))
        .sort((a, b) => {
          const aVer = expectedVersion && a.includes(expectedVersion) ? 1 : 0;
          const bVer = expectedVersion && b.includes(expectedVersion) ? 1 : 0;
          return bVer - aVer || a.localeCompare(b);
        })
    : [];
  if (dmgCandidates.length > 0 || requireDmg) {
    const dmgPath = dmgCandidates[0] ? join(distDir, dmgCandidates[0]) : join(distDir, `AnywhereAI-*-${arch}.dmg`);
    let dmgOk = false;
    let dmgDetail = "missing";
    if (dmgCandidates[0] && existsSync(dmgPath) && statSync(dmgPath).size > 0) {
      try {
        execFileSync("hdiutil", ["verify", dmgPath], { stdio: "pipe" });
        dmgOk = true;
        dmgDetail = `${dmgCandidates[0]} (${statSync(dmgPath).size} bytes)`;
      } catch (err) {
        dmgDetail = `hdiutil verify failed: ${err.stderr?.toString?.() || err.message}`;
      }
    }
    check("macOS .dmg artifact verified", dmgOk, dmgDetail);
  }

  // 8. Verify .zip update archive if built (or required)
  const zipCandidates = existsSync(distDir)
    ? readdirSync(distDir)
        .filter((f) => f.endsWith(".zip"))
        .filter((f) => (arch === "arm64" ? f.includes("arm64") : !f.includes("arm64") || f.includes("x64")))
        .sort((a, b) => {
          const aVer = expectedVersion && a.includes(expectedVersion) ? 1 : 0;
          const bVer = expectedVersion && b.includes(expectedVersion) ? 1 : 0;
          return bVer - aVer || a.localeCompare(b);
        })
    : [];
  if (zipCandidates.length > 0 || requireZip) {
    const zipPath = zipCandidates[0] ? join(distDir, zipCandidates[0]) : join(distDir, `AnywhereAI-*-${arch}-mac.zip`);
    let zipOk = false;
    let zipDetail = "missing";
    if (zipCandidates[0] && existsSync(zipPath) && statSync(zipPath).size > 0) {
      try {
        const listing = execFileSync("unzip", ["-l", zipPath, "AnywhereAI.app/Contents/Info.plist"], {
          encoding: "utf8",
          stdio: "pipe",
          maxBuffer: 64 * 1024 * 1024,
        });
        if (listing.includes("AnywhereAI.app/Contents/Info.plist")) {
          zipOk = true;
          zipDetail = `${zipCandidates[0]} (${statSync(zipPath).size} bytes)`;
        } else {
          zipDetail = `${zipCandidates[0]} missing AnywhereAI.app/Contents/Info.plist`;
        }
      } catch (err) {
        zipDetail = `unzip -l failed: ${err.stderr?.toString?.() || err.message}`;
      }
    }
    check("macOS .zip update archive verified", zipOk, zipDetail);
  }

  const ok = checks.every((c) => c.ok);
  return { ok, checks, arch, appPath };
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const argv = process.argv.slice(2);
  let arch = null;
  let requireDmg = false;
  let requireZip = false;
  let requireStapled = false;
  let skipCodesign = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--arch" && argv[i + 1]) {
      arch = argv[++i];
    } else if (argv[i].startsWith("--arch=")) {
      arch = argv[i].slice("--arch=".length);
    } else if (argv[i] === "--require-dmg") {
      requireDmg = true;
    } else if (argv[i] === "--require-zip") {
      requireZip = true;
    } else if (argv[i] === "--require-stapled") {
      requireStapled = true;
    } else if (argv[i] === "--skip-codesign") {
      skipCodesign = true;
    }
  }
  const result = verifyMacPackage({ arch, requireDmg, requireZip, requireStapled, skipCodesign });
  const passed = result.checks.filter((c) => c.ok).length;
  console.log(`\n${passed}/${result.checks.length} package checks passed`);
  process.exit(result.ok ? 0 : 1);
}
