/**
 * Phase 2 regression tests for `@anywhereai/agents`:
 * - DO-1.1: `agents/runtime/preflight.mjs` `Number.isFinite` timeout fallback (`35_000`) + `SIGINT`/`SIGTERM` cleanup
 * - DO-1.4: `agents/runtime/models.mjs` extended pagination (`after_id`/`next_cursor`/`next_page`/`nextPageToken`) +
 *           same-origin SSRF and `visitedUrls` cycle guards aligned with `desktop/src/model-gateway.cjs`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// @ts-expect-error production runtime is plain ESM
import { discoverProviderModels, resolveNextPageUrl, __clearProviderModelCache } from '../runtime/models.mjs'

const TEMP_BASE = '/tmp/aa-p2-node-agents'
const PREFLIGHT_PATH = fileURLToPath(new URL('../runtime/preflight.mjs', import.meta.url))

function makeTempDir(prefix: string): string {
  mkdirSync(TEMP_BASE, { recursive: true })
  return mkdtempSync(join(TEMP_BASE, prefix))
}

async function listenInRange(server: Server, start = 19410, end = 19499): Promise<number> {
  for (let port = start; port <= end; port++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          server.off('listening', onListen)
          reject(err)
        }
        const onListen = () => {
          server.off('error', onErr)
          resolve()
        }
        server.once('error', onErr)
        server.once('listening', onListen)
        server.listen(port, '127.0.0.1')
      })
      return port
    } catch {
      /* try next port in isolated range */
    }
  }
  throw new Error(`No free port in ${start}-${end}`)
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for file ${path}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

