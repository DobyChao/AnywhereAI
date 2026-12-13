import WebSocket from 'ws'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { PROTOCOL_VERSION, type SessionEventDraft, type NodeHello, type Frame } from '@anywhereai/protocol'
import { createRootLogger } from '../src/util/logger.ts'
import { Db, runMigrations } from '../src/db/pool.ts'
import { startEmbedded, createDatabase, type EmbeddedDb } from '../src/db/embedded.ts'
import { AuthService } from '../src/auth/service.ts'
import { SessionStore } from '../src/store/sessions.ts'
import { Fanout } from '../src/hub/fanout.ts'
import { Hub } from '../src/hub/hub.ts'
import { bootCore, type Core } from '../src/boot.ts'
import type { TokenScope } from '@anywhereai/protocol'
import type { Maintenance } from '../src/maint/timers.ts'
import { loadConfig, type Config } from '../src/config.ts'
import { defer } from '../src/util/sync.ts'

export const ADMIN = 'admin-token-for-tests-0123456789abcdef'
let sharedPg: EmbeddedDb | undefined

export interface Env {
  db: Db; hub: Hub; auth: AuthService; store: SessionStore; fanout: Fanout; app: FastifyInstance; cfg: Config; maint: Maintenance; core: Core
  base: string; wsUrl: string; logs: string[]
  http(method: string, path: string, opts?: { body?: unknown; token?: string | null; headers?: Record<string, string>; query?: Record<string, string | number | boolean | undefined> }): Promise<{ status: number; body: any }>
  pairDevice(name?: string, role?: 'device' | 'client', scope?: TokenScope): Promise<{ deviceId: string; token: string }>
  close(): Promise<void>
}

export async function makeEnv(over: Record<string, string> = {}, boot: { docNow?: () => number; tokenizer?: false; summarizer?: import('../src/digest/summarize.ts').Summarizer; chiefNow?: () => number; embedder?: import('../src/docs/embeddings.ts').EmbeddingClient; llmFetch?: typeof fetch; watcherFetch?: import('../src/chief/watchers.ts').SafeFetchImpl; allowLoopbackWatchers?: boolean; externalWebhookFetch?: typeof fetch; allowLoopbackExternalWebhooks?: boolean; externalSweepIntervalMs?: number } = {}): Promise<Env> {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) { sharedPg ??= await startEmbedded(); url = sharedPg.url }
  const dbUrl = await createDatabase(url, 't' + randomBytes(5).toString('hex'))
  const logs: string[] = []
  const log = createRootLogger({ level: 'debug', destination: { write: (s: string) => { logs.push(s); return true } } as unknown as NodeJS.WritableStream })
  const envVars: Record<string, string | undefined> = { AA_DATA_DIR: '/tmp/aa-test-data', AA_ADMIN_TOKEN: ADMIN, AA_PORT: '0', AA_HEARTBEAT_MS: '60000', AA_RPC_TIMEOUT_MS: '2000', AA_HELLO_TIMEOUT_MS: '2000', AA_MAX_FRAME_BYTES: '65536', AA_MAINT_INTERVAL_MS: '3600000', AA_DEVICE_OFFLINE_GRACE_MS: '0', ...over }
  if (over['NO_ADMIN'] !== undefined) { delete envVars['AA_ADMIN_TOKEN']; delete envVars['NO_ADMIN'] }
  const cfg = loadConfig(envVars)
  const db = new Db(dbUrl, log)
  const core = await bootCore(cfg, log, db, boot)
  const { auth, store, hub, app, maint } = core
  const fanout = hub.fanout
  const port = (app.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  const env: Env = {
    db, hub, auth, store, fanout, app, cfg, maint, core, base, wsUrl: `ws://127.0.0.1:${port}/api/v1/link`, logs,
    async http(method, path, opts = {}) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) }
      const tok = opts.token === undefined ? ADMIN : opts.token
      if (tok) headers['authorization'] = 'Bearer ' + tok
      if (opts.body !== undefined) headers['content-type'] = 'application/json'
      const qs = opts.query ? Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : ''
      const r = await fetch(base + path + (qs ? (path.includes('?') ? '&' : '?') + qs : ''), { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) })
      const text = await r.text()
      let body: unknown = text
      try { body = JSON.parse(text) } catch { /* not json */ }
      return { status: r.status, body }
    },
    async pairDevice(name = 'test-dev', role = 'device', scope?: TokenScope) {
      const code = await auth.createPairingCode({ kind: 'admin' }, { role, ...(scope ? { scope } : {}) })
      const r = await auth.pair({ protocolVersions: ['1.0'], pairingCode: code.pairingCode, device: deviceInfo(name), client: { kind: 'node', version: '0' } }, '127.0.0.1')
      return { deviceId: r.deviceId, token: r.deviceToken }
    },
    async close() { await core.stop() },
  }
  return env
}
export async function stopShared(): Promise<void> { if (sharedPg) { await sharedPg.stop(); sharedPg = undefined } }

