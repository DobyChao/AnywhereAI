import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'project-draft-agent-override-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx' },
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
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'inbox', 'live', 'projects', 'todoLaunch']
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
                "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outFile).href) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('matchesProjectDefaultAgent, isModeCompatibleWithEngine, and resolveDraftMatchedProject handle overrides and paths cleanly', async () => {
  const ac = await loadTs<typeof import('../src/features/chat/agentConfig.ts')>('../src/features/chat/agentConfig.ts')

  // Device-prefixed and wire IDs normalize symmetrically; unset default never matches
  assert.equal(ac.matchesProjectDefaultAgent('dev_1:claude', 'claude'), true)
  assert.equal(ac.matchesProjectDefaultAgent('dev_1:claude', 'dev_1:claude'), true)
  assert.equal(ac.matchesProjectDefaultAgent('dev_1:codex', 'claude'), false)
  assert.equal(ac.matchesProjectDefaultAgent('dev_1:codex', null), false)
  assert.equal(ac.matchesProjectDefaultAgent('dev_1:codex', undefined), false)

  // Cross-engine concrete native modes are rejected; target native modes, plan, and unknown custom modes are allowed
  assert.equal(ac.isModeCompatibleWithEngine('codex', 'bypassPermissions'), false)
  assert.equal(ac.isModeCompatibleWithEngine('codex', 'turbo'), false)
  assert.equal(ac.isModeCompatibleWithEngine('codex', 'danger-full-access'), true)
  assert.equal(ac.isModeCompatibleWithEngine('claude', 'danger-full-access'), false)
  assert.equal(ac.isModeCompatibleWithEngine('claude', 'bypassPermissions'), true)
  assert.equal(ac.isModeCompatibleWithEngine('codex', 'plan'), true)
  assert.equal(ac.isModeCompatibleWithEngine('claude', 'dontAsk'), true)

  // Project path resolution supports POSIX, Windows, tilde/demo, and lockedProject fallback
  const posixProj = { id: 'prj_posix', rootPath: '/work/app' }
  const winProj = { id: 'prj_win', rootPath: 'D:\\repos\\client' }
  const tildeProj = { id: 'prj_demo', rootPath: '~/code/experiments' }

  assert.equal(ac.resolveDraftMatchedProject({ cwd: '/work/app/sub', deviceProjects: [posixProj] })?.id, 'prj_posix')
  assert.equal(ac.resolveDraftMatchedProject({ cwd: '/work/other', deviceProjects: [posixProj], lockedProject: posixProj }), undefined)
  assert.equal(ac.resolveDraftMatchedProject({ cwd: 'd:/repos/client/src', deviceProjects: [winProj] })?.id, 'prj_win')
  assert.equal(ac.resolveDraftMatchedProject({ cwd: '~/code/experiments', deviceProjects: [tildeProj], lockedProject: tildeProj })?.id, 'prj_demo')
  assert.equal(ac.resolveDraftMatchedProject({ cwd: '~/code/experiments/sub', deviceProjects: [tildeProj], lockedProject: tildeProj })?.id, 'prj_demo')
  assert.equal(ac.resolveDraftMatchedProject({ cwd: '~/code/other', deviceProjects: [tildeProj], lockedProject: tildeProj }), undefined)
})

