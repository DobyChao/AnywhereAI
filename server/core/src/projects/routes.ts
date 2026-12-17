/**
 * REST routes for Projects (`/api/v1/projects*`, `/api/v1/sessions/:id/project`). Own work.
 * - User routes enforce `userAuth` (client or admin tokens; agent/project tokens rejected with 403 E_FORBIDDEN).
 * - `/api/v1/projects/:id/board` accepts either `userAuth` or `chiefAuth` (and enforces `principal.projectId === id`).
 * - Request bodies and queries normalize both camelCase and snake_case aliases cleanly.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  CollectProjectSessionsInputSchema,
  CreateProjectInputSchema,
  Id,
  PatchProjectInputSchema,
  PatchSessionProjectInputSchema,
  ProjectBotActionSchema,
  ProtocolError,
  issuesOf,
  type JsonValue,
} from '@anywhereai/protocol'
import { requireScope, type Principal } from '../auth/service.ts'
import type { Hub } from '../hub/hub.ts'
import type { RateLimiter } from '../util/ratelimit.ts'
import type { ProjectsService } from './service.ts'

export interface ProjectRoutesDeps {
  hub: Hub
  projects: ProjectsService
  rest: RateLimiter
}

const IdParam = z.object({ id: Id })

function pickDefined(obj: Record<string, unknown>, mapping: ReadonlyArray<[string, string]>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj }
  for (const [camel, snake] of mapping) {
    if (out[camel] === undefined && obj[snake] !== undefined) {
      out[camel] = obj[snake]
    }
    delete out[snake]
  }
  return out
}

export function registerProjectRoutes(app: FastifyInstance, d: ProjectRoutesDeps): void {
  const { hub, projects, rest } = d

  const bearer = (req: FastifyRequest): string | undefined => {
    const h = req.headers.authorization
    return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined
  }

  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) {
      throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    }
    return r.data
  }

  const userAuth = async (req: FastifyRequest, need: 'read' | 'write' | 'full' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') {
      throw new ProtocolError('E_FORBIDDEN', 'a client or admin token is required')
    }
    if (need !== 'read') requireScope(p, need, 'this operation')
    return p
  }

  const boardAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip, { allowAgent: true })
    if (p.kind === 'token' && p.role !== 'client') {
      throw new ProtocolError('E_FORBIDDEN', 'a client, agent, or admin token is required')
    }
    if (
      p.kind === 'token' &&
      p.agent === true &&
      p.projectId === undefined &&
      p.botKind !== 'chief' &&
      (p.agentId !== undefined || p.botKind !== undefined)
    ) {
      throw new ProtocolError('E_FORBIDDEN', 'sub-bot token cannot access project board directly')
    }
    return p
  }

  app.get('/api/v1/projects', async (req) => {
    await userAuth(req, 'read')
    const raw = (req.query ?? {}) as Record<string, unknown>
    const q = parse(
      z.object({
        status: z.enum(['active', 'paused', 'archived', 'all']).optional(),
        deviceId: Id.optional(),
        includeStats: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).optional(),
      }),
      pickDefined(raw, [
        ['deviceId', 'device_id'],
        ['includeStats', 'include_stats'],
      ]),
    )
    const includeStats = q.includeStats === true || q.includeStats === 'true' || q.includeStats === '1'
    return {
      projects: await projects.list({
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}),
        includeStats,
      }),
    }
  })

  app.post('/api/v1/projects', async (req, reply) => {
    const p = await userAuth(req, 'write')
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = pickDefined(raw, [
      ['deviceId', 'device_id'],
      ['rootPath', 'root_path'],
      ['docPath', 'doc_path'],
      ['docMode', 'doc_mode'],
      ['defaultAgentId', 'default_agent_id'],
      ['defaultPermission', 'default_permission'],
      ['defaultModeId', 'default_mode_id'],
      ['defaultModel', 'default_model'],
      ['defaultEffort', 'default_effort'],
      ['routingHint', 'routing_hint'],
      ['autonomyMode', 'autonomy_mode'],
      ['codeWritePolicy', 'code_write_policy'],
      ['enableBot', 'enable_bot'],
      ['botName', 'bot_name'],
      ['botColor', 'bot_color'],
      ['collectExisting', 'collect_existing'],
    ])
    const body = parse(CreateProjectInputSchema, normalized)
    const result = await projects.create(body, p)
    void reply.status(201)
    return result
  })

  app.get('/api/v1/projects/:id', async (req) => {
    await userAuth(req, 'read')
    const { id } = parse(IdParam, req.params)
    return projects.get(id)
  })

  app.patch('/api/v1/projects/:id', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = pickDefined(raw, [
      ['rootPath', 'root_path'],
      ['docPath', 'doc_path'],
      ['defaultAgentId', 'default_agent_id'],
      ['defaultPermission', 'default_permission'],
      ['defaultModeId', 'default_mode_id'],
      ['defaultModel', 'default_model'],
      ['defaultEffort', 'default_effort'],
      ['routingHint', 'routing_hint'],
      ['autonomyMode', 'autonomy_mode'],
      ['codeWritePolicy', 'code_write_policy'],
      ['statusSummary', 'status_summary'],
      ['statusMeta', 'status_meta'],
    ])
    const body = parse(PatchProjectInputSchema, normalized)
    return projects.update(id, body, p)
  })

  app.post('/api/v1/projects/:id/archive', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    return projects.archive(id, p)
  })

  app.delete('/api/v1/projects/:id', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const rawQuery = (req.query ?? {}) as Record<string, unknown>
    const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const q = parse(
      z.object({
        permanent: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).optional(),
        deleteSessions: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).optional(),
      }),
      pickDefined(
        {
          ...rawBody,
          ...rawQuery,
        },
        [['deleteSessions', 'delete_sessions']],
      ),
    )
    const permanent = q.permanent === true || q.permanent === 'true' || q.permanent === '1'
    if (permanent) {
      const deleteSessions = q.deleteSessions === true || q.deleteSessions === 'true' || q.deleteSessions === '1'
      return projects.delete(id, p, { deleteSessions })
    }
    return projects.archive(id, p)
  })

  app.post('/api/v1/projects/:id/bot', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = pickDefined(raw, [
      ['docMode', 'doc_mode'],
      ['docPath', 'doc_path'],
      ['botName', 'bot_name'],
      ['botColor', 'bot_color'],
      ['defaultAgentId', 'default_agent_id'],
      ['defaultPermission', 'default_permission'],
      ['defaultModeId', 'default_mode_id'],
      ['defaultModel', 'default_model'],
      ['defaultEffort', 'default_effort'],
      ['autonomyMode', 'autonomy_mode'],
      ['codeWritePolicy', 'code_write_policy'],
      ['routingHint', 'routing_hint'],
    ])
    const body = parse(ProjectBotActionSchema, normalized)
    return projects.configureBot(id, body, p)
  })

  app.post('/api/v1/projects/:id/sessions/collect', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = pickDefined(raw, [['sessionId', 'session_id']])
    const body = parse(CollectProjectSessionsInputSchema, normalized)
    return projects.collectSessions(id, body, p)
  })

  app.patch('/api/v1/sessions/:id/project', async (req) => {
    const p = await userAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = pickDefined(raw, [['projectId', 'project_id']])
    const body = parse(PatchSessionProjectInputSchema, normalized)
    return projects.setSessionProject(id, body, p)
  })

  app.get('/api/v1/projects/:id/board', async (req) => {
    const p = await boardAuth(req)
    const { id } = parse(IdParam, req.params)
    return projects.getBoard(id, p)
  })
}
