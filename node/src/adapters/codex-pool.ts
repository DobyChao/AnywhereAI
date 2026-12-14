/**
 * Refcounted shared `codex app-server` process pool.
 * Adapted from Orca's `src/main/codex/app-server/shared-servers/codex-shared-server-pool.ts`
 * (stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.).
 *
 * Guarantees:
 *  - Keyed by `(resolvedBinary, args, sortedEnv)` so isolated test envs or separate profiles never collide.
 *  - Supervised via `spawnSupervisedProcess` (independent POSIX process group + ownership journal).
 *  - Refcounted leases: when active sessions drop to 0, a 60s idle timer gracefully stops the process
 *    so an idle `codex app-server` never sits in RAM forever.
 *  - Optional memory ceiling (default 1.5 GiB RSS): if a long-lived server exceeds the ceiling it is marked
 *    `draining` so new sessions start on a fresh server and the bloated process exits once its active chats end.
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { totalmem } from 'node:os'
import { promisify } from 'node:util'
import { cleanEnv, findExecutable } from './env.ts'
import { JsonRpcPeer, wireLines } from './jsonrpc.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { LaunchSpec, RemoteSpawnTransport } from './types.ts'

const execFileAsync = promisify(execFile)

export const CODEX_SHARED_IDLE_STOP_MS = 60_000
export const CODEX_SHARED_RSS_CEILING_KB = (() => {
  const explicitMb = Number.parseInt(process.env.AA_CODEX_RSS_CEILING_MB || '', 10)
  if (Number.isFinite(explicitMb) && explicitMb >= 128) return explicitMb * 1024
  let memMb = Math.floor(totalmem() / (1024 * 1024))
  if (process.platform === 'linux') {
    for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = readFileSync(p, 'utf8').trim()
        if (raw && raw !== 'max') {
          const limMb = Math.floor(Number(raw) / (1024 * 1024))
          if (Number.isFinite(limMb) && limMb >= 256 && limMb < memMb) memMb = limMb
        }
      } catch { /* ignore */ }
    }
  }
  const adaptiveMb = Math.max(384, Math.min(1_536, Math.floor(memMb * 0.35)))
  return adaptiveMb * 1024
})()

export interface CodexPoolHandlers {
  onNotification(method: string, params: Record<string, unknown> | undefined): void
  onRequest(method: string, params: Record<string, unknown> | undefined): Promise<unknown>
  onExit(error: Error): void
}

export interface PooledCodexServer {
  readonly key: string
  readonly rpc: JsonRpcPeer
  readonly pid: number | undefined
  readonly draining: boolean
  readonly exited: boolean
  acquireLease(id: string): () => void
  stop(immediate?: boolean): Promise<void>
}

export function codexSpecKey(spec: LaunchSpec): string {
  const envEntries = Object.entries(spec.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({ c: spec.command, a: spec.args ?? [], e: envEntries })
}

async function readProcessRssKb(pid: number): Promise<number | null> {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid < 2) return null
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2_000 })
    const kb = Number.parseInt(stdout.trim(), 10)
    return Number.isFinite(kb) ? kb : null
  } catch {
    return null
  }
}

export interface CodexSharedServerPoolOptions {
  idleStopMs?: number
  rssCeilingKb?: number
  rssCheckIntervalMs?: number
  readRssKb?: (pid: number) => Promise<number | null>
  ownership?: ProviderOwnershipJournal
  featureArgs?: readonly string[]
  directSpawn?: boolean
  /** Optional remote transport (e.g. SSH stdio relay) — spawns `codex app-server` on the remote host instead of locally. */
  remote?: RemoteSpawnTransport
}

interface PoolEntry {
  key: string
  spec: LaunchSpec
  proc: SupervisedProcess
  rpc: JsonRpcPeer
  ownership?: OwnershipHandle
  leases: Set<string>
  pendingAcquires: number
  handlers: Set<CodexPoolHandlers>
  draining: boolean
  exited: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  lastRssCheckAt: number
  ready: Promise<void>
}

