import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import zhChat from '../src/i18n/zh/chat.ts'
import enChat from '../src/i18n/en/chat.ts'
import zhFirstRun from '../src/i18n/zh/firstRun.ts'
import enFirstRun from '../src/i18n/en/firstRun.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'onboarding-local-chief-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  const map = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('min-width: 1100px') || q.includes('min-width: 720px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  const nav = { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'Mozilla/5.0 (Macintosh)' }
  g.localStorage = fakeStorage
  g.matchMedia = matchMedia
  if (!g.navigator) g.navigator = nav
  g.window = {
    localStorage: fakeStorage,
    matchMedia,
    navigator: nav,
    location: { hash: '#/chat', search: '', pathname: '/', origin: 'http://127.0.0.1:43123', protocol: 'http:' },
    aaSetup: {
      status: async () => ({ ok: true, value: { mode: 'local', agents: [] } }),
      startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:43123', token: 'tok' }, deviceId: 'dev_local_1' } }),
      scanAgents: async () => ({ ok: true, value: [] }),
      enableAgents: async () => ({ ok: true, value: { state: 'online' } }),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = {
    documentElement: { setAttribute: () => {}, dataset: {}, style: { setProperty: () => {} } },
    body: {},
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({
              contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({
              contents: 'export default ""',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'firstRun', 'live', 'onboarding', 'projects', 'settings', 'todoLaunch', 'workbench']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __olcOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __olcOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('onboardingChief partitions agents, applies Scheme A adaptive defaults, and computes Step 2 visibility accurately', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/onboardingChief.ts')>('../src/pages/settings/onboardingChief.ts')

  // Executor eligibility strictly mirrors backend parity gates (claude/codex local-cli + antigravity ACP only)
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'claude' }), 'local-cli')
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'codex' }), 'local-cli')
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'antigravity', transport: 'acp' }), 'acp')
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'claude', transport: 'acp' }), null)
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'claude', custom: true }), null)
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'cursor', transport: 'acp' }), null)
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'gemini', transport: 'acp' }), null)
  assert.equal(mod.executorKindForChiefScanAgent({ id: 'opencode', transport: 'acp' }), null)

  const richAgents = [
    { id: 'antigravity', name: 'Antigravity', installed: true, readiness: 'needs_login' as const, transport: 'acp' as const },
    { id: 'codex', name: 'Codex', installed: true, readiness: 'ready' as const },
    { id: 'claude', name: 'Claude Code', installed: true, readiness: 'ready' as const },
    { id: 'cursor', name: 'Cursor Agent', installed: true, readiness: 'ready' as const, transport: 'acp' as const },
    { id: 'gemini', name: 'Gemini CLI', installed: false, readiness: 'unavailable' as const, transport: 'acp' as const },
  ]

  const part = mod.partitionOnboardingAgents(richAgents)
  assert.deepEqual(part.chiefCandidates.map((a) => a.id), ['claude', 'codex', 'antigravity'])
  assert.deepEqual(part.readyChiefCandidates.map((a) => a.id), ['claude', 'codex'])
  assert.deepEqual(part.needsLoginChiefCandidates.map((a) => a.id), ['antigravity'])
  assert.deepEqual(part.missingAgents.map((a) => a.id), ['gemini'])

  // Local mode without saved Model API defaults to first ready local agent (claude)
  const defLocal = mod.pickDefaultChiefBrainChoice(richAgents, { mode: 'local', modelConfigured: false })
  assert.deepEqual(defLocal, { kind: 'local', agentId: 'claude', executorKind: 'local-cli' })

  // Model already configured or remote server mode defaults to built-in API engine
  assert.deepEqual(mod.pickDefaultChiefBrainChoice(richAgents, { mode: 'local', modelConfigured: true }), { kind: 'api' })
  assert.deepEqual(mod.pickDefaultChiefBrainChoice(richAgents, { mode: 'remote', modelConfigured: false }), { kind: 'api' })

  // Explicit user selection is preserved unless agent becomes unready
  assert.deepEqual(
    mod.pickDefaultChiefBrainChoice(richAgents, {
      mode: 'local',
      modelConfigured: true,
      userTouched: true,
      currentChoice: { kind: 'local', agentId: 'codex', executorKind: 'local-cli' },
    }),
    { kind: 'local', agentId: 'codex', executorKind: 'local-cli' },
  )
  assert.deepEqual(
    mod.pickDefaultChiefBrainChoice(richAgents, {
      mode: 'local',
      modelConfigured: false,
      userTouched: true,
      currentChoice: { kind: 'api' },
    }),
    { kind: 'api' },
  )

  // Step 2 excludes the chosen local Chief; when no other tools exist, Step 2 is skipped (1-step flow)
  assert.deepEqual(
    mod.otherInstalledAgentsForStep2(richAgents, defLocal).map((a) => a.id),
    ['antigravity', 'codex', 'cursor'],
  )
  assert.equal(mod.shouldShowStep2WorkAgents(richAgents, defLocal), true)

  const soleClaude = [
    { id: 'claude', name: 'Claude Code', installed: true, readiness: 'ready' as const },
    { id: 'codex', name: 'Codex', installed: false, readiness: 'unavailable' as const },
  ]
  assert.equal(mod.shouldShowStep2WorkAgents(soleClaude, { kind: 'local', agentId: 'claude', executorKind: 'local-cli' }), false)
})

