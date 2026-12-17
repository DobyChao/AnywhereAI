/**
 * Phase 3 regression & offline adversarial suite for `@anywhereai/agents`:
 * - ANW-KI-02: `agents/runtime/ordinary-host.mjs` canonicalizes symlinked `vault`, `workspaceRoot`, and session `cwd`
 *              via `realpathSync` (with ancestor fallback) and pairs `sandbox-policy` (`danger-full-access`) with
 *              matching `approval` (`policy: 'never'`) so `PermissionPresetService` activates cleanly and exposes all presets.
 * - ANW-KI-06: Offline adversarial coverage across `ordinary-host.mjs`, `adapter.mjs`, `projector.mjs`,
 *              `subagent-mapping.mjs`, and `host-commands.mjs` (full permission preset switching & failed switch rollback,
 *              out-of-order/nested subagent lifecycle, missing `subagent/end`, abnormal `stopReason`, disconnect cleanup).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'
// @ts-expect-error production runtime is plain ESM
import { createDshAdapter } from '../runtime/adapter.mjs'
// @ts-expect-error production runtime is plain ESM
import { DshProjector, outcomeOf } from '../runtime/projector.mjs'
// @ts-expect-error production runtime is plain ESM
import { buildSubagentPromptRequest, mapSubagentDescendants, subagentErrorCode, subagentHostError } from '../runtime/subagent-mapping.mjs'
// @ts-expect-error production runtime is plain ESM
import { applyDshMode, listDshCommands, readDshCurrentPreset, readDshModes, readDshModeState } from '../runtime/host-commands.mjs'

const TEMP_BASE = '/tmp/aa-p3-node-agents'
const ORDINARY_HOST_PATH = fileURLToPath(new URL('../runtime/ordinary-host.mjs', import.meta.url))

function makeTempDir(prefix: string): string {
  mkdirSync(TEMP_BASE, { recursive: true })
  return mkdtempSync(join(TEMP_BASE, prefix))
}

function writeOrdinaryHostStubLoader(loaderPath: string): void {
  const stubSource = `
import { registerHooks } from 'node:module'

const STUB_PREFIX = 'aa-ordinary-host-stub:'
const STUB_SPECIFIERS = new Set([
  'yaml',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh/profile-boot',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-user-approval',
  '@anywhereai/agents',
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUB_SPECIFIERS.has(specifier)) {
      return { url: STUB_PREFIX + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === './ripgrep-shim.mjs') {
      return { url: STUB_PREFIX + 'ripgrep-shim', shortCircuit: true }
    }
    if (specifier === './vault-observer.mjs') {
      return { url: STUB_PREFIX + 'vault-observer', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(STUB_PREFIX)) return nextLoad(url, context)
    const name = decodeURIComponent(url.slice(STUB_PREFIX.length))
    if (name === 'yaml') {
      return { format: 'module', shortCircuit: true, source: 'export const stringify = (v) => JSON.stringify(v, null, 2); export const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };' }
    }
    if (name === 'ripgrep-shim') {
      return { format: 'module', shortCircuit: true, source: 'export function ensureRipgrepSupport() { return { ok: true }; } export function attachRipgrepSubprocessFallback() {}' }
    }
    if (name === 'vault-observer') {
      return { format: 'module', shortCircuit: true, source: 'export function installVaultObserver() {}' }
    }
    if (name === '@deepseek-ai/dsh-sandbox-policy') {
      return { format: 'module', shortCircuit: true, source: 'export function setSandboxMode(session, mode) { session.sandboxMode = mode; }' }
    }
    if (name === '@deepseek-ai/dsh-user-approval') {
      return { format: 'module', shortCircuit: true, source: 'export function setApprovalPolicy(session, policy) { session.approvalPolicy = policy; }' }
    }
    if (name === '@deepseek-ai/dsh-app-boot') {
      return {
        format: 'module',
        shortCircuit: true,
        source: \`
          import { mkdirSync } from 'node:fs'
          import { join } from 'node:path'
          export const resolveProfileDir = (name) => join(process.env.DSH_HOME || process.cwd(), 'profiles', name)
          export const initProfile = (dir) => { mkdirSync(dir, { recursive: true }) }
          export const loadProfileDirectory = (_app, dir) => ({ dir, skippedBundles: [] })
          export const loadLayeredEnv = () => ({ ...process.env })
        \`,
      }
    }
    if (name === '@deepseek-ai/dsh/profile-boot') {
      return {
        format: 'module',
        shortCircuit: true,
        source: \`
          import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
          import { resolve } from 'node:path'
          const PRESETS = {
            'read-only': { sandbox: 'read-only', approval: 'ask', name: 'read-only', description: 'Read-only sandbox' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'workspace-write', description: 'Workspace write' },
            'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: 'danger-full-access', description: 'Full access' },
          }
          export async function runProfile({ patchFiles }) {
            const patchRaw = readFileSync(patchFiles[0], 'utf8')
            const entries = JSON.parse(patchRaw)
            const sandboxEntry = entries.find((e) => e.id === 'sandbox-policy')
            const approvalEntry = entries.find((e) => e.id === 'approval')
            const permEntry = entries.find((e) => e.id === 'permission')
            // Mirror @deepseek-ai/dsh-sandbox additionalRoot() symlink guard when target exists:
            for (const root of sandboxEntry?.config?.additionalWritableRoots ?? []) {
              if (existsSync(root)) {
                const phys = (realpathSync.native ?? realpathSync)(root)
                if (phys !== resolve(root)) {
                  throw new Error('Invalid additional writable directory ' + JSON.stringify(root) + ': symlinked grants are not supported')
                }
              }
            }
            // Mirror @deepseek-ai/dsh-permission-presets constructor default-preset composition check:
            const defaultSandbox = sandboxEntry?.config?.mode ?? 'workspace-write'
            const defaultApproval = approvalEntry?.config?.policy ?? ((process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask')
            const matchedDefault = permEntry?.config?.defaultPreset
              ?? Object.entries(PRESETS).find(([, spec]) => spec.sandbox === defaultSandbox && spec.approval === defaultApproval)?.[0]
              ?? 'custom'
            if (matchedDefault === 'custom') {
              throw new Error('permission: composed sandbox and approval defaults match no preset; configure defaultPreset explicitly')
            }
            if (process.env.AA_TEST_PATCH_OUT) {
              writeFileSync(process.env.AA_TEST_PATCH_OUT, JSON.stringify({ entries, matchedDefault }), 'utf8')
            }

            const sessions = new Map()
            const permissionPresets = {
              names: Object.keys(PRESETS),
              catalog: () => ({
                options: Object.entries(PRESETS).map(([value, spec]) => ({ value, name: spec.name, description: spec.description })),
                defaultPreset: matchedDefault,
              }),
              current: (session) => {
                const sb = session.sandboxMode ?? defaultSandbox
                const ap = session.approvalPolicy ?? defaultApproval
                return Object.entries(PRESETS).find(([, spec]) => spec.sandbox === sb && spec.approval === ap)?.[0] ?? 'custom'
              },
              apply: (session, name, setPolicy) => {
                const spec = PRESETS[name]
                if (!spec) throw new Error('unknown preset ' + name)
                session.sandboxMode = spec.sandbox
                setPolicy(spec.approval)
              },
            }
            const approval = {
              setPolicy: (agent, policy) => { agent.session.approvalPolicy = policy },
            }
            const planMode = {
              get: (agent) => ({ active: Boolean(agent.session.planActive) }),
              set: (agent, active) => { agent.session.planActive = Boolean(active); return 'ok' },
            }
            const commands = {
              list: () => [{ definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'Switch preset', input: { hint: '<preset>' } }],
              find: () => undefined,
            }
            const ctx = {
              systemPrompt: { section: () => () => {} },
              effect: () => () => {},
              on: () => () => {},
              plugin: () => ({ await: async () => {} }),
              get: (k) => {
                if (k === 'sessionController') {
                  return {
                    create: async ({ sessionId, cwd }) => {
                      const session = { id: sessionId, header: { cwd }, sandboxMode: defaultSandbox, approvalPolicy: defaultApproval, planActive: false }
                      const agent = { session, ctx: { get: (n) => (n === 'tools' ? { definitions: () => [] } : ctx.get(n)) } }
                      sessions.set(sessionId, agent)
                      if (process.env.AA_TEST_CREATED_CWD_OUT) writeFileSync(process.env.AA_TEST_CREATED_CWD_OUT, String(cwd ?? ''), 'utf8')
                      return { sessionId }
                    },
                    resolveAgent: async (sessionId) => ({ agent: sessions.get(sessionId) }),
                    selectModel: async () => {},
                    cancel: async () => true,
                  }
                }
                if (k === 'agents') return { get: (id) => sessions.get(id) }
                if (k === 'permissionPresets') return permissionPresets
                if (k === 'approval') return approval
                if (k === 'planMode') return planMode
                if (k === 'commands') return commands
                if (k === 'webServer') return { port: 0 }
                if (k === 'connection') return { authenticatedUrl: (b) => b }
                return undefined
              },
            }
            return {
              ctx,
              shutdown: { shutdown: async () => {} },
            }
          }
        \`,
      }
    }
    return { format: 'module', shortCircuit: true, source: 'export default {};' }
  },
})
`
  writeFileSync(loaderPath, stubSource, 'utf8')
}

test('ANW-KI-02: ordinary-host.mjs canonicalizes symlinked vault/workspace/cwd (existing & non-existent leaf) and pairs sandbox-policy with approval preset', async () => {
  const root = makeTempDir('ki02-ordinary-')
  const realBase = realpathSync(root)
  const loaderPath = join(root, 'ordinary-stub-loader.mjs')
  writeOrdinaryHostStubLoader(loaderPath)

  const realVault = join(realBase, 'real-vault')
  const realWork = join(realBase, 'real-work')
  mkdirSync(realVault, { recursive: true })
  mkdirSync(realWork, { recursive: true })
  const linkVault = join(root, 'vault-symlink')
  const linkWork = join(root, 'work-symlink')
  symlinkSync(realVault, linkVault)
  symlinkSync(realWork, linkWork)

  const children: ChildProcess[] = []
  const runCase = async (vaultEnv: string, expectedVault: string, caseTag: string) => {
    const dshHome = join(root, `dsh-${caseTag}`)
    const patchOut = join(root, `patch-${caseTag}.json`)
    const cwdOut = join(root, `cwd-${caseTag}.txt`)
    mkdirSync(dshHome, { recursive: true })

    const child = fork(ORDINARY_HOST_PATH, [], {
      cwd: linkWork,
      execArgv: ['--import', pathToFileURL(loaderPath).href],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        PATH: process.env['PATH'],
        HOME: join(root, `home-${caseTag}`),
        DSH_HOME: dshHome,
        AA_HOME: root,
        AA_VAULT: vaultEnv,
        AA_MODEL_PROVIDER: 'deepseek',
        AA_MODEL_ID: 'deepseek-chat',
        AA_MODEL_BASE_URL: 'http://127.0.0.1:1',
        AA_TEST_PATCH_OUT: patchOut,
        AA_TEST_CREATED_CWD_OUT: cwdOut,
      },
    })
    children.push(child)
    let stderr = ''
    child.stderr?.on('data', (d) => { stderr += String(d) })

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = `${caseTag}-${Math.random()}`
        const onMsg = (m: any) => {
          if (m?.type === 'response' && m.id === id) {
            child.off('message', onMsg)
            if (m.error) reject(new Error(`${m.error}: ${m.errorMessage ?? ''}`))
            else resolve(m.value)
          }
        }
        child.on('message', onMsg)
        child.send({ type: 'request', id, method, params })
      })

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ready (${caseTag}); stderr=${stderr}`)), 10_000)
      child.on('message', (m: any) => {
        if (m?.type === 'ready') { clearTimeout(timer); resolve() }
        if (m?.type === 'fatal') { clearTimeout(timer); reject(new Error(`fatal ${JSON.stringify(m)} stderr=${stderr}`)) }
      })
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code} stderr=${stderr}`)) })
    })

    const captured = JSON.parse(readFileSync(patchOut, 'utf8')) as {
      entries: Array<{ id: string; name?: string; config?: Record<string, any> }>
      matchedDefault: string
    }
    const sandboxEntry = captured.entries.find((e) => e.id === 'sandbox-policy')
    const approvalEntry = captured.entries.find((e) => e.id === 'approval')
    assert.equal(sandboxEntry?.config?.mode, 'danger-full-access')
    assert.equal(sandboxEntry?.config?.workspaceRoot, realWork, 'workspaceRoot must be canonical physical path')
    assert.deepEqual(sandboxEntry?.config?.additionalWritableRoots, [expectedVault], 'vault root must be canonical physical path')
    assert.equal(approvalEntry?.name, '@deepseek-ai/dsh-user-approval')
    assert.equal(approvalEntry?.config?.policy, 'never')
    assert.equal(captured.matchedDefault, 'danger-full-access')

    // Verify full native permission presets are exposed via commands.list
    const cmds = await rpc('commands.list', { cwd: linkWork })
    assert.deepEqual(
      (cmds.modes as Array<{ id: string }>).map((m) => m.id),
      ['read-only', 'workspace-write', 'danger-full-access', 'plan'],
    )

    // Verify open() canonicalizes symlinked session cwd and supports switching to danger-full-access preset
    const opened = await rpc('open', { platformSessionId: `ses-${caseTag}`, cwd: linkWork, mode: 'write' })
    assert.equal(readFileSync(cwdOut, 'utf8'), realWork, 'session cwd passed to controller.create must be canonicalized')
    assert.equal(opened.modeId, 'workspace-write')
    const switched = await rpc('configure', { platformSessionId: `ses-${caseTag}`, modeId: 'danger-full-access' })
    assert.equal(switched.modeId, 'danger-full-access')
    assert.equal(switched.hotSwitched, true)

    const exitPromise = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
    child.send({ type: 'shutdown' })
    const exitCode = await exitPromise
    assert.equal(exitCode, 0)
  }

  try {
    // Case 1: existing symlinked vault directory
    await runCase(linkVault, realVault, 'existing-link')
    // Case 2: non-existent nested vault under symlinked parent (ancestor fallback)
    await runCase(join(linkVault, 'future', 'nested-vault'), join(realVault, 'future', 'nested-vault'), 'missing-leaf')
  } finally {
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('ANW-KI-06: host-commands.mjs handles full permission preset switching, lock enforcement, custom-state fallback, and failed-switch rollback', async () => {
  const presetsTable: Record<string, { sandbox: string; approval: string; desc: string }> = {
    'read-only': { sandbox: 'read-only', approval: 'ask', desc: 'Read only' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask', desc: 'Workspace write' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', desc: 'Full access' },
  }
  const session = { sandbox: 'workspace-write', approval: 'ask', plan: false }
  let failApprovalWrite = false

  const permissionPresets = {
    names: Object.keys(presetsTable),
    catalog: () => ({
      options: [
        ...Object.entries(presetsTable).map(([value, spec]) => ({ value, name: value, description: spec.desc })),
        { value: 'custom', name: 'custom', description: 'should be filtered out' },
      ],
      defaultPreset: 'workspace-write',
    }),
    current: (s: typeof session) =>
      Object.entries(presetsTable).find(([, spec]) => spec.sandbox === s.sandbox && spec.approval === s.approval)?.[0] ?? 'custom',
    apply: (s: typeof session, name: string, setPolicy: (p: string) => void) => {
      const spec = presetsTable[name]
      if (!spec) throw new Error(`unknown preset ${name}`)
      const prevSandbox = s.sandbox
      const prevApproval = s.approval
      try {
        s.sandbox = spec.sandbox
        setPolicy(spec.approval)
      } catch (err) {
        s.sandbox = prevSandbox
        s.approval = prevApproval
        throw err
      }
    },
  }
  const approval = {
    setPolicy: (_agent: unknown, policy: string) => {
      if (failApprovalWrite) throw new Error('approval log commit failed')
      session.approval = policy
    },
  }
  const planMode = {
    get: () => ({ active: session.plan }),
    set: (_agent: unknown, active: boolean) => { session.plan = Boolean(active); return 'ok' },
  }
  const commands = {
    list: () => [
      { definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'Switch preset', input: { hint: '<preset>' } },
      { definitionId: '@deepseek-ai/dsh-base', name: 'plan', description: 'Plan mode' },
    ],
    find: () => undefined,
  }
  const services: Record<string, unknown> = { permissionPresets, approval, planMode, commands }
  const ctx = { get: (k: string) => services[k] }
  const agent = { session, ctx }

  // 1. readDshModes strips 'custom', includes all 3 native presets + plan
  assert.deepEqual(
    readDshModes(ctx, agent).map((m: { id: string }) => m.id),
    ['read-only', 'workspace-write', 'danger-full-access', 'plan'],
  )

  // 2. Full switching cycle across every preset + plan + default
  assert.equal(applyDshMode(ctx, agent, { modeId: 'read-only' }).modeId, 'read-only')
  assert.equal(session.sandbox, 'read-only')
  assert.equal(session.approval, 'ask')

  assert.equal(applyDshMode(ctx, agent, { modeId: 'danger-full-access' }).modeId, 'danger-full-access')
  assert.equal(session.sandbox, 'danger-full-access')
  assert.equal(session.approval, 'never')

  assert.equal(applyDshMode(ctx, agent, { modeId: 'plan' }).modeId, 'plan')
  assert.equal(session.plan, true)

  assert.equal(applyDshMode(ctx, agent, { modeId: 'workspace-write' }).modeId, 'workspace-write')
  assert.equal(session.plan, false)
  assert.equal(session.sandbox, 'workspace-write')
  assert.equal(session.approval, 'ask')

  // 3. Failed preset switch rolls back knobs and propagates error cleanly
  failApprovalWrite = true
  assert.throws(() => applyDshMode(ctx, agent, { modeId: 'danger-full-access' }), /approval log commit failed/)
  assert.equal(session.sandbox, 'workspace-write', 'sandbox knob must roll back on failed switch')
  assert.equal(session.approval, 'ask', 'approval knob must roll back on failed switch')
  assert.equal(readDshModeState(ctx, agent).modeId, 'workspace-write')
  failApprovalWrite = false

  // 4. Unmatched custom knob combination never leaks 'custom' as current preset or modeId
  session.sandbox = 'danger-full-access'
  session.approval = 'ask'
  assert.equal(readDshCurrentPreset(ctx, agent), undefined)
  assert.equal(readDshModeState(ctx, agent).modeId, 'default')

  // 5. lockPermissions blocks switching to presets and hides /permission from commands.list
  assert.throws(
    () => applyDshMode(ctx, agent, { modeId: 'read-only' }, { lockPermissions: true }),
    (err: any) => err?.code === 'E_FORBIDDEN' && err?.message === 'E_DSH_PERMISSION_LOCKED',
  )
  const lockedCmds = await listDshCommands({ ctx, lockPermissions: true })
  assert.equal(lockedCmds.commands.some((c: { name: string }) => c.name === 'permission'), false)
  assert.deepEqual(lockedCmds.modes.map((m: { id: string }) => m.id), ['default', 'plan'])

  // 6. Unrecognized modeId cleanly leaves plan mode without throwing
  session.plan = true
  const fallback = applyDshMode(ctx, agent, { modeId: 'nonexistent-mode' })
  assert.equal(fallback.planMode, false)
  assert.equal(session.plan, false)
})

test('ANW-KI-06: subagent-mapping.mjs sanitizes adversarial nested trees, unknown modes, and scrubs host error payloads', () => {
  const mapped = mapSubagentDescendants([
    null,
    undefined,
    { kind: 'diagnostic', id: 'diag-1', message: 'skip me' },
    { kind: 'child', id: '' },
    { kind: 'child', id: 'c1', name: 'Worker 1', label: 'L1', mode: 'continuable', activity: 'running', parentId: 'root', depth: 1, hasChildren: true },
    { kind: 'child', id: 'c2', mode: 'experimental-future-mode', activity: 'bogus', parentId: 'c1', depth: 2, hasChildren: 'yes' },
    { kind: 'child', id: 'c3', mode: 'one-shot', activity: 'inactive', parentId: 'c2', depth: 0, hasChildren: false },
    { kind: 'child', id: 'c4', mode: 'external', depth: -3 },
  ])
  assert.deepEqual(mapped, [
    { id: 'c1', name: 'Worker 1', label: 'L1', mode: 'continuable', activity: 'running', parentId: 'root', depth: 1, hasChildren: true },
    { id: 'c2', mode: 'unknown', parentId: 'c1', depth: 2 },
    { id: 'c3', mode: 'one-shot', activity: 'inactive', parentId: 'c2', hasChildren: false },
    { id: 'c4', mode: 'external' },
  ])
  assert.deepEqual(mapSubagentDescendants('not-an-array'), [])

  // Error code mapping & secret scrubbing
  assert.equal(subagentErrorCode('subagent/not-resumable'), 'E_SUBAGENT_NOT_RESUMABLE')
  assert.equal(subagentErrorCode('subagent/delivery-unavailable'), 'E_SUBAGENT_UNAVAILABLE')
  assert.equal(subagentErrorCode('subagent/other-fault'), 'E_INTERNAL')
  assert.equal(subagentErrorCode(undefined), 'E_INTERNAL')

  const scrubbed = subagentHostError({ code: 'subagent/not-resumable', message: 'secret-child-id-999 secret-prompt-body' })
  assert.equal(scrubbed.code, 'E_SUBAGENT_NOT_RESUMABLE')
  assert.ok(!scrubbed.message.includes('secret-child-id-999'))
  assert.ok(!scrubbed.message.includes('secret-prompt-body'))

  // Prompt request normalization
  assert.deepEqual(
    buildSubagentPromptRequest({
      parentSessionId: 'p1',
      childSessionId: 'c1',
      text: 'continue',
      delivery: 'invalid-mode',
      requestId: 'req-1',
    }),
    {
      requestId: 'req-1',
      parentSessionId: 'p1',
      childSessionId: 'c1',
      mode: 'continuable',
      delivery: 'queue',
      content: [{ type: 'text', text: 'continue' }],
    },
  )
  assert.equal(
    buildSubagentPromptRequest({ parentSessionId: 'p1', childSessionId: 'c1', text: 'now', delivery: 'steer', requestId: 'req-2' }).delivery,
    'steer',
  )
})

test('ANW-KI-06: projector.mjs suppresses permission/approval/subagent bookkeeping, deduplicates unknown events, drops replayed seqs, and classifies abnormal outcomes', () => {
  const emitted: any[] = []
  const projector = new DshProjector((e: unknown) => emitted.push(e))

  // 1. Quiet bookkeeping events must produce zero transcript output or unknown-event notices
  let seq = 1
  for (const type of [
    'permission/preset',
    'sandbox/mode',
    'approval/policy',
    'approval/asked',
    'approval/decided',
    'subagent/catalog',
    'subagent/descriptor',
  ]) {
    projector.event({ type, seq: seq++, data: { preset: 'workspace-write', mode: 'workspace-write', policy: 'ask' } })
  }
  assert.equal(emitted.length, 0, 'bookkeeping events must stay silent')

  // 2. Unknown event emits E_DSH_UNKNOWN_EVENT strictly ONCE per event type
  projector.event({ type: 'plugin/future_custom_event', seq: seq++, data: {} })
  projector.event({ type: 'plugin/future_custom_event', seq: seq++, data: {} })
  const unknownNotices = emitted.filter((e) => e.kind === 'notice' && e.code === 'E_DSH_UNKNOWN_EVENT')
  assert.equal(unknownNotices.length, 1)
  assert.equal(unknownNotices[0].text, 'plugin/future_custom_event')

  // 3. Replayed seq <= lastSeq is strictly ignored (cannot emit duplicate turn_ended)
  const turnSeq = seq++
  projector.event({ type: 'turn/start', seq: turnSeq, data: { turn: 1 } })
  const endSeq = seq++
  projector.event({ type: 'turn/end', seq: endSeq, data: { reason: { kind: 'completed' } } })
  projector.event({ type: 'turn/end', seq: endSeq, data: { reason: { kind: 'completed' } } })
  projector.event({ type: 'turn/end', seq: turnSeq, data: { reason: { kind: 'completed' } } })
  assert.equal(emitted.filter((e) => e.kind === 'turn_ended').length, 1)

  // 4. plan/mode deduplicates unchanged state and annotates pending /plan command_result
  projector.event({ type: 'command/run', seq: seq++, data: { commandId: 'cmd-1', name: '/plan', args: 'on' } })
  projector.event({ type: 'plan/mode', seq: seq++, data: { active: true, reason: 'user toggled' } })
  projector.event({ type: 'plan/mode', seq: seq++, data: { active: true, reason: 'duplicate' } })
  projector.event({ type: 'command/done', seq: seq++, data: { commandId: 'cmd-1', name: 'plan', kind: 'success', text: 'Plan enabled' } })
  assert.equal(emitted.filter((e) => e.kind === 'mode_changed').length, 1)
  const cmdRes = emitted.find((e) => e.kind === 'command_result')
  assert.equal(cmdRes?.planMode, true)
  assert.equal(cmdRes?.modeId, 'plan')

  // 5. Abnormal turn outcomes never misclassify as completed
  assert.deepEqual(outcomeOf({ kind: 'interrupted' }), { kind: 'aborted' })
  assert.deepEqual(outcomeOf({ kind: 'aborted' }), { kind: 'aborted' })
  assert.deepEqual(outcomeOf({ kind: 'forked' }), { kind: 'aborted' })
  assert.equal(outcomeOf({ kind: 'max-tokens' }).failure, 'limit_reached')
  assert.equal(outcomeOf({ kind: 'blocked' }).reason, 'E_CHIEF_BLOCKED')
  assert.equal(outcomeOf({ kind: 'error', error: { code: 'invalid_api_key_auth', status: 401 } }).failure, 'auth')
  assert.equal(outcomeOf({ kind: 'mystery' }).reason, 'E_CHIEF_UNKNOWN_OUTCOME')
})

test('ANW-KI-06: adapter.mjs handles out-of-order/nested subagent events, duplicate runs, abnormal stopReasons, missing subagent-end, and disconnect/close cleanup', async () => {
  let observer: (m: any) => void = () => {}
  let disposed = false
  let listenerDetached = false
  const rpcCalls: Array<{ method: string; params: any }> = []
  let failNextConfigure = false

  const channel = {
    ready: Promise.resolve({}),
    onMessage(cb: (m: any) => void) {
      observer = cb
      return () => { listenerDetached = true; observer = () => {} }
    },
    async request(method: string, params: any) {
      rpcCalls.push({ method, params })
      if (method === 'open') return { engineRef: 'native:root-1', modeId: 'workspace-write', planMode: false }
      if (method === 'state') return { questions: {}, work: { approvals: [] } }
      if (method === 'configure') {
        if (failNextConfigure) {
          failNextConfigure = false
          throw Object.assign(new Error('preset switch rejected'), { code: 'E_FORBIDDEN' })
        }
        return { permissionMode: params.permissionMode, modeId: params.modeId, planMode: params.planMode ?? false, hotSwitched: true }
      }
      if (method === 'stop') return true
      return true
    },
    async dispose() { disposed = true },
  }

  const adapter = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const session = await adapter.open({ sessionId: 'p-root', cwd: '/tmp/work', mode: 'write' })
  const events: SessionEventDraft[] = []
  session.onEvent((e: SessionEventDraft) => events.push(e))

  // 1. Out-of-order child event arriving BEFORE subagent-linked/subagent-start is buffered and replayed once linked
  observer({ type: 'session-event', id: 'child-A', event: { type: 'tool/call', seq: 1, data: { callId: 'tc-early', name: 'bash', arguments: '{"cmd":"ls"}' } } })
  assert.equal(events.some((e) => e.kind === 'tool_call_started'), false, 'unlinked child event must stay buffered until linked')

  observer({ type: 'subagent-start', id: 'native:root-1', childId: 'child-A', runId: 'run-A', info: { label: 'Researcher' } })
  // Duplicate subagent-start for same runId must NOT emit duplicate task_started
  observer({ type: 'subagent-start', id: 'native:root-1', childId: 'child-A', runId: 'run-A', info: { label: 'Researcher' } })

  assert.equal(events.filter((e) => e.kind === 'task_started' && (e as any).taskId === 'run-A').length, 1)
  const replayedTool = events.find((e) => e.kind === 'tool_call_started')
  assert.ok(replayedTool, 'buffered child event must replay once subagent-start links route')
  assert.deepEqual(replayedTool.agentPath, ['child-A'])
  assert.equal(session.activeTasks(), 1)

  // 2. Nested grandchild subagent (root -> child-A -> child-B) preserves nested agentPath and abnormal stopReason mapping
  observer({ type: 'subagent-start', id: 'child-A', childId: 'child-B', runId: 'run-B', info: { label: 'Verifier' } })
  observer({ type: 'session-event', id: 'child-B', event: { type: 'tool/call', seq: 1, data: { callId: 'tc-grand', name: 'read', arguments: '{}' } } })
  const grandTool = events.find((e) => e.kind === 'tool_call_started' && (e as any).callId === 'tc-grand')
  assert.ok(grandTool, 'grandchild tool_call_started must be projected')
  assert.deepEqual(grandTool.agentPath, ['child-A', 'child-B'])
  assert.equal(session.activeTasks(), 2)

  // Abnormal stopReason: 'interrupted' -> 'stopped'; missing/error -> 'failed' (with non-text blocks stripped from summary)
  observer({
    type: 'subagent-end',
    id: 'child-A',
    childId: 'child-B',
    runId: 'run-B',
    info: {
      stopReason: 'interrupted',
      lastAssistantMessage: [{ type: 'thinking', text: 'internal' }, { type: 'text', text: 'Stopped cleanly' }],
    },
  })
  const grandEnd = events.find((e) => e.kind === 'task_ended' && (e as any).taskId === 'run-B') as any
  assert.equal(grandEnd?.status, 'stopped')
  assert.equal(grandEnd?.summary, 'Stopped cleanly')
  assert.deepEqual(grandEnd?.agentPath, ['child-A'])
  assert.equal(session.activeTasks(), 1)

  // 3. Nested child-C with error/missing stopReason -> 'failed'
  observer({ type: 'subagent-start', id: 'native:root-1', childId: 'child-C', runId: 'run-C', info: { label: 'Crashing' } })
  observer({ type: 'subagent-end', id: 'native:root-1', childId: 'child-C', runId: 'run-C', info: { stopReason: 'error' } })
  const crashEnd = events.find((e) => e.kind === 'task_ended' && (e as any).taskId === 'run-C') as any
  assert.equal(crashEnd?.status, 'failed')

  // 4. configure() propagates permissionMode + modeId and surfaces rejection cleanly without mutating mode
  await adapter.configure({ sessionId: 'p-root', permissionMode: 'read', modeId: 'read-only' })
  assert.ok(events.some((e) => e.kind === 'mode_changed' && (e as any).modeId === 'read-only'))
  failNextConfigure = true
  await assert.rejects(
    adapter.configure({ sessionId: 'p-root', modeId: 'danger-full-access' }),
    (err: any) => err?.code === 'E_FORBIDDEN',
  )

  // 5. Close session while child-A has MISSING subagent-end -> purges all routes cleanly, later events ignored
  const countBeforeClose = events.length
  await session.close()
  observer({ type: 'session-event', id: 'child-A', event: { type: 'tool/call', seq: 2, data: { callId: 'tc-after-close', name: 'bash', arguments: '{}' } } })
  assert.equal(events.length, countBeforeClose, 'orphaned child events after close() must not leak into closed session')
  assert.ok(rpcCalls.some((c) => c.method === 'stop' && c.params.platformSessionId === 'p-root'))

  // 6. dispose() detaches channel listener and disposes channel cleanly
  await adapter.dispose()
  assert.equal(listenerDetached, true)
  assert.equal(disposed, true)
})
