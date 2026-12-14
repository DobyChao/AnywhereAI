import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'
import { SseParser } from '../src/sse.ts'
// @ts-expect-error production runtime is plain ESM
import { createDshAdapter } from '../runtime/adapter.mjs'
// @ts-expect-error production runtime is plain ESM
import { closePinnedWorkerSession, ensureBotTools, removeMissingBotAgents } from '../runtime/bot-host.mjs'
// @ts-expect-error production runtime is plain ESM
import { HostChannel } from '../runtime/channel.mjs'
// @ts-expect-error production runtime is plain ESM
import { createWrappedChromium } from '../runtime/playwright-wrapper.mjs'
// @ts-expect-error production runtime is plain ESM
import { registerSessionLlmToolFilter } from '../runtime/policy-core.mjs'

test('closePinnedWorkerSession disposes worker Cordis scope, MCP fork, and root LLM tool filter', async () => {
  let mcpDisposed = false
  let scopeDisposed = false
  let llmFilterHook: ((opts: any, next: () => any) => any) | undefined
  const rootCtx = {
    on(event: string, fn: (opts: any, next: () => any) => any) {
      if (event === 'llm/stream') llmFilterHook = fn
    },
    get() { return undefined },
  }
  const mountedTools = new Set<string>()
  const workerAgent = {
    id: 'ses-worker-1',
    session: { id: 'ses-worker-1' },
    ctx: {
      root: rootCtx,
      scope: { dispose() { scopeDisposed = true } },
      get(name: string) {
        if (name === 'tools') {
          return { definitions: () => [...mountedTools].map((t) => ({ name: t })) }
        }
        return undefined
      },
      plugin(_mod: unknown, _cfg: unknown) {
        mountedTools.add('mcp__anywhere__source_events')
        return {
          await: async () => {},
          dispose: () => { mcpDisposed = true; mountedTools.clear() },
        }
      },
    },
  }
  const controller = {
    async resolveAgent(sid: string) { return sid === 'ses-worker-1' ? { agent: workerAgent } : undefined },
    async cancel() {},
  }
  await ensureBotTools({
    sessionController: controller,
    mcpClient: {},
    bot: { id: 'bot-mon', sessionId: 'ses-worker-1' },
    config: { url: 'http://127.0.0.1/mcp' },
    requiredTool: 'mcp__anywhere__source_events',
  })
  let filterCalls = 0
  registerSessionLlmToolFilter(workerAgent, (name: string) => {
    filterCalls += 1
    return name === 'read'
  })
  // Before close: filter is active
  assert.ok(llmFilterHook)
  llmFilterHook!({ sessionId: 'ses-worker-1', tools: [{ name: 'bash' }, { name: 'read' }] }, () => 'passed')
  assert.ok(filterCalls > 0)

  let archivedSid = ''
  const res = await closePinnedWorkerSession({
    held: { sessionId: 'ses-worker-1', botId: 'bot-mon', pinned: true },
    workspaceRegistry: { async archiveSession(sid: string) { archivedSid = sid } },
    controller,
    agents: new Map([['ses-worker-1', workerAgent]]),
    rootCtx,
  })
  assert.deepEqual(res, { archived: true, closed: true })
  assert.equal(archivedSid, 'ses-worker-1')
  assert.equal(mcpDisposed, true, 'mounted MCP fork must be disposed')
  assert.equal(scopeDisposed, true, 'worker Cordis scope must be disposed')

  // After close: filter entry is removed so closed worker session never retains closure
  const before = filterCalls
  llmFilterHook!({ sessionId: 'ses-worker-1', tools: [{ name: 'bash' }] }, () => 'passed')
  assert.equal(filterCalls, before, 'LLM tool filter should no longer run for disposed worker')
})

