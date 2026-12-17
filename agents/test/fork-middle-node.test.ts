/**
 * Regression tests for DSH ordinary-agent middle-node forking (`agents/runtime/fork-boundary.mjs`,
 * `agents/runtime/adapter.mjs`, and `agents/runtime/ordinary-host.mjs`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error production runtime is plain ESM
import { resolveDshForkAtSeq } from '../runtime/fork-boundary.mjs'
// @ts-expect-error production runtime is plain ESM
import { createDshAdapter } from '../runtime/adapter.mjs'
// @ts-expect-error production runtime is plain ESM
import { HostChannel } from '../runtime/channel.mjs'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'

const ORDINARY_HOST_PATH = fileURLToPath(new URL('../runtime/ordinary-host.mjs', import.meta.url))

function makeSampleEvents() {
  return [
    { type: 'user/message', seq: 0, time: 1000, data: { content: 'turn 1' } },
    { type: 'turn/start', seq: 1, time: 1010, data: { turn: 1 } },
    { type: 'assistant/message', seq: 2, time: 1050, data: { message: 'alpha' } },
    { type: 'turn/end', seq: 3, time: 1100, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 4, time: 2000, data: { content: 'turn 2' } },
    { type: 'turn/start', seq: 5, time: 2010, data: { turn: 2 } },
    { type: 'assistant/message', seq: 6, time: 2050, data: { message: 'beta' } },
    { type: 'turn/end', seq: 7, time: 2100, data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 8, time: 3000, data: { content: 'turn 3' } },
    { type: 'turn/start', seq: 9, time: 3010, data: { turn: 3 } },
    { type: 'assistant/message', seq: 10, time: 3050, data: { message: 'gamma' } },
    { type: 'turn/end', seq: 11, time: 3100, data: { turn: 3, reason: { kind: 'completed' } } },
  ]
}

test('resolveDshForkAtSeq resolves exact turn/end seq for middle-node forks and fails closed when unresolved', () => {
  const events = makeSampleEvents()

  // Session-level fork omits atSeq (lets DSH use latestCompletedPrefixBoundary)
  assert.deepEqual(resolveDshForkAtSeq(events, {}), { atSeq: undefined })

  // Exact ordinal match (immune to clock skew)
  assert.deepEqual(
    resolveDshForkAtSeq(events, { upToAt: 999999, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true }),
    { atSeq: 3 },
  )
  assert.deepEqual(
    resolveDshForkAtSeq(events, { upToAt: 1050, upToTurn: 2, totalCompletedTurns: 3, historicalCut: true }),
    { atSeq: 7 },
  )

  // Timestamp enclosing-turn match without upToTurn
  assert.deepEqual(resolveDshForkAtSeq(events, { upToAt: 1050 }), { atSeq: 3 })
  assert.deepEqual(resolveDshForkAtSeq(events, { upToAt: 2100 }), { atSeq: 7 })
  assert.deepEqual(resolveDshForkAtSeq(events, { upToAt: 3100 }), { atSeq: 11 })

  // Unresolved historical cut MUST throw E_FORK_UNSUPPORTED rather than silently forking from latest
  assert.throws(
    () => resolveDshForkAtSeq([], { upToAt: 1100, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true }),
    (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.reason === 'fork_point_unresolved',
  )
  // Latest completed turn (historicalCut: false) may safely fall back to omitted atSeq
  assert.deepEqual(
    resolveDshForkAtSeq([], { upToAt: 3100, upToTurn: 3, totalCompletedTurns: 3, historicalCut: false }),
    { atSeq: undefined },
  )
})

test('DSH adapter + ordinary-host.mjs IPC passes exact atSeq to sessionController.fork for middle-node forks', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dsh-mid-fork-')))
  const dshHome = join(root, 'dsh')
  const workDir = join(root, 'work')
  const vaultDir = join(root, 'vault')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  const loaderPath = join(root, 'stub-loader.mjs')
  const eventsJson = JSON.stringify(makeSampleEvents())
  const forkCallsFile = join(root, 'fork-calls.jsonl')

  writeFileSync(loaderPath, `
import { registerHooks } from 'node:module'
import { appendFileSync } from 'node:fs'
const STUB_MODS = new Set([
  'yaml',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh/profile-boot',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-user-approval',
  '@anywhereai/agents',
])
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUB_MODS.has(specifier)) return { url: 'stub:///' + encodeURIComponent(specifier), shortCircuit: true }
    if (specifier === './ripgrep-shim.mjs') return { url: 'stub:///ripgrep-shim', shortCircuit: true }
    if (specifier === './vault-observer.mjs') return { url: 'stub:///vault-observer', shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('stub:///')) return nextLoad(url, context)
    const spec = decodeURIComponent(url.slice('stub:///'.length))
    if (spec === 'yaml') {
      return { format: 'module', shortCircuit: true, source: 'export const stringify = (v) => JSON.stringify(v, null, 2); export const parse = (s) => { try { return JSON.parse(s) } catch { return {} } }' }
    }
    if (spec === 'ripgrep-shim') {
      return { format: 'module', shortCircuit: true, source: 'export const ensureRipgrepSupport = () => ({ ok: true }); export const attachRipgrepSubprocessFallback = () => {}' }
    }
    if (spec === 'vault-observer') {
      return { format: 'module', shortCircuit: true, source: 'export const installVaultObserver = () => {}' }
    }
    if (spec === '@deepseek-ai/dsh-app-boot') {
      return {
        format: 'module', shortCircuit: true,
        source: \`
          import { mkdirSync } from 'node:fs'
          import { join } from 'node:path'
          export const resolveProfileDir = (p) => join(process.env.DSH_HOME, 'profiles', p)
          export const initProfile = (d) => mkdirSync(d, { recursive: true })
          export const loadLayeredEnv = () => ({})
          export const loadProfileDirectory = (_n, d) => ({ dir: d, skippedBundles: [] })
        \`,
      }
    }
    if (spec === '@deepseek-ai/dsh-sandbox-policy') {
      return { format: 'module', shortCircuit: true, source: 'export const setSandboxMode = () => {}' }
    }
    if (spec === '@deepseek-ai/dsh-user-approval') {
      return { format: 'module', shortCircuit: true, source: 'export const setApprovalPolicy = () => {}' }
    }
    if (spec === '@deepseek-ai/dsh/profile-boot') {
      return {
        format: 'module', shortCircuit: true,
        source: \`
          import { appendFileSync } from 'node:fs'
          const EVENTS = ${eventsJson}
          const FORK_LOG = ${JSON.stringify(forkCallsFile)}
          export async function runProfile() {
            const sessions = new Map()
            let seq = 0
            const ctx = {
              systemPrompt: { section: () => () => {} },
              effect: () => () => {},
              on: () => () => {},
              plugin: () => ({ await: async () => {} }),
              get: (k) => {
                if (k === 'sessionController') {
                  return {
                    create: async ({ sessionId, cwd }) => {
                      const session = { id: sessionId, header: { cwd }, snapshotEvents: () => EVENTS }
                      sessions.set(sessionId, { session, ctx: { get: (n) => (n === 'tools' ? { definitions: () => [] } : ctx.get(n)) } })
                      return { sessionId }
                    },
                    resolveAgent: async (sessionId) => ({ agent: sessions.get(sessionId) }),
                    selectModel: async () => {},
                    cancel: async () => true,
                    fork: async (req) => {
                      appendFileSync(FORK_LOG, JSON.stringify(req) + String.fromCharCode(10))
                      return { sessionId: 'dsh-fork-' + (++seq) }
                    },
                  }
                }
                if (k === 'sessionQuery') {
                  return {
                    observeSession: async () => ({ events: EVENTS, [Symbol.dispose]() {} }),
                  }
                }
                if (k === 'agents') return { get: (id) => sessions.get(id) }
                if (k === 'webServer') return { port: 0 }
                if (k === 'connection') return { authenticatedUrl: (b) => b }
                return undefined
              },
            }
            return { ctx, shutdown: { shutdown: async () => {} } }
          }
        \`,
      }
    }
    return { format: 'module', shortCircuit: true, source: 'export default {}' }
  },
})
`, 'utf8')

  let child: ChildProcess | undefined
  try {
    child = fork(ORDINARY_HOST_PATH, [], {
      cwd: workDir,
      execArgv: ['--import', pathToFileURL(loaderPath).href],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        PATH: process.env['PATH'],
        HOME: join(root, 'home'),
        DSH_HOME: dshHome,
        AA_HOME: root,
        AA_VAULT: vaultDir,
        AA_MODEL_PROVIDER: 'deepseek',
        AA_MODEL_ID: 'deepseek-chat',
        AA_MODEL_BASE_URL: 'http://127.0.0.1:1',
      },
    })
    const stderrChunks: string[] = []
    child.stderr?.on('data', (d) => stderrChunks.push(String(d)))
    const channel = new HostChannel(child, { bootTimeoutMs: 15_000, callTimeoutMs: 15_000 })
    try { await channel.ready } catch (err) { throw new Error(`${String(err)}\nstderr:\n${stderrChunks.join('')}`) }
    const adapter = createDshAdapter({ channel, DraftEmitter, role: 'agent', forkSupported: true })
    const sess = await adapter.open({ sessionId: 'ses-dsh-1', cwd: workDir })

    // 1) Middle-node fork at Turn 1 -> controller.fork MUST receive atSeq: 3 (Turn 1 turn/end)
    const r1 = await sess.fork('last_turn_end', { upToAt: 1050, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
    assert.equal(r1.forkRef, 'dsh-fork-1')

    // 2) Middle-node fork at Turn 2 using upToAt only -> controller.fork MUST receive atSeq: 7
    const r2 = await sess.fork('last_turn_end', { upToAt: 2050 })
    assert.equal(r2.forkRef, 'dsh-fork-2')

    // 3) Session-level fork -> controller.fork receives no atSeq
    const r3 = await sess.fork('last_turn_end')
    assert.equal(r3.forkRef, 'dsh-fork-3')

    const { readFileSync } = await import('node:fs')
    const calls = readFileSync(forkCallsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { sessionId: string; atSeq?: number })
    assert.equal(calls.length, 3)
    assert.equal(calls[0]!.atSeq, 3, 'Turn 1 fork must cut DSH session at exact turn/end seq=3')
    assert.equal(calls[1]!.atSeq, 7, 'Turn 2 fork must cut DSH session at exact turn/end seq=7')
    assert.equal(calls[2]!.atSeq, undefined, 'Session-level fork omits atSeq')

    await channel.dispose()
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
})
