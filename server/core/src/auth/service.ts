/**
 * Device/client auth: pairing codes -> device tokens, token verification, revocation, audit. Own work.
 *  - tokens and pairing codes: 256 / 50 bit random, only SHA-256 hex stored (tokens are high-entropy so an unsalted hash is fine; the short
 *    pairing code relies on single-use + TTL + the failure limiter, not on hash strength).
 *  - lookups are by hash (unique index), then a constant-time compare of the stored and computed digests.
 *  - failures are rate limited per credential fingerprint, per IP, and globally ONLY for invalid/revoked/expired/missing credentials;
 *    valid admin/device/client tokens are verified first and never locked out by unrelated failures. Unknown/revoked/expired are distinguishable only for revoked tokens (E_TOKEN_REVOKED).
 */
import { ProtocolError, negotiateVersion, scopeAtLeast, DEFAULT_TOKEN_SCOPE, type PairParams, type PairResult, type TokenScope } from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { randomBytes } from 'node:crypto'
import { FailureLimiter } from '../util/ratelimit.ts'
import { newId, sha256hex, safeEqual, randomCode, normalizeCode, formatCode } from '../util/ids.ts'

export type Role = 'device' | 'client'
export type BotKind = 'chief' | 'monitor' | 'reporter' | 'project' | 'custom' | 'external'
export type Principal =
  | { kind: 'admin' }
  | { kind: 'token'; role: Role; deviceId: string; tokenId: string; scope: TokenScope; /** an agent-scope (Chief/Bot) token: only usable where an endpoint opts in (`authenticate(..., {allowAgent:true})`) */ agent?: boolean; /** which server/external bot this agent token belongs to (undefined for built-in Chief) */ agentId?: string; /** project this Project Bot token is hard-scoped to */ projectId?: string; /** explicit cryptographic bot kind bound to this token */ botKind?: BotKind }

/** The admin token is always `full`. */
export const scopeOf = (p: Principal): TokenScope => p.kind === 'admin' ? 'full' : p.scope
/** Throw E_FORBIDDEN (details.requiredScope) unless the principal's scope reaches `need`. */
export function requireScope(p: Principal, need: TokenScope, what: string): void {
  if (!scopeAtLeast(scopeOf(p), need)) throw new ProtocolError('E_FORBIDDEN', `${what} requires a token with scope "${need}" (this token has "${scopeOf(p)}")`, { requiredScope: need, scope: scopeOf(p) })
}

/** Non-reversible failure-limiter key for a specific presented bearer secret (never contains raw secret). */
export const authCredKey = (hashHex: string): string => 'auth:cred:' + hashHex.slice(0, 16)
/** Non-reversible failure-limiter key for a specific presented stream/download ticket. */
export const ticketCredKey = (hashHex: string): string => 'ticket:cred:' + hashHex.slice(0, 16)

export interface AuthConfig {
  adminToken?: string | undefined
  pairingCodeTtlSec: number
  setupMaxFailures?: number
  setupLockSec?: number
  serverVersion: string
  now?: () => number
}

export interface DeviceRow { id: string; name: string; platform: string; revoked_at: number | null; created_at: number; node_hello: unknown; node_rev: number; info: unknown }

type RevokeListener = (deviceId: string, reason: 'revoked' | 'device_removed') => void

export class AuthService {
  readonly failures: FailureLimiter
  private readonly listeners = new Set<RevokeListener>()
  private readonly now: () => number
  private readonly adminHash: string | undefined
  /** Admin token stored by first-run setup (loaded by `loadAdmin()`, set by `completeSetup()`). */
  private dbAdminHash: string | undefined
  readonly setupFailures: FailureLimiter
  private lastUsedWrite = new Map<string, number>()

  private readonly db: Db
  private readonly log: Log
  private readonly cfg: AuthConfig
  constructor(db: Db, log: Log, cfg: AuthConfig) {
    this.db = db; this.log = log; this.cfg = cfg
    this.now = cfg.now ?? Date.now
    this.adminHash = cfg.adminToken ? sha256hex(cfg.adminToken) : undefined
    this.failures = new FailureLimiter({ maxFailures: 8, windowMs: 60_000, lockMs: 5 * 60_000, globalMaxFailures: 200, now: this.now })
    const maxF = cfg.setupMaxFailures ?? 5
    this.setupFailures = new FailureLimiter({ maxFailures: maxF, windowMs: 10 * 60_000, lockMs: (cfg.setupLockSec ?? 900) * 1000, globalMaxFailures: maxF * 4, now: this.now })
  }