test('HostChannel route claims stop cross-Bot unrouted amplification and detach() releases deleted Bot listener without killing channel', async () => {
  const fakeChild = Object.assign(new EventEmitter(), {
    connected: true,
    exitCode: null,
    signalCode: null,
    send(msg: any, cb?: (err?: Error | null) => void) {
      if (msg?.type === 'request' && msg.method === 'open') {
        const ref = `native:${msg.params.botId ?? 'chief'}`
        queueMicrotask(() => fakeChild.emit('message', { type: 'response', id: msg.id, value: { engineRef: ref } }))
      } else if (msg?.type === 'request' && msg.method === 'state') {
        queueMicrotask(() => fakeChild.emit('message', { type: 'response', id: msg.id, value: { questions: {}, work: { approvals: [] } } }))
      }
      cb?.(null)
    },
    kill() {},
  })
  const channel = new HostChannel(fakeChild)
  fakeChild.emit('message', { type: 'ready' })
  await channel.ready

  const chiefAdapter = createDshAdapter({ channel, DraftEmitter, role: 'chief' })
  const botAdapter = createDshAdapter({ channel, DraftEmitter, role: 'chief', fixedBotId: 'bot-a' })
  assert.equal(channel.listeners.size, 2)

  const chiefSess = await chiefAdapter.open({ sessionId: 'p-chief', cwd: '/tmp' })
  const chiefEvents: unknown[] = []
  chiefSess.onEvent((e: unknown) => chiefEvents.push(e))

  // Emit frames for Chief; botAdapter should NOT buffer them because Chief owns `native:chief`
  for (let i = 0; i < 20; i++) {
    fakeChild.emit('message', {
      type: 'session-event',
      id: 'native:chief',
      event: { type: 'turn/start', seq: i + 1, data: { turn: i + 1 } },
    })
  }
  assert.ok(chiefEvents.length > 0)

  // Removing a deleted server-bot calls adapter.detach(), removing its listener without killing channel
  const agents = [
    { id: 'chief', kind: 'super', adapter: chiefAdapter },
    { id: 'bot-a', kind: 'server-bot', adapter: botAdapter },
  ]
  const changed = removeMissingBotAgents({ agents, bots: [{ id: 'chief', name: 'Chief' }] })
  assert.equal(changed, true)
  assert.equal(channel.listeners.size, 1, 'deleted bot listener must be unsubscribed')
  assert.equal(channel.dead, false, 'detaching one bot must not kill the shared HostChannel')

  chiefAdapter.detach()
  assert.equal(channel.listeners.size, 0)
})

test('createWrappedChromium enforces AA_BROWSER_MAX_TABS by closing oldest background tabs', async () => {
  const closedPages: string[] = []
  const openList: Array<{ id: string; closed: boolean; isClosed: () => boolean; close: () => Promise<void> }> = []
  const contextEmitter = new EventEmitter()
  const fakeContext = Object.assign(contextEmitter, {
    pages: () => openList,
  })
  const makePage = (id: string) => ({
    id,
    closed: false,
    isClosed() { return this.closed },
    async close() { this.closed = true; closedPages.push(id) },
  })
  const fakeBase = {
    executablePath: () => '/usr/bin/chromium',
    async launchPersistentContext() { return fakeContext },
  }
  const wrapped = createWrappedChromium(() => fakeBase, {
    platform: 'linux',
    arch: 'x64',
    getEnv: () => ({ AA_BROWSER_EXECUTABLE_PATH: '/usr/bin/chromium', AA_BROWSER_MAX_TABS: '2' }),
    pathExists: () => true,
    existsFn: () => false,
    readTextFn: () => 'NoNewPrivs:\t0\n',
  })
  await wrapped.launchPersistentContext('/tmp/p', { headless: true })
  for (const id of ['tab-1', 'tab-2', 'tab-3', 'tab-4']) {
    const p = makePage(id)
    openList.push(p)
    fakeContext.emit('page', p)
  }
  assert.deepEqual(closedPages, ['tab-1', 'tab-2'], 'oldest excess tabs beyond maxTabs=2 must be closed')
})

test('SseParser enforces hard buffer cap on malformed unterminated streams', () => {
  const parser = new SseParser()
  const bigChunk = 'x'.repeat(2 * 1024 * 1024 + 16)
  assert.throws(() => parser.push(bigChunk), /E_SSE_BUFFER_OVERFLOW/)
})