test('resolveInitialDraftConfig never leaks project default agent model/effort/modeId onto a different agent', async () => {
  const ac = await loadTs<typeof import('../src/features/chat/agentConfig.ts')>('../src/features/chat/agentConfig.ts')

  const claudeProject = {
    defaultAgentId: 'claude',
    defaultPermission: 'full' as const,
    defaultModeId: 'bypassPermissions',
    defaultModel: 'claude-opus-4-6',
    defaultEffort: 'high',
  }

  const claudeAgent = {
    id: 'dev_1:claude',
    name: 'Claude Code',
    kind: 'cli' as const,
    runtime: 'claude',
    defaultPermission: 'write' as const,
    preferences: { permissionMode: 'write' as const, modeId: 'acceptEdits', model: 'claude-sonnet-4-6', effort: 'medium' },
  }

  const codexAgent = {
    id: 'dev_1:codex',
    name: 'Codex',
    kind: 'cli' as const,
    runtime: 'codex',
    defaultPermission: 'write' as const,
    preferences: { permissionMode: 'write' as const, modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low' },
  }

  // Default agent inherits project's full pinned configuration
  const onDefault = ac.resolveInitialDraftConfig({ agent: claudeAgent, lockedProject: claudeProject })
  assert.deepEqual(onDefault, {
    permissionMode: 'full',
    modeId: 'bypassPermissions',
    planMode: false,
    model: 'claude-opus-4-6',
    effort: 'high',
  })

  // Explicitly switched non-default agent inherits project permission tier, derives its OWN valid native mode,
  // and keeps its own model/effort (NEVER Claude's model, effort, or bypassPermissions modeId).
  const onCodex = ac.resolveInitialDraftConfig({ agent: codexAgent, lockedProject: claudeProject })
  assert.deepEqual(onCodex, {
    permissionMode: 'full',
    modeId: 'danger-full-access',
    planMode: false,
    model: 'gpt-5.4-mini',
    effort: 'low',
  })

  // Corrupted foreign modeId in saved preferences or retry is sanitized to target engine's native mode
  const codexWithForeignPref = {
    ...codexAgent,
    preferences: { permissionMode: 'full' as const, modeId: 'bypassPermissions', model: 'gpt-5.4' },
  }
  const sanitizedPref = ac.resolveInitialDraftConfig({ agent: codexWithForeignPref, lockedProject: claudeProject })
  assert.equal(sanitizedPref.modeId, 'danger-full-access')
  assert.equal(sanitizedPref.model, 'gpt-5.4')

  const sanitizedRetry = ac.resolveInitialDraftConfig({
    agent: codexAgent,
    lockedProject: claudeProject,
    retry: { permissionMode: 'full', modeId: 'bypassPermissions' },
  })
  assert.equal(sanitizedRetry.modeId, 'danger-full-access')

  // Project with defaultAgentId=null never leaks foreign defaultModel/defaultEffort/defaultModeId onto codex
  const unpinnedForeignProject = {
    defaultAgentId: null,
    defaultPermission: 'full' as const,
    defaultModeId: 'bypassPermissions',
    defaultModel: 'claude-opus-4-6',
    defaultEffort: 'high',
  }
  const onUnpinned = ac.resolveInitialDraftConfig({ agent: codexAgent, lockedProject: unpinnedForeignProject })
  assert.deepEqual(onUnpinned, {
    permissionMode: 'full',
    modeId: 'danger-full-access',
    planMode: false,
    model: 'gpt-5.4-mini',
    effort: 'low',
  })
})

test('DraftSession switched to a non-default agent inside a project renders the chosen agent and valid native mode without leaking default agent params', async () => {
  const ui = await loadInlineTsx<{ renderSwitched: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { DraftSession } from './src/features/chat/DraftSession.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const claudeAgent = {
      id: 'dev_mac:claude',
      name: 'Claude Code',
      role: 'CLI',
      kind: 'cli',
      runtime: 'claude',
      deviceId: 'dev_mac',
      deviceName: 'MacBook',
      state: 'idle',
      model: 'claude-opus-4-6',
      tokensToday: 0,
      docScope: { read: '*', write: '*' },
    }
    const codexAgent = {
      id: 'dev_mac:codex',
      name: 'Codex',
      role: 'CLI',
      kind: 'cli',
      runtime: 'codex',
      deviceId: 'dev_mac',
      deviceName: 'MacBook',
      state: 'idle',
      model: 'gpt-5.4',
      preferences: { permissionMode: 'write', modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low' },
      tokensToday: 0,
      docScope: { read: '*', write: '*' },
    }
    const project = {
      id: 'prj_demo',
      name: 'DemoRepo',
      slug: 'demo-repo',
      description: '',
      status: 'active',
      deviceId: 'dev_mac',
      deviceName: 'MacBook',
      deviceOnline: true,
      rootPath: '/work/demo-repo',
      docPath: null,
      botAgentId: null,
      botDeviceId: null,
      botSessionId: null,
      defaultAgentId: 'claude',
      defaultPermission: 'full',
      defaultModeId: 'bypassPermissions',
      defaultModel: 'claude-opus-4-6',
      defaultEffort: 'high',
      routingHint: '',
      autonomyMode: 'auto_low_risk',
      statusSummary: '',
      statusMeta: {},
      createdAt: 1,
      updatedAt: 2,
      archivedAt: null,
      hasBot: false,
    }
    const noop = () => {}

    export const renderSwitched = () => renderToStaticMarkup(
      <StoreProvider>
        <I18nProvider lang="zh">
          <DraftSession
            agent={codexAgent as never}
            availableAgents={[claudeAgent, codexAgent] as never}
            projects={[project] as never}
            lockedProject={project as never}
            onSelectAgent={noop}
            onStart={noop}
          />
        </I18nProvider>
      </StoreProvider>
    )
  `)

  const html = ui.renderSwitched()
  assert.ok(html.includes('data-testid="draft-agent-switcher"'), 'interactive agent switcher is rendered')
  assert.ok(html.includes('Codex'), 'switched non-default agent name is displayed')
  assert.ok(html.includes('data-mode="danger-full-access"'), 'Codex receives its own valid full-access mode')
  assert.equal(html.includes('bypassPermissions'), false, 'Claude modeId must not leak into Codex DraftSession')
  assert.equal(html.includes('claude-opus-4-6'), false, 'Claude model must not leak into Codex DraftSession')
})

test('TaskProposalCard exposes CLI agent override selector on plain projects without a Project Bot', async () => {
  const ui = await loadInlineTsx<{ renderPlain: (targetAgentId: string) => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { TaskProposalCard } from './src/features/extraction/ExtractionCards.tsx'
    import { put, invalidate } from './src/lib/cache.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const plainProject = {
      id: 'prj_plain', name: 'PlainApp', slug: 'plainapp', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/repo/plain',
      docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
      defaultAgentId: 'claude', defaultPermission: 'full', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: false,
    }
    const devices = [
      { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', createdAt: 1, revoked: false, online: true, agents: [] },
    ]
    const agents = [
      { id: 'claude', deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, kind: 'cli', name: 'Claude Code', state: 'ready' },
      { id: 'codex', deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, kind: 'cli', name: 'Codex', state: 'ready' },
    ]

    export function renderPlain(targetAgentId: string) {
      const proposal = {
        id: 'prop_plain_override_' + targetAgentId,
        title: 'Fix lint warning',
        goal: 'Clean up lint warning',
        doneWhen: ['Lint clean'],
        target: { mode: 'new', projectId: 'prj_plain', deviceId: 'dev_mac', agentId: targetAgentId, cwd: '/repo/plain', permission: 'full' },
        message: 'Fix lint warning',
        sideEffects: [],
        risk: 'low',
        contentHash: 'h_plain_' + targetAgentId,
        status: 'pending',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      try {
        put('live:demo:projects:status=active', [plainProject])
        put('live:demo:devices', devices)
        put('live:demo:agents', agents)
        return renderToStaticMarkup(
          <StoreProvider>
            <I18nProvider lang="zh">
              <TaskProposalCard proposal={proposal as never} onChanged={async () => {}} onDispatchFailed={() => {}} />
            </I18nProvider>
          </StoreProvider>
        )
      } finally {
        invalidate('live:demo:projects:status=active')
        invalidate('live:demo:devices')
        invalidate('live:demo:agents')
      }
    }
  `)

  const defaultHtml = ui.renderPlain('claude')
  assert.ok(defaultHtml.includes('ext-cli-override'), 'Plain project proposal renders CLI override section')
  assert.ok(defaultHtml.includes('Claude Code'), 'Default proposal pre-selects project default agent')

  const overrideHtml = ui.renderPlain('codex')
  assert.ok(overrideHtml.includes('ext-cli-override'), 'Plain project proposal with explicit non-default agent renders CLI override section')
  assert.ok(overrideHtml.includes('Codex'), 'Explicit non-default target agent is preserved in SelectField trigger')
  assert.equal(overrideHtml.includes('Claude Code'), false, 'Project default agent must not overwrite explicit non-default target agent')
})

test('Chat page preserves draftSwitchCarry across async hashchange and preserves project context on in-session new-chat entry points', () => {
  const chatSrc = readFileSync(resolve(here, '../src/pages/chat/index.tsx'), 'utf8')
  assert.match(chatSrc, /sourceParam:\s*paramRef\.current/, 'handleSwitchDraftAgent must record sourceParam before async hashchange')
  assert.match(chatSrc, /param !== carryParam && param !== draftSwitchCarry\.sourceParam/, 'draftSwitchCarry cleanup must not wipe carry state before hashchange finishes')
  assert.match(chatSrc, /openNewProjectSession = useCallback\(\(project: ProjectView, preferredAgent\?: Agent\)/, 'openNewProjectSession must accept optional preferredAgent override')
  assert.match(chatSrc, /selectedSessionProject \? openNewProjectSession\(selectedSessionProject,/, 'Desktop WindowBar + / shortcut must preserve active project context')
})
