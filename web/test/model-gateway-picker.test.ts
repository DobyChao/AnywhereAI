import test from 'node:test'
import assert from 'node:assert/strict'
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
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        let currentLang = 'zh'
        export const __setTestLang = (l) => { currentLang = l }
        export const useStore = () => ({ lang: currentLang, setLang: () => {}, theme: 'light', setTheme: () => {}, accent: 'blue', setAccent: () => {}, toast: () => {} })
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function setupDomStubs() {
  const g = globalThis as unknown as Record<string, unknown>
  g.window = {
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    aaSetup: {
      status: async () => ({ ok: true, value: {} }),
      scanAgents: async () => ({ ok: true, value: [] }),
      listModels: async () => ({ ok: true, value: { models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }], source: 'gateway' } }),
      configureModel: async () => ({ ok: true, value: { latencyMs: 12, models: ['deepseek-chat', 'deepseek-reasoner'] } }),
    },
  }
  g.document = { documentElement: { dataset: {}, style: { setProperty: () => {} } } }
  const storage = new Map<string, string>()
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
}

async function loadBundle() {
  setupDomStubs()
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { I18nProvider } from './src/lib/i18n'
        import { QuickApiModal } from './src/pages/settings/QuickApiModal'
        import { ModelApiForm } from './src/pages/settings/ModelConfiguration'
        import { ApiError } from './src/lib/api/client'
        import { SetupActionError } from './src/lib/setup'
        import {
          GATEWAY_PRESETS,
          MAX_ENABLED_MODELS,
          detectPresetForUrl,
          extractModelGatewayError,
          isInsecureHttpGatewayUrl,
          isLikelyChatModel,
          isValidGatewayUrl,
          normGatewayUrl,
          parseCustomModelIds,
          pickInitialGatewaySelection,
        } from './src/pages/settings/modelGateways'
        export {
          React,
          renderToStaticMarkup,
          __setTestLang,
          I18nProvider,
          ApiError,
          SetupActionError,
          QuickApiModal,
          ModelApiForm,
          GATEWAY_PRESETS,
          MAX_ENABLED_MODELS,
          detectPresetForUrl,
          extractModelGatewayError,
          isInsecureHttpGatewayUrl,
          isLikelyChatModel,
          isValidGatewayUrl,
          normGatewayUrl,
          parseCustomModelIds,
          pickInitialGatewaySelection,
        }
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

test('modelGateways helpers validate URLs, detect presets, filter non-chat models, and auto-select real gateway catalogs cleanly', async () => {
  const mod = await loadBundle()

  // URL validation & normalization
  assert.equal(mod.isValidGatewayUrl('https://api.deepseek.com/v1'), true)
  assert.equal(mod.isValidGatewayUrl('http://127.0.0.1:11434'), true)
  assert.equal(mod.isValidGatewayUrl('http://47.100.1.2:8080/v1'), true)
  assert.equal(mod.isValidGatewayUrl('https://api'), false)
  assert.equal(mod.isValidGatewayUrl('not-a-url'), false)
  assert.equal(mod.normGatewayUrl('https://api.deepseek.com/v1/chat/completions/'), 'https://api.deepseek.com/v1')

  // Plain non-loopback HTTP detection (matches desktop validateUrl & core SSRF guard)
  assert.equal(mod.isInsecureHttpGatewayUrl('http://47.100.1.2:8080/v1'), true)
  assert.equal(mod.isInsecureHttpGatewayUrl('HTTP://proxy.corp.example:3000/v1/chat/completions'), true)
  assert.equal(mod.isInsecureHttpGatewayUrl('http://127.0.0.1:11434/v1'), false)
  assert.equal(mod.isInsecureHttpGatewayUrl('http://localhost:8000/v1'), false)
  assert.equal(mod.isInsecureHttpGatewayUrl('http://[::1]:8000/v1'), false)
  assert.equal(mod.isInsecureHttpGatewayUrl('https://api.openai.com/v1'), false)
  assert.equal(mod.isInsecureHttpGatewayUrl('not-a-url'), false)

  // Preset defaults & detection (DeepSeek defaults to official Anthropic Messages endpoint; legacy OpenAI /v1 still maps to deepseek)
  const dsPreset = mod.GATEWAY_PRESETS.find((p: { id: string }) => p.id === 'deepseek')
  assert.equal(dsPreset.protocol, 'anthropic')
  assert.equal(dsPreset.url, 'https://api.deepseek.com/anthropic')
  assert.equal(mod.detectPresetForUrl('https://api.deepseek.com/anthropic', 'anthropic'), 'deepseek')
  assert.equal(mod.detectPresetForUrl('https://api.deepseek.com/anthropic/v1', 'anthropic'), 'deepseek')
  assert.equal(mod.detectPresetForUrl('https://api.deepseek.com', 'anthropic'), 'deepseek')
  assert.equal(mod.detectPresetForUrl('https://api.deepseek.com/v1', 'openai'), 'deepseek')
  assert.equal(mod.detectPresetForUrl('https://api.deepseek.com', 'openai'), 'deepseek')
  assert.equal(mod.detectPresetForUrl('https://api.anthropic.com/v1', 'anthropic'), 'anthropic')
  assert.equal(mod.detectPresetForUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai'), 'qwen')
  assert.equal(mod.detectPresetForUrl('https://open.bigmodel.cn/api/paas/v4', 'openai'), 'zhipu')
  assert.equal(mod.detectPresetForUrl('https://open.bigmodel.cn/api/coding/paas/v4', 'openai'), 'zhipu-coding')
  assert.equal(mod.detectPresetForUrl('https://open.bigmodel.cn/api/anthropic', 'anthropic'), 'custom')
  assert.equal(mod.detectPresetForUrl('https://generativelanguage.googleapis.com/v1beta/openai', 'openai'), 'gemini')
  assert.equal(mod.detectPresetForUrl('https://my-gateway.corp.example/v1', 'openai'), 'custom')

  // Structured gateway error extraction preserves both Desktop SetupActionError.detail and Hub ApiError.details.gatewayError/upstreamDetail
  assert.deepEqual(
    mod.extractModelGatewayError(new mod.SetupActionError({ code: 'E_MODEL_QUOTA', message: 'E_MODEL_QUOTA', detail: 'HTTP 429 (1113): 余额不足' })),
    { code: 'E_MODEL_QUOTA', detail: 'HTTP 429 (1113): 余额不足' },
  )
  assert.deepEqual(
    mod.extractModelGatewayError(
      new mod.ApiError('E_VALIDATION', 'E_MODEL_REJECTED: HTTP 429 (1311): 当前订阅套餐暂未开放 glm-5.3-flash 权限', 400, {
        gatewayError: 'E_MODEL_REJECTED',
        status: 429,
        upstreamDetail: 'HTTP 429 (1311): 当前订阅套餐暂未开放 glm-5.3-flash 权限',
      }),
    ),
    { code: 'E_MODEL_REJECTED', detail: 'HTTP 429 (1311): 当前订阅套餐暂未开放 glm-5.3-flash 权限' },
  )
  assert.deepEqual(
    mod.extractModelGatewayError(new mod.SetupActionError({ code: 'E_HTTPS_REQUIRED', message: 'E_HTTPS_REQUIRED' })),
    { code: 'E_HTTPS_REQUIRED', detail: '' },
  )
  assert.deepEqual(
    mod.extractModelGatewayError(
      new mod.ApiError('E_VALIDATION', 'Model gateway URL blocked by security policy (insecure)', 400, {
        reason: 'insecure',
        gatewayError: 'E_HTTPS_REQUIRED',
      }),
    ),
    { code: 'E_HTTPS_REQUIRED', detail: '' },
  )
  assert.deepEqual(
    mod.extractModelGatewayError(
      new mod.ApiError('E_VALIDATION', 'Model gateway URL blocked by security policy (insecure)', 400, {
        reason: 'insecure',
      }),
    ),
    { code: 'E_HTTPS_REQUIRED', detail: '' },
  )

  // DeepSeek small gateway -> auto-selects ALL real models (prefers deepseek-flash on V4 catalogs, deepseek-chat on legacy catalogs)
  const dsV4Pick = mod.pickInitialGatewaySelection(
    [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }],
    'deepseek',
    [],
    '',
  )
  assert.deepEqual(dsV4Pick.selected, ['deepseek-v4-pro', 'deepseek-flash'])
  assert.equal(dsV4Pick.primary, 'deepseek-flash')

  const dsPick = mod.pickInitialGatewaySelection(
    [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
    'deepseek',
    [],
    '',
  )
  assert.deepEqual(dsPick.selected, ['deepseek-chat', 'deepseek-reasoner'])
  assert.equal(dsPick.primary, 'deepseek-chat')

  // Anthropic small gateway -> auto-selects all returned Claude models with preferred Sonnet as default
  const anthPick = mod.pickInitialGatewaySelection(
    [
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku' },
      { id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5' },
      { id: 'claude-opus-4-5-20251101', name: 'Claude Opus 4.5' },
    ],
    'anthropic',
    [],
    '',
  )
  assert.equal(anthPick.selected.length, 3)
  assert.equal(anthPick.primary, 'claude-sonnet-4-5-20250929')

  // Large OpenAI catalog (> 20 models including embeddings/whisper/tts) -> skips non-chat defaults, caps initial auto-select at 8, picks flagship default
  const bigOai = [
    { id: 'text-embedding-3-small' },
    { id: 'whisper-1' },
    { id: 'tts-1' },
    { id: 'dall-e-3' },
    { id: 'gpt-4.1' },
    { id: 'gpt-4o' },
    { id: 'o4-mini' },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `gpt-custom-${i}` })),
  ]
  const oaiPick = mod.pickInitialGatewaySelection(bigOai, 'openai', [], '')
  assert.equal(oaiPick.selected.length, 8)
  assert.equal(oaiPick.primary, 'gpt-4.1')
  assert.ok(!oaiPick.selected.includes('text-embedding-3-small'))
  assert.ok(!oaiPick.selected.includes('whisper-1'))
  assert.ok(!oaiPick.selected.includes('tts-1'))
  assert.ok(!oaiPick.selected.includes('dall-e-3'))

  // Preserves existing user selection on same gateway
  const kept = mod.pickInitialGatewaySelection(
    [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
    'deepseek',
    ['deepseek-reasoner'],
    'deepseek-reasoner',
  )
  assert.deepEqual(kept.selected, ['deepseek-reasoner'])
  assert.equal(kept.primary, 'deepseek-reasoner')

  // Multi-ID manual parsing
  assert.deepEqual(mod.parseCustomModelIds('deepseek-chat, deepseek-reasoner\n claude-sonnet-4-5 ; deepseek-chat'), [
    'deepseek-chat',
    'deepseek-reasoner',
    'claude-sonnet-4-5',
  ])
})

test('QuickApiModal and ModelApiForm render gateway presets and model picker cleanly in zh and en without hardcoded deepseek-chat value', async () => {
  const mod = await loadBundle()
  const rawKeyPattern = /\b(quickApi\.|first\.model\.|settings\.prov\.)/

  for (const lang of ['zh', 'en'] as const) {
    mod.__setTestLang(lang)
    const quickHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.QuickApiModal, {
          open: true,
          onClose: () => {},
          onReadyApi: () => {},
        }),
      ),
    )
    assert.ok(!rawKeyPattern.test(quickHtml), `Untranslated key in QuickApiModal (${lang})`)
    assert.ok(quickHtml.includes('DeepSeek'))
    assert.ok(quickHtml.includes('OpenAI'))
    assert.ok(quickHtml.includes('Anthropic'))
    assert.ok(quickHtml.includes('OpenRouter'))
    assert.ok(quickHtml.includes('SiliconFlow'))
    assert.ok(quickHtml.includes('Qwen'))
    assert.ok(quickHtml.includes('Kimi'))
    assert.ok(quickHtml.includes('GLM'))
    assert.ok(quickHtml.includes('Gemini'))
    assert.ok(quickHtml.includes('model-picker'), 'QuickApiModal must render real model picker')
    assert.ok(!quickHtml.includes('value="deepseek-chat"'), 'QuickApiModal must not hardcode deepseek-chat as a prefilled model input')

    const formHtml = mod.renderToStaticMarkup(
      mod.React.createElement(
        mod.I18nProvider,
        { lang },
        mod.React.createElement(mod.ModelApiForm, { idPrefix: 'test-api' }),
      ),
    )
    assert.ok(!rawKeyPattern.test(formHtml), `Untranslated key in ModelApiForm (${lang})`)
    assert.ok(formHtml.includes('quick-api-presets'), 'ModelApiForm should expose gateway preset chips')
    assert.ok(formHtml.includes('model-picker'))
  }
})
