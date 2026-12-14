/**
 * Dev/test Postgres: embedded-postgres (MIT, real PostgreSQL 16 binaries). Own work.
 * Evaluated against PGlite (see README): PGlite is single-connection WASM PG18 without pgvector in its Node exports, so it cannot
 * exercise row locks / concurrent transactions / LISTEN across connections; embedded-postgres can, and keeps migrations identical to production.
 */
import EmbeddedPostgres from 'embedded-postgres'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, open, rm, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFileAtomic } from '../util/atomic.ts'

export interface EmbeddedDb { url: string; port: number; dir: string; stop(): Promise<void> }

export interface StartEmbeddedOptions {
  dir?: string
  port?: number
  keep?: boolean
  /** @internal Start/stop PostgreSQL via `pg_ctl` (enabled by default on Windows so Administrator tokens drop privileges cleanly). */
  usePgCtl?: boolean
}

export interface PgBinaries {
  postgres: string
  pg_ctl: string
  initdb: string
}

export interface PgCtlResult {
  code: number | null
  signal: NodeJS.Signals | null
  output: string
  timedOut: boolean
}

const PG_ENV_CLEAR_SET = new Set([
  'PGDATA', 'PGPORT', 'PGHOST', 'PGHOSTADDR', 'PGOPTIONS',
  'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', 'PGUSER', 'PGDATABASE', 'PGSSLMODE',
])

export function buildPgCtlEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (!PG_ENV_CLEAR_SET.has(k.toUpperCase())) env[k] = v
  }
  env.LC_MESSAGES = 'C'
  return env
}

export function normalizeEmbeddedPgError(phase: 'initialise' | 'start', err: unknown, logTail: string): Error {
  const trimmedLog = logTail.trim().slice(-1500)
  if (err instanceof Error) {
    const msg = err.message.trim()
    if (!msg) {
      return new Error(
        trimmedLog
          ? `embedded PostgreSQL ${phase} failed: ${trimmedLog}`
          : `embedded PostgreSQL ${phase} failed with empty error`,
        { cause: err },
      )
    }
    if (trimmedLog && !msg.includes(trimmedLog.slice(0, 80))) {
      return new Error(`${msg}\n${trimmedLog}`, { cause: err })
    }
    return err
  }
  const detail = err !== undefined && err !== null ? String(err).trim() : ''
  const parts = [detail, trimmedLog].filter(Boolean)
  return new Error(
    parts.length > 0
      ? `embedded PostgreSQL ${phase} failed: ${parts.join('\n')}`
      : `embedded PostgreSQL ${phase} failed with no error output`,
  )
}

export async function resolvePgBinaries(): Promise<PgBinaries> {
  let epEntry: string
  try {
    epEntry = fileURLToPath(import.meta.resolve('embedded-postgres'))
  } catch {
    epEntry = createRequire(import.meta.url).resolve('embedded-postgres')
  }
  const binaryModulePath = join(dirname(epEntry), 'binary.js')
  let bins: Partial<PgBinaries> | undefined
  try {
    const mod = await import(pathToFileURL(binaryModulePath).href) as { default?: () => Promise<Partial<PgBinaries>> }
    if (typeof mod.default === 'function') bins = await mod.default()
  } catch { /* fallback to platform package lookup below */ }
  if (!bins?.postgres && !bins?.pg_ctl) {
    const pgPlatform = process.platform === 'win32' ? 'windows' : process.platform
    const pkgName = `@embedded-postgres/${pgPlatform}-${process.arch}`
    const pkgEntry = createRequire(epEntry).resolve(pkgName)
    bins = await import(pathToFileURL(pkgEntry).href) as Partial<PgBinaries>
  }
  const ext = process.platform === 'win32' ? '.exe' : ''
  const postgres = bins?.postgres ?? ''
  const pg_ctl = bins?.pg_ctl || (postgres ? join(dirname(postgres), `pg_ctl${ext}`) : '')
  const initdb = bins?.initdb || (postgres ? join(dirname(postgres), `initdb${ext}`) : '')
  if (!pg_ctl) throw new Error('embedded PostgreSQL pg_ctl binary could not be resolved')
  return { postgres, pg_ctl, initdb }
}