function writePreflightStubLoader(loaderPath: string): void {
  const stubSource = `
import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'

const STUB_PREFIX = 'aa-preflight-stub:'
const STUB_SPECIFIERS = new Set([
  'yaml',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh/profile-boot',
  '@anywhereai/agents',
  '@anywhereai/node',
  '@anywhereai/protocol',
  '@deepseek-ai/dsh-mcp-client',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-office-to-pdf',
  '@xmldom/xmldom',
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUB_SPECIFIERS.has(specifier)) {
      return { url: STUB_PREFIX + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === './ripgrep-shim.mjs') {
      return { url: STUB_PREFIX + 'ripgrep-shim', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(STUB_PREFIX)) return nextLoad(url, context)
    const name = decodeURIComponent(url.slice(STUB_PREFIX.length))
    if (name === 'yaml') {
      return { format: 'module', shortCircuit: true, source: 'export const stringify = (v) => JSON.stringify(v); export const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };' }
    }
    if (name === 'ripgrep-shim') {
      return { format: 'module', shortCircuit: true, source: 'export function ensureRipgrepSupport() {}' }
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
          import { writeFileSync } from 'node:fs'
          export async function runProfile() {
            const delayMs = Number(process.env.AA_TEST_BOOT_DELAY_MS || 0)
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
            const port = Number(process.env.AA_TEST_MOCK_PORT || 0)
            const readyFile = process.env.AA_TEST_READY_FILE
            const stopFile = process.env.AA_TEST_STOP_FILE
            const ctx = {
              plugin: () => ({ await: async () => {} }),
              get: (k) => {
                if (k === 'webServer') return { port }
                if (k === 'connection') return { authenticatedUrl: (base) => base + '/auth' }
                return {}
              },
              stop: async () => {
                if (stopFile) writeFileSync(stopFile, 'ctx-stopped', 'utf8')
              },
            }
            if (readyFile) writeFileSync(readyFile, 'ready', 'utf8')
            return {
              ctx,
              stop: async () => {
                if (stopFile) writeFileSync(stopFile, 'app-stopped', 'utf8')
              },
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

test('DO-1.1: preflight.mjs falls back to 35_000ms when AA_PREFLIGHT_TIMEOUT_MS is non-finite (no instant NaN timeout)', async () => {
  const root = makeTempDir('do11-timeout-')
  const isolatedTmp = join(root, 'tmp')
  mkdirSync(isolatedTmp, { recursive: true })
  const loaderPath = join(root, 'stub-loader.mjs')
  writePreflightStubLoader(loaderPath)

  const server = createServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(200, { 'set-cookie': 'aa_preflight=1; Path=/' })
      res.end('ok')
      return
    }
    if (req.url === '/api/bot') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: { bots: { chief: { id: 'chief-1', name: 'Chief' } } } }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const children: ChildProcess[] = []
  try {
    const port = await listenInRange(server)

    for (const badTimeout of ['not-a-number', 'Infinity', '-100']) {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', pathToFileURL(loaderPath).href, PREFLIGHT_PATH],
          {
            env: {
              ...process.env,
              TMPDIR: isolatedTmp,
              AA_PREFLIGHT_TIMEOUT_MS: badTimeout,
              AA_TEST_MOCK_PORT: String(port),
              AA_TEST_BOOT_DELAY_MS: '150',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        children.push(child)
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d) => { stdout += String(d) })
        child.stderr.on('data', (d) => { stderr += String(d) })
        child.on('error', reject)
        child.on('exit', (code) => resolve({ code, stdout, stderr }))
      })

      assert.equal(result.code, 0, `preflight with AA_PREFLIGHT_TIMEOUT_MS=${badTimeout} must succeed, stderr=${result.stderr}`)
      const payload = JSON.parse(result.stdout.trim())
      assert.equal(payload.ok, true)
      assert.equal(payload.chiefId, 'chief-1')
      const leftovers = readdirSync(isolatedTmp).filter((n) => n.startsWith('aa-chief-preflight-'))
      assert.deepEqual(leftovers, [], `no leftover scratch dir for ${badTimeout}`)
    }
  } finally {
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    }
    await new Promise<void>((r) => server.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('DO-1.1: preflight.mjs cleans up scratch directory and stops runningApp on SIGTERM and SIGINT', async () => {
  const root = makeTempDir('do11-signals-')
  const isolatedTmp = join(root, 'tmp')
  mkdirSync(isolatedTmp, { recursive: true })
  const loaderPath = join(root, 'stub-loader.mjs')
  writePreflightStubLoader(loaderPath)

  // Keep `/api/bot` returning no Chief so preflight stays in polling loop until signaled
  const server = createServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(200, { 'set-cookie': 'aa_preflight=1; Path=/' })
      res.end('ok')
      return
    }
    if (req.url === '/api/bot') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: { bots: {} } }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const children: ChildProcess[] = []
  try {
    const port = await listenInRange(server)

    for (const [sig, expectedCode] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
      const readyFile = join(root, `ready-${sig}.txt`)
      const stopFile = join(root, `stop-${sig}.txt`)
      const child = spawn(
        process.execPath,
        ['--import', pathToFileURL(loaderPath).href, PREFLIGHT_PATH],
        {
          env: {
            ...process.env,
            TMPDIR: isolatedTmp,
            AA_PREFLIGHT_TIMEOUT_MS: '35000',
            AA_TEST_MOCK_PORT: String(port),
            AA_TEST_READY_FILE: readyFile,
            AA_TEST_STOP_FILE: stopFile,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      children.push(child)
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('error', reject)
        child.on('exit', (code, signal) => resolve({ code, signal }))
      })

      await waitForFile(readyFile, 8_000)
      const created = readdirSync(isolatedTmp).filter((n) => n.startsWith('aa-chief-preflight-'))
      assert.equal(created.length, 1, `expected active scratch dir before ${sig}`)

      child.kill(sig)
      const exited = await exitPromise
      assert.equal(exited.code, expectedCode, `expected exit code ${expectedCode} after ${sig}`)
      assert.equal(existsSync(stopFile), true, `expected runningApp.stop() to run on ${sig}`)
      const leftovers = readdirSync(isolatedTmp).filter((n) => n.startsWith('aa-chief-preflight-'))
      assert.deepEqual(leftovers, [], `expected scratch dir removed after ${sig}`)
    }
  } finally {
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    }
    await new Promise<void>((r) => server.close(() => r()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('DO-1.4: resolveNextPageUrl supports after_id, next_cursor, next_page, nextPageToken and blocks cross-origin SSRF', () => {
  const endpoint = 'https://gateway.example.com/v1/models'

  assert.equal(
    resolveNextPageUrl(endpoint, { has_more: true, last_id: 'm-1' }),
    'https://gateway.example.com/v1/models?after_id=m-1',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { has_more: true, after_id: 'm-2' }),
    'https://gateway.example.com/v1/models?after_id=m-2',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { has_more: true, next_cursor: 'cur-1' }),
    'https://gateway.example.com/v1/models?cursor=cur-1',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { next_cursor: 'cur-standalone' }),
    'https://gateway.example.com/v1/models?cursor=cur-standalone',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { nextPageToken: 'gem-tok-2' }),
    'https://gateway.example.com/v1/models?pageToken=gem-tok-2',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { next_page: 2 }),
    'https://gateway.example.com/v1/models?page=2',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { next_page: '/v1/models?page=3' }),
    'https://gateway.example.com/v1/models?page=3',
  )
  assert.equal(
    resolveNextPageUrl(endpoint, { next_page: 'https://gateway.example.com/v1/models?page=4' }),
    'https://gateway.example.com/v1/models?page=4',
  )

  // Cross-origin, scheme downgrade, port change, protocol-relative, backslash authority, and credentialed URLs MUST be rejected
  for (const evil of [
    'https://attacker.example.net/v1/models?page=2',
    'http://gateway.example.com/v1/models?page=2',
    'https://gateway.example.com:8443/v1/models?page=2',
    '//attacker.example.net/v1/models',
    '/\\attacker.example.net/v1/models',
    'https://user:secret@gateway.example.com/v1/models?page=2',
  ]) {
    assert.equal(
      resolveNextPageUrl(endpoint, { next_page: evil }),
      null,
      `expected SSRF next_page to be rejected: ${evil}`,
    )
  }
})

test('DO-1.4: discoverProviderModels follows after_id, next_cursor, next_page, nextPageToken with SSRF and visitedUrls cycle guards', async () => {
  const baseEnv = {
    AA_MODEL_PROVIDER: 'user-configured',
    AA_MODEL_PROTOCOL: 'openai-completions',
    AA_MODEL_ID: 'm-1',
    AA_MODEL_KEY_ENV: 'AA_MODEL_API_KEY',
    AA_MODEL_API_KEY: 'sk-secret-key',
  }

  // 1. has_more + after_id
  __clearProviderModelCache()
  const afterIdSeen: string[] = []
  const afterIdRes = await discoverProviderModels(
    { ...baseEnv, AA_MODEL_BASE_URL: 'https://gw1.example.invalid/v1' },
    (async (url: string, opts: { redirect?: string }) => {
      assert.equal(opts.redirect, 'error')
      afterIdSeen.push(url)
      if (!url.includes('after_id=')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-1' }], has_more: true, after_id: 'm-1' }) }
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-2' }], has_more: false }) }
    }) as never,
  )
  assert.deepEqual(afterIdRes.models.map((m: { id: string }) => m.id), ['m-1', 'm-2'])
  assert.equal(afterIdSeen.length, 2)

  // 2. next_cursor
  __clearProviderModelCache()
  const cursorRes = await discoverProviderModels(
    { ...baseEnv, AA_MODEL_BASE_URL: 'https://gw2.example.invalid/v1' },
    (async (url: string) => {
      if (!url.includes('cursor=')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-1' }], next_cursor: 'c2' }) }
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-cursor' }] }) }
    }) as never,
  )
  assert.deepEqual(cursorRes.models.map((m: { id: string }) => m.id), ['m-1', 'm-cursor'])

  // 3. Gemini nextPageToken
  __clearProviderModelCache()
  const geminiRes = await discoverProviderModels(
    { ...baseEnv, AA_MODEL_BASE_URL: 'https://gw3.example.invalid/v1' },
    (async (url: string) => {
      if (!url.includes('pageToken=')) {
        return { ok: true, status: 200, json: async () => ({ models: [{ id: 'm-1' }], nextPageToken: 'tok-next' }) }
      }
      return { ok: true, status: 200, json: async () => ({ models: [{ id: 'm-gemini-2' }] }) }
    }) as never,
  )
  assert.deepEqual(geminiRes.models.map((m: { id: string }) => m.id), ['m-1', 'm-gemini-2'])

  // 4. Same-origin relative next_page + cross-origin SSRF rejection on page 2
  __clearProviderModelCache()
  const ssrfUrls: string[] = []
  const ssrfRes = await discoverProviderModels(
    { ...baseEnv, AA_MODEL_BASE_URL: 'https://gw4.example.invalid/v1' },
    (async (url: string) => {
      ssrfUrls.push(url)
      if (!url.includes('page=2')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-1' }], next_page: '/v1/models?page=2' }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 'm-2' }], next_page: 'https://evil.attacker.invalid/steal-key' }),
      }
    }) as never,
  )
  assert.deepEqual(ssrfRes.models.map((m: { id: string }) => m.id), ['m-1', 'm-2'])
  assert.equal(ssrfUrls.some((u) => u.includes('attacker')), false, 'must never leak API key to cross-origin next_page')
  assert.equal(ssrfUrls.length, 2)

  // 5. visitedUrls cycle guard prevents infinite/redundant loops back to page 1 or repeated cursor
  __clearProviderModelCache()
  const cycleUrls: string[] = []
  const cycleRes = await discoverProviderModels(
    { ...baseEnv, AA_MODEL_BASE_URL: 'https://gw5.example.invalid/v1' },
    (async (url: string) => {
      cycleUrls.push(url)
      if (!url.includes('page=2')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-1' }], next_page: 'https://gw5.example.invalid/v1/models?page=2' }) }
      }
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-2' }], next_page: 'https://gw5.example.invalid/v1/models' }) }
    }) as never,
  )
  assert.deepEqual(cycleRes.models.map((m: { id: string }) => m.id), ['m-1', 'm-2'])
  assert.equal(cycleUrls.length, 2, 'visitedUrls must stop cycle back to page 1 immediately')
})
