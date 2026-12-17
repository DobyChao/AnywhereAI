import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (): Plugin => ({
  name: 'vite-shim',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        let currentLang = 'zh'
        export const __setTestLang = (l) => { currentLang = l }
        export const useStore = () => ({
          lang: currentLang,
          setLang: (l) => { currentLang = l },
          theme: 'light',
          setTheme: () => {},
          accent: 'blue',
          setAccent: () => {},
          toast: () => {},
        })
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function ensureDomStubs(desktop: boolean) {
  const g = globalThis as unknown as Record<string, unknown>
  const fakeWindow = {
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    ...(desktop
      ? {
          aaSetup: {
            status: async () => ({ ok: true, value: { sshKeys: ['~/.ssh/id_ed25519'], sshHosts: [] } }),
            startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' } } }),
            connectRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' } } }),
            scanAgents: async () => ({ ok: true, value: [] }),
            configureModel: async () => ({ ok: true, value: { latencyMs: 10 } }),
            openAssistant: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' }, sessionId: 's1' } }),
            enableAgents: async () => ({ ok: true, value: {} }),
            disconnectAgent: async () => ({ ok: true, value: {} }),
            joinRemote: async () => ({ ok: true, value: { hub: { url: 'https://hub.example.test', token: 't' }, deviceId: 'd1' } }),
            probeServer: async () => ({ ok: true, value: {} }),
            provisionServer: async () => ({ ok: true, value: { ok: true, url: 'https://hub.example.test', deviceCode: 'A', clientCode: 'B' } }),
            pickSshKeyFile: async () => ({ ok: true, value: { canceled: true } }),
            onProvisionProgress: () => () => {},
          },
        }
      : {}),
  }
  g.window = fakeWindow
  g.document = { documentElement: { dataset: {}, style: { setProperty: () => {} } } }
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN', languages: ['zh-CN'], clipboard: undefined },
    configurable: true,
  })
  const storage = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
}