export function deviceInfo(name: string) {
  return { id: 'local-' + name, name, platform: 'linux' as const, os: { name: 'linux' }, app: { name: 'test', version: '0' } }
}
export function nodeHello(name = 'test-dev', revision = 1, agents?: unknown[], tools: unknown[] = []): NodeHello {
  return {
    device: deviceInfo(name), presence: { state: 'online' }, tools: tools as NodeHello['tools'], revision,
    agents: (agents as NodeHello['agents'] | undefined) ?? [{ id: 'agent-1', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } }],
    paths: { home: { path: '/tmp/h', source: 'default' }, vault: { path: '/tmp/v', source: 'default' }, workspace: { path: '/tmp/w', source: 'default' }, denied: ['~/.claude'] },
  }
}

type Handler = (params: any) => unknown | Promise<unknown>
/** Scripted device node: speaks the protocol over a real WebSocket. */
export class TestDevice {
  ws!: WebSocket
  handlers = new Map<string, Handler>()
  notifications: { method: string; params: any }[] = []
  closed = defer<{ code: number; reason: string }>()
  private pending = new Map<string, { resolve(v: any): void; reject(e: any): void }>()
  private n = 1
  closeInfo: { code: number; reason: string } | undefined
  readonly env: Env
  readonly token: string
  readonly name: string
  /** custom agent declarations sent in core.hello (default: one `agent-1`, fork none, ask digest) */
  agents: unknown[] | undefined
  /** custom device tool declarations sent in core.hello (default: none) */
  tools: unknown[] | undefined
  /** optional extra `node.hello.meta` fields (e.g. `machineFingerprint` or `ssh-relay` metadata) */
  meta: Record<string, unknown> | undefined
  /** optional protocol feature flags advertised in `core.hello` */
  features: string[] | undefined
  constructor(env: Env, token: string, name = 'test-dev') { this.env = env; this.token = token; this.name = name }
  async connect(opts: { hello?: boolean; revision?: number } = {}): Promise<any> {
    this.ws = new WebSocket(this.env.wsUrl, { maxPayload: 64 * 1024 * 1024 })
    this.closed = defer()
    await new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej) })
    this.ws.on('message', (d) => void this.onMsg(d.toString()))
    this.ws.on('close', (code, reason) => { this.closeInfo = { code, reason: reason.toString() }; this.closed.resolve(this.closeInfo); for (const p of this.pending.values()) p.reject(new Error('closed')); this.pending.clear() })
    if (opts.hello === false) return undefined
    return this.hello(opts.revision)
  }
  hello(revision = 1) {
    const base = nodeHello(this.name, revision, this.agents, this.tools ?? [])
    const node = this.meta ? { ...base, meta: { ...(base.meta ?? {}), ...this.meta } } : base
    return this.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: this.token,
      client: { kind: 'node', version: '0' },
      ...(this.features ? { features: this.features } : {}),
      node,
    })
  }
  private async onMsg(text: string): Promise<void> {
    const f = JSON.parse(text) as Frame
    if (f.type === 'response') { const p = this.pending.get(f.id); if (p) { this.pending.delete(f.id); f.ok ? p.resolve(f.result) : p.reject(Object.assign(new Error(f.error.message), { code: f.error.code, details: f.error.details })) } return }
    if (f.type === 'notification') { this.notifications.push({ method: f.method, params: f.params }); return }
    const h = this.handlers.get(f.method)
    if (!h) { this.ws.send(JSON.stringify({ type: 'response', id: f.id, ok: false, error: { code: 'E_UNSUPPORTED_METHOD', message: 'x' } })); return }
    try { const r = await h(f.params); if (r !== 'NO_REPLY') this.ws.send(JSON.stringify({ type: 'response', id: f.id, ok: true, result: r ?? {} })) }
    catch (e) { this.ws.send(JSON.stringify({ type: 'response', id: f.id, ok: false, error: { code: (e as { code?: string }).code ?? 'E_INTERNAL', message: (e as Error).message, ...((e as { details?: unknown }).details !== undefined ? { details: (e as { details?: unknown }).details } : {}) } })) }
  }
  rpc(method: string, params: unknown, extra: Record<string, unknown> = {}): Promise<any> {
    const id = 'd' + String(this.n++)
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ type: 'request', id, method, params, ...extra })) })
  }
  raw(text: string): void { this.ws.send(text) }
  async upsertSession(id: string, extra: Record<string, unknown> = {}) {
    return this.rpc('core.session.upsert', { session: { id, agentId: 'agent-1', title: 't-' + id, state: 'idle', startedBy: 'device', writes: false, ...extra } })
  }
  append(sessionId: string, events: SessionEventDraft[]) { return this.rpc('core.events.append', { sessionId, events }) }
  close(): void { try { this.ws.close() } catch { /* ok */ } }
  terminate(): void { this.ws.terminate() }
}

