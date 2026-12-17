/** Own Sources client API, cloud/local connector endpoints, and source-only ingest API. No content/secret logging. */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import { requireScope } from '../auth/service.ts'
import type { Hub } from '../hub/hub.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { SourceConnectorManager } from './manager.ts'
import { getProviderCatalog } from './catalog.ts'
import { OAUTH_PROVIDERS, isOAuthProviderId, type OAuthProviderId } from './oauth.ts'
import {
  CreateSource,
  PatchSource,
  EventBatch,
  ImportInput,
  HeartbeatInput,
  SourceId,
  PreviewInput,
  CatalogInput,
  ConnectorTestInput,
  TestPushInput,
} from './types.ts'
import { parseImport, previewChatLab } from './import.ts'

export async function registerSourceRoutes(
  app: FastifyInstance,
  hub: Hub,
  manager?: SourceConnectorManager,
): Promise<void> {
  const mgr = manager ?? hub.sources ?? new SourceConnectorManager({ hub, log: hub.log, autostart: false })
  const service = mgr.service
  const rates = new RateLimiter(hub.cfg.AA_REST_RATE_PER_MIN, 60000)

  const bearer = (req: FastifyRequest) => {
    const h = req.headers.authorization
    return typeof h === 'string' && h.toLowerCase().startsWith('bearer ')
      ? h.slice(7).trim()
      : undefined
  }
  const client = async (req: FastifyRequest, write = false) => {
    rates.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') {
      throw new ProtocolError('E_FORBIDDEN', 'client token required')
    }
    if (write) requireScope(p, 'write', 'source configuration')
    return p
  }
  const parse = <T extends z.ZodType>(schema: T, v: unknown): z.output<T> => {
    const r = schema.safeParse(v)
    if (!r.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid source input', {
        issues: issuesOf(r.error) as unknown as JsonValue,
      })
    }
    return r.data
  }
  const idOf = (req: FastifyRequest) =>
    parse(z.object({ id: SourceId }), req.params).id
  const sourceAuth = async (req: FastifyRequest) => {
    rates.hit(req.ip)
    return service.tokenSource(bearer(req))
  }

  const requestOrigin = (req: FastifyRequest, hint?: string): string => {
    if (hint) {
      try {
        const u = new URL(hint)
        if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
          return u.origin
        }
      } catch { /* ignore invalid hint */ }
    }
    const xfProto = typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]!.trim()
      : undefined
    const xfHost = typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]!.trim()
      : undefined
    const proto = xfProto || req.protocol || 'http'
    const host = xfHost || req.headers.host || '127.0.0.1'
    return `${proto}://${host}`
  }

  /** True for origins that can only be reached on this machine (never registrable as an OAuth redirect). */
  const isLoopbackOrigin = (origin: string): boolean => {
    try {
      const host = new URL(origin).hostname
      return host === '127.0.0.1' || host === 'localhost' || host === '::1'
    } catch {
      return false
    }
  }

  /**
   * Resolve the OAuth callback origin: prefer an explicit non-loopback UI origin hint (e.g. behind a reverse proxy),
   * but ignore a loopback desktop-shell hint when the Hub request itself arrived on a non-loopback public host.
   */
  const oauthOrigin = (req: FastifyRequest, hint?: string): string => {
    const reqOrigin = requestOrigin(req)
    if (!hint) return reqOrigin
    const hintOrigin = requestOrigin(req, hint)
    if (isLoopbackOrigin(hintOrigin) && !isLoopbackOrigin(reqOrigin)) return reqOrigin
    return hintOrigin
  }

  const oauthProviderOf = (req: FastifyRequest): OAuthProviderId => {
    const raw = (req.params as { provider?: string } | undefined)?.provider ?? ''
    if (!isOAuthProviderId(raw)) {
      throw new ProtocolError('E_VALIDATION', `unsupported oauth provider: ${raw}`)
    }
    return raw
  }

  // ── Provider capability catalogue & connector onboarding helpers ────────────────────────────────
  app.get('/api/v1/sources/providers', async (req) => {
    await client(req)
    const origin = oauthOrigin(req, typeof (req.query as any)?.origin === 'string' ? (req.query as any).origin : undefined)
    const oauthApps = await mgr.oauthApps.listStatuses(origin)
    return { ...getProviderCatalog(), oauthApps }
  })

  // ── OAuth2 popup authorization & app credential management ─────────────────────────────────────
  app.get('/api/v1/sources/oauth/apps', async (req) => {
    await client(req)
    const origin = oauthOrigin(req, typeof (req.query as any)?.origin === 'string' ? (req.query as any).origin : undefined)
    return { apps: await mgr.oauthApps.listStatuses(origin) }
  })

  app.put('/api/v1/sources/oauth/apps/:provider', async (req) => {
    const p = await client(req, true)
    const provider = oauthProviderOf(req)
    const body = parse(
      z.object({
        clientId: z.string().trim().min(1).max(300),
        clientSecret: z.string().trim().min(1).max(500).optional(),
        botToken: z.string().trim().min(1).max(500).optional(),
        extraConfig: z.record(z.string().max(64), z.unknown()).optional(),
        // The UI origin is a hint for the displayed callback URL (a desktop shell loads the UI from
        // loopback, so the request's own origin would be wrong). It is never persisted.
        origin: z.string().url().max(300).optional(),
      }).strict(),
      req.body,
    )
    const { origin: originHint, ...appInput } = body
    await mgr.oauthApps.save(provider, appInput)
    await hub.auth.audit(p, 'source.oauth_app.update', 'oauth_app', provider, {})
    const origin = oauthOrigin(req, originHint)
    const apps = await mgr.oauthApps.listStatuses(origin)
    return { app: apps.find((a) => a.provider === provider)! }
  })

  app.delete('/api/v1/sources/oauth/apps/:provider', async (req) => {
    const p = await client(req, true)
    const provider = oauthProviderOf(req)
    await mgr.oauthApps.remove(provider)
    await hub.auth.audit(p, 'source.oauth_app.delete', 'oauth_app', provider, {})
    return { ok: true }
  })

  app.post('/api/v1/sources/oauth/:provider/start', async (req) => {
    await client(req, true)
    const provider = oauthProviderOf(req)
    const body = parse(
      z.object({
        sourceId: SourceId.optional(),
        origin: z.string().url().max(300).optional(),
        scopes: z.enum(['im', 'calendar', 'all']).optional(),
      }).strict().default({}),
      req.body ?? {},
    )
    const qScopes = z.enum(['im', 'calendar', 'all']).optional().safeParse((req.query as Record<string, unknown> | undefined)?.scopes)
    const scopes = body.scopes ?? (qScopes.success ? qScopes.data : undefined)
    const reqOrigin = requestOrigin(req)
    const origin = oauthOrigin(req, body.origin)
    // A desktop shell serves its UI from a random loopback port: that origin can never be registered
    // as an OAuth redirect URL, so refuse with an actionable message instead of a dead callback.
    if (!hub.cfg.AA_PUBLIC_URL && origin !== reqOrigin && isLoopbackOrigin(origin)) {
      throw new ProtocolError(
        'E_CONNECTOR_CONFIG',
        '登录回调需要一个固定公网地址：请让服务器管理员在 core.env 中设置 AA_PUBLIC_URL（例如 https://你的域名）后重启中枢，或在浏览器里直接打开中枢地址再登录。',
      )
    }
    return mgr.startOAuth(provider, {
      origin,
      sourceId: body.sourceId,
      scopes,
    })
  })

  app.get('/api/v1/sources/oauth/sessions/:sessionId', async (req) => {
    await client(req, true)
    const { sessionId } = parse(
      z.object({ sessionId: z.string().regex(/^oa_[A-Za-z0-9_-]{6,64}$/) }),
      req.params,
    )
    return mgr.pollOAuthSession(sessionId)
  })

  // Public OAuth2 redirect callback (authenticated by high-entropy single-use `state`, never requires Bearer header).
  app.get('/api/v1/sources/oauth/:provider/callback', async (req, reply) => {
    rates.hit(req.ip)
    const provider = oauthProviderOf(req)
    const q = (req.query ?? {}) as Record<string, unknown>
    const out = await mgr.handleOAuthCallback(provider, {
      code: typeof q.code === 'string' ? q.code : undefined,
      state: typeof q.state === 'string' ? q.state : undefined,
      error: typeof q.error === 'string' ? q.error : undefined,
      error_description: typeof q.error_description === 'string' ? q.error_description : undefined,
      guild_id: typeof q.guild_id === 'string' ? q.guild_id : undefined,
    })
    void OAUTH_PROVIDERS
    reply.code(out.status).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
    return out.html
  })

  app.post('/api/v1/sources/connectors/test', async (req) => {
    await client(req, true)
    const input = parse(ConnectorTestInput, req.body)
    return mgr.testConnection(input)
  })

  app.post('/api/v1/sources/:id/test', async (req) => {
    await client(req, true)
    const id = idOf(req)
    const body = parse(
      z.object({
        deviceId: z.string().min(1).max(120).optional(),
        config: z.record(z.string().max(64), z.unknown()).optional(),
        secret: z.record(z.string().max(64), z.unknown()).optional(),
      }).strict().default({}),
      req.body ?? {},
    )
    return mgr.testSavedSource(id, {
      ...(body.deviceId ? { deviceId: body.deviceId } : {}),
      ...(body.config ? { config: body.config } : {}),
      ...(body.secret ? { secret: body.secret } : {}),
    })
  })

  app.post('/api/v1/sources/connectors/wechat-clawbot/qr', async (req) => {
    await client(req, true)
    const body = parse(
      z.object({ baseUrl: z.string().url().max(300).optional() }).strict().default({}),
      req.body ?? {},
    )
    return mgr.startClawbotQr(body.baseUrl)
  })

  app.get('/api/v1/sources/connectors/wechat-clawbot/qr/:loginId', async (req) => {
    await client(req, true)
    const p = parse(z.object({ loginId: z.string().regex(/^cbqr_[A-Za-z0-9_-]{6,64}$/) }), req.params)
    const q = parse(z.object({ sourceId: SourceId.optional() }), req.query)
    return mgr.pollClawbotQr(p.loginId, q.sourceId)
  })

  // ── Preview & CRUD ──────────────────────────────────────────────────────────────────────────────
  app.post('/api/v1/sources/preview', async (req) => {
    await client(req, true)
    return previewChatLab(parse(PreviewInput, req.body).data)
  })

  app.get('/api/v1/sources/:id/catalog', async (req) => {
    await client(req)
    return service.catalog(idOf(req))
  })

  app.post('/api/v1/sources/:id/sync', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const out = await mgr.syncNow(id)
    await hub.auth.audit(p, 'source.sync', 'source', id, {
      accepted: out.accepted,
      discovered: out.discovered,
    })
    return out
  })

  app.get('/api/v1/ingest/config', async (req) =>
    service.config(await sourceAuth(req)),
  )

  app.post('/api/v1/ingest/catalog', async (req) =>
    service.publishCatalog(
      await sourceAuth(req),
      parse(CatalogInput, req.body),
    ),
  )

  app.get('/api/v1/sources', async (req) => {
    await client(req)
    return { sources: await service.list() }
  })

  app.delete('/api/v1/sources/:id', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const out = await service.remove(id)
    await mgr.reconcile(id, out.deviceId ?? null)
    await hub.auth.audit(p, 'source.delete', 'source', id, {})
    return { ok: true }
  })

  app.post('/api/v1/sources', async (req, reply) => {
    const p = await client(req, true)
    const resolved = mgr.resolveCreateOrPatchPayload(req.body)
    const out = await service.create(parse(CreateSource, resolved))
    await mgr.reconcile(out.source.id)
    await hub.auth.audit(p, 'source.create', 'source', out.source.id, {
      kind: out.source.kind,
      placement: out.source.placement,
      provider: out.source.provider,
    })
    reply.code(201)
    return { source: await service.get(out.source.id), token: out.token }
  })

  app.patch('/api/v1/sources/:id', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const prev = await service.getRow(id)
    const resolved = mgr.resolveCreateOrPatchPayload(req.body)
    await service.patch(id, parse(PatchSource, resolved))
    await mgr.reconcile(id, prev.device_id ?? null)
    const source = await service.get(id)
    await hub.auth.audit(p, 'source.update', 'source', id, {})
    return { source }
  })

  app.post('/api/v1/sources/:id/token', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const out = await service.rotate(id)
    await hub.auth.audit(p, 'source.token.rotate', 'source', id, {})
    return out
  })

  app.post('/api/v1/sources/:id/import', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const input = parse(ImportInput, req.body)
    const out = await service.ingest(id, parseImport(input))
    await hub.auth.audit(p, 'source.import', 'source', id, {
      accepted: out.accepted,
      duplicates: out.duplicates,
    })
    return out
  })

  app.post('/api/v1/sources/:id/test-push', async (req) => {
    const p = await client(req, true)
    const id = idOf(req)
    const input = parse(TestPushInput, req.body ?? {})
    const source = await service.get(id)
    const firstEnabled = source.monitoring.targets.find((t) => t.enabled)
    const targetId =
      input.subjectId ??
      (source.monitoring.mode === 'selected' && firstEnabled ? firstEnabled.id : undefined)
    const out = await service.push(
      id,
      {
        text: input.text ?? 'AnywhereAI 测试消息：自定义信息源链路已接通，可以开始正式推送。',
        actor: input.actor ?? 'AnywhereAI 测试',
        conversation: input.conversation ?? firstEnabled?.label ?? source.name,
        ...(input.title ? { title: input.title } : {}),
        kind: input.kind ?? 'message',
        ...(targetId ? { targetId } : {}),
      },
      { dryRun: input.dryRun },
    )
    await hub.auth.audit(p, 'source.test_push', 'source', id, {
      dryRun: Boolean(out.dryRun),
      accepted: out.accepted ?? 0,
      filtered: out.filtered ?? 0,
    })
    return out
  })

  app.get('/api/v1/sources/:id/events', async (req) => {
    await client(req)
    const q = parse(
      z.object({
        before: z
          .string()
          .regex(/^\d{1,19}$/)
          .refine(
            (v) => /^\d{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n,
            'cursor out of range',
          )
          .optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    )
    return service.events(idOf(req), q.before, q.limit)
  })

  app.post('/api/v1/ingest/push', async (req) => {
    const sourceId = await sourceAuth(req)
    const q = (req.query ?? {}) as Record<string, unknown>
    const dryRun = q['dryRun'] === 'true' || q['dryRun'] === '1'
    const rawIdem = req.headers['idempotency-key']
    const idempotencyKey = typeof rawIdem === 'string' ? rawIdem : undefined
    return service.push(sourceId, req.body, { dryRun, idempotencyKey })
  })

  app.post('/api/v1/ingest/events', async (req) =>
    service.ingest(await sourceAuth(req), parse(EventBatch, req.body)),
  )

  app.post('/api/v1/ingest/import', async (req) =>
    service.ingest(
      await sourceAuth(req),
      parseImport(parse(ImportInput, req.body)),
    ),
  )

  app.post('/api/v1/ingest/heartbeat', async (req) =>
    service.heartbeat(await sourceAuth(req), parse(HeartbeatInput, req.body)),
  )
}