test('bindChiefToLocalAgent enables selected agents, waits for online agent, and invokes /api/v1/bots/chief/switch-mode', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/onboardingChief.ts')>('../src/pages/settings/onboardingChief.ts')

  const enabledCalls: string[][] = []
  const switchCalls: Array<{ path: string; body: unknown }> = []
  let pollCount = 0

  const result = await mod.bindChiefToLocalAgent({
    hub: { url: 'http://127.0.0.1:43123', token: 'tok_local' },
    bridge: {
      enableAgents: async ({ ids }) => {
        enabledCalls.push(ids)
        return { ok: true, value: { state: 'online' } }
      },
      status: async () => ({ ok: true, value: { deviceId: 'dev_mac_1', mode: 'local' } }),
    },
    targetAgentId: 'claude',
    executorKind: 'local-cli',
    selectedAgentIds: ['cursor', 'claude'],
    pollIntervalMs: 5,
    maxWaitMs: 200,
    client: {
      get: async <T,>() => {
        pollCount += 1
        // First poll returns empty while node_hello commits; second returns claude online
        const agents = pollCount >= 2
          ? [{ id: 'dev_mac_1:claude', deviceId: 'dev_mac_1', deviceOnline: true, state: 'ready' }]
          : []
        return { agents } as T
      },
      post: async <T,>(path: string, body?: unknown) => {
        switchCalls.push({ path, body })
        return {
          bot: { id: 'chief', executionMode: 'local', executorKind: 'local-cli', hostDeviceId: 'dev_mac_1', hostAgentId: 'claude' },
        } as T
      },
    },
  })

  assert.deepEqual(enabledCalls, [['claude', 'cursor']])
  assert.equal(pollCount, 2)
  assert.equal(result.deviceId, 'dev_mac_1')
  assert.equal(switchCalls.length, 1)
  assert.equal(switchCalls[0]!.path, '/api/v1/bots/chief/switch-mode')
  assert.deepEqual(switchCalls[0]!.body, {
    executionMode: 'local',
    executorKind: 'local-cli',
    targetDeviceId: 'dev_mac_1',
    targetAgentId: 'claude',
    gracefulHandoff: false,
    notifyNewExecutor: false,
    reason: 'onboarding_local_chief',
  })

  // Surfaces E_AGENT_NEEDS_LOGIN cleanly when Hub reports needs_login
  await assert.rejects(
    () => mod.bindChiefToLocalAgent({
      hub: { url: 'http://127.0.0.1:43123', token: 'tok_local' },
      bridge: {
        enableAgents: async () => ({ ok: true, value: { state: 'online' } }),
        status: async () => ({ ok: true, value: { deviceId: 'dev_mac_1' } }),
      },
      targetAgentId: 'antigravity',
      executorKind: 'acp',
      pollIntervalMs: 5,
      maxWaitMs: 50,
      client: {
        get: async <T,>() => ({ agents: [{ id: 'dev_mac_1:antigravity', deviceId: 'dev_mac_1', deviceOnline: true, state: 'needs_login' }] } as T),
        post: async <T,>() => ({} as T),
      },
    }),
    /E_AGENT_NEEDS_LOGIN/,
  )
})

