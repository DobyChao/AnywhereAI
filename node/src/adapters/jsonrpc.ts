/**
 * Newline-delimited JSON-RPC peer over a child's stdio (requests we send, answers and server-initiated requests we receive).
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/jsonrpc.js — Apache-2.0, see NOTICE.
 * Changes: typed, request ids per peer, `onRequest` returns a promise, `feed()` for line input.
 */
import type { ChildProcess } from 'node:child_process'

export interface RpcErrorShape { code?: number; message?: string; data?: unknown }
type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void }

export class JsonRpcPeer {
  private nextId = 0
  private readonly pending = new Map<number | string, Pending>()
  requestHandler: ((method: string, params: unknown) => Promise<unknown> | undefined) | undefined
  notificationHandler: ((method: string, params: unknown) => void) | undefined
  private readonly write: (msg: unknown) => void
  constructor(write: (msg: unknown) => void) { this.write = write }

  close(error: unknown = new Error('the connection closed')): void {
    for (const [, p] of this.pending) p.reject(error)
    this.pending.clear()
  }

  handleLine(line: string): void {
    let m: Record<string, unknown>
    try { const v: unknown = JSON.parse(line); if (v === null || typeof v !== 'object' || Array.isArray(v)) return; m = v as Record<string, unknown> } catch { return }
    const id = m.id as number | string | undefined
    if (id !== undefined && (m.result !== undefined || m.error !== undefined) && typeof m.method !== 'string') {
      const call = this.pending.get(id)
      if (call === undefined) return
      this.pending.delete(id)
      if (m.error !== undefined) {
        const e = m.error as RpcErrorShape
        call.reject(Object.assign(new Error(e.message ?? 'request failed'), { code: e.code, data: e.data }))
      } else call.resolve(m.result)
      return
    }
    if (typeof m.method !== 'string') return
    if (id !== undefined) {
      const respond = (result: unknown): void => { this.write({ jsonrpc: '2.0', id, result: result ?? null }) }
      const refuse = (error: unknown): void => {
        const e = (typeof error === 'object' && error !== null ? error : { message: String(error) }) as RpcErrorShape
        this.write({ jsonrpc: '2.0', id, error: { code: e.code ?? -32603, message: String(e.message ?? error) } })
      }
      try {
        const answer = this.requestHandler?.(m.method, m.params)
        if (answer === undefined) { refuse({ code: -32601, message: `method not found: ${m.method}` }); return }
        void Promise.resolve(answer).then(respond, refuse)
      } catch (e) { refuse(e) }
      return
    }
    try { this.notificationHandler?.(m.method, m.params) } catch { /* one bad notice is dropped */ }
  }

  request(method: string, params?: unknown, opts: { timeout?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    const timeout = opts.timeout ?? 120_000
    const signal = opts.signal
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(signal?.reason ?? new Error('aborted'))
      }
      const cleanup = (): void => {
        if (timer) { clearTimeout(timer); timer = undefined }
        signal?.removeEventListener('abort', onAbort)
      }
      const done = (fn: (v: unknown) => void) => (v: unknown): void => { cleanup(); fn(v) }
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeout > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          cleanup()
          reject(new Error(`${method} timed out`))
        }, timeout)
        timer.unref?.()
      }
      try {
        this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (e) {
        this.pending.delete(id)
        done(reject)(e)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }
}

/** Feed a child's stdout into line-based handlers. Stdin errors (EPIPE on a dying child) are swallowed: exit handles them. */
export function wireLines(child: ChildProcess, onLine: (line: string) => void): void {
  child.stdin?.on('error', () => {})
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', lineSplitter(onLine))
}

const MAX_PENDING_LINE_CHARS = 32 * 1024 * 1024

/**
 * Chunk → trimmed non-empty lines. Only the new chunk is searched for newlines and a partial line is kept as a list
 * of pieces, so a single multi-megabyte line arriving in 64 KB chunks costs O(n), not O(n²) rescans/copies.
 * Oversized unterminated lines beyond `maxLineChars` are discarded until the next newline to prevent unbounded RAM growth.
 */
export function lineSplitter(onLine: (line: string) => void, maxLineChars = MAX_PENDING_LINE_CHARS): (chunk: string) => void {
  let pending: string[] = []
  let pendingChars = 0
  let droppingOversized = false
  return (chunk: string) => {
    let start = 0
    let at: number
    while ((at = chunk.indexOf('\n', start)) !== -1) {
      if (droppingOversized) {
        droppingOversized = false
        pending = []
        pendingChars = 0
        start = at + 1
        continue
      }
      const piece = chunk.slice(start, at)
      const line = (pending.length > 0 ? pending.join('') + piece : piece).trim()
      pending = []
      pendingChars = 0
      start = at + 1
      if (line !== '') onLine(line)
    }
    if (start < chunk.length && !droppingOversized) {
      const tail = start === 0 ? chunk : chunk.slice(start)
      pendingChars += tail.length
      if (maxLineChars > 0 && pendingChars > maxLineChars) {
        pending = []
        pendingChars = 0
        droppingOversized = true
      } else {
        pending.push(tail)
      }
    }
  }
}
