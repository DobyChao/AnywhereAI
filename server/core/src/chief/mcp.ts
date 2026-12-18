/**
 * Minimal MCP server (JSON-RPC 2.0 over HTTP, "Streamable HTTP" transport in stateless JSON-response mode). Own work.
 * Why not `@modelcontextprotocol/sdk` (MIT, 1.32.2): it pulls express 5, hono, jose, ajv, eventsource, cors ... (~4.5 MB unpacked, 17 runtime deps) for a
 * server that needs exactly four methods. The wire subset implemented is the part clients use for tools: initialize, notifications/initialized, ping,
 * tools/list, tools/call. Not offered: SSE streaming from GET (answers 405 as the spec allows), resources/prompts, sessions (stateless: no Mcp-Session-Id).
 * Protocol versions accepted: 2025-03-26, 2025-06-18, 2025-11-25 (the client's is echoed when known, else the newest).
 */
import { z } from 'zod'
import type { ToolRouter, ToolOutcome } from './tools.ts'
import type { Principal } from '../auth/service.ts'

export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
const Req = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string().min(1).max(100), params: z.unknown().optional() })

type Resp = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }
const err = (id: string | number | null, code: number, message: string, data?: unknown): Resp => ({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })

export const toMcpResult = (o: ToolOutcome): { content: { type: 'text'; text: string }[]; structuredContent: Record<string, unknown>; isError: boolean } => ({
  content: [{ type: 'text', text: JSON.stringify(o) }], structuredContent: o as Record<string, unknown>, isError: o.ok === false,
})

export class McpServer {
  private readonly router: ToolRouter
  private readonly info: { name: string; version: string }
  constructor(router: ToolRouter, info: { name: string; version: string } = { name: 'anywhere-hub', version: '0.1.0' }) { this.router = router; this.info = info }

  /** One JSON-RPC message; `undefined` = notification (no response). */
  private async one(msg: unknown, who: Principal): Promise<Resp | undefined> {
    const p = Req.safeParse(msg)
    if (!p.success) return err(null, -32600, 'Invalid Request')
    const { id, method, params } = p.data
    const isNotification = id === undefined
    try {
      switch (method) {
        case 'initialize': {
          const want = (params as { protocolVersion?: string } | undefined)?.protocolVersion
          const v = (MCP_VERSIONS as readonly string[]).includes(want ?? '') ? (want as string) : MCP_VERSIONS[0]
          return { jsonrpc: '2.0', id: id ?? null, result: { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: this.info,
            instructions: 'AnywhereAI Hub MCP control-plane tools (strict per-role whitelists). Stewards (Chief / Project Bots in delegate_only stance) orchestrate via session_list/agent_send/project_dispatch/agent_ask/todo_add/review_request and MUST delegate project code reading, research, edits, and shell commands to execution sessions instead of running them directly. Vault Markdown docs and Bot memory are accessed via anywhere-memory MCP (memory_read/memory_write/doc_list/doc_read/doc_write) on isolated/diskless executors, or via local Vault on built-in DSH. Creating/backfilling todos uses MCP todo_add directly when authorized. Errors are {ok:false, code, retryable, hint}.' } }
        }
        case 'ping': return isNotification ? undefined : { jsonrpc: '2.0', id, result: {} }
        case 'resources/list': return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resources: [] } }
        case 'resources/templates/list': return isNotification ? undefined : { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
        case 'tools/list': return isNotification ? undefined : { jsonrpc: '2.0', id, result: { tools: (await this.router.listFor(who)).map((t) => ({ name: t.name, description: `${t.description} [permission: ${t.tier}]`, inputSchema: t.inputSchema })) } }
        case 'tools/call': {
          const q = z.object({ name: z.string().min(1).max(64), arguments: z.record(z.string(), z.unknown()).optional() }).safeParse(params)
          if (!q.success) return isNotification ? undefined : err(id, -32602, 'Invalid params', { issues: q.error.issues.map((i) => i.message) })
          const out = await this.router.call(q.data.name, q.data.arguments ?? {}, who)
          return isNotification ? undefined : { jsonrpc: '2.0', id, result: toMcpResult(out) }
        }
        default:
          if (isNotification || method.startsWith('notifications/')) return undefined
          return err(id, -32601, `Method not found: ${method}`)
      }
    } catch {
      return isNotification ? undefined : err(id, -32603, 'Internal error')
    }
  }

  /** Handle a POST body (single message or batch). `status` 202 + no body when it only held notifications/responses. */
  async handle(body: unknown, who: Principal): Promise<{ status: number; body?: unknown }> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 50) return { status: 400, body: err(null, -32600, 'Invalid Request') }
      const out = (await Promise.all(body.map((m) => this.one(m, who)))).filter((r): r is Resp => r !== undefined)
      return out.length === 0 ? { status: 202 } : { status: 200, body: out }
    }
    if (body === null || typeof body !== 'object') return { status: 400, body: err(null, -32700, 'Parse error') }
    // a JSON-RPC response from the client (we never send requests) is accepted and ignored
    if ('result' in (body as object) || 'error' in (body as object)) return { status: 202 }
    const r = await this.one(body, who)
    return r === undefined ? { status: 202 } : { status: 200, body: r }
  }
}