export class CodexSharedServerPool {
  private readonly entries = new Map<string, PoolEntry[]>()
  /** Coalesces concurrent cold spawns per key so N simultaneous acquires launch 1 server (zero orphaned processes). */
  private readonly spawning = new Map<string, Promise<PoolEntry>>()
  private readonly noFeaturesKeys = new Set<string>()
  private readonly idleStopMs: number
  private readonly rssCeilingKb: number
  private readonly rssCheckIntervalMs: number
  private readonly readRssKb: (pid: number) => Promise<number | null>
  private readonly ownership: ProviderOwnershipJournal | undefined
  private readonly featureArgs: readonly string[]
  private readonly directSpawn: boolean
  private readonly remote: RemoteSpawnTransport | undefined

  constructor(opts: CodexSharedServerPoolOptions = {}) {
    this.idleStopMs = opts.idleStopMs ?? CODEX_SHARED_IDLE_STOP_MS
    this.rssCeilingKb = opts.rssCeilingKb ?? CODEX_SHARED_RSS_CEILING_KB
    this.rssCheckIntervalMs = opts.rssCheckIntervalMs ?? 30_000
    this.readRssKb = opts.readRssKb ?? readProcessRssKb
    this.ownership = opts.ownership
    this.featureArgs = opts.featureArgs ?? []
    this.directSpawn = opts.directSpawn ?? false
    this.remote = opts.remote
  }

  private async getOrSpawn(targetKey: string, spec: LaunchSpec, withFeatureArgs: boolean): Promise<{ entry: PoolEntry; reused: boolean }> {
    const existing = this.entries.get(targetKey)?.find((e) => !e.draining && !e.exited)
    if (existing) return { entry: existing, reused: true }
    let pending = this.spawning.get(targetKey)
    if (!pending) {
      pending = (async () => {
        const created = await this.spawnEntry(targetKey, spec, withFeatureArgs)
        if (!created.exited) {
          const liveGroup = this.entries.get(targetKey) ?? []
          if (!liveGroup.includes(created)) {
            liveGroup.push(created)
            this.entries.set(targetKey, liveGroup)
          }
        }
        return created
      })().finally(() => {
        if (this.spawning.get(targetKey) === pending) this.spawning.delete(targetKey)
      })
      this.spawning.set(targetKey, pending)
    }
    const entry = await pending
    return { entry, reused: false }
  }

  /** Obtain a ready shared `codex app-server` for `spec`, starting one if no healthy non-draining server exists. */
  async acquire(spec: LaunchSpec, handlers: CodexPoolHandlers): Promise<PooledCodexServer> {
    const baseKey = `${this.remote ? `remote:${this.remote.id}:` : ''}${codexSpecKey(spec)}`
    const useNoFeatures = this.noFeaturesKeys.has(baseKey)
    const initialKey = useNoFeatures ? `${baseKey}:nofeatures` : baseKey
    const withFeatures = !useNoFeatures

    let { entry, reused } = await this.getOrSpawn(initialKey, spec, withFeatures)
    if (reused && !this.remote) this.checkRssAsync(entry)

    const waitReady = async (target: PoolEntry): Promise<void> => {
      this.cancelIdle(target)
      target.pendingAcquires++
      target.handlers.add(handlers)
      let ok = false
      try {
        await target.ready
        if (target.exited) throw new Error('codex shared app-server exited before becoming ready')
        ok = true
      } catch (err) {
        target.handlers.delete(handlers)
        throw err
      } finally {
        target.pendingAcquires = Math.max(0, target.pendingAcquires - 1)
        if (target.leases.size === 0 && target.pendingAcquires === 0) {
          if (!ok && target.draining) void this.stopEntry(target)
          else this.maybeScheduleIdle(target)
        }
      }
    }

    try {
      await waitReady(entry)
    } catch (err) {
      // Fallback: older Codex CLIs (e.g. remote 0.165) may reject experimental featureArgs on launch.
      if (withFeatures && this.featureArgs.length > 0 && entry.exited) {
        this.noFeaturesKeys.add(baseKey)
        const retryKey = `${baseKey}:nofeatures`
        const retry = await this.getOrSpawn(retryKey, spec, false)
        try {
          await waitReady(retry.entry)
          entry = retry.entry
        } catch {
          throw err
        }
      } else {
        throw err
      }
    }

    const activeEntry = entry
    let handleLeases = 0
    // If the caller never acquires a lease (e.g. one-shot catalog probe), still reap after idleStopMs.
    this.maybeScheduleIdle(activeEntry)
    return {
      key: activeEntry.key,
      rpc: activeEntry.rpc,
      get pid() { return activeEntry.proc.child.pid },
      get draining() { return activeEntry.draining },
      get exited() { return activeEntry.exited },
      acquireLease: (id: string) => {
        if (!this.remote) this.checkRssAsync(activeEntry)
        this.cancelIdle(activeEntry)
        activeEntry.handlers.add(handlers)
        activeEntry.leases.add(id)
        handleLeases += 1
        let released = false
        return () => {
          if (released) return
          released = true
          activeEntry.leases.delete(id)
          handleLeases = Math.max(0, handleLeases - 1)
          if (handleLeases === 0) {
            // Detach this handle's callbacks when it holds no active leases so closed callers never leak listeners.
            activeEntry.handlers.delete(handlers)
          }
          if (activeEntry.leases.size === 0 && activeEntry.pendingAcquires === 0) {
            if (activeEntry.draining) void this.stopEntry(activeEntry)
            else this.maybeScheduleIdle(activeEntry)
          }
        }
      },
      stop: (immediate?: boolean) => this.stopEntry(activeEntry, immediate),
    }
  }

