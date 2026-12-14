#!/usr/bin/env node
/**
 * Generates `update-manifest.json` for GitHub Releases so every AnywhereAI client
 * (macOS, Linux AppImage/deb, Windows, Android, iOS, Web) and Desktop's Server Updater
 * can discover the latest version, release notes, platform install strategy, and exact
 * SHA-256 checksums — including through GitHub download mirrors with zero API rate limits.
 *
 * Usage:
 *   node ops/build-update-manifest.mjs \
 *     --dir collected \
 *     --tag v0.1.1 \
 *     --repo Fanzy27/AnywhereAI \
 *     --notes ops/release-notes.md \
 *     --migrations server/core/migrations \
 *     --out collected/update-manifest.json
 */
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))

export function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

export function normalizeTagAndVersion(rawTag, fallbackVersion = '0.1.1') {
  const cleaned = String(rawTag || '').trim()
  const verMatch = cleaned.replace(/^v/i, '')
  const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(verMatch)
    ? verMatch
    : String(fallbackVersion || '0.1.1').replace(/^v/i, '')
  const tag = cleaned.startsWith('v') ? cleaned : `v${version}`
  return { tag, version }
}

/** Extract concise user-facing release notes (strips trailing download table boilerplate when present). */
export function extractReleaseNotes(markdown, maxChars = 12_000) {
  const raw = String(markdown || '').replace(/\r\n/g, '\n').trim()
  if (!raw) return ''
  // Cut before the download table / 1-line server install section if present so in-app dialog stays clean.
  const cutRe = /\n---\s*\n+###\s+(?:Downloads|安装包下载|1-Line)/i
  const m = cutRe.exec(raw)
  const trimmed = (m ? raw.slice(0, m.index) : raw).trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}\n…` : trimmed
}

export function listMigrations(migrationsDir) {
  if (!migrationsDir || !existsSync(migrationsDir)) return []
  return readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
}

function inspectAsset(dir, filename, baseUrl, extra = {}) {
  const full = join(dir, filename)
  if (!existsSync(full)) return null
  const st = statSync(full)
  if (!st.isFile() || st.size <= 0) return null
  return {
    filename,
    url: `${baseUrl}/${encodeURIComponent(filename)}`,
    size: st.size,
    sha256: sha256File(full),
    ...extra,
  }
}

/** Canonical deterministic JSON representation of `update-manifest.json` (excluding signature fields) for Ed25519 signing. */
export function canonicalUpdateManifestPayload(manifest) {
  const sortDeep = (val) => {
    if (Array.isArray(val)) return val.map(sortDeep)
    if (val && typeof val === 'object') {
      const out = {}
      for (const k of Object.keys(val).sort()) {
        if (k === 'signature' || k === 'signatureAlg') continue
        out[k] = sortDeep(val[k])
      }
      return out
    }
    return val
  }
  return JSON.stringify(sortDeep(manifest))
}

export function buildUpdateManifest(opts = {}) {
  const dir = resolve(opts.dir || '.')
  const repo = String(opts.repo || process.env.AA_GITHUB_REPO || 'Fanzy27/AnywhereAI').trim()
  const rootPkgPath = join(REPO_ROOT, 'package.json')
  const rootPkg = existsSync(rootPkgPath) ? JSON.parse(readFileSync(rootPkgPath, 'utf8')) : {}
  const fallbackVersion = rootPkg.version || '0.1.2'
  const pkgWebMinNative = typeof rootPkg?.anywhereai?.webCompatMinNativeVersion === 'string'
    ? rootPkg.anywhereai.webCompatMinNativeVersion.trim()
    : ''
  const { tag, version } = normalizeTagAndVersion(opts.tag, fallbackVersion)
  const releaseUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`
  const baseUrl = String(
    opts.baseUrl || `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`,
  ).replace(/\/+$/, '')

  let releaseNotes = ''
  if (typeof opts.releaseNotes === 'string') {
    releaseNotes = extractReleaseNotes(opts.releaseNotes)
  } else if (opts.notesPath && existsSync(opts.notesPath)) {
    releaseNotes = extractReleaseNotes(readFileSync(opts.notesPath, 'utf8'))
  }

  const macArmDmg = inspectAsset(dir, 'AnywhereAI-mac-arm64.dmg', baseUrl)
  const macX64Dmg = inspectAsset(dir, 'AnywhereAI-mac-x64.dmg', baseUrl)
  const macArmZip = inspectAsset(dir, 'AnywhereAI-mac-arm64.zip', baseUrl, {
    strategy: 'in-app',
    installKind: 'swap',
    ...(macArmDmg ? { fallbackUrl: macArmDmg.url, fallbackFilename: macArmDmg.filename } : {}),
  })
  const macX64Zip = inspectAsset(dir, 'AnywhereAI-mac-x64.zip', baseUrl, {
    strategy: 'in-app',
    installKind: 'swap',
    ...(macX64Dmg ? { fallbackUrl: macX64Dmg.url, fallbackFilename: macX64Dmg.filename } : {}),
  })

  const linuxAppImage = inspectAsset(dir, 'AnywhereAI-linux-x64.AppImage', baseUrl, {
    strategy: 'in-app',
    installKind: 'swap',
  })
  const linuxDeb = inspectAsset(dir, 'AnywhereAI-linux-x64.deb', baseUrl, {
    strategy: 'remind',
  })
  const winExe = inspectAsset(dir, 'AnywhereAI-win-x64.exe', baseUrl, {
    strategy: 'in-app',
    installKind: 'installer',
    signed: opts.winSigned === true,
  })
  const androidApk = inspectAsset(dir, 'AnywhereAI-android.apk', baseUrl, {
    strategy: 'in-app',
    installKind: 'apk',
  })

  const platforms = {}
  if (macArmZip) platforms['darwin-arm64'] = macArmZip
  else if (macArmDmg) platforms['darwin-arm64'] = { ...macArmDmg, strategy: 'remind' }

  if (macX64Zip) platforms['darwin-x64'] = macX64Zip
  else if (macX64Dmg) platforms['darwin-x64'] = { ...macX64Dmg, strategy: 'remind' }

  if (linuxAppImage) platforms['linux-x64-appimage'] = linuxAppImage
  if (linuxDeb) platforms['linux-x64-deb'] = linuxDeb
  if (winExe) platforms['win32-x64'] = winExe
  if (androidApk) platforms['android'] = androidApk

  const iosTestFlightUrl = String(opts.iosTestFlightUrl || process.env.AA_IOS_TESTFLIGHT_URL || '').trim()
  platforms['ios'] = {
    strategy: 'remind',
    url: iosTestFlightUrl || releaseUrl,
    ...(iosTestFlightUrl ? { testFlightUrl: iosTestFlightUrl } : {}),
    releaseUrl,
  }

  const serverX64 = inspectAsset(dir, 'anywhereai-server-linux-x64.tar.gz', baseUrl)
  const serverArm64 = inspectAsset(dir, 'anywhereai-server-linux-arm64.tar.gz', baseUrl)
  const upgradeScript = inspectAsset(dir, 'upgrade-server.sh', baseUrl)
  const installScript = inspectAsset(dir, 'install-server.sh', baseUrl)
  const migrations = listMigrations(opts.migrationsDir ?? join(REPO_ROOT, 'server/core/migrations'))

  const server = {
    ...(serverX64 ? { 'linux-x64': serverX64 } : {}),
    ...(serverArm64 ? { 'linux-arm64': serverArm64 } : {}),
    ...(upgradeScript ? { upgradeScript } : {}),
    ...(installScript ? { installScript } : {}),
    migrationCount: migrations.length,
    latestMigration: migrations.length > 0 ? migrations[migrations.length - 1] : null,
  }

  const webBundleMetaPath = join(dir, 'anywhereai-web-bundle.meta.json')
  let webBundleMeta = null
  if (existsSync(webBundleMetaPath)) {
    try {
      webBundleMeta = JSON.parse(readFileSync(webBundleMetaPath, 'utf8'))
    } catch {
      webBundleMeta = null
    }
  }
  const defaultMinNative = (() => {
    if (pkgWebMinNative) return pkgWebMinNative
    const m = /^(\d+)\.(\d+)\./.exec(version)
    return m ? `${Number(m[1])}.${Number(m[2])}.0` : version
  })()
  const webOnlyRelease = Boolean(
    opts.webOnly === true ||
    webBundleMeta?.webOnly === true ||
    rootPkg?.anywhereai?.webOnlyRelease === true,
  )
  const webBundle = inspectAsset(dir, 'anywhereai-web-bundle.tar.gz', baseUrl, {
    strategy: 'hot-reload',
    webVersion: typeof webBundleMeta?.webVersion === 'string' && webBundleMeta.webVersion.trim()
      ? webBundleMeta.webVersion.trim()
      : version,
    minNativeVersion: typeof webBundleMeta?.minNativeVersion === 'string' && webBundleMeta.minNativeVersion.trim()
      ? webBundleMeta.minNativeVersion.trim()
      : (opts.webMinNativeVersion || defaultMinNative),
    signed: Boolean(webBundleMeta?.signed),
    ...(webOnlyRelease ? { webOnly: true } : {}),
  })

  const manifest = {
    schemaVersion: 1,
    version,
    tag,
    publishedAt: opts.publishedAt || new Date().toISOString(),
    repo,
    releaseUrl,
    releaseNotes,
    platforms,
    ...(webBundle ? { webBundle } : {}),
    server,
  }

  const signKeyPem = String(opts.signKeyPem || process.env.AA_RELEASE_SIGN_KEY || process.env.AA_WEB_BUNDLE_SIGN_KEY || '').trim()
  if (signKeyPem) {
    const sig = cryptoSign(null, Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'), signKeyPem)
    manifest.signatureAlg = 'ed25519'
    manifest.signature = sig.toString('base64')
  }

  return manifest
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const argv = process.argv.slice(2)
  let dir = '.'
  let tag = ''
  let repo = process.env.AA_GITHUB_REPO || 'Fanzy27/AnywhereAI'
  let notesPath = join(REPO_ROOT, 'ops/release-notes.md')
  let migrationsDir = join(REPO_ROOT, 'server/core/migrations')
  let outPath = ''
  let baseUrl = ''
  let webOnly = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir' && argv[i + 1]) dir = argv[++i]
    else if (a === '--tag' && argv[i + 1]) tag = argv[++i]
    else if (a === '--repo' && argv[i + 1]) repo = argv[++i]
    else if (a === '--notes' && argv[i + 1]) notesPath = argv[++i]
    else if (a === '--migrations' && argv[i + 1]) migrationsDir = argv[++i]
    else if (a === '--base-url' && argv[i + 1]) baseUrl = argv[++i]
    else if (a === '--out' && argv[i + 1]) outPath = argv[++i]
    else if (a === '--web-only') webOnly = true
    else if (a === '--keygen') {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519')
      console.log('# Store AA_RELEASE_SIGN_KEY in GitHub Repository Secrets:')
      console.log(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
      console.log('# Pin PINNED_RELEASE_PUBLIC_KEY_PEM in desktop/src/release-config.cjs, server/core/src/http/updateManifest.ts, and ops/server-upgrader-daemon.mjs:')
      console.log(publicKey.export({ type: 'spki', format: 'pem' }).toString())
      process.exit(0)
    }
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node ops/build-update-manifest.mjs --dir <collected> --tag <vX.Y.Z> [--repo owner/repo] [--notes path] [--migrations path] [--base-url url] [--out path]')
      process.exit(0)
    }
  }

  const manifest = buildUpdateManifest({
    dir,
    tag,
    repo,
    notesPath,
    migrationsDir,
    ...(baseUrl ? { baseUrl } : {}),
    ...(webOnly ? { webOnly: true } : {}),
  })
  const json = JSON.stringify(manifest, null, 2) + '\n'
  if (outPath) {
    writeFileSync(resolve(outPath), json, 'utf8')
    console.error(`[build-update-manifest] wrote ${outPath} (v${manifest.version}, platforms=${Object.keys(manifest.platforms).join(',')})`)
  } else {
    process.stdout.write(json)
  }
}
