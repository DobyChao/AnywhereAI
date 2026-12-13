// Main-process handle for the local-mode Core utility process (see core-host.cjs). Own work.
// `start()` returns `{ core, pg }` objects shaped like the in-process ones setup.cjs already uses
// (`core.app.server.address().port`, `core.stop()`, `pg.stop()`), so the rest of setup keeps its shutdown ordering
// (device node → Core → PostgreSQL) unchanged.
'use strict'
const { spawn: spawnProcess } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const REQUEST_TIMEOUT_MS = 120_000 // first boot runs initdb + every migration

function readPostmasterPid(pgDataDir) {
  try {
    const first = fs.readFileSync(path.join(pgDataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/, 1)[0].trim()
    const pid = Number(first)
    return Number.isInteger(pid) && pid > 1 ? pid : undefined
  } catch { return undefined }
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

function signalPostmaster(pid) {
  if (process.platform === 'win32') {
    try {
      const killer = spawnProcess('taskkill', ['/pid', String(pid), '/f', '/t'], {
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      })
      killer.on('error', () => {
        try { process.kill(pid) } catch { /* gone */ }
      })
      killer.unref?.()
      return true
    } catch {
      try { process.kill(pid); return true } catch { return false }
    }
  }
  try { process.kill(pid, 'SIGINT'); return true } catch { return false }
}

/** Stop a PostgreSQL left behind by a crashed host (smart → fast shutdown on POSIX, tree kill on Windows), waiting up to `ms`. */
async function reapPostmaster(pgDataDir, ms = 6_000) {
  const pid = pgDataDir ? readPostmasterPid(pgDataDir) : undefined
  if (pid === undefined || !alive(pid)) return
  if (!signalPostmaster(pid)) return
  const until = Date.now() + ms
  while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100))
}

/**
 * @param {{ utilityProcess: import('electron').UtilityProcess | any, onUnexpectedExit?: (info: { code: number | null }) => void, modulePath?: string }} deps
 */
function createCoreProcess(deps) {
  const modulePath = deps.modulePath ?? path.join(__dirname, 'core-host.cjs')
  let child
  let nextId = 1
  let pgDataDir
  let stopping = false
  const pending = new Map()

  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err) }
    pending.clear()
  }

  const request = (type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) => new Promise((resolve, reject) => {
    const c = child
    if (!c) { reject(new Error('E_CORE_PROCESS_GONE')); return }
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('E_CORE_PROCESS_TIMEOUT: ' + type)) }, timeoutMs)
    timer.unref?.()
    pending.set(id, { resolve, reject, timer })
    try { c.postMessage({ id, type, ...payload }) } catch (e) { clearTimeout(timer); pending.delete(id); reject(e) }
  })

  const spawn = () => {
    stopping = false
    const c = deps.utilityProcess.fork(modulePath, [], { serviceName: 'AnywhereAI Core', stdio: 'ignore' })
    child = c
    c.on('message', (msg) => {
      if (!msg || typeof msg.id !== 'number') return
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg)
      else p.reject(Object.assign(new Error(msg.error?.message || 'core host error'), msg.error?.code ? { code: msg.error.code } : {}))
    })
    c.on('exit', (code) => {
      if (child === c) child = undefined
      failAll(new Error('E_CORE_PROCESS_EXIT'))
      if (stopping) return
      // Crash: never leave PostgreSQL holding the data directory, then let setup decide whether to restart.
      void reapPostmaster(pgDataDir).finally(() => { deps.onUnexpectedExit?.({ code: typeof code === 'number' ? code : null }) })
    })
    return c
  }

  const waitExit = (c, ms) => new Promise((resolve) => {
    if (!c) { resolve(); return }
    const t = setTimeout(() => { try { c.kill() } catch { /* gone */ } resolve() }, ms)
    t.unref?.()
    c.once('exit', () => { clearTimeout(t); resolve() })
  })

  return {
    /** Boot embedded PG + Core in the utility process. `opts.port` (optional) asks for a fixed port (crash restart). */
    async start(opts) {
      if (!child) spawn()
      let r
      try {
        r = await request('start', {
          root: opts.root,
          base: opts.base,
          adminToken: opts.adminToken,
          vault: opts.vault,
          port: opts.port || 0,
          ...(typeof opts.logFile === 'string' && opts.logFile ? { logFile: opts.logFile } : {}),
          ...(typeof opts.logLevel === 'string' && opts.logLevel ? { logLevel: opts.logLevel } : {}),
        })
      } catch (e) {
        const c = child
        stopping = true
        await waitExit(c, 3_000)
        await reapPostmaster(path.join(opts.base, 'pg', 'data'))
        throw e
      }
      pgDataDir = r.pgDataDir
      const port = r.port
      const core = {
        outOfProcess: true,
        app: { server: { address: () => ({ port }) } },
        stop: async () => { stopping = true; await request('stopCore', {}, 15_000) },
      }
      const pg = {
        outOfProcess: true,
        stop: async () => {
          stopping = true
          const c = child
          try { await request('stopPg', {}, 15_000) } catch { await reapPostmaster(pgDataDir) }
          await waitExit(c, 3_000)
        },
      }
      return { core, pg }
    },
    /** Synchronous best-effort teardown for forced quits: ask PostgreSQL to stop and kill the host. */
    forceTerminate() {
      stopping = true
      const pid = pgDataDir ? readPostmasterPid(pgDataDir) : undefined
      if (pid !== undefined) signalPostmaster(pid)
      try { child?.kill() } catch { /* gone */ }
      child = undefined
      failAll(new Error('E_CORE_PROCESS_GONE'))
    },
    /** Update the utility-process Core logger level dynamically (best effort). */
    setLogLevel(level) {
      if (!child) return Promise.resolve({ ok: false })
      return request('setLogLevel', { level }, 5_000).catch(() => ({ ok: false }))
    },
    pid: () => child?.pid,
    running: () => Boolean(child),
  }
}

module.exports = { createCoreProcess, reapPostmaster, readPostmasterPid }