test('findReadyChiefLocalOptions filters ssh-relay/offline/needsLogin/ineligible agents and merges desktop scanned ready agents', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/onboardingChief.ts')>('../src/pages/settings/onboardingChief.ts')

  const options = mod.findReadyChiefLocalOptions({
    devices: [
      { id: 'dev_mac', name: 'My Mac', platform: 'macos', state: 'online', active: true, lastSeen: '', tools: [] },
      { id: 'dev_ssh', name: 'SSH Box', platform: 'linux', state: 'online', active: false, lastSeen: '', tools: [] },
      { id: 'dev_off', name: 'Offline Mac', platform: 'macos', state: 'offline', active: false, lastSeen: '', tools: [] },
    ],
    rawDevices: [
      { id: 'dev_mac', name: 'My Mac', platform: 'macos', createdAt: 1, revoked: false, online: true, agents: [] },
      { id: 'dev_ssh', name: 'SSH Box', platform: 'linux', createdAt: 2, revoked: false, online: true, agents: [], meta: { transport: 'ssh-relay' } },
      { id: 'dev_off', name: 'Offline Mac', platform: 'macos', createdAt: 3, revoked: false, online: false, agents: [] },
    ],
    agents: [
      { id: 'dev_mac:dsh', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: 'dev_mac', state: 'idle', awaitingModel: true, model: 'dsh', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:codex', name: 'Codex', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', state: 'idle', runtime: 'codex', model: 'gpt-5', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_mac:cursor', name: 'Cursor', role: 'ACP', kind: 'cli', deviceId: 'dev_mac', state: 'idle', runtime: 'acp:cursor', model: 'auto', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_ssh:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_ssh', state: 'idle', runtime: 'claude', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_off:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_off', state: 'idle', runtime: 'claude', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ],
    scannedLocalAgents: [
      { id: 'claude', name: 'Claude Code', installed: true, readiness: 'ready' },
      { id: 'codex', name: 'Codex', installed: true, readiness: 'ready' },
      { id: 'antigravity', name: 'Antigravity', installed: true, readiness: 'needs_login', transport: 'acp' },
    ],
    localDeviceId: 'dev_mac',
    localDeviceName: 'My Mac',
  })

  // Registered Codex comes first (needsEnable: false), followed by desktop-scanned ready Claude (needsEnable: true)
  // SSH relay claude, offline claude, cursor, and needs_login antigravity are all excluded.
  assert.deepEqual(
    options.map((o) => ({ agentId: o.agentId, deviceId: o.deviceId, needsEnable: o.needsEnable, executorKind: o.executorKind })),
    [
      { agentId: 'codex', deviceId: 'dev_mac', needsEnable: false, executorKind: 'local-cli' },
      { agentId: 'claude', deviceId: 'dev_mac', needsEnable: true, executorKind: 'local-cli' },
    ],
  )
})

test('Desktop Onboarding Scheme A & ChiefModelSetupCard render local-agent zero-API flows cleanly in zh and en without outdated copy', async () => {
  // Verify outdated misleading claims are gone from zh/en copy
  assert.ok(!zhChat['chat.chief.needModelBody']!.includes('无法复用 Claude Code'))
  assert.ok(!enChat['chat.chief.needModelBody']!.includes('cannot reuse local Claude Code'))
  assert.ok(!zhFirstRun['first.quickSetup.apiRequiredNote']!.includes('无法复用 Claude Code'))
  assert.ok(!enFirstRun['first.quickSetup.apiRequiredNote']!.includes('cannot be reused'))

  const ui = await loadInlineTsx<{
    renderOnboarding: (lang: 'zh' | 'en', initialAgents: unknown[]) => string
    renderStandbyWithLocal: (lang: 'zh' | 'en') => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import Onboarding from './src/pages/settings/Onboarding'
    import { ChiefModelSetupCard } from './src/features/chat/ChiefModelSetupCard'

    const noop = () => {}

    export const renderOnboarding = (lang: 'zh' | 'en', initialAgents: unknown[]) => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang={lang}>
          <Onboarding go={noop} initialAgents={initialAgents as never} />
        </I18nProvider>
      </StoreProvider>,
    )

    export const renderStandbyWithLocal = (lang: 'zh' | 'en') => renderToStaticMarkup(
      <I18nProvider lang={lang}>
        <ChiefModelSetupCard
          canOpenQuickModal={true}
          onConfigure={noop}
          onOpenSettings={noop}
          readyLocalAgents={[
            { key: 'dev_1:claude', agentId: 'claude', name: 'Claude Code', deviceId: 'dev_1', executionMode: 'local', executorKind: 'local-cli', needsEnable: false },
            { key: 'dev_1:codex', agentId: 'codex', name: 'Codex', deviceId: 'dev_1', executionMode: 'local', executorKind: 'local-cli', needsEnable: false },
          ]}
          onUseLocalAgent={noop}
        />
      </I18nProvider>,
    )
  `)

  const rawKeyRe = /\b(first\.minimal\.|chat\.chief\.)/

  for (const lang of ['zh', 'en'] as const) {
    // 1. Rich machine (Claude ready + Cursor work agent): shows Chief choice with zero-API CTA + 2-step nav
    const richHtml = ui.renderOnboarding(lang, [
      { id: 'claude', name: 'Claude Code', installed: true, readiness: 'ready', version: '2.1.0' },
      { id: 'cursor', name: 'Cursor Agent', installed: true, readiness: 'ready', transport: 'acp' },
    ])
    assert.ok(!rawKeyRe.test(richHtml), `Untranslated key in rich Onboarding (${lang})`)
    assert.ok(richHtml.includes('data-testid="onb-chief-local-option-claude"'))
    assert.ok(richHtml.includes('data-testid="onb-chief-api-option"'))
    assert.ok(richHtml.includes('data-testid="onb-chief-local-cta"'))
    assert.ok(richHtml.includes(lang === 'zh' ? '为总管选择大脑' : 'Choose Chief&#x27;s engine'))
    assert.ok(richHtml.includes(lang === 'zh' ? '用 Claude Code 当总管，继续' : 'Use Claude Code as Chief'))

    // 2. Sole local chief machine (ONLY Claude ready): collapses Step 2 and shows 1-click Start Chief CTA
    const soleHtml = ui.renderOnboarding(lang, [
      { id: 'claude', name: 'Claude Code', installed: true, readiness: 'ready' },
    ])
    assert.ok(!rawKeyRe.test(soleHtml), `Untranslated key in sole Onboarding (${lang})`)
    assert.ok(soleHtml.includes('onb-min-single-step'), 'Sole local agent should collapse redundant Step 2 nav')
    assert.ok(soleHtml.includes(lang === 'zh' ? '用 Claude Code 启动总管' : 'Start Chief with Claude Code'))

    // 3. Needs-login local agent: shows Sign in button and expands Model API form by default
    const needsLoginHtml = ui.renderOnboarding(lang, [
      { id: 'antigravity', name: 'Antigravity', installed: true, readiness: 'needs_login', transport: 'acp' },
    ])
    assert.ok(!rawKeyRe.test(needsLoginHtml), `Untranslated key in needs_login Onboarding (${lang})`)
    assert.ok(needsLoginHtml.includes('data-testid="onb-chief-login-antigravity"'))
    assert.ok(needsLoginHtml.includes('model-min-form'), 'When no local chief is ready, built-in Model API form expands automatically')

    // 4. Upgraded ChiefModelSetupCard with ready local agents
    const cardHtml = ui.renderStandbyWithLocal(lang)
    assert.ok(!rawKeyRe.test(cardHtml), `Untranslated key in upgraded ChiefModelSetupCard (${lang})`)
    assert.ok(cardHtml.includes('data-testid="chief-local-agent-options"'))
    assert.ok(cardHtml.includes('data-testid="chief-use-local-btn-claude"'))
    assert.ok(cardHtml.includes('data-testid="chief-use-local-btn-codex"'))
    assert.ok(cardHtml.includes('data-testid="chief-configure-model-btn"'))
  }
})