  // ── first-run setup ─────────────────────────────────────────────────────────────────────────────────────────
  /** Load the stored admin (if any) so `authenticate` accepts it. Call once at boot after migrations. */
  async loadAdmin(): Promise<void> {
    const r = await this.db.query<{ hash: string }>(`SELECT hash FROM admin_credentials WHERE id='admin'`)
    this.dbAdminHash = r.rows[0]?.hash
  }
  /** An admin exists when AA_ADMIN_TOKEN is configured or setup has been completed. */
  get hasAdmin(): boolean { return this.adminHash !== undefined || this.dbAdminHash !== undefined }

  /**
   * If no admin exists, mint a fresh one-time setup token (replacing any unused one; only the hash is stored) and hand the raw value to `print` exactly once.
   * Returns true when a token was printed. The raw token is not retained anywhere.
   */
  async ensureSetupToken(print: (rawToken: string) => void): Promise<boolean> {
    if (this.hasAdmin) return false
    const raw = 'aas_' + randomBytes(24).toString('base64url')
    await this.db.tx(async (c) => {
      await c.query(`DELETE FROM setup_tokens WHERE used_at IS NULL`)
      await c.query(`INSERT INTO setup_tokens(id, hash, created_at) VALUES ($1,$2,$3)`, [newId('stp'), sha256hex(raw), this.now()])
    })
    print(raw)
    return true
  }

  /** Exchange the setup token for the admin token (returned once, stored hashed). Single use; failures are rate limited per IP and globally. */
  async completeSetup(setupToken: string, ip: string): Promise<{ adminToken: string }> {
    this.setupFailures.check('setup:' + ip); this.setupFailures.check('setup:*')
    if (this.hasAdmin) throw new ProtocolError('E_CONFLICT', 'setup is already complete')
    const fail = async (): Promise<never> => {
      this.setupFailures.fail('setup:' + ip); this.setupFailures.fail('setup:*')
      this.log.warn({ ip }, 'setup failed')
      await this.audit({ kind: 'admin' }, 'setup.failed', 'setup', null, { ip }, 'system')
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid setup token')
    }
    if (setupToken.length < 8 || setupToken.length > 256) return fail()
    const t = this.now()
    const adminToken = 'aaa_' + randomBytes(32).toString('base64url')
    const out = await this.db.tx(async (c) => {
      const u = await c.query(`UPDATE setup_tokens SET used_at=$2 WHERE hash=$1 AND used_at IS NULL`, [sha256hex(setupToken), t])
      if ((u.rowCount ?? 0) === 0) return false
      const ins = await c.query(`INSERT INTO admin_credentials(id, hash, prefix, created_at) VALUES ('admin',$1,$2,$3) ON CONFLICT DO NOTHING`, [sha256hex(adminToken), adminToken.slice(0, 8), t])
      if ((ins.rowCount ?? 0) === 0) throw new ProtocolError('E_CONFLICT', 'setup is already complete')
      return true
    })
    if (!out) return fail()
    this.dbAdminHash = sha256hex(adminToken)
    this.setupFailures.ok('setup:' + ip)
    await this.audit({ kind: 'admin' }, 'setup.complete', 'admin', null, {}, 'system')
    this.log.info('first-run setup completed')
    return { adminToken }
  }

