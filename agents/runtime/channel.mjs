// Own bounded IPC lifecycle. No third-party error body is relayed into logs.
import { randomUUID } from 'node:crypto'
export class HostChannel {
  constructor(child, { bootTimeoutMs = 90000, callTimeoutMs = 60000, onMessage = () => {}, onExit = () => {} } = {}) {
    this.listeners = new Set(); this.routeOwners = new Map(); this.child = child; this.pending = new Map(); this.dead = false; this.isReady = false; this.callTimeoutMs = callTimeoutMs
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject })
    // Boot can fail before detect/open awaits it; keep failure observable without
    // a process-level unhandled rejection during initial REST pairing.
    this.ready.catch(() => {})
    this.bootTimer = setTimeout(() => { this.fail('E_CHIEF_BOOT_TIMEOUT'); child.kill('SIGTERM') }, bootTimeoutMs)
    child.on('message', message => {
      if (!message || typeof message !== 'object') return
      if (message.type === 'ready') { this.isReady = true; clearTimeout(this.bootTimer); this.resolveReady(message) }
      if (message.type === 'fatal') { this.fail('E_CHIEF_BOOT'); child.kill('SIGTERM') }
      if (message.type === 'response') {
        const p = this.pending.get(message.id)
        if (p) {
          clearTimeout(p.timer); this.pending.delete(message.id)
          if (message.error) {
            // Keep the host's own code (E_CONFLICT for a duplicate Bot name, E_VALIDATION, …) and structured message/details
            // so the hub and the UI can explain the failure; only truly unknown host failures collapse to E_CHIEF_COMMAND_FAILED.
            const code = typeof message.error === 'string' && /^E_[A-Z0-9_]+$/.test(message.error) ? message.error : 'E_CHIEF_COMMAND_FAILED'
            const detailMsg = typeof message.errorMessage === 'string' && message.errorMessage.trim() !== '' ? message.errorMessage.trim() : code
            const err = Object.assign(new Error(detailMsg), { code })
            if (message.errorDetails && typeof message.errorDetails === 'object' && !Array.isArray(message.errorDetails)) {
              err.details = message.errorDetails
            }
            p.reject(err)
          } else p.resolve(message.value)
        }
      }
      if (message.type === 'vault-observation' && typeof message.requestId === 'string') {
        let claimed = false
        const wrapped = { ...message, __claimVaultObservation: () => { claimed = true } }
        onMessage(wrapped)
        for (const listener of this.listeners) listener(wrapped)
        if (!claimed) {
          const hasWrites = Array.isArray(message.writes) && message.writes.length > 0
          this.send({
            type: 'vault-observation-result',
            requestId: message.requestId,
            ok: !hasWrites,
            unclaimed: true,
            ...(hasWrites ? {
              code: 'E_UNCLAIMED_OBSERVATION',
              paths: message.writes.map(w => w?.path).filter(p => typeof p === 'string'),
              feedback: '[Anywhere 文档同步失败] 当前会话未完成归属绑定，Vault 写入已被拦截并回滚。',
            } : {}),
          })
        }
        return
      }
      onMessage(message)
      for (const listener of this.listeners) listener(message)
    })
    child.once('error', () => this.fail('E_CHIEF_HOST_START'))
    child.once('exit', () => { this.fail('E_CHIEF_HOST_EXIT'); onExit() })
  }
  onMessage(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  /** Record that `owner` (an adapter token) owns native session id `id`, so sibling adapters skip buffering its frames. */
  claimRoute(id, owner) {
    if (typeof id !== 'string' || id === '' || !owner) return
    let owners = this.routeOwners.get(id)
    if (!owners) { owners = new Set(); this.routeOwners.set(id, owners) }
    owners.add(owner)
  }
  releaseRoute(id, owner) {
    const owners = this.routeOwners.get(id)
    if (!owners) return
    owners.delete(owner)
    if (owners.size === 0) this.routeOwners.delete(id)
  }
  releaseOwner(owner) {
    if (!owner) return
    for (const [id, owners] of this.routeOwners) {
      owners.delete(owner)
      if (owners.size === 0) this.routeOwners.delete(id)
    }
  }
  isRouteClaimedByOther(id, owner) {
    const owners = this.routeOwners.get(id)
    if (!owners || owners.size === 0) return false
    if (owners.size === 1 && owners.has(owner)) return false
    return true
  }
  send(message) {
    if (this.dead || !this.child?.connected) return false
    try { this.child.send(message, () => {}); return true } catch { return false }
  }
  fail(code) {
    this.dead = true; clearTimeout(this.bootTimer); this.rejectReady(new Error(code))
    for (const p of this.pending.values()) { clearTimeout(p.timer); const failure = p.method === 'send' ? 'E_OUTCOME_UNKNOWN' : code; p.reject(Object.assign(new Error(failure), { code: failure })) }
    this.pending.clear()
  }
  async request(method, params = {}, opts = {}) {
    await this.ready
    if (this.dead || !this.child.connected) throw Object.assign(new Error('E_CHIEF_HOST_EXIT'), { code: 'E_CHIEF_HOST_EXIT' })
    const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : this.callTimeoutMs
    return new Promise((resolve, reject) => {
      const timeoutCode = method === 'send' ? 'E_OUTCOME_UNKNOWN' : 'E_CHIEF_TIMEOUT'
      const id = randomUUID(); const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(timeoutCode), { code: timeoutCode })) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try { this.child.send({ type: 'request', id, method, params }, error => { if (!error) return; const p = this.pending.get(id); if (p) { clearTimeout(p.timer); this.pending.delete(id); reject(Object.assign(new Error('E_CHIEF_HOST_EXIT'), { code: 'E_CHIEF_HOST_EXIT' })) } }) } catch { clearTimeout(timer); this.pending.delete(id); reject(Object.assign(new Error('E_CHIEF_HOST_EXIT'), { code: 'E_CHIEF_HOST_EXIT' })) }
    })
  }
  async dispose(graceMs = 3000, termMs = 1500) {
    const c = this.child
    if (c.exitCode !== null || c.signalCode !== null) return
    const wait = ms => new Promise(resolve => {
      const timer = setTimeout(() => { c.off('exit', done); resolve(false) }, ms)
      timer.unref?.()
      const done = () => { clearTimeout(timer); resolve(true) }
      c.once('exit', done)
    })
    // If the child has not finished booting (`ready`), it may not have attached its IPC `message`
    // listener yet — skip the graceful IPC wait and escalate directly to SIGTERM -> SIGKILL.
    if (this.isReady && c.connected && graceMs > 0) {
      const graceful = wait(graceMs)
      try { c.send({ type: 'shutdown' }, () => {}) } catch {}
      if (await graceful) return
    }
    const terminated = wait(termMs); try { c.kill('SIGTERM') } catch {}
    if (await terminated) return
    const killed = wait(termMs); try { c.kill('SIGKILL') } catch {}
    if (!await killed) throw new Error('E_CHIEF_PROCESS_REMAINS')
  }
}