export function runPgCtlCommand(
  binPath: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    exitDrainMs?: number
    spawnFn?: typeof spawn
  } = {},
): Promise<PgCtlResult> {
  const timeoutMs = opts.timeoutMs ?? 70_000
  const exitDrainMs = opts.exitDrainMs ?? 100
  const doSpawn = opts.spawnFn ?? spawn
  return new Promise((resolve, reject) => {
    const child = doSpawn(binPath, args, {
      env: opts.env ?? buildPgCtlEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let output = ''
    let settled = false
    let timedOut = false
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const append = (chunk: Buffer | string) => {
      output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (output.length > 16_384) output = output.slice(-16_384)
    }
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      child.stdout?.destroy?.()
      child.stderr?.destroy?.()
      resolve({ code, signal, output, timedOut })
    }
    const timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      try { child.kill() } catch { /* ignore */ }
      finish(null, null)
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      reject(err)
    })
    // Windows handle-inheritance guard: `pg_ctl.exe start` spawns detached `postgres.exe`, which can inherit
    // pipe handles so `close` may never fire even after `pg_ctl.exe` has exited. Listen for `exit` and give
    // buffered pipe data a short drain window before destroying streams and settling.
    child.once('exit', (code, signal) => {
      if (settled) return
      drainTimer = setTimeout(() => finish(code, signal), exitDrainMs)
    })
    child.once('close', (code, signal) => {
      finish(code, signal)
    })
  })
}

async function readLogTailFromOffset(logFile: string, startOffset: number, maxBytes = 4096): Promise<string> {
  try {
    const st = await stat(logFile)
    if (st.size <= startOffset) return ''
    const readFrom = Math.max(startOffset, st.size - maxBytes)
    const length = st.size - readFrom
    const fh = await open(logFile, 'r')
    try {
      const buf = Buffer.alloc(length)
      const { bytesRead } = await fh.read(buf, 0, length, readFrom)
      return buf.subarray(0, bytesRead).toString('utf8').trim()
    } finally {
      await fh.close()
    }
  } catch {
    return ''
  }
}