  /** Stop all servers managed by this pool (called on adapter dispose / node shutdown). */
  async disposeAll(): Promise<void> {
    this.spawning.clear()
    const all = [...this.entries.values()].flat()
    this.entries.clear()
    await Promise.all(all.map((e) => this.stopEntry(e, true)))
  }

  get activeServerCount(): number {
    let n = 0
    for (const g of this.entries.values()) n += g.filter((e) => !e.exited).length
    return n
  }

  private async spawnEntry(key: string, spec: LaunchSpec, withFeatureArgs = true): Promise<PoolEntry> {
    const args = [...(spec.args ?? []), ...(withFeatureArgs ? this.featureArgs : []), 'app-server', '--listen', 'stdio://']
    let proc: SupervisedProcess
    if (this.remote) {
      const bin = await this.remote.which(spec.command)
      if (!bin) throw Object.assign(new Error(`${spec.command}: not found on ${this.remote.label}`), { code: 'NOT_FOUND' })
      proc = this.remote.spawn({
        command: bin,
        args,
        env: { ...(spec.env ?? {}) },
        persistent: true,
      })
    } else {
      const bin = findExecutable(spec.command)
      if (!bin) throw Object.assign(new Error(`${spec.command}: not found`), { code: 'NOT_FOUND' })
      proc = spawnSupervisedProcess({
        command: bin,
        args,
        cwd: process.cwd(),
        env: cleanEnv(process.env, spec.env ?? {}),
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
        direct: this.directSpawn,
      })
    }

    const rpc = new JsonRpcPeer((m) => {
      try { proc.child.stdin?.write(`${JSON.stringify(m)}\n`) } catch { /* stream closed */ }
    })
    wireLines(proc.child, (line) => { rpc.handleLine(line) })
    let stderrTail = ''
    proc.child.stderr?.setEncoding('utf8')
    proc.child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4_096)
    })

    const entry: PoolEntry = {
      key,
      spec,
      proc,
      rpc,
      leases: new Set(),
      pendingAcquires: 0,
      handlers: new Set(),
      draining: false,
      exited: false,
      lastRssCheckAt: Date.now(),
      ready: Promise.resolve(),
    }

    if (this.ownership) {
      void proc.pgid.then((pgid) => {
        if (pgid && !entry.exited) {
          entry.ownership = this.ownership!.register({ pgid, agentId: 'codex' })
        }
      })
    }

    const onGone = (err: Error): void => {
      if (entry.exited) return
      entry.exited = true
      this.cancelIdle(entry)
      rpc.close(err)
      entry.ownership?.remove()
      entry.ownership = undefined
      this.removeEntry(entry)
      for (const h of [...entry.handlers]) {
        try { h.onExit(err) } catch { /* ignore */ }
      }
      entry.handlers.clear()
    }

    proc.child.on('exit', (code) => {
      const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-500)}` : ''
      const msg = this.remote && code === 255
        ? `SSH connection to ${this.remote.label} dropped (exit 255)${detail}`
        : `codex exited${code === null ? '' : ` (${String(code)})`}${detail}`
      onGone(new Error(msg))
    })
    proc.child.on('error', (err) => {
      onGone(new Error(`codex could not start: ${err.message}`))
    })

    rpc.notificationHandler = (method, params) => {
      for (const h of [...entry.handlers]) {
        try { h.onNotification(method, params as Record<string, unknown> | undefined) } catch { /* ignore */ }
      }
    }
    rpc.requestHandler = async (method, params) => {
      // Dispatch to the first handler that accepts the request (all leases on one adapter share the host router)
      const first = entry.handlers.values().next().value as CodexPoolHandlers | undefined
      if (!first) return {}
      return first.onRequest(method, params as Record<string, unknown> | undefined)
    }

    entry.ready = (async () => {
      try {
        await rpc.request('initialize', { clientInfo: { name: 'anywhereai-node', title: null, version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, { timeout: 30_000 })
        rpc.notify('initialized', {})
      } catch (err) {
        onGone(err instanceof Error ? err : new Error(String(err)))
        await proc.stop({ immediate: true }).catch(() => undefined)
        throw err
      }
    })()

    return entry
  }

  private checkRssAsync(entry: PoolEntry): void {
    if (entry.draining || entry.exited || this.rssCeilingKb <= 0) return
    const now = Date.now()
    if (now - entry.lastRssCheckAt < this.rssCheckIntervalMs) return
    entry.lastRssCheckAt = now
    void (async () => {
      const targetPid = (await entry.proc.pgid) ?? entry.proc.child.pid
      if (!targetPid || entry.exited) return
      const kb = await this.readRssKb(targetPid)
      if (kb !== null && kb > this.rssCeilingKb && !entry.exited) {
        entry.draining = true
        // Do not synchronously stop the server out from under the active acquire() caller;
        // leased callers stop it on release, and unleased callers are reaped by idle stop.
        this.maybeScheduleIdle(entry)
      }
    })().catch(() => undefined)
  }

  private cancelIdle(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private maybeScheduleIdle(entry: PoolEntry): void {
    if (entry.exited || entry.leases.size > 0 || entry.pendingAcquires > 0) return
    if (!entry.draining && this.idleStopMs <= 0) return
    if (entry.idleTimer) return
    const delay = this.idleStopMs > 0 ? this.idleStopMs : CODEX_SHARED_IDLE_STOP_MS
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (entry.leases.size === 0 && entry.pendingAcquires === 0 && !entry.exited) {
        void this.stopEntry(entry)
      }
    }, delay)
    entry.idleTimer.unref?.()
  }

  private removeEntry(entry: PoolEntry): void {
    const group = this.entries.get(entry.key)
    if (!group) return
    const next = group.filter((e) => e !== entry)
    if (next.length === 0) this.entries.delete(entry.key)
    else this.entries.set(entry.key, next)
  }

  private async stopEntry(entry: PoolEntry, immediate = false): Promise<void> {
    entry.draining = true
    this.cancelIdle(entry)
    this.removeEntry(entry)
    if (!entry.exited) {
      entry.exited = true
      const err = new Error('codex shared server stopped')
      entry.rpc.close(err)
      const listeners = [...entry.handlers]
      entry.handlers.clear()
      entry.leases.clear()
      for (const h of listeners) {
        try { h.onExit(err) } catch { /* ignore */ }
      }
      await entry.proc.stop({ immediate }).catch(() => undefined)
    } else {
      entry.handlers.clear()
      entry.leases.clear()
    }
    entry.ownership?.remove()
    entry.ownership = undefined
  }
}
