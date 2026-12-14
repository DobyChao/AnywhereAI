import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
  LOW_MEM_HEADLESS_ARGS,
  appendLowMemBrowserArgs,
  appendNoSandboxArgs,
  createWrappedChromium,
  formatMissingBrowserError,
  isSandboxLaunchError,
  resolveBrowserExecutable,
  shouldUseLinuxNoSandbox,
// @ts-expect-error production runtime is plain ESM
} from '../runtime/playwright-wrapper.mjs'

function touchExec(filePath: string) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

test('resolveBrowserExecutable follows priority: AA_BROWSER_EXECUTABLE_PATH > PLAYWRIGHT_BROWSERS_PATH > AA_HOME/browsers > AA_USER_HOME cache > system browser', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pw-wrap-'))
  try {
    const explicitExe = touchExec(join(root, 'explicit', 'chrome'))
    const pwCache = join(root, 'pw-browsers')
    const oldShell = touchExec(join(pwCache, 'chromium_headless_shell-1100', 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
    const newShell = touchExec(join(pwCache, 'chromium_headless_shell-1248', 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
    const fullChrome = touchExec(join(pwCache, 'chromium-1248', 'chrome-linux64', 'chrome'))
    const aaHome = join(root, 'chief-home')
    const aaHomeShell = touchExec(join(aaHome, 'browsers', 'chromium_headless_shell-1248', 'chrome-headless-shell-linux64', 'chrome-headless-shell'))

    // 1) Explicit env override wins
    const rExplicit = resolveBrowserExecutable({
      headless: true,
      platform: 'linux',
      arch: 'x64',
      env: { AA_BROWSER_EXECUTABLE_PATH: explicitExe, PLAYWRIGHT_BROWSERS_PATH: pwCache },
    })
    assert.equal(rExplicit.source, 'env')
    assert.equal(rExplicit.executablePath, explicitExe)

    // 2) PLAYWRIGHT_BROWSERS_PATH selects highest revision headless shell for headless:true
    const rHeadless = resolveBrowserExecutable({
      headless: true,
      platform: 'linux',
      arch: 'x64',
      env: { PLAYWRIGHT_BROWSERS_PATH: pwCache, HOME: join(root, 'isolated-home') },
    })
    assert.equal(rHeadless.source, 'playwright-cache')
    assert.equal(rHeadless.executablePath, newShell)
    assert.notEqual(rHeadless.executablePath, oldShell)

    // 3) Headed mode selects full chromium (never headless shell)
    const rHeaded = resolveBrowserExecutable({
      headless: false,
      platform: 'linux',
      arch: 'x64',
      env: { PLAYWRIGHT_BROWSERS_PATH: pwCache, HOME: join(root, 'isolated-home') },
    })
    assert.equal(rHeaded.source, 'playwright-cache')
    assert.equal(rHeaded.executablePath, fullChrome)

    // 4) AA_HOME/browsers fallback when PLAYWRIGHT_BROWSERS_PATH is unset
    const rAaHome = resolveBrowserExecutable({
      headless: true,
      platform: 'linux',
      arch: 'x64',
      env: { AA_HOME: aaHome, HOME: join(root, 'isolated-home') },
    })
    assert.equal(rAaHome.source, 'playwright-cache')
    assert.equal(rAaHome.executablePath, aaHomeShell)

    // 5) Desktop macOS: AA_USER_HOME cache found despite isolated HOME
    const realMacHome = join(root, 'mac-user')
    const macShell = touchExec(join(realMacHome, 'Library', 'Caches', 'ms-playwright', 'chromium_headless_shell-1248', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'))
    const rMacCache = resolveBrowserExecutable({
      headless: true,
      platform: 'darwin',
      arch: 'arm64',
      env: { HOME: join(root, 'isolated-home'), AA_USER_HOME: realMacHome },
    })
    assert.equal(rMacCache.source, 'playwright-cache')
    assert.equal(rMacCache.executablePath, macShell)

    // 6) System Chrome fallback on macOS when no Playwright cache exists
    const fakeSysChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const rMacSys = resolveBrowserExecutable({
      headless: true,
      platform: 'darwin',
      arch: 'arm64',
      env: { HOME: join(root, 'empty-home'), AA_USER_HOME: join(root, 'empty-home') },
      pathExists: (p: string) => p === fakeSysChrome,
      readDirFn: () => [],
    })
    assert.equal(rMacSys.source, 'system')
    assert.equal(rMacSys.executablePath, fakeSysChrome)

    // 7) System Chromium fallback on Linux
    const rLinuxSys = resolveBrowserExecutable({
      headless: true,
      platform: 'linux',
      arch: 'x64',
      env: { HOME: join(root, 'empty-home') },
      pathExists: (p: string) => p === '/usr/bin/chromium',
      readDirFn: () => [],
    })
    assert.equal(rLinuxSys.source, 'system')
    assert.equal(rLinuxSys.executablePath, '/usr/bin/chromium')

    // 8) Nothing found returns source:'none'
    const rNone = resolveBrowserExecutable({
      headless: true,
      platform: 'linux',
      arch: 'x64',
      env: { PLAYWRIGHT_BROWSERS_PATH: join(root, 'missing') },
      pathExists: () => false,
      readDirFn: () => [],
    })
    assert.equal(rNone.source, 'none')
    assert.equal(rNone.executablePath, undefined)
    assert.match(formatMissingBrowserError({ platform: 'linux', searchedCaches: rNone.searchedCaches }), /install-server\.sh/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('shouldUseLinuxNoSandbox detects systemd NoNewPrivs, containers, and env overrides', () => {
  assert.equal(shouldUseLinuxNoSandbox({ platform: 'darwin', env: {} }), false)
  assert.equal(
    shouldUseLinuxNoSandbox({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      readTextFn: () => 'Name:\tnode\nNoNewPrivs:\t1\n',
    }),
    true,
  )
  assert.equal(
    shouldUseLinuxNoSandbox({
      platform: 'linux',
      env: {},
      existsFn: (p: string) => p === '/.dockerenv',
      readTextFn: () => 'NoNewPrivs:\t0\n',
    }),
    true,
  )
  assert.equal(
    shouldUseLinuxNoSandbox({
      platform: 'linux',
      env: { AA_BROWSER_NO_SANDBOX: '0' },
      existsFn: () => true,
      readTextFn: () => 'NoNewPrivs:\t1\n',
    }),
    false,
  )
  assert.equal(
    shouldUseLinuxNoSandbox({
      platform: 'linux',
      env: {},
      existsFn: () => false,
      readTextFn: () => 'NoNewPrivs:\t0\n',
    }),
    false,
  )
  assert.equal(isSandboxLaunchError(new Error('Failed to move to new namespace: PID namespaces supported')), true)
  assert.equal(isSandboxLaunchError(new Error('No usable sandbox!')), true)
  assert.equal(isSandboxLaunchError(new Error('Navigation timeout exceeded')), false)
})

test('createWrappedChromium resolves executable, injects --no-sandbox on Linux NoNewPrivs without mutating caller args, and retries on sandbox launch failure', async () => {
  const calls: Array<{ dir: string; opts: any }> = []
  const fakeBase = {
    executablePath: () => '/nonexistent/default',
    async launchPersistentContext(dir: string, opts: any) {
      calls.push({ dir, opts })
      return { ok: true, dir, opts }
    },
  }

  // 1) Linux with NoNewPrivs=1 injects executablePath + --no-sandbox without mutating caller args
  const callerArgs = ['--disable-dev-shm-usage']
  const wrappedNoNewPrivs = createWrappedChromium(() => fakeBase, {
    platform: 'linux',
    arch: 'x64',
    getEnv: () => ({ AA_BROWSER_EXECUTABLE_PATH: '/opt/pw/chrome-headless-shell' }),
    pathExists: (p: string) => p === '/opt/pw/chrome-headless-shell',
    existsFn: () => false,
    readTextFn: () => 'NoNewPrivs:\t1\n',
  })
  const res = await wrappedNoNewPrivs.launchPersistentContext('/tmp/profile', { headless: true, args: callerArgs })
  assert.equal(res.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.opts.executablePath, '/opt/pw/chrome-headless-shell')
  assert.equal(calls[0]!.opts.chromiumSandbox, false)
  assert.deepEqual(calls[0]!.opts.args, ['--disable-dev-shm-usage', ...LOW_MEM_HEADLESS_ARGS, '--no-sandbox', '--disable-setuid-sandbox'])
  assert.deepEqual(callerArgs, ['--disable-dev-shm-usage'], 'must not mutate caller args array')
  assert.deepEqual(appendNoSandboxArgs(['--no-sandbox']), ['--no-sandbox', '--disable-setuid-sandbox'])
  assert.deepEqual(appendLowMemBrowserArgs(['--disable-dev-shm-usage'], { headless: true, env: { AA_BROWSER_LOW_MEM: '0' } }), ['--disable-dev-shm-usage'])

  // 2) Linux without NoNewPrivs retries once with --no-sandbox on AppArmor/userns sandbox launch error
  const retryCalls: any[] = []
  const flakyBase = {
    executablePath: () => '/nonexistent/default',
    async launchPersistentContext(_dir: string, opts: any) {
      retryCalls.push(opts)
      if (retryCalls.length === 1) {
        throw new Error('Failed to move to new namespace: Operation not permitted')
      }
      return { recovered: true, opts }
    },
  }
  const wrappedRetry = createWrappedChromium(() => flakyBase, {
    platform: 'linux',
    arch: 'x64',
    getEnv: () => ({ AA_BROWSER_EXECUTABLE_PATH: '/opt/pw/chrome-headless-shell' }),
    pathExists: (p: string) => p === '/opt/pw/chrome-headless-shell',
    existsFn: () => false,
    readTextFn: () => 'NoNewPrivs:\t0\n',
  })
  const retried = await wrappedRetry.launchPersistentContext('/tmp/profile', { headless: true, args: ['--disable-dev-shm-usage'] })
  assert.equal(retried.recovered, true)
  assert.equal(retryCalls.length, 2)
  assert.deepEqual(retryCalls[0].args, ['--disable-dev-shm-usage', ...LOW_MEM_HEADLESS_ARGS])
  assert.deepEqual(retryCalls[1].args, ['--disable-dev-shm-usage', ...LOW_MEM_HEADLESS_ARGS, '--no-sandbox', '--disable-setuid-sandbox'])
  assert.equal(retryCalls[1].chromiumSandbox, false)

  // 3) Missing browser anywhere throws clear actionable error
  const wrappedMissing = createWrappedChromium(() => fakeBase, {
    platform: 'linux',
    arch: 'x64',
    getEnv: () => ({ PLAYWRIGHT_BROWSERS_PATH: '/var/lib/anywhereai-chief/browsers' }),
    pathExists: () => false,
    readDirFn: () => [],
  })
  await assert.rejects(
    () => wrappedMissing.launchPersistentContext('/tmp/profile', { headless: true }),
    /No headless Chromium\/Chrome executable found on this server.*install-server\.sh/,
  )
})
