/**
 * UX Batch 3 Backend Integration Verification:
 *  1. `PATCH /api/v1/devices/:id` renames a device, persists `customName` across subsequent `node.hello` reconnects,
 *     emits `device_presence`, and rejects revoked/missing devices.
 *  2. `POST /api/v1/pair` and `POST /api/v1/join` emit global `device_presence` SSE frames so clients detect paired devices live.
 *  3. `maskApiKey` + `GET /api/v1/server/chief-model` expose safe `apiKeyHint` without leaking raw secrets;
 *     `resolveApiKeyForUrl` reuses saved keys only for matching normalized baseUrl.
 *  4. `listHubGatewayModels` & `verifyHubGatewayModel` block SSRF private/metadata targets and handle OpenAI/Anthropic probes cleanly.
 *  5. `POST /api/v1/sources/:id/test` decrypts stored source secrets and merges optional unsaved overrides.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, stopShared, TestDevice } from './helpers.ts'
import { maskApiKey } from '../src/chief/model-config.ts'
import { listHubGatewayModels, verifyHubGatewayModel } from '../src/chief/model-gateway.ts'
import { createSsrfGuardedFetch, McpSsrfError } from '../src/mcp/ssrf.ts'

test('Batch 3 backend: maskApiKey + SSRF-guarded model gateway discovery & verification (pure unit)', async () => {
  assert.equal(maskApiKey('sk-ant-api03-abcdef123456a8f2'), 'sk-...a8f2')
  assert.equal(maskApiKey('short123'), '••••23')
  assert.equal(maskApiKey(''), null)

  // SSRF guard must block cloud metadata & RFC 1918 private gateways
  await assert.rejects(
    () => listHubGatewayModels({ protocol: 'openai', baseUrl: 'http://169.254.169.254/latest', apiKey: 'sk-test-12345678' }),
    (err: any) => err?.code === 'E_VALIDATION' && /security policy/i.test(String(err?.message)) && err?.details?.gatewayError === 'E_HTTPS_REQUIRED',
  )
  await assert.rejects(
    () => verifyHubGatewayModel({ protocol: 'openai', baseUrl: 'http://10.0.0.1:8080/v1', apiKey: 'sk-test-12345678', model: 'gpt-4o' }),
    (err: any) => err?.code === 'E_VALIDATION' && /security policy/i.test(String(err?.message)) && err?.details?.gatewayError === 'E_HTTPS_REQUIRED',
  )
  // Even with allowInsecureHttp: true, cloud metadata & RFC 1918 private IPs MUST still be blocked
  await assert.rejects(
    () => listHubGatewayModels({ protocol: 'openai', baseUrl: 'http://169.254.169.254/latest', apiKey: 'sk-test-12345678', allowInsecureHttp: true }),
    (err: any) => err?.code === 'E_VALIDATION' && err?.details?.reason === 'private_endpoint',
  )
  await assert.rejects(
    () => verifyHubGatewayModel({ protocol: 'openai', baseUrl: 'http://10.0.0.1:8080/v1', apiKey: 'sk-test-12345678', model: 'gpt-4o', allowInsecureHttp: true }),
    (err: any) => err?.code === 'E_VALIDATION' && err?.details?.reason === 'private_endpoint',
  )
  // Explicit allowInsecureHttp: true permits public plain-HTTP endpoints while default rejects them
  const strictPublicFetch = createSsrfGuardedFetch({
    allowRedirects: false,
    lookup: async () => ['93.184.216.34'],
    fetchFn: async () => new Response('ok', { status: 200 }),
  })
  await assert.rejects(
    () => strictPublicFetch('http://gateway.example.com/v1/models'),
    (err: unknown) => err instanceof McpSsrfError && err.code === 'insecure',
  )
  const optedInPublicFetch = createSsrfGuardedFetch({
    allowRedirects: false,
    allowInsecureHttp: true,
    lookup: async () => ['93.184.216.34'],
    fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'gpt-6.1-sol' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  const optedInRes = await optedInPublicFetch('http://gateway.example.com/v1/models')
  assert.equal(optedInRes.status, 200)

  // Mock gateway verification + listing (OpenAI & Anthropic)
  const mockOpenAiFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'o3-mini' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }

  const listed = await listHubGatewayModels({
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-12345678',
    fetchFn: mockOpenAiFetch,
  })
  assert.deepEqual(listed.models.map((m) => m.id), ['gpt-4o', 'o3-mini'])

  const verified = await verifyHubGatewayModel({
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-12345678',
    model: 'gpt-4o',
    fetchFn: mockOpenAiFetch,
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.wireApi, 'openai-completions')
  assert.equal(verified.effectiveUrl, 'https://api.example.com/v1')

  // Anthropic gateway mock (Bearer fallback on 401 x-api-key)
  const mockAnthropicFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const headers = init?.headers as Record<string, string> | undefined
    if (url.endsWith('/v1/messages')) {
      if (headers?.['x-api-key']) return new Response('unauthorized', { status: 401 })
      if (headers?.['authorization'] === 'Bearer sk-ant-test-12345') {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
    }
    return new Response('not found', { status: 404 })
  }
  const antVerified = await verifyHubGatewayModel({
    protocol: 'anthropic',
    baseUrl: 'https://anthropic-proxy.example.com/v1',
    apiKey: 'sk-ant-test-12345',
    model: 'claude-sonnet-4-6',
    fetchFn: mockAnthropicFetch,
  })
  assert.equal(antVerified.ok, true)
  assert.equal(antVerified.wireApi, 'anthropic-messages')
  assert.equal(antVerified.effectiveUrl, 'https://anthropic-proxy.example.com')

  // Zhipu/BigModel HTTP 200 auth envelope on /models -> E_MODEL_AUTH with upstreamDetail
  await assert.rejects(
    () => listHubGatewayModels({
      protocol: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'bad-zhipu-key-123456',
      fetchFn: async () => new Response(JSON.stringify({ code: 401, msg: '令牌已过期或验证不正确', success: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    }),
    (err: any) => err?.details?.gatewayError === 'E_MODEL_AUTH' && String(err?.details?.upstreamDetail).includes('令牌已过期或验证不正确'),
  )

  // Zhipu/BigModel 429 (1113 quota) & 429 (1311 plan restriction) & thinking max_tokens retry on Anthropic /v1/messages
  await assert.rejects(
    () => verifyHubGatewayModel({
      protocol: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'zhipu-key-12345678',
      model: 'glm-5.3-flash',
      fetchFn: async () => new Response(JSON.stringify({ error: { code: '1113', message: '余额不足或无可用资源包' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    }),
    (err: any) => err?.details?.gatewayError === 'E_MODEL_QUOTA' && String(err?.details?.upstreamDetail).includes('1113'),
  )

  await assert.rejects(
    () => verifyHubGatewayModel({
      protocol: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'zhipu-key-12345678',
      model: 'glm-5.3-flash',
      fetchFn: async () => new Response(JSON.stringify({ error: { code: '1311', message: '当前订阅套餐暂未开放 glm-5.3-flash 权限' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    }),
    (err: any) => err?.details?.gatewayError === 'E_MODEL_REJECTED' && String(err?.details?.upstreamDetail).includes('1311'),
  )

  const seenHubMaxTokens: number[] = []
  const glmRetry = await verifyHubGatewayModel({
    protocol: 'anthropic',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    apiKey: 'zhipu-key-12345678',
    model: 'glm-5.3-flash',
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens: number }
      seenHubMaxTokens.push(body.max_tokens)
      if (body.max_tokens < 1024) {
        return new Response(JSON.stringify({ error: { message: 'max_tokens too small for thinking' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  assert.equal(glmRetry.ok, true)
  assert.deepEqual(seenHubMaxTokens, [64, 1024])
})

test('Batch 3 backend integration: device rename, pair/join SSE, chief-model apiKeyHint, and saved source test', async () => {
  const env = await makeEnv()
  try {
    const events: unknown[] = []
    const unsub = env.hub.fanout.attachAll((_sid, msg) => events.push(msg))

    // 1. Pairing via /api/v1/join emits global device_presence
    const codeRes = await env.http('POST', '/api/v1/pairing', { body: { role: 'client', scope: 'write', ttlSeconds: 300 } })
    assert.equal(codeRes.status, 200)
    const pairingCode = (codeRes.body as { pairingCode: string }).pairingCode
    const joinRes = await env.http('POST', '/api/v1/join', { body: { code: pairingCode, deviceName: 'My Phone', platform: 'ios' }, token: null })
    assert.equal(joinRes.status, 200)
    const joinedId = (joinRes.body as { deviceId: string }).deviceId
    assert.ok(
      events.some((e: any) => e?.type === 'device_presence' && e?.deviceId === joinedId),
      'POST /api/v1/join must emit global device_presence for SSE auto-complete',
    )

    // 2. Pair a desktop device, connect, rename it, then push node.hello with the old hostname
    const pair = await env.pairDevice('Old-Hostname-MBP')
    const dev = new TestDevice(env, pair.token, 'Old-Hostname-MBP')
    await dev.connect()

    const renameRes = await env.http('PATCH', `/api/v1/devices/${pair.deviceId}`, { body: { name: '工作主力 MacBook Pro' } })
    assert.equal(renameRes.status, 200)
    assert.equal((renameRes.body as any).device.name, '工作主力 MacBook Pro')

    await env.hub.saveNodeHello(pair.deviceId, nodeHello('Old-Hostname-MBP', 99), { force: true })
    const listRes = await env.http('GET', '/api/v1/devices')
    assert.equal(listRes.status, 200)
    const found = (listRes.body as { devices: { id: string; name: string }[] }).devices.find((d) => d.id === pair.deviceId)
    assert.equal(found?.name, '工作主力 MacBook Pro', 'user-set device name must survive node.hello reconnect')

    // 3. Unknown / revoked device rename returns 404
    const missingRes = await env.http('PATCH', '/api/v1/devices/dev_does_not_exist', { body: { name: 'X' } })
    assert.equal(missingRes.status, 404)

    await env.http('POST', `/api/v1/devices/${pair.deviceId}/revoke`, { body: {} })
    const revokedRes = await env.http('PATCH', `/api/v1/devices/${pair.deviceId}`, { body: { name: 'After Revoke' } })
    assert.equal(revokedRes.status, 404)

    // 4. ChiefModelConfigStore public apiKeyHint + URL key reuse
    const put = await env.http('PUT', '/api/v1/server/chief-model', {
      body: {
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-proj-secretkey9988',
        primaryModel: 'gpt-4o',
        models: ['gpt-4o', 'o3-mini'],
      },
    })
    assert.equal(put.status, 200)
    const pub = put.body as { hasApiKey: boolean; apiKeyHint: string | null }
    assert.equal(pub.hasApiKey, true)
    assert.equal(pub.apiKeyHint, 'sk-...9988')
    assert.ok(!JSON.stringify(put.body).includes('secretkey9988'), 'raw API key must never be leaked')

    const resolved = await env.core.chief.modelConfig.resolveApiKeyForUrl('openai', 'https://api.example.com/v1')
    assert.equal(resolved.apiKey, 'sk-proj-secretkey9988')
    await assert.rejects(
      () => env.core.chief.modelConfig.resolveApiKeyForUrl('openai', 'https://other.example.com/v1'),
      (err: any) => err?.code === 'E_VALIDATION',
    )

    // 4b. Chief model REST endpoints accept optional allowInsecureHttp and return E_HTTPS_REQUIRED when omitted on plain HTTP
    const httpRejected = await env.http('POST', '/api/v1/server/chief-model/models', {
      body: { protocol: 'openai', baseUrl: 'http://10.0.0.1:8080/v1', apiKey: 'sk-test-12345678' },
    })
    assert.equal(httpRejected.status, 400)
    assert.equal((httpRejected.body as any)?.error?.details?.gatewayError, 'E_HTTPS_REQUIRED')

    const httpOptedInPrivate = await env.http('POST', '/api/v1/server/chief-model/test', {
      body: { protocol: 'openai', baseUrl: 'http://10.0.0.1:8080/v1', apiKey: 'sk-test-12345678', model: 'gpt-6.1-sol', allowInsecureHttp: true },
    })
    assert.equal(httpOptedInPrivate.status, 400)
    assert.equal((httpOptedInPrivate.body as any)?.error?.details?.reason, 'private_endpoint')

    // 5. POST /api/v1/sources/:id/test
    const createRes = await env.http('POST', '/api/v1/sources', {
      body: {
        name: 'Manual Notes Feed',
        kind: 'webhook',
        connectionMode: 'bridge',
        monitoring: { mode: 'selected', targets: [{ id: 'ch1', kind: 'channel', label: 'General', enabled: true }] },
      },
    })
    assert.equal(createRes.status, 201)
    const sourceId = (createRes.body as { source: { id: string } }).source.id

    const testRes = await env.http('POST', `/api/v1/sources/${sourceId}/test`, { body: {} })
    assert.equal(testRes.status, 200)
    assert.equal((testRes.body as { ok: boolean }).ok, false)

    const notFound = await env.http('POST', '/api/v1/sources/src_nonexistent_1234/test', { body: {} })
    assert.equal(notFound.status, 404)

    unsub()
    dev.close()
  } finally {
    await env.close()
    await stopShared()
  }
})