  onRevoked(fn: RevokeListener): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn) }

  // ── pairing ────────────────────────────────────────────────────────────────────────────────────────────────
  /** Issue a one-time pairing code. Authorisation (device/admin/client) is the caller's job. */
  async createPairingCode(by: Principal, opts: { label?: string | undefined; ttlSeconds?: number | undefined; role?: Role | undefined; scope?: TokenScope | undefined; /** mint an agent-scope (Chief/Bot) token: `client` role, scope stays 'read' */ agent?: boolean | undefined; /** bind the agent token to a specific server or external bot */ agentId?: string | undefined; /** explicit bot kind for agent-scope tokens */ botKind?: BotKind | undefined }): Promise<{ pairingCode: string; expiresAt: number; scope: TokenScope; agent?: true; agentId?: string; botKind?: BotKind }> {
    requireScope(by, 'full', 'creating pairing codes')          // defence in depth: callers (HTTP, WS link) check too
    const agent = opts.agent === true
    if (agent && (opts.role ?? 'device') !== 'client') throw new ProtocolError('E_VALIDATION', 'an agent-scope token must have the client role')
    if (opts.agentId !== undefined && !agent) throw new ProtocolError('E_VALIDATION', 'agentId is only allowed on an agent-scope token')
    if (opts.botKind !== undefined && !agent) throw new ProtocolError('E_VALIDATION', 'botKind is only allowed on an agent-scope token')
    if (opts.agentId !== undefined && (opts.agentId.length < 1 || opts.agentId.length > 200)) throw new ProtocolError('E_VALIDATION', 'invalid agentId')
    if (opts.botKind === 'project') throw new ProtocolError('E_VALIDATION', 'project bot tokens must be provisioned via the project API')
    if (opts.botKind === 'chief' && opts.agentId !== undefined) throw new ProtocolError('E_VALIDATION', 'chief token cannot bind an agentId')
    if (opts.botKind !== undefined && opts.botKind !== 'chief' && opts.agentId === undefined) throw new ProtocolError('E_VALIDATION', 'non-chief botKind requires agentId')
    const resolvedBotKind: BotKind | undefined = agent
      ? (opts.botKind ?? (opts.agentId !== undefined ? 'monitor' : 'chief'))
      : undefined
    const scope = agent ? 'read' : (opts.scope ?? DEFAULT_TOKEN_SCOPE)
    const ttl = Math.min(3_600, Math.max(30, opts.ttlSeconds ?? this.cfg.pairingCodeTtlSec))
    const code = randomCode(10)
    const t = this.now()
    const createdBy = by.kind === 'token' ? by.deviceId : null
    await this.db.query(
      `INSERT INTO pairing_codes(id, hash, role, prefix, created_by, created_at, expires_at, label, scope, agent_scope, agent_id, bot_kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [newId('pc'), sha256hex(code), opts.role ?? 'device', code.slice(0, 4), createdBy, t, t + ttl * 1000, opts.label ?? null, scope, agent, opts.agentId ?? null, resolvedBotKind ?? null],
    )
    await this.audit(by, 'pairing.create', 'pairing_code', code.slice(0, 4), { role: opts.role ?? 'device', ttl, scope, ...(agent ? { agent: true } : {}), ...(resolvedBotKind ? { botKind: resolvedBotKind } : {}) })
    return { pairingCode: formatCode(code), expiresAt: t + ttl * 1000, scope, ...(agent ? { agent: true as const } : {}), ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}), ...(resolvedBotKind !== undefined ? { botKind: resolvedBotKind } : {}) }
  }

  /** Exchange a code for a device token. Single use is enforced by one atomic UPDATE. */
  async pair(params: PairParams, ip: string): Promise<PairResult & { role: Role; scope: TokenScope }> {
    this.failures.check('pair:' + ip)
    const selected = negotiateVersion(params.protocolVersions)
    if (selected === null) throw new ProtocolError('E_UNSUPPORTED_VERSION', 'no common protocol version')
    const hash = sha256hex(normalizeCode(params.pairingCode))
    const t = this.now()
    const out = await this.db.tx(async (c) => {
      const u = await c.query<{ role: Role; id: string; scope: TokenScope; agent_scope: boolean; agent_id: string | null; bot_kind: BotKind | null }>(
        `UPDATE pairing_codes SET used_at=$2 WHERE hash=$1 AND used_at IS NULL AND expires_at > $2 RETURNING role, id, scope, agent_scope, agent_id, bot_kind`, [hash, t])
      const row = u.rows[0]
      if (!row) return null
      const deviceId = newId('dev')
      await c.query(
        `INSERT INTO devices(id, name, platform, info, created_at) VALUES ($1,$2,$3,$4,$5)`,
        [deviceId, params.device.name, params.device.platform, JSON.stringify({ os: params.device.os, app: params.device.app, client: params.client }), t])
      await c.query(`UPDATE pairing_codes SET used_by_device=$2 WHERE id=$1`, [row.id, deviceId])
      const tok = this.mintToken()
      const tokenId = newId('tok')
      const resolvedBotKind: BotKind | null = row.agent_scope
        ? (row.bot_kind ?? (row.agent_id !== null ? 'monitor' : 'chief'))
        : null
      await c.query(`INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, bot_kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [tokenId, deviceId, row.role, tok.hash, tok.prefix, t, row.scope, row.agent_scope, row.agent_id, resolvedBotKind])
      return { deviceId, tokenId, token: tok.raw, role: row.role, scope: row.scope }
    })
    if (!out) {
      this.failures.fail('pair:' + ip)
      this.log.warn({ ip }, 'pairing failed')
      await this.audit({ kind: 'admin' }, 'pair.failed', 'pairing_code', null, { ip }, 'system')
      throw new ProtocolError('E_PAIRING_INVALID', 'pairing code is invalid, expired or already used')
    }
    this.failures.ok('pair:' + ip)
    await this.audit({ kind: 'token', role: out.role, deviceId: out.deviceId, tokenId: out.tokenId, scope: out.scope }, 'pair.ok', 'device', out.deviceId, { role: out.role, scope: out.scope })
    this.log.info({ deviceId: out.deviceId, role: out.role, scope: out.scope }, 'device paired')
    return { selectedVersion: selected, deviceId: out.deviceId, deviceToken: out.token, tokenId: out.tokenId, scope: out.scope, issuedAt: t, role: out.role }
  }

  /**
   * Mint one extra token for an already-paired device (personal connection-code flow): a desktop needs the device
   * token for its node link AND a client token for the web UI. The code exchange issues both in one step.
   */
  async issueTokenForDevice(deviceId: string, role: Role, scope: TokenScope): Promise<{ token: string; tokenId: string }> {
    const tok = this.mintToken()
    const tokenId = newId('tok')
    await this.db.query(`INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [tokenId, deviceId, role, tok.hash, tok.prefix, this.now(), scope])
    return { token: tok.raw, tokenId }
  }

  /**
   * Issue or rotate an agent-scoped read token bound to `(agentId, botKind)` for any non-project bot
   * (Monitor, Reporter, Custom Subordinate, or External Bot). Attaches to an existing non-revoked device so no
   * synthetic device row leaks into `/api/v1/devices`, and revokes older active tokens for the same `agentId`.
   */
  async issueBotToken(
    by: Principal,
    opts: { agentId: string; botKind: Exclude<BotKind, 'chief' | 'project'>; deviceId?: string | undefined; tx?: Tx | undefined },
    tx?: Tx,
  ): Promise<{ token: string; tokenId: string; deviceId: string }> {
    const t = this.now()
    const tok = this.mintToken()
    const tokenId = newId('tok')
    const run = async (c: Tx): Promise<string> => {
      let devId: string | undefined
      if (opts.deviceId) {
        const hit = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE id=$1 AND revoked_at IS NULL`,
          [opts.deviceId],
        )).rows[0]
        if (hit) devId = hit.id
      }
      if (!devId && by.kind === 'token') {
        devId = by.deviceId
      }
      if (!devId) {
        const existing = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY (node_hello IS NOT NULL) DESC, created_at ASC LIMIT 1`,
        )).rows[0]
        if (existing) {
          devId = existing.id
        } else {
          devId = 'dev_bot_internal'
          await c.query(
            `INSERT INTO devices(id, name, platform, info, created_at) VALUES ($1, 'Bot Internal', 'linux', '{"internal":true}', $2)
               ON CONFLICT (id) DO UPDATE SET revoked_at=NULL, revoked_reason=NULL`,
            [devId, t],
          )
        }
      }
      await c.query(
        `UPDATE device_tokens SET revoked_at=$2, revoked_reason='rotated'
          WHERE agent_scope=true
            AND agent_id=$1
            AND revoked_at IS NULL
            AND id NOT IN (SELECT active_executor_token_id FROM bots WHERE id=$1 AND active_executor_token_id IS NOT NULL)
            AND id NOT IN (SELECT mcp_token_id FROM bot_external_connectors WHERE bot_id=$1 AND mcp_token_id IS NOT NULL)`,
        [opts.agentId, t],
      )
      await c.query(
        `INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, bot_kind) VALUES ($1,$2,'client',$3,$4,$5,'read',true,$6,$7)`,
        [tokenId, devId, tok.hash, tok.prefix, t, opts.agentId, opts.botKind],
      )
      return devId
    }
    const existingTx = tx ?? opts.tx
    const deviceId = existingTx ? await run(existingTx) : await this.db.tx(run)
    return { token: tok.raw, tokenId, deviceId }
  }

  /** Issue or rotate a Monitor Bot (`monitor`) token. */
  async issueMonitorBotToken(by: Principal, agentId: string): Promise<{ token: string; tokenId: string; deviceId: string }> {
    return this.issueBotToken(by, { agentId, botKind: 'monitor' })
  }

  /** Issue or rotate a Reporter Bot (`reporter`) token. */
  async issueReporterBotToken(by: Principal, agentId: string): Promise<{ token: string; tokenId: string; deviceId: string }> {
    return this.issueBotToken(by, { agentId, botKind: 'reporter' })
  }

  /** Issue or rotate a Custom Subordinate Bot (`custom`) token. */
  async issueCustomBotToken(
    by: Principal,
    opts: { agentId: string; deviceId?: string | undefined; tx?: Tx | undefined },
    tx?: Tx,
  ): Promise<{ token: string; tokenId: string; deviceId: string }> {
    return this.issueBotToken(by, { ...opts, botKind: 'custom' }, tx)
  }

  /** Issue or rotate an External Bot (`external`) token. */
  async issueExternalBotToken(
    by: Principal,
    opts: { agentId: string; deviceId?: string | undefined; tx?: Tx | undefined },
    tx?: Tx,
  ): Promise<{ token: string; tokenId: string; deviceId: string }> {
    return this.issueBotToken(by, { ...opts, botKind: 'external' }, tx)
  }

  /** Revoke every active agent-scoped token bound to a specific bot `agentId` (e.g. when deleting a Bot). */
  async revokeAgentTokens(agentId: string, reason = 'bot_deleted'): Promise<number> {
    const r = await this.db.query(
      `UPDATE device_tokens SET revoked_at=$2, revoked_reason=$3 WHERE agent_scope=true AND agent_id=$1 AND revoked_at IS NULL`,
      [agentId, this.now(), reason],
    )
    return r.rowCount ?? 0
  }

  /** Revoke one specific token by `tokenId` (e.g. when a Bot switches away from a previous isolated executor). */
  async revokeTokenById(tokenId: string, reason = 'executor_switched'): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE device_tokens SET revoked_at=$2, revoked_reason=$3 WHERE id=$1 AND revoked_at IS NULL`,
      [tokenId, this.now(), reason],
    )
    return (r.rowCount ?? 0) > 0
  }

  /**
   * Issue an independent revocable agent-scoped bearer token for a Bot's isolated executor (`claude` / `codex`).
   * - Strictly preserves Batch 1 Gate 1: Chief gets `bot_kind='chief'` (`agent_id=null`), Project Bot gets
   *   `bot_kind='project'` + `project_id`, Custom/Monitor/Reporter/External get `agent_id=botId` + `bot_kind`.
   * - Only revokes `previousTokenId` when provided (never clobbers unrelated runtime tokens, while `revokeAgentTokens`
   *   on Bot deletion still revokes EVERY active token for that Bot immediately).
   */
  async issueExecutorBotToken(opts: {
    botId: string
    botKind: BotKind
    deviceId?: string | null | undefined
    projectId?: string | null | undefined
    previousTokenId?: string | undefined
  }): Promise<{ token: string; tokenId: string; deviceId: string }> {
    const t = this.now()
    const tok = this.mintToken()
    const tokenId = newId('tok')
    const deviceId = await this.db.tx(async (c) => {
      let devId: string | undefined
      if (opts.deviceId) {
        const hit = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE id=$1 AND revoked_at IS NULL`,
          [opts.deviceId],
        )).rows[0]
        if (hit) devId = hit.id
      }
      if (!devId) {
        const existing = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY (node_hello IS NOT NULL) DESC, created_at ASC LIMIT 1`,
        )).rows[0]
        if (existing) {
          devId = existing.id
        } else {
          devId = 'dev_bot_internal'
          await c.query(
            `INSERT INTO devices(id, name, platform, info, created_at) VALUES ($1, 'Bot Internal', 'linux', '{"internal":true}', $2)
               ON CONFLICT (id) DO UPDATE SET revoked_at=NULL, revoked_reason=NULL`,
            [devId, t],
          )
        }
      }
      if (opts.previousTokenId) {
        await c.query(
          `UPDATE device_tokens SET revoked_at=$2, revoked_reason='executor_rotated' WHERE id=$1 AND revoked_at IS NULL`,
          [opts.previousTokenId, t],
        )
      }
      const agentIdCol = opts.botKind === 'chief' ? null : opts.botId
      const projectIdCol = opts.botKind === 'project' ? (opts.projectId ?? null) : null
      await c.query(
        `INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, project_id, bot_kind)
         VALUES ($1,$2,'client',$3,$4,$5,'read',true,$6,$7,$8)`,
        [tokenId, devId, tok.hash, tok.prefix, t, agentIdCol, projectIdCol, opts.botKind],
      )
      return devId
    })
    return { token: tok.raw, tokenId, deviceId }
  }

  /**
   * Issue or rotate an agent-scoped read token hard-bound to `(agentId, projectId)` for a Managed Project's Project Bot.
   * Revokes any prior active tokens for the same `agentId` or `projectId`.
   * Accepts an optional outer `tx` so callers can bind token issuance atomically with project/policy updates.
   */
  async issueProjectBotToken(
    by: Principal,
    opts: { agentId: string; projectId: string; deviceId?: string | undefined; tx?: Tx | undefined },
    tx?: Tx,
  ): Promise<{ token: string; tokenId: string; deviceId: string }> {
    const t = this.now()
    const tok = this.mintToken()
    const tokenId = newId('tok')
    const run = async (c: Tx): Promise<string> => {
      let devId: string | undefined
      if (opts.deviceId) {
        const hit = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE id=$1 AND revoked_at IS NULL`,
          [opts.deviceId],
        )).rows[0]
        if (hit) devId = hit.id
      }
      if (!devId && by.kind === 'token') {
        devId = by.deviceId
      }
      if (!devId) {
        const existing = (await c.query<{ id: string }>(
          `SELECT id FROM devices WHERE revoked_at IS NULL ORDER BY (node_hello IS NOT NULL) DESC, created_at ASC LIMIT 1`,
        )).rows[0]
        if (existing) {
          devId = existing.id
        } else {
          devId = 'dev_project_bot_internal'
          await c.query(
            `INSERT INTO devices(id, name, platform, info, created_at) VALUES ($1, 'Project Bot Internal', 'linux', '{"internal":true}', $2)
               ON CONFLICT (id) DO UPDATE SET revoked_at=NULL, revoked_reason=NULL`,
            [devId, t],
          )
        }
      }
      await c.query(
        `UPDATE device_tokens SET revoked_at=$3, revoked_reason='rotated'
          WHERE agent_scope=true
            AND (agent_id=$1 OR project_id=$2)
            AND revoked_at IS NULL
            AND id NOT IN (SELECT active_executor_token_id FROM bots WHERE (id=$1 OR project_id=$2) AND active_executor_token_id IS NOT NULL)
            AND id NOT IN (SELECT mcp_token_id FROM bot_external_connectors WHERE bot_id=$1 AND mcp_token_id IS NOT NULL)`,
        [opts.agentId, opts.projectId, t],
      )
      await c.query(
        `INSERT INTO device_tokens(id, device_id, role, hash, prefix, issued_at, scope, agent_scope, agent_id, project_id, bot_kind)
         VALUES ($1,$2,'client',$3,$4,$5,'read',true,$6,$7,'project')`,
        [tokenId, devId, tok.hash, tok.prefix, t, opts.agentId, opts.projectId],
      )
      return devId
    }
    const existingTx = tx ?? opts.tx
    const deviceId = existingTx ? await run(existingTx) : await this.db.tx(run)
    return { token: tok.raw, tokenId, deviceId }
  }

  async revokeProjectBotTokens(projectId: string, reason = 'project_bot_disabled'): Promise<number> {
    const r = await this.db.query(
      `UPDATE device_tokens SET revoked_at=$2, revoked_reason=$3 WHERE project_id=$1 AND revoked_at IS NULL`,
      [projectId, this.now(), reason],
    )
    return r.rowCount ?? 0
  }

  // ── token verification ──────────────────────────────────────────────────────────────────────────────────────
  private mintToken(): { raw: string; hash: string; prefix: string } {
    const raw = 'aat_' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    return { raw, hash: sha256hex(raw), prefix: raw.slice(0, 8) }
  }

  /**
   * Verify a bearer secret: admin token or device/client token.
   * Valid credentials (admin fast-path and non-revoked/non-expired DB tokens) are verified BEFORE
   * per-IP/global failure lockouts so a looping bad/revoked credential on a shared IP (loopback
   * `127.0.0.1` or reverse proxy) or a global brute-force lock can never lock out legitimate callers.
   */
  async authenticate(secret: string | undefined, ip: string, opts: { allowAgent?: boolean } = {}): Promise<Principal> {
    const ipKey = 'auth:' + ip
    if (!secret || secret.length > 512) {
      this.failures.check(ipKey)
      this.failures.fail(ipKey)
      throw new ProtocolError('E_UNAUTHENTICATED', 'missing or malformed credentials')
    }
    const h = sha256hex(secret)
    if (
      (this.adminHash !== undefined && safeEqual(h, this.adminHash)) ||
      (this.dbAdminHash !== undefined && safeEqual(h, this.dbAdminHash))
    ) {
      return { kind: 'admin' }
    }
    const credKey = authCredKey(h)
    // Fast-reject repeated retries of an already-locked bad/revoked secret without hitting DB or pumping IP/global counters.
    this.failures.check(credKey, { skipGlobal: true })
    const r = await this.db.query<{ id: string; device_id: string; role: Role; scope: TokenScope; agent_scope: boolean; agent_id: string | null; project_id: string | null; bot_kind: BotKind | null; hash: string; expires_at: number | null; revoked_at: number | null; dev_revoked: number | null }>(
      `SELECT t.id, t.device_id, t.role, t.scope, t.agent_scope, t.agent_id, t.project_id, t.bot_kind, t.hash, t.expires_at, t.revoked_at, d.revoked_at AS dev_revoked
         FROM device_tokens t JOIN devices d ON d.id = t.device_id WHERE t.hash = $1`, [h])
    const row = r.rows[0]
    if (!row || !safeEqual(row.hash, h)) { this.recordAuthFailure(ipKey, credKey); throw new ProtocolError('E_UNAUTHENTICATED', 'invalid token') }
    if (row.revoked_at !== null || row.dev_revoked !== null) { this.recordAuthFailure(ipKey, credKey); throw new ProtocolError('E_TOKEN_REVOKED', 'token was revoked') }
    if (row.expires_at !== null && row.expires_at < this.now()) { this.recordAuthFailure(ipKey, credKey); throw new ProtocolError('E_UNAUTHENTICATED', 'token expired') }
    this.failures.ok(credKey)
    const isAgent = row.agent_scope || row.project_id !== null
    // default-deny: an agent-scope (or project-scoped) token is only valid on endpoints that explicitly opt in
    if (isAgent && opts.allowAgent !== true) throw new ProtocolError('E_FORBIDDEN', 'an agent token may only be used on the agent endpoints')
    this.touch(row.id)
    const resolvedBotKind: BotKind | undefined = isAgent
      ? (row.bot_kind ?? (row.project_id !== null ? 'project' : row.agent_id !== null ? 'monitor' : 'chief'))
      : undefined
    return {
      kind: 'token', role: row.role, deviceId: row.device_id, tokenId: row.id, scope: row.scope,
      ...(isAgent ? { agent: true } : {}),
      ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
      ...(row.project_id !== null ? { projectId: row.project_id } : {}),
      ...(resolvedBotKind !== undefined ? { botKind: resolvedBotKind } : {}),
    }
  }

  /**
   * Enforce per-IP/global failure lock and record one failed authentication attempt for `(ipKey, credKey)`.
   * Checking `ipKey` first prevents a locked IP from continuing to increment `globalFails`.
   */
  private recordAuthFailure(ipKey: string, credKey: string): void {
    this.failures.check(ipKey)
    this.failures.fail(credKey, { countGlobal: false })
    this.failures.fail(ipKey)
  }

  /**
   * Rate-limit failed one-shot ticket redemptions (SSE stream tickets and file download tickets).
   * Uses credential-scoped + per-IP failure tracking so a looping expired ticket stops at `maxFailures`
   * without pumping `globalFails` or blocking valid credentials/tickets from the same IP.
   */
  recordTicketFailure(ticket: string, ip: string): void {
    const ipKey = 'ticket:' + ip
    const credKey = ticketCredKey(sha256hex(ticket))
    this.failures.check(credKey, { skipGlobal: true })
    this.failures.check(ipKey)
    this.failures.fail(credKey, { countGlobal: false })
    this.failures.fail(ipKey)
  }

  /** last_used_at is best-effort and written at most once a minute per token. */
  private touch(tokenId: string): void {
    const t = this.now()
    if ((this.lastUsedWrite.get(tokenId) ?? 0) > t - 60_000) return
    this.lastUsedWrite.delete(tokenId)
    this.lastUsedWrite.set(tokenId, t)
    if (this.lastUsedWrite.size > 4_096) {
      for (const [k, ts] of this.lastUsedWrite) {
        if (ts <= t - 60_000) this.lastUsedWrite.delete(k)
      }
      while (this.lastUsedWrite.size > 4_096) {
        const oldest = this.lastUsedWrite.keys().next().value
        if (oldest === undefined) break
        this.lastUsedWrite.delete(oldest)
      }
    }
    this.db.query(`UPDATE device_tokens SET last_used_at=$2 WHERE id=$1`, [tokenId, t]).catch((e: Error) => this.log.warn({ err: e.message }, 'last_used update failed'))
  }

  // ── devices / rename / revoke ──────────────────────────────────────────────────────────────────────────────
  async getDevice(id: string): Promise<DeviceRow | undefined> {
    return (await this.db.query<DeviceRow>(`SELECT id, name, platform, revoked_at, created_at, node_hello, node_rev, info FROM devices WHERE id=$1`, [id])).rows[0]
  }

  /** Rename a non-revoked device and mark `info.customName=true` so future `node.hello` frames preserve the user's label. */
  async renameDevice(by: Principal, deviceId: string, rawName: string): Promise<{ id: string; name: string }> {
    const name = rawName.trim()
    if (!name || name.length > 120) {
      throw new ProtocolError('E_VALIDATION', 'device name must be 1..120 characters')
    }
    const r = await this.db.query<{ id: string; name: string }>(
      `UPDATE devices
          SET name = $2,
              info = COALESCE(info, '{}'::jsonb) || '{"customName":true}'::jsonb
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id, name`,
      [deviceId, name],
    )
    const row = r.rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'device not found or revoked')
    await this.audit(by, 'device.rename', 'device', deviceId, { name: row.name })
    return row
  }

  /** Revoke every token of a device and notify listeners (the link layer closes live sockets with `node.auth.revoked`). */
  async revokeDevice(by: Principal, deviceId: string, reason = 'revoked by user'): Promise<boolean> {
    const t = this.now()
    const r = await this.db.tx(async (c) => {
      const d = await c.query(`UPDATE devices SET revoked_at=$2, revoked_reason=$3 WHERE id=$1 AND revoked_at IS NULL`, [deviceId, t, reason])
      await c.query(`UPDATE device_tokens SET revoked_at=$2, revoked_reason=$3 WHERE device_id=$1 AND revoked_at IS NULL`, [deviceId, t, reason])
      await c.query(`UPDATE leases SET released_at=$2, release_reason='revoked' WHERE device_id=$1 AND released_at IS NULL`, [deviceId, t])
      return (d.rowCount ?? 0) > 0
    })
    await this.audit(by, 'device.revoke', 'device', deviceId, { reason })
    this.log.info({ deviceId, changed: r }, 'device revoked')
    for (const l of this.listeners) { try { l(deviceId, 'revoked') } catch (e) { this.log.error({ err: (e as Error).message }, 'revoke listener failed') } }
    return r
  }

  async audit(by: Principal, action: string, targetKind: string | null, targetId: string | null, details: Record<string, unknown> = {}, forceKind?: 'system'): Promise<void> {
    const kind = forceKind ?? (by.kind === 'admin' ? 'admin' : 'device')
    try {
      await this.db.query(
        `INSERT INTO audit_log(at, actor_kind, actor_id, action, target_kind, target_id, details) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [this.now(), kind, by.kind === 'token' ? by.deviceId : null, action, targetKind, targetId, JSON.stringify(details)])
    } catch (e) { this.log.error({ err: (e as Error).message, action }, 'audit write failed') }
  }

  /** Delete pairing codes that expired more than `retentionMs` ago (used or not). Returns the number removed. */
  async purgeExpired(retentionMs = 24 * 3600_000): Promise<number> {
    const r = await this.db.query(`DELETE FROM pairing_codes WHERE expires_at < $1`, [this.now() - retentionMs])
    return r.rowCount ?? 0
  }
}
