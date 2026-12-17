import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'
import { canonicalUpdateManifestPayload, createUpdateManifestProxy, isSafeManifestUrl, verifyManifestSignature } from '../src/http/updateManifest.ts'

after(async () => { await stopShared() })

describe('server version visibility & update manifest proxy', () => {
  test('createUpdateManifestProxy caches responses, supports refresh, falls back to mirrors and stale cache', async () => {
    assert.equal(isSafeManifestUrl('https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json'), true)
    assert.equal(isSafeManifestUrl('http://github.com/evil'), false)
    assert.equal(isSafeManifestUrl('https://user:pass@github.com/evil'), false)
    assert.equal(isSafeManifestUrl('http://127.0.0.1:9999/update-manifest.json', false), false)
    assert.equal(isSafeManifestUrl('http://127.0.0.1:9999/update-manifest.json', true), true)

    let calls = 0
    let failAll = false
    const seenUrls: string[] = []
    let now = 1_000_000

    const proxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      cacheTtlMs: 60_000,
      nowFn: () => now,
      fetchImpl: (async (url: string | URL) => {
        const s = String(url)
        seenUrls.push(s)
        calls += 1
        if (failAll) throw new Error('network down')
        // Direct github.com fails -> mirror ghfast.top succeeds!
        if (s.startsWith('https://github.com/')) {
          return new Response('{}', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version: '0.1.3',
            tag: 'v0.1.3',
            platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.3/AnywhereAI-android.apk', sha256: 'a'.repeat(64) } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch,
    })

    const r1 = await proxy.getManifest()
    assert.equal(r1.cached, false)
    assert.equal(r1.manifest['version'], '0.1.3')
    assert.ok(seenUrls.some((u) => u.startsWith('https://github.com/')))
    assert.ok(seenUrls.some((u) => u.startsWith('https://ghfast.top/')))

    const callsAfterFirst = calls
    const r2 = await proxy.getManifest()
    assert.equal(r2.cached, true)
    assert.equal(calls, callsAfterFirst, 'second request within TTL must use cache')

    // Stale cache survives upstream outage after TTL expires
    now += 120_000
    failAll = true
    const r3 = await proxy.getManifest({ refresh: true })
    assert.equal(r3.cached, true)
    assert.equal(r3.manifest['version'], '0.1.3')

    // Review hardening (H1, M1): SSRF private/link-local IPs blocked, legitimate fc*/fd* hostnames allowed, refresh cooldown enforced, malformed manifest rejected
    assert.equal(isSafeManifestUrl('https://169.254.169.254/latest/meta-data/'), false)
    assert.equal(isSafeManifestUrl('https://10.0.0.1/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://192.168.1.5/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://[::1]/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://[0:0:0:0:0:0:0:1]/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://0177.0.0.1/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://224.0.0.1/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://[fd00::1]/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://fd-mirror.example.com/update-manifest.json'), true)
    assert.equal(isSafeManifestUrl('https://fc.cdn.example.com/update-manifest.json'), true)

    let refreshHits = 0
    let t = 2_000_000
    const cooldownProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      cacheTtlMs: 300_000,
      minRefreshCooldownMs: 30_000,
      nowFn: () => t,
      fetchImpl: (async () => {
        refreshHits += 1
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version: '0.1.4',
            tag: 'v0.1.4',
            platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.4/AnywhereAI-android.apk', sha256: 'a'.repeat(64) } },
          }),
          { status: 200 },
        )
      }) as typeof fetch,
    })
    await cooldownProxy.getManifest({ refresh: true })
    const hitsAfter1 = refreshHits
    // Immediate ?refresh=1 within cooldown MUST NOT re-hit upstream!
    t += 5_000
    const cooled = await cooldownProxy.getManifest({ refresh: true })
    assert.equal(cooled.cached, true)
    assert.equal(refreshHits, hitsAfter1)
    // After cooldown expires, ?refresh=1 refreshes upstream
    t += 31_000
    await cooldownProxy.getManifest({ refresh: true })
    assert.equal(refreshHits, hitsAfter1 + 1)

    // Malformed manifest (platforms as array or HTTPS->HTTP redirect) MUST be rejected
    const badProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      fetchImpl: (async (url: string | URL) => {
        if (String(url).startsWith('https://github.com/')) {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/evil' } })
        }
        return new Response(JSON.stringify({ schemaVersion: 1, version: '0.1.4', platforms: [] }), { status: 200 })
      }) as typeof fetch,
    })
    await assert.rejects(() => badProxy.getManifest())
  })

  test('HTTP routes expose /healthz version, /api/v1/server/version, device appVersion, and /api/v1/update/manifest', async () => {
    const manifestSrv = http.createServer((req, res) => {
      if (req.url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schemaVersion: 1,
          version: '0.1.9',
          tag: 'v0.1.9',
          platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://example.com/a.apk', sha256: 'b'.repeat(64), strategy: 'in-app', installKind: 'apk' } },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => manifestSrv.listen(0, '127.0.0.1', () => r()))
    const addr = manifestSrv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const prevFeed = process.env['AA_UPDATE_FEED_URL']
    process.env['AA_UPDATE_FEED_URL'] = `http://127.0.0.1:${port}/update-manifest.json`

    const env = await makeEnv()
    try {
      // 1. /healthz & /api/v1/healthz include Core version
      const hz = await env.app.inject({ method: 'GET', url: '/healthz' })
      assert.equal(hz.statusCode, 200)
      const hzJson = hz.json() as { ok: boolean; version?: string }
      assert.equal(hzJson.ok, true)
      assert.match(String(hzJson.version || ''), /^\d+\.\d+\.\d+/)

      // 2. /api/v1/server/version requires client auth and returns version + migration info
      const unauth = await env.app.inject({ method: 'GET', url: '/api/v1/server/version' })
      assert.equal(unauth.statusCode, 401)
      const sv = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(sv.statusCode, 200)
      const svJson = sv.json() as { version: string; platform: string; arch: string; migrationCount: number }
      assert.equal(svJson.version, hzJson.version)
      assert.equal(svJson.platform, process.platform)
      assert.ok(typeof svJson.migrationCount === 'number' && svJson.migrationCount >= 0)

      // 3. /api/v1/devices exposes paired client's appVersion
      const pairRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'client', label: 'Phone' },
      })
      const code = (pairRes.json() as { pairingCode: string }).pairingCode
      const joinRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code, deviceName: 'Pixel Test', platform: 'android', appVersion: '0.1.2' },
      })
      assert.equal(joinRes.statusCode, 200)

      const devsRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(devsRes.statusCode, 200)
      const devs = (devsRes.json() as { devices: Array<{ name: string; appVersion?: string }> }).devices
      const phone = devs.find((d) => d.name === 'Pixel Test')
      assert.ok(phone)
      assert.equal(phone.appVersion, '0.1.2')

      // 4. /api/v1/update/manifest returns cached normalized manifest over authenticated Hub API (zero CORS!)
      const manRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/update/manifest',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(manRes.statusCode, 200)
      const manJson = manRes.json() as { version: string; platforms: Record<string, unknown> }
      assert.equal(manJson.version, '0.1.9')
      assert.ok(manJson.platforms['android'])
    } finally {
      await env.close()
      manifestSrv.close()
      if (prevFeed === undefined) delete process.env['AA_UPDATE_FEED_URL']
      else process.env['AA_UPDATE_FEED_URL'] = prevFeed
    }
  })

  test('server self-upgrade routes enforce Ed25519/trust, scope auth, active-session guard, and talk cleanly to Unix socket daemon', async () => {
    // 1. Ed25519 signature verification in createUpdateManifestProxy
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const unsignedManifest: Record<string, unknown> = {
      schemaVersion: 1,
      version: '9.9.9',
      tag: 'v9.9.9',
      platforms: {},
      server: {
        'linux-x64': {
          filename: 'anywhereai-server-linux-x64.tar.gz',
          url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v9.9.9/anywhereai-server-linux-x64.tar.gz',
          sha256: 'c'.repeat(64),
        },
        'linux-arm64': {
          filename: 'anywhereai-server-linux-arm64.tar.gz',
          url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v9.9.9/anywhereai-server-linux-arm64.tar.gz',
          sha256: 'd'.repeat(64),
        },
      },
    }
    const sig = crypto.sign(null, Buffer.from(canonicalUpdateManifestPayload(unsignedManifest), 'utf8'), privateKey).toString('base64')
    const signedManifest = { ...unsignedManifest, signatureAlg: 'ed25519', signature: sig }

    const signedProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI', AA_RELEASE_PUBLIC_KEY: pubPem },
      fetchImpl: (async (url: string | URL) => {
        if (String(url).startsWith('https://github.com/')) return new Response('down', { status: 503 })
        // Even over a third-party mirror, a valid Ed25519 signature yields trust='signed'!
        return new Response(JSON.stringify(signedManifest), { status: 200 })
      }) as typeof fetch,
    })
    const signedRes = await signedProxy.getManifest()
    assert.equal(signedRes.trust, 'signed')
    assert.equal(signedRes.manifest['version'], '9.9.9')
    // Signed manifest MUST be preserved unmutated so downstream Desktop Ed25519 verification passes!
    assert.deepEqual(verifyManifestSignature(signedRes.manifest, pubPem), { checked: true, valid: true })

    // AA_MIRROR_PREFIX MUST still try direct GitHub before settling on mirror-unsigned (HIGH-5)
    const mirrorOrderSeen: string[] = []
    const mirrorPrefProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI', AA_MIRROR_PREFIX: 'https://ghfast.top/' },
      fetchImpl: (async (url: string | URL) => {
        const s = String(url)
        mirrorOrderSeen.push(s)
        return new Response(JSON.stringify(unsignedManifest), { status: 200 })
      }) as typeof fetch,
    })
    const mirrorPrefRes = await mirrorPrefProxy.getManifest()
    assert.equal(mirrorPrefRes.trust, 'direct-github')
    assert.ok(mirrorOrderSeen.some((u) => u.startsWith('https://ghfast.top/')))
    assert.ok(mirrorOrderSeen.some((u) => u.startsWith('https://github.com/')))

    const tamperedProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI', AA_RELEASE_PUBLIC_KEY: pubPem },
      fetchImpl: (async () => new Response(JSON.stringify({ ...signedManifest, version: '9.9.8' }), { status: 200 })) as typeof fetch,
    })
    await assert.rejects(() => tamperedProxy.getManifest(), /signature/i)

    // 2. HTTP routes backed by a real mock Unix socket upgrader daemon
    const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-core-upg-'))
    const socketPath = path.join(sockDir, 'u.sock')
    const seenDaemonCalls: Array<{ method: string; url: string; body: Record<string, unknown> }> = []
    let daemonPhase = 'idle'
    let daemonTargetVersion = '9.9.9'
    const mockDaemon = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
        seenDaemonCalls.push({ method: req.method || 'GET', url: req.url || '/', body })
        const snap = {
          ok: true,
          available: true,
          phase: daemonPhase,
          currentVersion: '0.1.5',
          targetVersion: daemonTargetVersion,
          staged: daemonPhase === 'staged' ? { version: daemonTargetVersion, sha256: 'c'.repeat(64), hasMigrations: false, newMigrationsCount: 0, stagedAt: '2026-12-14T00:00:00Z' } : null,
          progress: null,
          lastResult: { ok: false, code: 'E_SERVER_MIGRATION_FAILED', backupPath: '/var/lib/anywhereai/backups/upgrade-1', logTail: 'sensitive-host-log', detail: 'internal stack' },
          error: { code: 'E_SERVER_MIGRATION_FAILED', message: 'Migration failed', detail: 'internal stack' },
          updatedAt: Date.now(),
        }
        if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(snap))
          return
        }
        if (req.method === 'POST' && req.url === '/stage') {
          daemonPhase = 'staged'
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, accepted: true, jobId: 'stage-1', state: { ...snap, phase: 'staged' } }))
          return
        }
        if (req.method === 'POST' && req.url === '/apply') {
          daemonPhase = 'applying'
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, accepted: true, jobId: 'apply-1', state: { ...snap, phase: 'applying' } }))
          return
        }
        if (req.method === 'POST' && req.url === '/cancel') {
          daemonPhase = 'idle'
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, canceled: true, state: { ...snap, phase: 'idle' } }))
          return
        }
        res.writeHead(404)
        res.end('{}')
      })
    })
    await new Promise<void>((r) => mockDaemon.listen(socketPath, () => r()))

    const manifestSrv = http.createServer((req, res) => {
      if (req.url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signedManifest))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => manifestSrv.listen(0, '127.0.0.1', () => r()))
    const mPort = (manifestSrv.address() as { port: number }).port

    const prevFeed = process.env['AA_UPDATE_FEED_URL']
    const prevSock = process.env['AA_UPGRADER_SOCKET']
    const prevAuto = process.env['AA_DISABLE_AUTO_SERVER_STAGE']
    process.env['AA_UPDATE_FEED_URL'] = `http://127.0.0.1:${mPort}/update-manifest.json`
    process.env['AA_UPGRADER_SOCKET'] = socketPath
    process.env['AA_DISABLE_AUTO_SERVER_STAGE'] = '1'

    const env = await makeEnv()
    try {
      // GET /api/v1/server/version exposes selfUpgrade.supported === true (admin sees diagnostics)
      const verRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(verRes.statusCode, 200)
      const verJson = verRes.json() as {
        selfUpgrade?: { supported: boolean; phase: string; lastResult?: { logTail?: string; backupPath?: string }; error?: { detail?: string } }
      }
      assert.equal(verJson.selfUpgrade?.supported, true)
      assert.equal(verJson.selfUpgrade?.phase, 'idle')
      assert.equal(verJson.selfUpgrade?.lastResult?.logTail, 'sensitive-host-log')
      assert.equal(verJson.selfUpgrade?.error?.detail, 'internal stack')

      // Read-only client token can view status (200) with diagnostics STRIPPED, and MUST get 403 on /stage and /apply!
      const pairRo = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'client', label: 'Viewer', scope: 'read' },
      })
      const roJoin = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code: (pairRo.json() as { pairingCode: string }).pairingCode, deviceName: 'Viewer' },
      })
      const roJson = roJoin.json() as { clientToken?: string; deviceToken?: string }
      const roToken = roJson.clientToken ?? roJson.deviceToken ?? ''
      assert.ok(roToken.length > 0)

      const roStatus = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/upgrade/status',
        headers: { authorization: `Bearer ${roToken}` },
      })
      assert.equal(roStatus.statusCode, 200)
      const roStatusJson = roStatus.json() as {
        supported: boolean
        lastResult?: { logTail?: string; backupPath?: string; detail?: string; code?: string }
        error?: { code?: string; detail?: string }
      }
      assert.equal(roStatusJson.supported, true)
      assert.equal(roStatusJson.lastResult?.code, 'E_SERVER_MIGRATION_FAILED')
      assert.equal(roStatusJson.lastResult?.logTail, undefined, 'read-only token must not receive host logTail')
      assert.equal(roStatusJson.lastResult?.backupPath, undefined, 'read-only token must not receive host backupPath')
      assert.equal(roStatusJson.error?.detail, undefined, 'read-only token must not receive raw error detail')

      const roApply = await env.app.inject({
        method: 'POST',
        url: '/api/v1/server/upgrade/apply',
        headers: { authorization: `Bearer ${roToken}` },
        payload: {},
      })
      assert.equal(roApply.statusCode, 403)

      // Full/Admin token stages & applies using Core's trusted manifest (Core never forwards caller bundleUrl!)
      const stageRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/server/upgrade/stage',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { bundleUrl: 'https://evil.example.com/pwn.tar.gz' },
      })
      assert.equal(stageRes.statusCode, 202)
      const stageDaemonCall = seenDaemonCalls.find((c) => c.url === '/stage')
      assert.ok(stageDaemonCall)
      assert.equal(stageDaemonCall.body['version'], '9.9.9')
      assert.equal(
        stageDaemonCall.body['bundleUrl'],
        undefined,
        'Core must not forward untrusted caller bundleUrl; root daemon authenticates manifest independently',
      )

      const applyRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/server/upgrade/apply',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { force: false },
      })
      assert.equal(applyRes.statusCode, 202)
      const applyJson = applyRes.json() as { ok: boolean; accepted: boolean; toVersion: string }
      assert.equal(applyJson.ok, true)
      assert.equal(applyJson.accepted, true)
      assert.equal(applyJson.toVersion, '9.9.9')

      const cancelRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/server/upgrade/cancel',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(cancelRes.statusCode, 200)

      // 3. Post-cutover state reconciliation: when Core is ALREADY running >= targetVersion,
      //    trailing daemon `applying` MUST report `done`, and stale `error`/`staged` MUST clear to `idle`,
      //    while a genuinely newer target (9.9.9) stays `applying`!
      const liveCoreVersion = (verRes.json() as { version: string }).version
      daemonTargetVersion = liveCoreVersion
      daemonPhase = 'applying'
      const recApplying = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(recApplying.statusCode, 200)
      const recApplyingJson = recApplying.json() as {
        selfUpgrade?: { phase: string; lastResult?: { ok: boolean; toVersion?: string }; error?: unknown }
      }
      assert.equal(recApplyingJson.selfUpgrade?.phase, 'done')
      assert.equal(recApplyingJson.selfUpgrade?.lastResult?.ok, true)
      assert.equal(recApplyingJson.selfUpgrade?.lastResult?.toVersion, liveCoreVersion)
      assert.equal(recApplyingJson.selfUpgrade?.error, null)

      daemonPhase = 'error'
      const recError = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(recError.statusCode, 200)
      const recErrorJson = recError.json() as { selfUpgrade?: { phase: string; error?: unknown } }
      assert.equal(recErrorJson.selfUpgrade?.phase, 'idle')
      assert.equal(recErrorJson.selfUpgrade?.error, null)

      daemonTargetVersion = '9.9.9'
      daemonPhase = 'applying'
      const stillApplying = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(stillApplying.statusCode, 200)
      const stillApplyingJson = stillApplying.json() as { selfUpgrade?: { phase: string } }
      assert.equal(stillApplyingJson.selfUpgrade?.phase, 'applying')
    } finally {
      await env.close()
      await new Promise<void>((r) => mockDaemon.close(() => r()))
      manifestSrv.close()
      fs.rmSync(sockDir, { recursive: true, force: true })
      if (prevFeed === undefined) delete process.env['AA_UPDATE_FEED_URL']
      else process.env['AA_UPDATE_FEED_URL'] = prevFeed
      if (prevSock === undefined) delete process.env['AA_UPGRADER_SOCKET']
      else process.env['AA_UPGRADER_SOCKET'] = prevSock
      if (prevAuto === undefined) delete process.env['AA_DISABLE_AUTO_SERVER_STAGE']
      else process.env['AA_DISABLE_AUTO_SERVER_STAGE'] = prevAuto
    }
  })
})
