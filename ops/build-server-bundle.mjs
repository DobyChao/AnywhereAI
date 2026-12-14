#!/usr/bin/env node
/**
 * Unified AnywhereAI Server Bundle Packager (Core + Web UI + Chief Super Agent + Monitor).
 *
 * Produces a single tarball `anywhereai-server-linux-<arch>.tar.gz` ready for one-line install via `install-server.sh`.
 * When `--install-deps` is passed on a matching Linux x64/arm64 build host (e.g. GitHub Actions), production
 * dependencies and embedded PostgreSQL binaries are pre-installed inside the tarball so end-user servers never need
 * `npm ci`, registry access, or high RAM during installation.
 *
 * Usage:
 *   node ops/build-server-bundle.mjs [--arch x64|arm64] [--install-deps] [--out ./dist] [--no-web] [--keep-stage]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pruneServerNodeModules, verifyServerBundleIntegrity } from './verify-server-bundle.mjs'

const platform = fileURLToPath(new URL('../', import.meta.url))
const argv = process.argv.slice(2)

let arch = process.arch === 'arm64' ? 'arm64' : 'x64'
let installDeps = false
let includeWeb = true
let keepStage = false
let outDir = join(platform, 'dist')

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--arch' && argv[i + 1]) arch = argv[++i]
  else if (a.startsWith('--arch=')) arch = a.slice('--arch='.length)
  else if (a === '--install-deps') installDeps = true
  else if (a === '--no-web') includeWeb = false
  else if (a === '--keep-stage') keepStage = true
  else if (a === '--out' && argv[i + 1]) outDir = resolve(argv[++i])
  else if (a.startsWith('--out=')) outDir = resolve(a.slice('--out='.length))
  else if (a === '-h' || a === '--help') {
    console.log('Usage: node ops/build-server-bundle.mjs [--arch x64|arm64] [--install-deps] [--out ./dist] [--no-web] [--keep-stage]')
    process.exit(0)
  } else {
    console.error(`Unknown argument: ${a}`)
    process.exit(2)
  }
}

if (!['x64', 'arm64'].includes(arch)) {
  console.error(`Unsupported arch: ${arch} (expected x64 or arm64)`)
  process.exit(2)
}

const rootPkg = JSON.parse(readFileSync(join(platform, 'package.json'), 'utf8'))
const version = rootPkg.version || '0.1.0'

const requiredBuilds = [
  ['core', 'server/core'],
  ['docs', 'packages/docs'],
  ['protocol', 'packages/protocol'],
  ['node', 'node'],
  ['agents', 'agents'],
]

for (const [name, rel] of requiredBuilds) {
  const distPath = join(platform, rel, 'dist')
  if (!existsSync(distPath)) {
    console.error(`Missing build output for ${name}: ${distPath}. Run \`npm run build\` first.`)
    process.exit(1)
  }
}
if (includeWeb && !existsSync(join(platform, 'web', 'dist', 'index.html'))) {
  console.error('Missing web build output: web/dist/index.html. Run `(cd web && npm run build)` first (or pass --no-web).')
  process.exit(1)
}

const stage = mkdtempSync(join(tmpdir(), `aa-server-bundle-${arch}-`))
chmodSync(stage, 0o755)

try {
  const packagesDir = join(stage, 'packages')
  mkdirSync(packagesDir, { recursive: true })

  for (const [name, rel] of requiredBuilds) {
    const dest = join(packagesDir, name)
    mkdirSync(dest, { recursive: true })
    cpSync(join(platform, rel, 'dist'), join(dest, 'dist'), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(platform, rel, 'package.json'), 'utf8'))
    delete manifest.devDependencies
    delete manifest.scripts
    delete manifest.optionalDependencies
    // Server bundle doesn't run local Claude Agent SDK subprocesses on the hub host; keep server lean.
    if (name === 'node' && manifest.dependencies) {
      delete manifest.dependencies['@anthropic-ai/claude-agent-sdk']
      delete manifest.dependencies['node-pty']
    }
    writeFileSync(join(dest, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    if (name === 'core') {
      cpSync(join(platform, rel, 'migrations'), join(dest, 'migrations'), { recursive: true })
    }
    if (name === 'agents') {
      cpSync(join(platform, rel, 'runtime'), join(dest, 'runtime'), { recursive: true })
      const patchFile = join(platform, rel, 'cordis.patch.yml')
      if (existsSync(patchFile)) cpSync(patchFile, join(dest, 'cordis.patch.yml'))
    }
  }

  // Copy server runtime manifest & helper ops scripts
  cpSync(join(platform, 'ops', 'server-runtime-package.json'), join(stage, 'package.json'))
  const serverLock = join(platform, 'ops', 'server-runtime-package-lock.json')
  if (existsSync(serverLock)) {
    cpSync(serverLock, join(stage, 'package-lock.json'))
  }

  if (includeWeb) {
    cpSync(join(platform, 'web', 'dist'), join(stage, 'web'), { recursive: true })
  }
  if (existsSync(join(platform, 'skills'))) {
    cpSync(join(platform, 'skills'), join(stage, 'skills'), { recursive: true })
  }

  const opsDest = join(stage, 'ops')
  mkdirSync(opsDest, { recursive: true })
  for (const f of ['provision-monitor.mjs', 'upgrade-server.sh', 'server-upgrader-daemon.mjs', 'anywhereai-core.service', 'anywhereai-chief.service', 'anywhereai-upgrader.service', 'nginx-anywhereai.conf']) {
    const src = join(platform, 'ops', f)
    if (existsSync(src)) {
      cpSync(src, join(opsDest, f))
      if (f.endsWith('.sh') || f === 'server-upgrader-daemon.mjs') chmodSync(join(opsDest, f), 0o755)
    }
  }

  let preinstalled = false
  if (installDeps) {
    // CRITICAL: Always pass `--include=optional` AND `--libc=glibc` alongside `--os=linux --cpu=<arch>`.
    // Without `--libc=glibc`, npm treats target libc as `null` and silently skips glibc native optionalDependencies
    // such as `node-addon-require-builtin-linux-<arch>-gnu` (causing Chief DSH to crash on boot).
    const installArgs = existsSync(join(stage, 'package-lock.json'))
      ? ['ci', '--omit=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--os=linux', `--cpu=${arch}`, '--libc=glibc']
      : ['install', '--omit=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--os=linux', `--cpu=${arch}`, '--libc=glibc']
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...installArgs], { cwd: stage, stdio: 'inherit' })
    } else {
      execFileSync('npm', installArgs, { cwd: stage, stdio: 'inherit' })
    }

    const nmDir = join(stage, 'node_modules')
    const pgPkgDir = join(nmDir, '@embedded-postgres', `linux-${arch}`)
    const pgHydrate = join(pgPkgDir, 'scripts', 'hydrate-symlinks.js')
    if (existsSync(pgHydrate)) {
      execFileSync(process.execPath, [pgHydrate], { cwd: stage, stdio: 'inherit' })
    }
    pruneServerNodeModules(nmDir, arch)

    // Restore executable bits for prebuilt helper binaries skipped by `--ignore-scripts`.
    const execCandidates = [
      join(nmDir, '@vscode', `ripgrep-linux-${arch}`, 'bin', 'rg'),
      join(nmDir, '@deepseek-ai', `node-addon-system-linux-${arch}`, 'bin', 'landlock-run'),
      join(nmDir, 'node-pty', 'prebuilds', `linux-${arch}`, 'spawn-helper'),
      join(nmDir, '@deepseek-ai', 'dsh-subprocess-local', 'node_modules', 'node-pty', 'prebuilds', `linux-${arch}`, 'spawn-helper'),
    ]
    const pgBinDir = join(nmDir, '@embedded-postgres', `linux-${arch}`, 'native', 'bin')
    if (existsSync(pgBinDir)) {
      for (const ent of readdirSync(pgBinDir, { withFileTypes: true })) {
        if (ent.isFile()) execCandidates.push(join(pgBinDir, ent.name))
      }
    }
    for (const binPath of execCandidates) {
      if (existsSync(binPath)) chmodSync(binPath, 0o755)
    }

    // Exhaustive build-time verification: never ship a tarball missing Postgres, Chief DSH JS deps,
    // Cordis bundle plugins, or Linux native bindings.
    const verified = verifyServerBundleIntegrity(stage, arch)
    console.error(`[build-server-bundle] verified linux-${arch} bundle (${verified.stats.pkgCount} packages, ${verified.stats.scannedJsFiles} JS files scanned, 0 issues)`)
    preinstalled = true
  }

  const manifest = {
    name: 'anywhereai-server',
    version,
    platform: 'linux',
    arch,
    builtAt: new Date().toISOString(),
    preinstalled,
    components: ['core', ...(includeWeb ? ['web'] : []), 'chief', 'node', 'monitor'],
  }
  writeFileSync(join(stage, 'RELEASE_MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n')

  mkdirSync(outDir, { recursive: true })
  const tarballName = `anywhereai-server-linux-${arch}.tar.gz`
  const tarballPath = join(outDir, tarballName)
  const tarArgs = process.platform === 'darwin'
    ? ['--no-xattrs', '--no-mac-metadata', '-czf', tarballPath, '-C', stage, '.']
    : ['-czf', tarballPath, '-C', stage, '.']
  execFileSync('tar', tarArgs, {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })

  const hash = createHash('sha256').update(readFileSync(tarballPath)).digest('hex')
  writeFileSync(`${tarballPath}.sha256`, `${hash}  ${tarballName}\n`)

  const sizeMb = (statSync(tarballPath).size / (1024 * 1024)).toFixed(1)
  console.log(JSON.stringify({ ok: true, tarball: tarballPath, sha256: hash, sizeMb: Number(sizeMb), arch, preinstalled }))
} finally {
  if (!keepStage) {
    rmSync(stage, { recursive: true, force: true })
  } else {
    console.error(`[build-server-bundle] kept staging dir: ${stage}`)
  }
}