async function ensureExecutable(filePath: string): Promise<void> {
  const st = await stat(filePath)
  if (process.platform !== 'win32' && (st.mode & 0o111) !== 0o111) {
    await chmod(filePath, st.mode | 0o555).catch(() => undefined)
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

/** Boots an embedded PG16 in `dir` (default: a fresh temp dir, removed on stop). Listens on 127.0.0.1 only. */
export async function startEmbedded(opts: StartEmbeddedOptions = {}): Promise<EmbeddedDb> {
  const dir = opts.dir ?? (await mkdtemp(join(tmpdir(), 'aa-pg-')))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const port = opts.port ?? (await freePort())
  const persistent = opts.keep === true
  const usePgCtl = opts.usePgCtl ?? (process.platform === 'win32')
  const dataDir = join(dir, 'data')
  const logFile = join(dir, 'pg-start.log')
  const initialised = await stat(join(dataDir, 'PG_VERSION')).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return false; throw e })
  const passwordFile = join(dir, 'password')
  let password: string
  if (persistent) {
    try { password = (await readFile(passwordFile, 'utf8')).trim() }
    catch (e) {
      if (initialised || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('persistent embedded PG needs its private password file; refusing to reinitialise existing data')
      password = randomBytes(32).toString('base64url')
      await writeFileAtomic(passwordFile, password + '\n')
    }
    if (password.length < 16) throw new Error('invalid persistent embedded PG password file')
  } else password = randomBytes(32).toString('base64url')
  // Scratch tests trade durability for speed. Persistent deployments retain PostgreSQL's fsync/WAL guarantees
  // while adapting PG memory parameters to host/cgroup RAM so autovacuum/parallel workers never OOM small servers.
  const persistentTuning = (): string[] => {
    let memMb = Math.floor(totalmem() / (1024 * 1024))
    if (process.platform === 'linux') {
      for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
        try {
          const raw = readFileSync(p, 'utf8').trim()
          if (raw && raw !== 'max') {
            const limMb = Math.floor(Number(raw) / (1024 * 1024))
            if (Number.isFinite(limMb) && limMb >= 256 && limMb < memMb) memMb = limMb
          }
        } catch { /* cgroup file absent */ }
      }
    }
    const lowRam = memMb <= 2600
    const midRam = !lowRam && memMb <= 4600
    const maxConn = process.env.AA_PG_MAX_CONNECTIONS || (lowRam ? '20' : midRam ? '25' : '30')
    const sharedBuffers = process.env.AA_PG_SHARED_BUFFERS || (lowRam ? '32MB' : '64MB')
    const workMem = process.env.AA_PG_WORK_MEM || (lowRam ? '2MB' : midRam ? '3MB' : '4MB')
    const maintWorkMem = process.env.AA_PG_MAINTENANCE_WORK_MEM || (lowRam ? '16MB' : midRam ? '32MB' : '48MB')
    const autovacWorkers = process.env.AA_PG_AUTOVACUUM_MAX_WORKERS || (lowRam ? '1' : '2')
    const parallelWorkers = process.env.AA_PG_MAX_PARALLEL_WORKERS || (lowRam ? '0' : midRam ? '1' : '2')
    const tempBuffers = process.env.AA_PG_TEMP_BUFFERS || (lowRam ? '2MB' : '4MB')
    const walBuffers = process.env.AA_PG_WAL_BUFFERS || (lowRam ? '2MB' : '4MB')
    const maxWalSize = process.env.AA_PG_MAX_WAL_SIZE || (lowRam ? '256MB' : '512MB')
    return [
      '-c', `max_connections=${maxConn}`,
      '-c', `shared_buffers=${sharedBuffers}`,
      '-c', `work_mem=${workMem}`,
      '-c', `maintenance_work_mem=${maintWorkMem}`,
      '-c', `autovacuum_max_workers=${autovacWorkers}`,
      '-c', `max_parallel_workers=${parallelWorkers}`,
      '-c', `max_parallel_workers_per_gather=${parallelWorkers}`,
      '-c', `temp_buffers=${tempBuffers}`,
      '-c', `wal_buffers=${walBuffers}`,
      '-c', `max_wal_size=${maxWalSize}`,
    ]
  }
  const tuning = persistent ? persistentTuning() : ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=100']
  const postgresFlags = ['-c', 'listen_addresses=127.0.0.1', ...tuning]
  let bootLog = ''
  let captureBootLog = true
  const appendBootLog = (chunk: unknown) => {
    if (!captureBootLog) return
    const text = chunk instanceof Error ? chunk.message : String(chunk ?? '')
    if (!text) return
    bootLog += (bootLog && !bootLog.endsWith('\n') ? '\n' : '') + text
    if (bootLog.length > 8192) bootLog = bootLog.slice(-8192)
  }
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir, user: 'postgres', password, port, persistent,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags,
    onLog: appendBootLog, onError: appendBootLog,
  })
  let pgCtlPath: string | undefined
  let phase: 'initialise' | 'start' = 'initialise'
  try {
    if (!initialised) {
      phase = 'initialise'
      await pg.initialise()
    }
    phase = 'start'
    bootLog = ''
    if (usePgCtl) {
      // On Windows, `postgres.exe` refuses to run under an elevated/Administrator token (`pgwin32_is_admin`),
      // and upstream `embedded-postgres` only checks `userInfo().uid === 0` (always `-1` on Windows).
      // Starting via `pg_ctl.exe` uses PostgreSQL's built-in `CreateRestrictedProcess()` privilege drop so both
      // standard and Administrator accounts boot cleanly without flashing a console window.
      const bins = await resolvePgBinaries()
      pgCtlPath = bins.pg_ctl
      await ensureExecutable(pgCtlPath)
      if (bins.postgres) await ensureExecutable(bins.postgres).catch(() => undefined)
      let logStartOffset = 0
      try {
        await writeFile(logFile, '')
      } catch {
        logStartOffset = (await stat(logFile).catch(() => null))?.size ?? 0
      }
      const pgOptions = ['-p', String(port), ...postgresFlags].join(' ')
      const startRes = await runPgCtlCommand(
        pgCtlPath,
        ['-D', dataDir, '-l', logFile, '-o', pgOptions, '-t', '60', '-w', 'start'],
        { env: buildPgCtlEnv(), timeoutMs: 70_000 },
      )
      if (startRes.timedOut || startRes.code !== 0) {
        if (startRes.timedOut) {
          await runPgCtlCommand(pgCtlPath, ['-D', dataDir, '-m', 'fast', '-t', '5', '-w', 'stop'], { env: buildPgCtlEnv(), timeoutMs: 8_000 }).catch(() => undefined)
        }
        const ctlTail = startRes.output.trim().slice(-1200)
        const pgLogTail = await readLogTailFromOffset(logFile, logStartOffset)
        const fatalMatch = pgLogTail.match(/(?:FATAL|ERROR|PANIC):\s+[^\r\n]+/)
        const headline = fatalMatch ? `: ${fatalMatch[0]}` : ''
        const reason = startRes.timedOut
          ? `embedded PostgreSQL start via pg_ctl timed out${headline}`
          : `embedded PostgreSQL start via pg_ctl failed (exit ${startRes.code ?? 'null'}${startRes.signal ? `, signal ${startRes.signal}` : ''})${headline}`
        const details = [reason]
        if (pgLogTail) details.push(`postgres log:\n${pgLogTail}`)
        if (ctlTail) details.push(`pg_ctl output:\n${ctlTail}`)
        throw new Error(details.join('\n'))
      }
    } else {
      await pg.start()
    }
  } catch (err) {
    captureBootLog = false
    if (opts.dir === undefined && opts.keep !== true) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
    throw normalizeEmbeddedPgError(phase, err, bootLog)
  }
  captureBootLog = false
  bootLog = ''
  let postmasterPid: number | undefined
  try {
    const firstLine = (await readFile(join(dataDir, 'postmaster.pid'), 'utf8')).split(/\r?\n/, 1)[0]?.trim()
    const parsed = firstLine ? Number.parseInt(firstLine, 10) : Number.NaN
    if (Number.isInteger(parsed) && parsed > 1) postmasterPid = parsed
  } catch { /* best effort */ }

  let stopped = false
  let stopPromise: Promise<void> | undefined
  const isPostmasterAlive = (): boolean => {
    if (postmasterPid === undefined) return true
    try {
      process.kill(postmasterPid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }
  // Synchronous fallback: if the Node process exits without awaiting stop() (e.g. a test file omitted stopShared()
  // or process.exit() bypassed embedded-postgres's async exit-hook), ask PostgreSQL for Fast Shutdown so the
  // postmaster cleanly detaches instead of leaking an orphan daemon.
  const onProcessExit = (): void => {
    if (stopped) return
    if (usePgCtl && pgCtlPath && process.platform === 'win32') {
      if (isPostmasterAlive()) {
        try {
          spawnSync(pgCtlPath, ['-D', dataDir, '-m', 'fast', '-t', '5', '-w', 'stop'], {
            env: buildPgCtlEnv(),
            stdio: 'ignore',
            windowsHide: true,
            timeout: 5_000,
          })
        } catch { /* best effort */ }
        if (isPostmasterAlive() && postmasterPid !== undefined) {
          try {
            spawnSync('taskkill', ['/pid', String(postmasterPid), '/f', '/t'], {
              stdio: 'ignore',
              windowsHide: true,
              timeout: 3_000,
            })
          } catch { /* best effort */ }
        }
      }
      return
    }
    if (postmasterPid === undefined || process.platform === 'win32') return
    try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
  }
  process.on('exit', onProcessExit)

  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`
  return {
    url, port, dir,
    stop() {
      stopPromise ??= (async () => {
        stopped = true
        process.off('exit', onProcessExit)
        if (usePgCtl && pgCtlPath) {
          if (isPostmasterAlive()) {
            const fast = await runPgCtlCommand(
              pgCtlPath,
              ['-D', dataDir, '-m', 'fast', '-t', '10', '-w', 'stop'],
              { env: buildPgCtlEnv(), timeoutMs: 15_000 },
            ).catch(() => null)
            if ((!fast || fast.code !== 0 || fast.timedOut) && isPostmasterAlive()) {
              await runPgCtlCommand(
                pgCtlPath,
                ['-D', dataDir, '-m', 'immediate', '-t', '5', '-w', 'stop'],
                { env: buildPgCtlEnv(), timeoutMs: 8_000 },
              ).catch(() => undefined)
            }
            if (isPostmasterAlive() && postmasterPid !== undefined) {
              if (process.platform === 'win32') {
                await runPgCtlCommand('taskkill', ['/pid', String(postmasterPid), '/f', '/t'], { timeoutMs: 5_000 }).catch(() => undefined)
              } else {
                try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
              }
            }
          }
        } else {
          // Upstream embedded-postgres never clears `this.process` on unexpected exit (SIGKILL/OOM), so awaiting
          // `pg.stop()` directly after postgres already died registers `process.on('exit')` on a dead ChildProcess
          // and hangs forever. Guard against both pre-dead PIDs and mid-shutdown crashes.
          if (isPostmasterAlive()) {
            let stopTimer: ReturnType<typeof setTimeout> | undefined
            let pollTimer: ReturnType<typeof setInterval> | undefined
            try {
              await Promise.race([
                pg.stop(),
                new Promise<void>((resolve) => {
                  pollTimer = setInterval(() => {
                    if (!isPostmasterAlive()) resolve()
                  }, 100)
                  pollTimer.unref?.()
                  stopTimer = setTimeout(() => {
                    if (postmasterPid !== undefined && process.platform !== 'win32') {
                      try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
                    }
                    resolve()
                  }, 10_000)
                  stopTimer.unref?.()
                }),
              ])
            } catch {
              if (postmasterPid !== undefined && process.platform !== 'win32') {
                try { process.kill(postmasterPid, 'SIGINT') } catch { /* already gone */ }
              }
            } finally {
              if (pollTimer !== undefined) clearInterval(pollTimer)
              if (stopTimer !== undefined) clearTimeout(stopTimer)
            }
          }
          if (!isPostmasterAlive()) {
            // Clear upstream EmbeddedPostgres.process so its asyncExitHook does not hang waiting on a dead child.
            ;(pg as unknown as { process?: unknown }).process = undefined
          }
        }
        if (opts.keep !== true) {
          if (opts.dir === undefined) {
            await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
          } else {
            await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
            if (usePgCtl) await rm(logFile, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
          }
        }
      })()
      return stopPromise
    },
  }
}

/** Create an isolated database (for tests) on a running server and return its URL. */
export async function createDatabase(adminUrl: string, name: string): Promise<string> {
  const { default: pgmod } = await import('pg')
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error('bad database name')
  const c = new pgmod.Client({ connectionString: adminUrl })
  await c.connect()
  try { await c.query(`CREATE DATABASE ${name}`) } finally { await c.end() }
  const u = new URL(adminUrl)
  u.pathname = '/' + name
  return u.toString()
}