let streamCounter = 0
export function ev(sessionId: string, kind: string, srcSeq: number, extra: Record<string, unknown> = {}, idx = 0, stream = 's1'): SessionEventDraft {
  streamCounter++
  const base: Record<string, unknown> = { sessionId, agentPath: [], receivedAt: 1_700_000_000_000 + streamCounter, source: { streamId: stream, seq: srcSeq, index: idx }, kind }
  switch (kind) {
    case 'text_delta': base['text'] = 'x'; break
    case 'turn_started': break
    case 'turn_ended': base['outcome'] = { kind: 'completed' }; break
    case 'notice': base['tone'] = 'info'; break
    case 'app_request': base['requestId'] = 'rq1'; base['type'] = 'approval'; base['requestKind'] = 'approval'; break
    default: break
  }
  return { ...base, ...extra } as unknown as SessionEventDraft
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 3000, step = 10): Promise<void> {
  const t = Date.now()
  while (!(await fn())) { if (Date.now() - t > ms) throw new Error('waitFor timeout'); await sleep(step) }
}

/** Minimal SSE client for tests. */
export async function openSse(url: string, token: string | null, headers: Record<string, string> = {}) {
  const ac = new AbortController()
  const res = await fetch(url, { headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, signal: ac.signal })
  const msgs: any[] = []
  let ended = false
  if (res.status === 200 && res.body) {
    const dec = new TextDecoder(); let buf = ''
    void (async () => {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true })
          let i: number
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2)
            const data = block.split('\n').find((l) => l.startsWith('data: '))
            if (data) msgs.push(JSON.parse(data.slice(6)))
          }
        }
      } catch { /* aborted */ }
      ended = true
    })()
  }
  return { status: res.status, headers: res.headers, msgs, abort: () => ac.abort(), get ended() { return ended } }
}