let cachedBundle: Promise<any> | null = null
function loadBundle() {
  if (!cachedBundle) cachedBundle = _loadBundle()
  return cachedBundle
}
async function _loadBundle() {
  ensureDomStubs(true)
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { I18nProvider } from './src/lib/i18n'
        import { setPrefs } from './src/pages/settings/prefs'
        import { ServerSetupGuide } from './src/pages/settings/ServerSetupGuide'
        import { AgentSetupChat, buildBundledDshPrompt, buildExternalAgentPrompt, getInstallFailureSuggestions } from './src/pages/settings/AgentSetupChat'
        import {
          SetupAgentModal,
          QuickApiModal,
          clampModalBox,
          computeResizedModalBox,
          computeMovedModalBox,
          computeExpandedModalBox,
          settleSetupProgressOnIdle,
          resolveSetupProgressDisplay,
        } from './src/pages/settings/SetupAgentModal'
        import { QuickApiModal } from './src/pages/settings/QuickApiModal'
        import Onboarding from './src/pages/settings/Onboarding'
        import { MobileOnboarding, resolveMobileFallbackUrl, validateMobileTargetUrl } from './src/pages/settings/MobileOnboarding'
        import { checkServer, isSystemBootstrapDoc } from './src/lib/setup'
        import { parseConnectionCode, exchangeConnectionCode, isLoopbackUrl, isPlainHttpUrl } from './src/lib/api/join'
        import zhFirst from './src/i18n/zh/firstRun'
        import enFirst from './src/i18n/en/firstRun'
        import zhSettings from './src/i18n/zh/settings'
        import enSettings from './src/i18n/en/settings'
        import zhLive from './src/i18n/zh/live'
        import enLive from './src/i18n/en/live'
        export {
          React,
          renderToStaticMarkup,
          __setTestLang,
          I18nProvider,
          setPrefs,
          ServerSetupGuide,
          AgentSetupChat,
          SetupAgentModal,
          QuickApiModal,
          clampModalBox,
          computeResizedModalBox,
          computeMovedModalBox,
          computeExpandedModalBox,
          settleSetupProgressOnIdle,
          resolveSetupProgressDisplay,
          buildBundledDshPrompt,
          buildExternalAgentPrompt,
          getInstallFailureSuggestions,
          Onboarding,
          MobileOnboarding,
          resolveMobileFallbackUrl,
          validateMobileTargetUrl,
          checkServer,
          isSystemBootstrapDoc,
          parseConnectionCode,
          exchangeConnectionCode,
          isLoopbackUrl,
          isPlainHttpUrl,
        }
        export const zh = { ...zhFirst, ...zhSettings, ...zhLive }
        export const en = { ...enFirst, ...enSettings, ...enLive }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    banner: { js: cjsBanner },
    plugins: [makeViteShimPlugin()],
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

test('Agent prompts never leak passwords/keys and all failure suggestion keys exist in zh and en', async () => {
  const mod = await loadBundle()

  for (const lang of ['zh', 'en'] as const) {
    const p1 = mod.buildBundledDshPrompt(lang, {
      host: '203.0.113.10',
      user: 'ubuntu',
      port: '2222',
      keyPath: '',
      domain: 'hub.example.test',
      authMode: 'password',
      error: 'E_SSH_AUTH',
    })
    assert.ok(p1.includes('203.0.113.10'))
    assert.ok(p1.includes('ubuntu'))
    assert.ok(p1.includes('2222'))
    assert.ok(p1.includes('hub.example.test'))
    assert.ok(!p1.includes('PRIVATE KEY'))

    const p2 = mod.buildExternalAgentPrompt(lang, {
      host: '203.0.113.10',
      user: 'root',
      port: '22',
      keyPath: '~/.ssh/id_ed25519',
      domain: '',
      authMode: 'keyPaste',
    })
    assert.ok(p2.includes('203.0.113.10'))
    assert.ok(!p2.includes('id_ed25519'))
    assert.ok(!p2.includes('BEGIN OPENSSH PRIVATE KEY'))
  }

  const codes = [
    'E_SSH_AUTH', 'E_SSH_KEY_PUBLIC', 'E_SSH_KEY_PPK', 'E_SSH_KEY_PERMS',
    'E_SSH_KEY_FORMAT', 'E_SSH_KEY_MISSING', 'E_SSH_HOST_KEY_CHANGED',
    'E_SSH_SUDO', 'E_SSH_UNREACHABLE', 'E_SSH_TIMEOUT',
    'E_INSTALL_DOWNLOAD', 'E_INSTALL_HEALTH', 'E_INSTALL_NO_CARD', 'E_UNKNOWN',
  ]
  for (const code of codes) {
    const keys: string[] = mod.getInstallFailureSuggestions(code)
    assert.ok(keys.length >= 1, `Expected suggestions for ${code}`)
    for (const k of keys) {
      assert.ok(mod.zh[k] && mod.zh[k].trim().length > 0, `Missing zh key: ${k}`)
      assert.ok(mod.en[k] && mod.en[k].trim().length > 0, `Missing en key: ${k}`)
    }
  }
})

test('Desktop, Web, and Mobile onboarding & server setup guidance render cleanly in zh and en with zero raw keys', async () => {
  const mod = await loadBundle()
  const rawKeyPattern = /\b(first\.scenario\.|serverGuide\.|serverSetup\.|live\.err\.|setup\.agentSetup\.)/
  const renderWithProviders = (lang: 'zh' | 'en', node: unknown) => {
    mod.__setTestLang(lang)
    return mod.renderToStaticMarkup(
      mod.React.createElement(mod.I18nProvider, { lang }, node),
    )
  }

  for (const lang of ['zh', 'en'] as const) {
    // Desktop ServerSetupGuide & AgentSetupChat
    ensureDomStubs(true)
    const guideHtml = renderWithProviders(lang, mod.React.createElement(mod.ServerSetupGuide, { defaultOpen: true }))
    assert.ok(!rawKeyPattern.test(guideHtml), `Untranslated key in ServerSetupGuide (${lang})`)
    assert.ok(guideHtml.includes('.pem'))

    const agentHtml = renderWithProviders(lang, mod.React.createElement(mod.AgentSetupChat, {}))
    assert.ok(!rawKeyPattern.test(agentHtml), `Untranslated key in AgentSetupChat (${lang})`)
    assert.ok(agentHtml.includes(lang === 'zh' ? 'SSH 密码' : 'SSH password'))
    assert.ok(agentHtml.includes(lang === 'zh' ? '私钥文件' : 'Private key file'))
    assert.ok(agentHtml.includes(lang === 'zh' ? '粘贴私钥' : 'Paste private key'))
    assert.ok(agentHtml.includes(lang === 'zh' ? '探测服务器' : 'Probe server'))

    const modalHtml = renderWithProviders(lang, mod.React.createElement(mod.SetupAgentModal, {
      open: true,
      mode: 'install-remote',
      engine: 'api',
      onClose: () => {},
    }))
    assert.ok(!rawKeyPattern.test(modalHtml), `Untranslated key in SetupAgentModal (${lang})`)
    assert.ok(!/\bsetupAgent\./.test(modalHtml), `Untranslated setupAgent key in SetupAgentModal (${lang})`)
    assert.ok(modalHtml.includes('setup-resize-handle is-se'), 'SetupAgentModal must render resize handles')
    assert.ok(modalHtml.includes('setup-resize-handle is-nw'), 'SetupAgentModal must render all 8 resize handles')
    for (const k of [
      'setupAgent.stopBtn',
      'setupAgent.stoppingBtn',
      'setupAgent.stopHint',
      'setupAgent.interruptedNotice',
      'setupAgent.toolAborted',
      'setupAgent.progressPaused',
      'setupAgent.progressInterrupted',
      'setupAgent.progressWaitingInput',
      'setupAgent.progressStandby',
      'setupAgent.progressError',
      'setupAgent.progressDismiss',
      'setupAgent.expand',
      'setupAgent.restore',
      'setupAgent.resizeHint',
      'setupAgent.tool.update_setup_progress',
      'first.personalize.moreInSettings',
    ]) {
      assert.ok(mod.zh[k] && mod.zh[k].trim().length > 0, `Missing zh key: ${k}`)
      assert.ok(mod.en[k] && mod.en[k].trim().length > 0, `Missing en key: ${k}`)
    }

    // Desktop Onboarding auto-local 2-page minimal flow (Page 1: Model API -> Page 2: Work Agents) + quiet remote links (never calls Local Edition a "trial")
    mod.setPrefs({ onboardingDone: false, setup: { version: 4, step: 1, mode: 'local', serverUrl: '', selectedAgents: [], documentTypes: ['project', 'daily'], dailyEnabled: true, dailyTime: '22:30' } })
    const onbHtml = renderWithProviders(lang, mod.React.createElement(mod.Onboarding, { go: () => {} }))
    assert.ok(!rawKeyPattern.test(onbHtml), `Untranslated key in Desktop Onboarding Page 1 (${lang})`)
    assert.ok(!/\b(first\.landing\.|first\.deploy\.|first\.localSheet\.|first\.cliSheet\.|first\.quickSetup\.|first\.minimal\.)/.test(onbHtml), `Untranslated onboarding key in Desktop Onboarding Page 1 (${lang})`)
    assert.ok(onbHtml.includes('data-testid="desktop-quick-setup"'), 'Desktop Onboarding must open directly into minimal auto-local setup')
    assert.ok(onbHtml.includes('data-testid="onb-model-api-card"'), 'Desktop Onboarding Page 1 must show minimal Model API step')
    assert.ok(!onbHtml.includes('data-testid="onb-local-agents-card"'), 'Desktop Onboarding Page 1 should not crowd Work Agents onto the Model step')
    assert.ok(onbHtml.includes(lang === 'zh' ? '配置模型' : 'Model API'))
    assert.ok(onbHtml.includes(lang === 'zh' ? '验证并继续' : 'Verify &amp; continue'))
    assert.ok(onbHtml.includes(lang === 'zh' ? '连接服务端' : 'Connect server'))
    assert.ok(onbHtml.includes(lang === 'zh' ? '部署 7×24 服务器' : 'Deploy 24/7 server'))
    assert.ok(!onbHtml.includes(lang === 'zh' ? '在本机试试' : 'Try locally'))

    // Desktop Onboarding Page 2: Local Work Agents
    const onbPage2Html = renderWithProviders(lang, mod.React.createElement(mod.Onboarding, { go: () => {}, initialDesktopStep: 1 }))
    assert.ok(!rawKeyPattern.test(onbPage2Html), `Untranslated key in Desktop Onboarding Page 2 (${lang})`)
    assert.ok(!/\b(first\.landing\.|first\.deploy\.|first\.localSheet\.|first\.cliSheet\.|first\.quickSetup\.|first\.minimal\.)/.test(onbPage2Html), `Untranslated onboarding key in Desktop Onboarding Page 2 (${lang})`)
    assert.ok(onbPage2Html.includes('data-testid="onb-local-agents-card"'), 'Desktop Onboarding Page 2 must show Work Agents step')
    assert.ok(onbPage2Html.includes('data-testid="onb-enter-chat"'), 'Desktop Onboarding Page 2 must show Open Chat CTA')
    assert.ok(onbPage2Html.includes(lang === 'zh' ? '接入执行引擎' : 'Work Agents'))
    assert.ok(onbPage2Html.includes(lang === 'zh' ? '进入对话' : 'Open Chat'))

    // Web (non-desktop) Onboarding preserves landing connect screen
    ensureDomStubs(false)
    const webOnbHtml = renderWithProviders(lang, mod.React.createElement(mod.Onboarding, { go: () => {} }))
    assert.ok(!rawKeyPattern.test(webOnbHtml), `Untranslated key in Web Onboarding (${lang})`)
    assert.ok(webOnbHtml.includes(lang === 'zh' ? '连接已有服务器' : 'Connect existing server'))
    assert.ok(webOnbHtml.includes(lang === 'zh' ? '部署 7×24 个人服务器' : 'Deploy 24/7 personal server'))

    // Mobile Onboarding view
    const mobileHtml = renderWithProviders(lang, mod.React.createElement(mod.MobileOnboarding, { go: () => {} }))
    assert.ok(!rawKeyPattern.test(mobileHtml), `Untranslated key in MobileOnboarding (${lang})`)
    assert.ok(mobileHtml.includes(lang === 'zh' ? '去哪找连接码' : 'Where to find the code'))
  }
})

test('Path 2 (web/mobile already-installed server): connection code exchange + checkServer verifies latency, devices, docs', async (t) => {
  const mod = await loadBundle()
  ensureDomStubs(false)
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += String(c) })
    req.on('end', () => {
      const send = (status: number, obj: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (req.url === '/healthz') return send(200, { ok: true })
      if (req.url === '/api/v1/join' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}')
        if (parsed.code === 'MOB1-9999') {
          return send(200, {
            role: 'client',
            deviceId: 'phone-01',
            deviceToken: 'client-token-verified-abc123456',
            scope: 'full',
          })
        }
        return send(401, { error: { code: 'E_PAIRING_INVALID' } })
      }
      if (req.headers.authorization !== 'Bearer client-token-verified-abc123456') {
        return send(401, { error: { code: 'E_UNAUTHORIZED' } })
      }
      if (req.url === '/api/v1/devices') return send(200, { devices: [{ id: 'mac-01' }, { id: 'phone-01' }] })
      if (req.url === '/api/v1/docs' || req.url?.startsWith('/api/v1/docs?')) {
        return send(200, {
          docs: [
            { path: 'system/home', revision: 1, lang: 'zh', updated_at: Date.now() },
            { path: 'daily/2026-12-02', revision: 1, lang: 'zh', updated_at: Date.now() },
          ],
          nextCursor: null,
        })
      }
      if (req.url === '/api/v1/docs/approvals') return send(200, { token: 'ok', expiresAt: Date.now() + 60000 })
      send(404, { error: { code: 'E_NOT_FOUND' } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const parsed = mod.parseConnectionCode(`${baseUrl}|MOB1-9999`)
  assert.ok(parsed)
  const joined = await mod.exchangeConnectionCode(parsed, { deviceName: 'Test Phone', appVersion: '1.1' })
  assert.equal(joined.role, 'client')

  const checked = await mod.checkServer({ url: parsed.url, token: joined.clientToken ?? joined.deviceToken })
  assert.equal(checked.devices, 2)
  assert.equal(checked.documents, 2)
  assert.ok(checked.latencyMs >= 1)
})

test('SetupAgentModal resize/move geometry clamps cleanly & Onboarding excludes desktop pet and bloated initial options', async () => {
  const mod = await loadBundle()
  const vp = { width: 1280, height: 820, topInset: 40, pad: 12 }
  const start = { x: 280, y: 70, w: 720, h: 680 }

  // Bottom-right grow
  const grown = mod.computeResizedModalBox(start, 'se', 120, 40, vp)
  assert.deepEqual(grown, { x: 280, y: 70, w: 840, h: 720 })

  // Top-left shrink enforces minimum width/height while keeping bottom-right corner anchored
  const shrunk = mod.computeResizedModalBox(start, 'nw', 500, 500, vp)
  assert.equal(shrunk.x + shrunk.w, start.x + start.w)
  assert.equal(shrunk.y + shrunk.h, start.y + start.h)
  assert.equal(shrunk.w, 440)
  assert.equal(shrunk.h, 380)

  // Top edge never intrudes into titlebar topInset
  const topClamped = mod.computeResizedModalBox(start, 'n', 0, -200, vp)
  assert.equal(topClamped.y, 40)
  assert.equal(topClamped.y + topClamped.h, start.y + start.h)

  // Header drag clamps within viewport
  const moved = mod.computeMovedModalBox(start, -999, -999, vp)
  assert.equal(moved.x, 12)
  assert.equal(moved.y, 40)

  // Expand & re-clamp on viewport shrink
  const expanded = mod.computeExpandedModalBox(vp)
  assert.equal(expanded.w, 1280 - 24)
  assert.equal(expanded.h, 820 - 40 - 12)
  const reclamped = mod.clampModalBox(expanded, { width: 900, height: 600, topInset: 40, pad: 12 })
  assert.ok(reclamped.w <= 900 - 24 && reclamped.h <= 600 - 40 - 12)

  // Onboarding must NOT show Desktop Pet or bulky advanced storage/doc-type options on initial setup
  const onbSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Onboarding.tsx'), 'utf8')
  assert.ok(!onbSrc.includes('first.pet.title'), 'Desktop pet toggle must not appear in initial onboarding')
  assert.ok(!onbSrc.includes('electronPet'), 'Onboarding must not mutate desktop pet config')
  assert.ok(!onbSrc.includes('onb-showcase-grid'), 'Onboarding daily digest card should stay compact without showcase clutter')
  assert.ok(!onbSrc.includes('first.personalize.advanced'), 'Onboarding should not include bulky advanced doc-type/folder pickers')
})

test('checkServer ignores untouched AA_VAULT system bootstrap docs so new users see the template picker', async (t) => {
  const mod = await loadBundle()
  ensureDomStubs(false)

  // Unit-check classifier directly
  assert.equal(mod.isSystemBootstrapDoc({ path: 'memory', session: 'system' }), true)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/AGENTS.md', session: 'system' }), true)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/org', session: 'system' }), true)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/chief/memory', session: 'system' }), true)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/ag_monitor/profile', session: 'system' }), true)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/ag_reporter/memory', session: 'system' }), true)
  // Human/disk/agent edits or regular docs must NEVER be classified as bootstrap
  assert.equal(mod.isSystemBootstrapDoc({ path: 'memory', session: 'ui' }), false)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'memory', session: 'vault-files' }), false)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'bots/org', session: 'ui' }), false)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'system/home', session: 'system' }), false)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'projects/demo', session: 'system' }), false)
  assert.equal(mod.isSystemBootstrapDoc({ path: 'memory' }), false)

  let serverDocs: Array<{ path: string; session?: string; revision: number; lang: 'zh' | 'en'; updated_at: number }> = [
    { path: 'memory', session: 'system', revision: 2, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/AGENTS.md', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/chief/memory', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/org', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/ag_monitor/profile', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/ag_monitor/memory', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/ag_reporter/profile', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
    { path: 'bots/ag_reporter/memory', session: 'system', revision: 1, lang: 'zh', updated_at: Date.now() },
  ]

  const server = http.createServer((req, res) => {
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/healthz') return send(200, { ok: true })
    if (req.url === '/api/v1/devices') return send(200, { devices: [{ id: 'dev-1' }] })
    if (req.url === '/api/v1/docs' || req.url?.startsWith('/api/v1/docs?')) {
      return send(200, { docs: serverDocs, nextCursor: null })
    }
    if (req.url === '/api/v1/docs/approvals') return send(200, { token: 'ok', expiresAt: Date.now() + 60000 })
    send(404, { error: { code: 'E_NOT_FOUND' } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const freshChecked = await mod.checkServer({ url: baseUrl, token: 'client-token-fresh-123456' })
  assert.equal(freshChecked.documents, 0, 'fresh AA_VAULT server with only system bootstrap docs must report 0 existing documents')

  // Once the user edits memory.md or has any real workspace document, existing docs are detected accurately
  serverDocs = [
    ...serverDocs.filter((d) => d.path !== 'memory'),
    { path: 'memory', session: 'ui', revision: 3, lang: 'zh', updated_at: Date.now() },
    { path: 'projects/alpha', session: 'vault-files', revision: 1, lang: 'zh', updated_at: Date.now() },
  ]
  const existingChecked = await mod.checkServer({ url: baseUrl, token: 'client-token-fresh-123456' })
  assert.equal(existingChecked.documents, 2, 'edited memory + real project doc should be counted while untouched bots/* stay excluded')
})

test('exchangeConnectionCode classifies HTTP 502 HTML gateway responses as E_NETWORK (never E_PAIRING_INVALID or E_VALIDATION)', async (t) => {
  const mod = await loadBundle()
  ensureDomStubs(false)
  const server = http.createServer((_req, res) => {
    res.writeHead(502, { 'content-type': 'text/html' })
    res.end('<html><body>502 Bad Gateway</body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const parsed = mod.parseConnectionCode(`${baseUrl}|MOB1-9999`)
  assert.ok(parsed)
  await assert.rejects(
    mod.exchangeConnectionCode(parsed, { deviceName: 'Test Phone', appVersion: '1.1' }),
    (err: any) => err?.code === 'E_NETWORK' && err?.status === 502,
  )
})

test('mobile pairing helpers reject loopback 127.0.0.1/localhost URLs, never fall back to Capacitor https://localhost, and flag plain HTTP on native mobile', async () => {
  const mod = await loadBundle()

  assert.equal(mod.isLoopbackUrl('http://127.0.0.1:8787'), true)
  assert.equal(mod.isLoopbackUrl('https://localhost'), true)
  assert.equal(mod.isLoopbackUrl('http://[::1]:8787'), true)
  assert.equal(mod.isLoopbackUrl('https://203.0.113.10'), false)
  assert.equal(mod.isPlainHttpUrl('http://203.0.113.10:8787'), true)
  assert.equal(mod.isPlainHttpUrl('https://203.0.113.10'), false)

  // Native Capacitor Android runs on https://localhost — pasting a bare 8-char code must NOT resolve to https://localhost
  const capFallback = mod.resolveMobileFallbackUrl({
    url: '',
    savedUrl: '',
    isNative: true,
    origin: 'https://localhost',
    protocol: 'https:',
  })
  assert.equal(capFallback, undefined)
  assert.equal(mod.parseConnectionCode('ABCD-EFGH', capFallback), null)

  // Web deployment on a real HTTPS origin still resolves bare codes to that origin
  const webFallback = mod.resolveMobileFallbackUrl({
    url: '',
    savedUrl: '',
    isNative: false,
    origin: 'https://hub.example.com',
    protocol: 'https:',
  })
  assert.equal(webFallback, 'https://hub.example.com')

  // Loopback saved URL is ignored as fallback
  assert.equal(mod.resolveMobileFallbackUrl({ url: '', savedUrl: 'http://127.0.0.1:51923', isNative: false }), undefined)

  // Validation produces specific errors instead of generic E_NETWORK
  assert.equal(mod.validateMobileTargetUrl('http://127.0.0.1:8787', true), 'E_LOOPBACK_URL')
  assert.equal(mod.validateMobileTargetUrl('http://127.0.0.1:8787', false), 'E_LOOPBACK_URL')
  assert.equal(mod.validateMobileTargetUrl('http://203.0.113.10:8787', true), 'E_MOBILE_HTTPS_REQUIRED')
  assert.equal(mod.validateMobileTargetUrl('https://203.0.113.10', true), null)

  // Both zh and en i18n bundles expose the new loopback/HTTP pairing guidance strings
  for (const key of [
    'mobileSetup.errLoopback',
    'mobileSetup.errHttpsRequired',
    'live.pair.loopbackTitle',
    'live.pair.loopbackBody',
    'live.pair.httpMobileTitle',
    'live.pair.httpMobileBody',
  ]) {
    assert.ok(typeof mod.zh[key] === 'string' && mod.zh[key].length > 0, `zh missing ${key}`)
    assert.ok(typeof mod.en[key] === 'string' && mod.en[key].length > 0, `en missing ${key}`)
  }
})

test('SetupAgentModal progress display pauses when agent stops waiting for user and never spins while idle', async () => {
  const mod = await loadBundle()

  const runningProbe = {
    phase: 'ssh' as const,
    step: 1,
    totalSteps: 5,
    percent: 8,
    status: 'running' as const,
    label: '正在 SSH 只读预检服务器 203.0.113.10...',
  }

  // Actively working turn keeps running spinner & live label
  assert.deepEqual(mod.resolveSetupProgressDisplay(runningProbe, true), runningProbe)

  // Agent stops to ask user (thinking = false): must pause and clear stale "正在…" running label
  const idlePaused = mod.resolveSetupProgressDisplay(runningProbe, false)
  assert.equal(idlePaused?.status, 'paused')
  assert.equal(idlePaused?.percent, 8)
  assert.equal(idlePaused?.label, undefined)
  assert.equal(idlePaused?.messageKey, 'setupAgent.progressWaitingInput')

  // Once user replies and thinking resumes before next progress update, stay paused (no premature spin) with standby wording
  const resumedStandby = mod.resolveSetupProgressDisplay(idlePaused, true)
  assert.equal(resumedStandby?.status, 'paused')
  assert.equal(resumedStandby?.messageKey, 'setupAgent.progressStandby')

  // Agent's explicit custom paused label is preserved when idle
  const customPaused = {
    phase: 'ssh' as const,
    step: 1,
    totalSteps: 5,
    percent: 15,
    status: 'paused' as const,
    label: '预检完成，等待确认安装方案',
  }
  assert.deepEqual(mod.resolveSetupProgressDisplay(customPaused, false), customPaused)

  // Interrupted & explicit error states stay preserved while idle
  const interrupted = {
    phase: 'install' as const,
    step: 3,
    totalSteps: 5,
    percent: 65,
    status: 'paused' as const,
    messageKey: 'setupAgent.progressInterrupted',
  }
  assert.deepEqual(mod.resolveSetupProgressDisplay(interrupted, false), interrupted)

  const hardErr = {
    phase: 'download' as const,
    step: 2,
    totalSteps: 5,
    percent: 40,
    status: 'error' as const,
    messageKey: 'setupAgent.progressError',
  }
  assert.deepEqual(mod.resolveSetupProgressDisplay(hardErr, false), hardErr)

  // Active-worded installer failure ("助手正在排查…") settles to waiting-for-input once idle
  const activeErr = {
    phase: 'download' as const,
    step: 2,
    totalSteps: 5,
    percent: 25,
    status: 'error' as const,
    messageKey: 'setupAgent.progressPaused',
  }
  assert.equal(mod.settleSetupProgressOnIdle(activeErr)?.status, 'paused')
  assert.equal(mod.settleSetupProgressOnIdle(activeErr)?.messageKey, 'setupAgent.progressWaitingInput')

  // Running at 100% settles cleanly to done
  const running100 = {
    phase: 'verify' as const,
    step: 5,
    totalSteps: 5,
    percent: 100,
    status: 'running' as const,
    label: '正在收尾…',
  }
  assert.equal(mod.settleSetupProgressOnIdle(running100)?.status, 'done')
  assert.equal(mod.settleSetupProgressOnIdle(running100)?.messageKey, 'setup.agentSetup.progressDone')
})

test('Bug 2: Server Agent one-click setup modals render minimal Back buttons and wire return paths across all entry points', async () => {
  const mod = await loadBundle()
  ensureDomStubs(true)

  for (const lang of ['zh', 'en'] as const) {
    mod.__setTestLang(lang)
    const render = (node: unknown) =>
      mod.renderToStaticMarkup(mod.React.createElement(mod.I18nProvider, { lang }, node))

    // SetupAgentModal renders explicit Back button when onBack is passed, and omits redundant setupAgent.sub copy
    const setupWithBack = render(mod.React.createElement(mod.SetupAgentModal, {
      open: true,
      mode: 'install-remote',
      engine: 'api',
      onBack: () => {},
      onClose: () => {},
    }))
    assert.ok(setupWithBack.includes('data-testid="setup-agent-back-btn"'), `SetupAgentModal must render back button (${lang})`)
    assert.ok(setupWithBack.includes(lang === 'zh' ? '返回' : 'Back'))
    assert.ok(!setupWithBack.includes(mod.zh['setupAgent.sub']), 'SetupAgentModal header must stay minimal without redundant subtitle')
    assert.ok(!setupWithBack.includes(mod.en['setupAgent.sub']), 'SetupAgentModal header must stay minimal without redundant subtitle')

    const setupWithoutBack = render(mod.React.createElement(mod.SetupAgentModal, {
      open: true,
      mode: 'install-remote',
      engine: 'api',
      onClose: () => {},
    }))
    assert.ok(!setupWithoutBack.includes('data-testid="setup-agent-back-btn"'), 'SetupAgentModal omits back button when onBack is not provided')

    // QuickApiModal renders matching Back button when onBack is passed
    const quickWithBack = render(mod.React.createElement(mod.QuickApiModal, {
      open: true,
      onBack: () => {},
      onClose: () => {},
      onDone: () => {},
    }))
    assert.ok(quickWithBack.includes('data-testid="quick-api-back-btn"'), `QuickApiModal must render back button (${lang})`)
    assert.ok(quickWithBack.includes(lang === 'zh' ? '返回' : 'Back'))
  }

  // Verify all 4 entry points wire onBack and restore prior sheet/view without dropping config state
  const serverSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Server.tsx'), 'utf8')
  const onbSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Onboarding.tsx'), 'utf8')
  const dockSrc = readFileSync(resolve(webRoot, 'src/features/devices/ServerModeDock.tsx'), 'utf8')
  const chatSrc = readFileSync(resolve(webRoot, 'src/pages/settings/AgentSetupChat.tsx'), 'utf8')
  assert.ok(serverSrc.includes('agentReturnSheet') && serverSrc.includes('server-cli-back-btn'))
  assert.ok(onbSrc.includes('setupAgentReturnSheet') && onbSrc.includes('onb-cli-back-btn'))
  assert.ok(dockSrc.includes('onBack={() => {') && dockSrc.includes('setUpgradeOpen(true)'))
  assert.ok(chatSrc.includes('onBack={() => setQuickApiOpen(false)}') && chatSrc.includes('setSetupAgentOpen(false)'))
})
