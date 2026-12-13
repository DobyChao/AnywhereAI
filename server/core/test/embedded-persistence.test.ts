/** Real PG restart regression: a persistent deployment retains rows, password and WAL durability. Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import {
  buildPgCtlEnv,
  normalizeEmbeddedPgError,
  resolvePgBinaries,
  runPgCtlCommand,
  startEmbedded,
  type EmbeddedDb,
} from '../src/db/embedded.ts'

test('persistent embedded PG restarts with the same credential and durable rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-persistent-pg-'))
  let db: EmbeddedDb | undefined
  let client: pg.Client | undefined
  try {
    db = await startEmbedded({ dir: root, keep: true })
    const password = new URL(db.url).password
    assert.equal((await stat(join(root, 'password'))).mode & 0o777, 0o600)
    client = new pg.Client({ connectionString: db.url }); await client.connect()
    await client.query("CREATE TABLE restart_probe (value text); INSERT INTO restart_probe VALUES ('retained')")
    for (const setting of ['fsync', 'synchronous_commit', 'full_page_writes']) assert.equal((await client.query('SHOW ' + setting)).rows[0]?.[setting], 'on')
    await client.end(); client = undefined; await db.stop(); db = undefined
    db = await startEmbedded({ dir: root, keep: true })
    assert.equal(new URL(db.url).password, password)
    client = new pg.Client({ connectionString: db.url }); await client.connect()
    assert.deepEqual((await client.query('SELECT value FROM restart_probe')).rows, [{ value: 'retained' }])
  } finally { await client?.end(); await db?.stop(); await rm(root, { recursive: true, force: true }) }
})

test('with-pg.ts stops embedded Postgres cleanly on SIGTERM without leaving an orphan listener', async () => {
  if (process.platform === 'win32') return
  const scriptPath = resolve(import.meta.dirname, '..', 'scripts', 'with-pg.ts')
  const child = spawn(
    process.execPath,
    [scriptPath, '--', process.execPath, '-e', 'console.log(process.env.AA_TEST_PG_URL); setInterval(() => {}, 1000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let out = ''
  let port = 0
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); rejectReady(new Error('with-pg did not start within 15s')) }, 15_000)
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      const m = out.match(/postgres:\/\/\S+/)
      if (m) {
        clearTimeout(timer)
        port = Number(new URL(m[0]).port)
        resolveReady()
      }
    })
    child.once('exit', () => { clearTimeout(timer); if (!port) rejectReady(new Error('with-pg exited before printing URL')) })
  })
  assert.ok(port > 0, `expected valid PG port, got ${port}`)
  child.kill('SIGTERM')
  const res = await exited
  assert.equal(res.code, 143)
  const stillListening = await new Promise<boolean>((resolvePort) => {
    const sock = connect(port, '127.0.0.1')
    sock.once('connect', () => { sock.destroy(); resolvePort(true) })
    sock.once('error', () => resolvePort(false))
  })
  assert.equal(stillListening, false, `embedded Postgres on port ${port} must be stopped after SIGTERM`)
})

test('buildPgCtlEnv strips conflicting PG* vars case-insensitively and sets LC_MESSAGES=C', () => {
  const env = buildPgCtlEnv({
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    PGDATA: '/other/data',
    pgport: '5432',
    PgHost: 'remote.host',
    PGOPTIONS: '-c bad=1',
    LC_MESSAGES: 'zh_CN.UTF-8',
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.LC_MESSAGES, 'C')
  assert.equal('PGDATA' in env, false)
  assert.equal('pgport' in env, false)
  assert.equal('PgHost' in env, false)
  assert.equal('PGOPTIONS' in env, false)
})

test('normalizeEmbeddedPgError never returns undefined and preserves captured PostgreSQL output', () => {
  const fromUndefined = normalizeEmbeddedPgError('start', undefined, 'Execution of PostgreSQL by a user with administrative permissions is not permitted.')
  assert.ok(fromUndefined instanceof Error)
  assert.match(fromUndefined.message, /embedded PostgreSQL start failed/)
  assert.match(fromUndefined.message, /administrative permissions is not permitted/)

  const fromSilentUndefined = normalizeEmbeddedPgError('start', undefined, '')
  assert.ok(fromSilentUndefined instanceof Error)
  assert.match(fromSilentUndefined.message, /no error output/)

  const orig = new Error('boom')
  const withTail = normalizeEmbeddedPgError('start', orig, 'FATAL: could not bind IPv4 address')
  assert.match(withTail.message, /boom/)
  assert.match(withTail.message, /FATAL: could not bind IPv4 address/)
  assert.equal(withTail.cause, orig)

  const alreadyIncluded = normalizeEmbeddedPgError('initialise', new Error('init failed: bad locale'), 'bad locale')
  assert.equal(alreadyIncluded.message, 'init failed: bad locale')
})

test('runPgCtlCommand settles promptly after exit even when inherited pipes prevent close', async () => {
  let stdoutDestroyed = false
  let stderrDestroyed = false
  const fakeSpawn = (() => {
    const child = new EventEmitter() as ReturnType<typeof spawn>
    const stdout = new EventEmitter() as EventEmitter & { destroy: () => void }
    const stderr = new EventEmitter() as EventEmitter & { destroy: () => void }
    stdout.destroy = () => { stdoutDestroyed = true }
    stderr.destroy = () => { stderrDestroyed = true }
    Object.assign(child, { stdout, stderr, kill: () => true })
    setImmediate(() => {
      stdout.emit('data', Buffer.from('waiting for server to start.... done\nserver started\n'))
      // Emit only `exit` (never `close`), matching Windows when detached postgres.exe inherits pipe handles.
      child.emit('exit', 0, null)
    })
    return child
  }) as unknown as typeof spawn

  const started = Date.now()
  const res = await runPgCtlCommand('pg_ctl.exe', ['start'], {
    spawnFn: fakeSpawn,
    exitDrainMs: 25,
    timeoutMs: 5_000,
  })
  assert.equal(res.code, 0)
  assert.equal(res.timedOut, false)
  assert.match(res.output, /server started/)
  assert.equal(stdoutDestroyed, true)
  assert.equal(stderrDestroyed, true)
  assert.ok(Date.now() - started < 1_000, 'must not hang waiting for close')
})

test('pg_ctl lifecycle starts, persists across restart, recovers from SIGKILL, and stops cleanly', { timeout: 120_000 }, async () => {
  const bins = await resolvePgBinaries()
  assert.ok(bins.pg_ctl && existsSync(bins.pg_ctl), `resolved pg_ctl binary must exist: ${bins.pg_ctl}`)

  const root = await mkdtemp(join(tmpdir(), 'aa-pgctl-lifecycle-'))
  let db: EmbeddedDb | undefined
  let client: pg.Client | undefined
  try {
    // 1. Cold init + start via pg_ctl
    db = await startEmbedded({ dir: root, keep: true, usePgCtl: true })
    const password = new URL(db.url).password
    const firstPort = db.port
    client = new pg.Client({ connectionString: db.url })
    await client.connect()
    await client.query("CREATE TABLE pgctl_probe (value text); INSERT INTO pgctl_probe VALUES ('ok-via-pgctl')")
    await client.end()
    client = undefined
    await db.stop()
    db = undefined
    assert.equal(existsSync(join(root, 'data', 'postmaster.pid')), false, 'pg_ctl stop must remove postmaster.pid')
    const portOpenAfterStop = await new Promise<boolean>((resolvePort) => {
      const sock = connect(firstPort, '127.0.0.1')
      sock.once('connect', () => { sock.destroy(); resolvePort(true) })
      sock.once('error', () => resolvePort(false))
    })
    assert.equal(portOpenAfterStop, false, 'port must be closed after pg_ctl stop')

    // 2. Restart via pg_ctl -> data and credentials preserved
    db = await startEmbedded({ dir: root, keep: true, usePgCtl: true })
    assert.equal(new URL(db.url).password, password)
    client = new pg.Client({ connectionString: db.url })
    await client.connect()
    assert.deepEqual((await client.query('SELECT value FROM pgctl_probe')).rows, [{ value: 'ok-via-pgctl' }])
    await client.end()
    client = undefined

    // 3. Simulate unclean crash -> stop() must resolve promptly and restart must recover stale postmaster.pid
    if (process.platform !== 'win32') {
      const pidRaw = (await readFile(join(root, 'data', 'postmaster.pid'), 'utf8')).split(/\r?\n/, 1)[0]?.trim()
      const livePid = Number.parseInt(pidRaw ?? '', 10)
      assert.ok(Number.isInteger(livePid) && livePid > 1)
      process.kill(livePid, 'SIGKILL')
      for (let i = 0; i < 40; i++) {
        try { process.kill(livePid, 0); await new Promise((r) => setTimeout(r, 50)) } catch { break }
      }
      await Promise.race([
        db.stop(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('pg_ctl stop() hung after SIGKILL')), 5_000)),
      ])
      db = undefined

      db = await startEmbedded({ dir: root, keep: true, usePgCtl: true })
      client = new pg.Client({ connectionString: db.url })
      await client.connect()
      assert.deepEqual((await client.query('SELECT value FROM pgctl_probe')).rows, [{ value: 'ok-via-pgctl' }])
      await client.end()
      client = undefined
    }

    await db.stop()
    db = undefined
  } finally {
    await client?.end().catch(() => undefined)
    await db?.stop().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('startEmbedded never rejects with undefined and surfaces real PostgreSQL diagnostics on port conflict', { timeout: 60_000 }, async () => {
  const blocker = createServer()
  await new Promise<void>((resolveListen, rejectListen) => {
    blocker.once('error', rejectListen)
    blocker.listen(0, '127.0.0.1', () => resolveListen())
  })
  const occupiedPort = (blocker.address() as { port: number }).port
  try {
    // 1. pg_ctl path surfaces postgres log / FATAL reason
    await assert.rejects(
      () => startEmbedded({ port: occupiedPort, keep: false, usePgCtl: true }),
      (err: unknown) => {
        assert.ok(err instanceof Error, `expected Error, got ${String(err)}`)
        assert.match(err.message, /pg_ctl|Address already in use|could not bind|FATAL/i)
        return true
      },
    )
    // 2. Direct embedded-postgres path (POSIX) also rejects with a real Error carrying stderr, never undefined
    if (process.platform !== 'win32') {
      await assert.rejects(
        () => startEmbedded({ port: occupiedPort, keep: false, usePgCtl: false }),
        (err: unknown) => {
          assert.ok(err instanceof Error, `expected Error instead of undefined, got ${String(err)}`)
          assert.match(err.message, /embedded PostgreSQL start failed|Address already in use|could not bind|FATAL/i)
          return true
        },
      )
    }
  } finally {
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()))
  }
})
