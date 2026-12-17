/** Own durable source ingestion & connector credential store. Transaction/source lock makes batch replays atomic. */
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { ProtocolError, issuesOf, type JsonValue } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { SecretVault } from './secrets.ts'
import {
  CreateSource,
  PatchSource,
  EventBatch,
  HeartbeatInput,
  PushEventItem,
  sourceView,
  inferPlacement,
  inferProvider,
  type ConnectorState,
  type SourceRow,
  type SourceSubject,
  type SourceView,
  type SourceViewContext,
  CatalogInput,
  Monitoring,
} from './types.ts'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const issueToken = () => 'aai_' + randomBytes(32).toString('base64url')

export async function purgeExpiredSources(
  db: Db,
  now = Date.now(),
): Promise<number> {
  return (
    (
      await db.query(
        `DELETE FROM source_events e USING information_sources s WHERE e.source_id=s.id AND e.received_at < $1 - s.retention_days::bigint*86400000`,
        [now],
      )
    ).rowCount ?? 0
  )
}

function cleanSecretInput(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    out[k] = v
  }
  return out
}

export class SourcesService {
  readonly db: Db
  readonly vault: SecretVault
  viewCtx?: SourceViewContext

  constructor(db: Db, opts?: { vault?: SecretVault; viewCtx?: SourceViewContext }) {
    this.db = db
    this.vault = opts?.vault ?? SecretVault.ephemeral()
    this.viewCtx = opts?.viewCtx
  }

  decryptSecret(row: Pick<SourceRow, 'connector_secret_enc'>): Record<string, unknown> {
    if (!row.connector_secret_enc) return {}
    try {
      return this.vault.decryptJson(row.connector_secret_enc)
    } catch {
      return {}
    }
  }

  async getRow(id: string): Promise<SourceRow> {
    const r = await this.db.query<SourceRow>(
      `SELECT * FROM information_sources WHERE id=$1`,
      [id],
    )
    if (!r.rows[0]) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return r.rows[0]
  }

  async listActiveCloud(): Promise<SourceRow[]> {
    return (
      await this.db.query<SourceRow>(
        `SELECT * FROM information_sources WHERE placement='cloud' AND paused=false ORDER BY created_at ASC`,
      )
    ).rows
  }

  async listByDevice(deviceId: string): Promise<SourceRow[]> {
    return (
      await this.db.query<SourceRow>(
        `SELECT * FROM information_sources WHERE placement='local_device' AND device_id=$1 ORDER BY created_at ASC`,
        [deviceId],
      )
    ).rows
  }

  async remove(id: string): Promise<{ ok: true; deviceId?: string | null }> {
    return this.db.tx(async (c) => {
      const source = await c.query<{ id: string; device_id: string | null }>(
        'SELECT id, device_id FROM information_sources WHERE id=$1 FOR UPDATE',
        [id],
      )
      if (!source.rowCount) {
        throw new ProtocolError('E_NOT_FOUND', 'source not found')
      }
      const deviceId = source.rows[0]!.device_id
      await c.query('DELETE FROM source_events WHERE source_id=$1', [id])
      await c.query('DELETE FROM source_event_receipts WHERE source_id=$1', [id])
      await c.query('DELETE FROM source_subject_catalog WHERE source_id=$1', [id])
      await c.query('DELETE FROM information_sources WHERE id=$1', [id])
      return { ok: true, ...(deviceId ? { deviceId } : {}) }
    })
  }

  async list(): Promise<SourceView[]> {
    const now = Date.now()
    return (
      await this.db.query<SourceRow>(
        `SELECT s.*, (SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id) event_count,(SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id AND e.received_at >= $1) events_24h FROM information_sources s ORDER BY s.created_at DESC,s.id`,
        [now - 86400000],
      )
    ).rows.map((r) => sourceView(r, now, this.viewCtx))
  }

  async get(id: string): Promise<SourceView> {
    const now = Date.now()
    const r = await this.db.query<SourceRow>(
      `SELECT s.*, (SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id) event_count,(SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id AND e.received_at >= $2) events_24h FROM information_sources s WHERE s.id=$1`,
      [id, now - 86400000],
    )
    if (!r.rows[0]) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return sourceView(r.rows[0], now, this.viewCtx)
  }

  async create(raw: unknown): Promise<{ source: SourceView; token: string }> {
    const a = CreateSource.parse(raw)
    const now = Date.now()
    const id = 'src_' + randomBytes(12).toString('base64url')
    const token = issueToken()
    const provider = inferProvider(a.kind, a.connectionMode, a.provider)
    const placement = a.placement ?? inferPlacement(a.connectionMode, provider)
    const cleanedSecret = a.connectorSecret ? cleanSecretInput(a.connectorSecret) : {}
    const secretEnc = Object.keys(cleanedSecret).length > 0 ? this.vault.encryptJson(cleanedSecret) : null
    const initialState: ConnectorState = {
      status: placement === 'cloud' ? 'connecting' : 'idle',
      ...(typeof a.connectorConfig?.accountLabel === 'string' ? { accountLabel: a.connectorConfig.accountLabel } : {}),
    }

    const r = (
      await this.db.query<SourceRow>(
        `INSERT INTO information_sources(
           id, kind, name, retention_days, stale_after_minutes, cloud_analysis,
           token_hash, created_at, updated_at, token_issued_at,
           connection_mode, monitoring, placement, provider, device_id,
           connector_config, connector_secret_enc, connector_state
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$8,$9,$10::jsonb,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
         RETURNING *`,
        [
          id,
          a.kind,
          a.name,
          a.retentionDays,
          a.staleAfterMinutes,
          a.cloudAnalysis,
          hash(token),
          now,
          a.connectionMode,
          JSON.stringify(a.monitoring),
          placement,
          provider,
          a.deviceId ?? null,
          JSON.stringify(a.connectorConfig ?? {}),
          secretEnc,
          JSON.stringify(initialState),
        ],
      )
    ).rows[0]!

    // Seed catalog with explicitly selected targets so UI & bridges immediately see them.
    if (a.monitoring.targets.length > 0) {
      for (const t of a.monitoring.targets) {
        await this.db.query(
          'INSERT INTO source_subject_catalog(source_id,subject_id,kind,label,discovered_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [id, t.id, t.kind, t.label, now],
        )
      }
    }

    return { source: sourceView(r, now, this.viewCtx), token }
  }

  async patch(id: string, raw: unknown): Promise<SourceView> {
    const a = PatchSource.parse(raw)
    await this.db.tx(async (c) => {
      const prev = (
        await c.query<SourceRow>('SELECT * FROM information_sources WHERE id=$1 FOR UPDATE', [id])
      ).rows[0]
      if (!prev) throw new ProtocolError('E_NOT_FOUND', 'source not found')

      let nextSecretEnc = prev.connector_secret_enc ?? null
      let clearAuthError = false
      if (a.connectorSecret) {
        const merged = {
          ...this.decryptSecret(prev),
          ...cleanSecretInput(a.connectorSecret),
        }
        nextSecretEnc = Object.keys(merged).length > 0 ? this.vault.encryptJson(merged) : null
        clearAuthError = true
      }

      const nextConfig = a.connectorConfig
        ? { ...(prev.connector_config ?? {}), ...a.connectorConfig }
        : (prev.connector_config ?? {})

      const nextMode = a.connectionMode ?? prev.connection_mode
      const nextProvider = a.provider ?? prev.provider ?? inferProvider(prev.kind, nextMode)
      const nextPlacement = a.placement ?? (a.connectionMode || a.provider ? inferPlacement(nextMode, nextProvider) : (prev.placement ?? inferPlacement(nextMode, nextProvider)))
      const nextDeviceId = a.deviceId === undefined ? (prev.device_id ?? null) : a.deviceId

      await c.query(
        `UPDATE information_sources
         SET name=COALESCE($2,name),
             paused=COALESCE($3,paused),
             retention_days=COALESCE($4,retention_days),
             stale_after_minutes=COALESCE($5,stale_after_minutes),
             cloud_analysis=COALESCE($6,cloud_analysis),
             updated_at=$7,
             connection_mode=$8,
             monitoring=COALESCE($9::jsonb,monitoring),
             placement=$10,
             provider=$11,
             device_id=$12,
             connector_config=$13::jsonb,
             connector_secret_enc=$14,
             error_code=CASE WHEN $15 THEN NULL ELSE error_code END
         WHERE id=$1`,
        [
          id,
          a.name ?? null,
          a.paused ?? null,
          a.retentionDays ?? null,
          a.staleAfterMinutes ?? null,
          a.cloudAnalysis ?? null,
          Date.now(),
          nextMode,
          a.monitoring ? JSON.stringify(a.monitoring) : null,
          nextPlacement,
          nextProvider,
          nextDeviceId,
          JSON.stringify(nextConfig),
          nextSecretEnc,
          clearAuthError,
        ],
      )
    })
    return this.get(id)
  }

  async updateConnectorState(
    id: string,
    patch: Partial<ConnectorState>,
    opts?: { errorCode?: string | null; touchHeartbeat?: boolean },
  ): Promise<ConnectorState> {
    return this.db.tx(async (c) => {
      const prev = (
        await c.query<{ connector_state: ConnectorState | null }>(
          'SELECT connector_state FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!prev) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      const base: ConnectorState = prev.connector_state && typeof prev.connector_state === 'object' ? prev.connector_state : {}
      const merged: ConnectorState = {
        ...base,
        ...patch,
        ...(patch.cursors ? { cursors: { ...(base.cursors ?? {}), ...patch.cursors } } : {}),
      }
      const now = Date.now()
      await c.query(
        `UPDATE information_sources
         SET connector_state=$2::jsonb,
             updated_at=$3,
             last_heartbeat_at=CASE WHEN $4 THEN $3 ELSE last_heartbeat_at END,
             error_code=CASE WHEN $5 THEN $6 ELSE error_code END
         WHERE id=$1`,
        [
          id,
          JSON.stringify(merged),
          now,
          Boolean(opts?.touchHeartbeat),
          opts?.errorCode !== undefined,
          opts?.errorCode ?? null,
        ],
      )
      return merged
    })
  }

  async config(id: string) {
    const source = await this.get(id)
    return {
      protocolVersion: '1',
      sourceId: id,
      sourceName: source.name,
      kind: source.kind,
      connectionMode: source.connectionMode,
      placement: source.placement,
      provider: source.provider,
      cloudAnalysis: source.cloudAnalysis,
      monitoring: source.monitoring,
      paused: source.paused,
      updatedAt: source.updatedAt,
      endpoints: {
        config: '/api/v1/ingest/config',
        catalog: '/api/v1/ingest/catalog',
        push: '/api/v1/ingest/push',
        events: '/api/v1/ingest/events',
        import: '/api/v1/ingest/import',
        heartbeat: '/api/v1/ingest/heartbeat',
      },
      limits: {
        maxEventsPerBatch: 500,
        maxTextChars: 100000,
        maxBodyBytes: 2097152,
        maxCatalogSubjects: 2000,
      },
    }
  }

  async catalog(id: string) {
    await this.get(id)
    return {
      subjects: (
        await this.db.query<{ id: string; kind: string; label: string }>(
          'SELECT subject_id AS id,kind,label FROM source_subject_catalog WHERE source_id=$1 ORDER BY discovered_at,subject_id',
          [id],
        )
      ).rows,
    }
  }

  async publishCatalog(id: string, raw: unknown) {
    const a = CatalogInput.parse(raw)
    return this.db.tx(async (c) => {
      const source = (
        await c.query<SourceRow>(
          'SELECT * FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!source) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      if (source.paused) {
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      }
      const now = Date.now()
      // One upsert for the whole catalog; unchanged subjects are not rewritten (bridges republish every poll).
      // A later duplicate id in the batch wins, as the old per-row loop did.
      const latest = new Map(a.subjects.map((subject) => [subject.id, subject]))
      if (latest.size > 0) {
        const subjects = [...latest.values()]
        await c.query(
          `INSERT INTO source_subject_catalog(source_id,subject_id,kind,label,discovered_at)
           SELECT $1, x.subject_id, x.kind, x.label, $5 FROM unnest($2::text[], $3::text[], $4::text[]) AS x(subject_id, kind, label)
           ON CONFLICT(source_id,subject_id) DO UPDATE SET kind=EXCLUDED.kind,label=EXCLUDED.label
            WHERE (source_subject_catalog.kind, source_subject_catalog.label) IS DISTINCT FROM (EXCLUDED.kind, EXCLUDED.label)`,
          [id, subjects.map((x) => x.id), subjects.map((x) => x.kind), subjects.map((x) => x.label), now],
        )
      }
      const count = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int n FROM source_subject_catalog WHERE source_id=$1',
          [id],
        )
      ).rows[0]!.n
      if (count > 2000) {
        throw new ProtocolError('E_VALIDATION', 'catalog limit exceeded')
      }
      return { ok: true, discovered: a.subjects.length }
    })
  }

  async rotate(id: string): Promise<{ token: string; issuedAt: number }> {
    const token = issueToken()
    const issuedAt = Date.now()
    const r = await this.db.query(
      `UPDATE information_sources SET token_hash=$2,token_issued_at=$3,updated_at=$3 WHERE id=$1`,
      [id, hash(token), issuedAt],
    )
    if (!r.rowCount) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return { token, issuedAt }
  }

  async tokenSource(token: string | undefined): Promise<string> {
    if (!token || token.length > 256) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    }
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM information_sources WHERE token_hash=$1`,
      [hash(token)],
    )
    if (!r.rows[0]) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    }
    return r.rows[0].id
  }

  async ingest(
    id: string,
    raw: unknown,
    opts?: { onConflict?: 'error' | 'update' },
  ): Promise<{
    accepted: number
    duplicates: number
    filtered: number
    sourceId: string
    receivedAt: number
  }> {
    const a = EventBatch.parse(raw)
    const onConflict = opts?.onConflict ?? 'error'
    const receivedAt = Date.now()
    return this.db.tx(async (c) => {
      const source = (
        await c.query<SourceRow>(
          'SELECT * FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!source) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      if (source.paused) {
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      }
      const monitoring = Monitoring.parse(source.monitoring)
      if (monitoring.mode === 'selected' && a.events.some((e) => !e.subject)) {
        throw new ProtocolError(
          'E_VALIDATION',
          'subject required for configured monitoring',
          {
            issues: [
              {
                path: 'events.subject',
                code: 'E_SUBJECT_REQUIRED',
                message: 'include stable subject identity',
              },
            ],
          },
        )
      }
      const active = new Map(
        monitoring.targets.filter((t) => t.enabled).map((t) => [t.id, t.kind]),
      )
      let filtered = 0
      let accepted = 0
      let duplicates = 0
      let last = 0
      // Set-based ingest (one statement per table instead of 2-3 round trips per event); batch order is kept so
      // source_events ids still follow the bridge's order. Duplicate and conflict semantics match the per-row version.
      type Kept = { e: (typeof a.events)[number]; h: string; at: number }
      let kept: Kept[] = []
      for (const e of a.events) {
        if (monitoring.mode === 'selected' && active.get(e.subject!.id) !== e.subject!.kind) {
          filtered++
          continue
        }
        const { subject: _subject, ...payload } = e
        kept.push({ e, h: hash(JSON.stringify(payload)), at: Date.parse(e.occurredAt) })
      }
      if (onConflict === 'update' && kept.length > 1) {
        // Collapse duplicate externalIds within the same connector batch (last-write-wins) so an edited or
        // duplicated message across paginated pages never fails the batch with E_CONFLICT.
        const lastIdxById = new Map<string, number>()
        for (let i = 0; i < kept.length; i++) {
          lastIdxById.set(kept[i]!.e.externalId, i)
        }
        if (lastIdxById.size < kept.length) {
          const deduped: Kept[] = []
          for (let i = 0; i < kept.length; i++) {
            const k = kept[i]!
            if (lastIdxById.get(k.e.externalId) === i) {
              deduped.push(k)
            } else {
              duplicates++
              last = Math.max(last, k.at)
            }
          }
          kept = deduped
        }
      }
      if (kept.length > 0) {
        const claimedRows = (await c.query<{ external_id: string }>(
          `INSERT INTO source_event_receipts(source_id,external_id,payload_hash,subject_id)
           SELECT $1, x.external_id, x.payload_hash, x.subject_id
             FROM unnest($2::text[], $3::text[], $4::text[]) WITH ORDINALITY AS x(external_id, payload_hash, subject_id, ord)
            ORDER BY x.ord
           ON CONFLICT DO NOTHING RETURNING external_id`,
          [id, kept.map((k) => k.e.externalId), kept.map((k) => k.h), kept.map((k) => k.e.subject?.id ?? null)],
        )).rows
        const claimable = new Set(claimedRows.map((r) => r.external_id))
        const fresh: Kept[] = []
        const repeat: Kept[] = []
        for (const k of kept) {
          if (claimable.delete(k.e.externalId)) fresh.push(k)
          else repeat.push(k)
        }
        const receiptUpdates: Kept[] = []
        const eventUpdates: Kept[] = []
        if (repeat.length > 0) {
          const stored = new Map((await c.query<{ external_id: string; payload_hash: string; subject_id: string | null }>(
            'SELECT external_id,payload_hash,subject_id FROM source_event_receipts WHERE source_id=$1 AND external_id = ANY($2::text[])',
            [id, [...new Set(repeat.map((k) => k.e.externalId))]],
          )).rows.map((r) => [r.external_id, r]))
          for (const k of repeat) {
            const row = stored.get(k.e.externalId)
            const subjectMismatch = Boolean(row?.subject_id && row.subject_id !== k.e.subject?.id)
            const hashMismatch = row?.payload_hash !== k.h
            if (hashMismatch || subjectMismatch) {
              if (onConflict === 'error') {
                throw new ProtocolError('E_CONFLICT', 'external event id has different content', { externalId: k.e.externalId })
              }
              // Managed connector sync: tolerate edits, card updates, chat renames, or multi-label duplicates.
              // Update content in-place only when the subject matches (or was null); keep original attribution on cross-subject duplicates.
              if (hashMismatch && !subjectMismatch) {
                receiptUpdates.push(k)
                eventUpdates.push(k)
              }
            }
            duplicates++
            last = Math.max(last, k.at)
          }
        }
        if (fresh.length > 0) {
          const insertedRows = (await c.query<{ external_id: string }>(
            `INSERT INTO source_events(source_id,external_id,payload_hash,occurred_at,received_at,kind,actor,conversation,title,text,subject_id,subject_kind,subject_label)
             SELECT $1, x.external_id, x.payload_hash, x.occurred_at, $2, x.kind, x.actor, x.conversation, x.title, x.text, x.subject_id, x.subject_kind, x.subject_label
               FROM unnest($3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[])
                    WITH ORDINALITY AS x(external_id, payload_hash, occurred_at, kind, actor, conversation, title, text, subject_id, subject_kind, subject_label, ord)
              ORDER BY x.ord
             ON CONFLICT(source_id,external_id) DO NOTHING RETURNING external_id`,
            [
              id, receivedAt,
              fresh.map((k) => k.e.externalId), fresh.map((k) => k.h), fresh.map((k) => k.at),
              fresh.map((k) => k.e.kind), fresh.map((k) => k.e.actor), fresh.map((k) => k.e.conversation),
              fresh.map((k) => k.e.title), fresh.map((k) => k.e.text),
              fresh.map((k) => k.e.subject?.id ?? null), fresh.map((k) => k.e.subject?.kind ?? null), fresh.map((k) => k.e.subject?.label ?? null),
            ],
          )).rows
          const inserted = new Set(insertedRows.map((r) => r.external_id))
          const existing = fresh.filter((k) => !inserted.has(k.e.externalId))
          const storedEvents = existing.length === 0 ? new Map<string, string>() : new Map((await c.query<{ external_id: string; payload_hash: string }>(
            'SELECT external_id,payload_hash FROM source_events WHERE source_id=$1 AND external_id = ANY($2::text[])',
            [id, existing.map((k) => k.e.externalId)],
          )).rows.map((r) => [r.external_id, r.payload_hash]))
          for (const k of fresh) {
            if (inserted.has(k.e.externalId)) accepted++
            else if (storedEvents.get(k.e.externalId) !== k.h) {
              if (onConflict === 'error') {
                throw new ProtocolError('E_CONFLICT', 'external event id has different content', { externalId: k.e.externalId })
              }
              eventUpdates.push(k)
              duplicates++
            } else duplicates++
            last = Math.max(last, k.at)
          }
        }
        if (receiptUpdates.length > 0) {
          await c.query(
            `UPDATE source_event_receipts r
                SET payload_hash = x.payload_hash,
                    subject_id = COALESCE(r.subject_id, x.subject_id)
               FROM unnest($2::text[], $3::text[], $4::text[]) AS x(external_id, payload_hash, subject_id)
              WHERE r.source_id = $1 AND r.external_id = x.external_id`,
            [
              id,
              receiptUpdates.map((k) => k.e.externalId),
              receiptUpdates.map((k) => k.h),
              receiptUpdates.map((k) => k.e.subject?.id ?? null),
            ],
          )
        }
        if (eventUpdates.length > 0) {
          await c.query(
            `UPDATE source_events e
                SET payload_hash = x.payload_hash,
                    kind = x.kind,
                    actor = x.actor,
                    conversation = x.conversation,
                    title = x.title,
                    text = x.text,
                    subject_kind = COALESCE(x.subject_kind, e.subject_kind),
                    subject_label = COALESCE(x.subject_label, e.subject_label)
               FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
                    AS x(external_id, payload_hash, kind, actor, conversation, title, text, subject_kind, subject_label)
              WHERE e.source_id = $1 AND e.external_id = x.external_id`,
            [
              id,
              eventUpdates.map((k) => k.e.externalId),
              eventUpdates.map((k) => k.h),
              eventUpdates.map((k) => k.e.kind),
              eventUpdates.map((k) => k.e.actor),
              eventUpdates.map((k) => k.e.conversation),
              eventUpdates.map((k) => k.e.title),
              eventUpdates.map((k) => k.e.text),
              eventUpdates.map((k) => k.e.subject?.kind ?? null),
              eventUpdates.map((k) => k.e.subject?.label ?? null),
            ],
          )
        }
      }
      await c.query(
        `UPDATE information_sources
         SET last_received_at=$2,
             last_event_at=CASE WHEN $3::bigint > 0 THEN GREATEST(COALESCE(last_event_at,0),$3::bigint) ELSE last_event_at END,
             error_code=NULL,
             updated_at=$2
         WHERE id=$1`,
        [id, receivedAt, last],
      )
      return { accepted, duplicates, filtered, sourceId: id, receivedAt }
    })
  }

  /**
   * Ergonomic custom ingest push: accepts a single event object or `{ events: [...] }` with sensible defaults
   * (`kind: 'message'`, `occurredAt: now`, auto `externalId`, optional `subject` resolution, auto catalog discovery,
   * and optional `dryRun` validation) while preserving strict server-side monitoring scope & pause enforcement.
   */
  async push(
    id: string,
    raw: unknown,
    opts?: { idempotencyKey?: string; dryRun?: boolean; now?: number },
  ): Promise<{
    ok: true
    dryRun?: true
    accepted?: number
    duplicates?: number
    filtered?: number
    wouldAccept?: number
    wouldFilter?: number
    monitoringMode?: 'all' | 'selected'
    sourceId: string
    receivedAt: number
    eventIds: string[]
    discoveredSubjects: number
    resolvedSubjects?: SourceSubject[]
    hint?: string
  }> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProtocolError('E_VALIDATION', 'push payload must be a JSON object', {
        hint: 'Minimum payload: { "text": "message content" } or { "events": [{ "text": "..." }] }.',
      })
    }
    const rawObj = raw as Record<string, unknown>
    const dryRun = Boolean(opts?.dryRun || rawObj['dryRun'] === true)
    const now = opts?.now ?? Date.now()

    let rawItems: unknown[]
    if ('events' in rawObj) {
      const extraKeys = Object.keys(rawObj).filter((k) => k !== 'events' && k !== 'dryRun')
      if (extraKeys.length > 0) {
        throw new ProtocolError('E_VALIDATION', `unexpected top-level field(s): ${extraKeys.join(', ')}`)
      }
      if (!Array.isArray(rawObj['events']) || rawObj['events'].length < 1 || rawObj['events'].length > 500) {
        throw new ProtocolError('E_VALIDATION', 'events must be an array of 1 to 500 items')
      }
      rawItems = rawObj['events']
    } else {
      const single = { ...rawObj }
      delete single['dryRun']
      rawItems = [single]
    }

    const row = await this.getRow(id)
    if (row.paused) {
      throw new ProtocolError('E_FORBIDDEN', 'source is paused')
    }
    const monitoring = Monitoring.parse(row.monitoring)
    const enabledTargets = monitoring.targets.filter((t) => t.enabled)
    const targetById = new Map(monitoring.targets.map((t) => [t.id, t]))
    const activeMap = new Map(enabledTargets.map((t) => [t.id, t.kind]))

    const parseOccurredAt = (v: string | number | undefined): string => {
      if (v === undefined) return new Date(now).toISOString()
      if (typeof v === 'number') {
        const ms = v > 1e12 ? Math.floor(v) : Math.floor(v * 1000)
        if (!Number.isFinite(ms) || ms < 0 || ms > 253402300799000) {
          throw new ProtocolError('E_VALIDATION', 'occurredAt timestamp out of range')
        }
        return new Date(ms).toISOString()
      }
      if (/^\d{9,16}$/.test(v)) {
        const num = Number(v)
        const ms = num > 1e12 ? Math.floor(num) : Math.floor(num * 1000)
        if (!Number.isFinite(ms) || ms < 0 || ms > 253402300799000) {
          throw new ProtocolError('E_VALIDATION', 'occurredAt timestamp out of range')
        }
        return new Date(ms).toISOString()
      }
      const ms = Date.parse(v)
      if (!Number.isFinite(ms)) {
        throw new ProtocolError('E_VALIDATION', 'invalid occurredAt timestamp', {
          issues: [
            {
              path: 'occurredAt',
              code: 'custom',
              message: 'Use ISO-8601 (e.g. 2026-12-03T10:00:00+08:00), Unix seconds/ms, or omit to use server time.',
            },
          ],
        })
      }
      if (ms < 0 || ms > 253402300799000) {
        throw new ProtocolError('E_VALIDATION', 'occurredAt timestamp out of range')
      }
      return new Date(ms).toISOString()
    }

    const normalizedEvents: Array<{
      externalId: string
      occurredAt: string
      kind: 'message' | 'email' | 'meeting' | 'note'
      actor: string
      conversation: string
      title: string
      text: string
      subject: SourceSubject
    }> = []
    const discoveredMap = new Map<string, SourceSubject>()
    const rawIdemKey = typeof opts?.idempotencyKey === 'string' ? opts.idempotencyKey.trim() : ''
    if (rawIdemKey.length > 300 || /[\r\n]/.test(rawIdemKey)) {
      throw new ProtocolError('E_VALIDATION', 'invalid Idempotency-Key header')
    }
    const idemKeyFor = (idx: number): string | undefined => {
      if (!rawIdemKey) return undefined
      if (rawItems.length === 1) return rawIdemKey
      const candidate = `${rawIdemKey}:${idx}`
      if (candidate.length <= 300) return candidate
      return `idem_${hash(rawIdemKey).slice(0, 32)}:${idx}`
    }
    const defaultTsEventIndices: number[] = []

    for (let idx = 0; idx < rawItems.length; idx++) {
      const entry = rawItems[idx]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ProtocolError('E_VALIDATION', `event at index ${idx} must be a JSON object`)
      }
      const obj: Record<string, unknown> = { ...(entry as Record<string, unknown>) }
      const move = (target: string, ...aliases: string[]) => {
        for (const a of aliases) {
          if (obj[a] !== undefined) {
            if (obj[target] === undefined) obj[target] = obj[a]
            delete obj[a]
          }
        }
      }
      move('text', 'content', 'body')
      move('actor', 'sender')
      move('conversation', 'channel', 'chat')
      move('externalId', 'id')
      move('occurredAt', 'timestamp')

      const parsed = PushEventItem.safeParse(obj)
      if (!parsed.success) {
        throw new ProtocolError('E_VALIDATION', 'invalid push payload', {
          issues: issuesOf(parsed.error) as unknown as JsonValue,
          hint: 'Minimum payload: { "text": "message content" }. Optional fields: actor, conversation, title, kind, occurredAt, externalId, subject.',
        })
      }
      const item = parsed.data

      let subject: SourceSubject
      if (item.subject || item.targetId) {
        const sid = item.subject?.id ?? item.targetId!
        const known = targetById.get(sid)
        const skind = item.subject?.kind ?? known?.kind ?? 'feed'
        const slabel = (
          item.subject?.label ??
          known?.label ??
          (item.conversation.trim() || item.title.trim() || sid)
        ).slice(0, 200)
        subject = { id: sid, kind: skind, label: slabel }
      } else if (monitoring.mode === 'selected') {
        if (enabledTargets.length === 1) {
          const only = enabledTargets[0]!
          subject = { id: only.id, kind: only.kind, label: only.label }
        } else {
          throw new ProtocolError(
            'E_VALIDATION',
            'subject required when multiple monitoring targets are active',
            {
              issues: [
                {
                  path: 'subject',
                  code: 'E_SUBJECT_REQUIRED',
                  message: 'Specify `subject: { id, kind, label }` or `targetId` matching an enabled target.',
                },
              ],
              validTargets: enabledTargets
                .slice(0, 20)
                .map((t) => ({ id: t.id, kind: t.kind, label: t.label })) as unknown as JsonValue,
            },
          )
        }
      } else {
        const conv = item.conversation.trim() || item.title.trim()
        const skind =
          item.kind === 'meeting'
            ? 'meeting'
            : item.kind === 'email'
              ? 'mailbox'
              : 'feed'
        const prefix = skind === 'meeting' ? 'meeting' : skind === 'mailbox' ? 'mailbox' : 'feed'
        const sid = conv ? `${prefix}:${conv.slice(0, 120)}` : `${prefix}:default`
        const slabel = (conv || row.name || 'Default').slice(0, 200)
        subject = { id: sid, kind: skind, label: slabel }
      }

      if (!discoveredMap.has(subject.id)) {
        discoveredMap.set(subject.id, subject)
      }

      const deterministicId = item.externalId ?? idemKeyFor(idx)
      if (item.occurredAt === undefined && deterministicId) {
        defaultTsEventIndices.push(normalizedEvents.length)
      }
      normalizedEvents.push({
        externalId: deterministicId ?? `push_${randomUUID()}`,
        occurredAt: parseOccurredAt(item.occurredAt),
        kind: item.kind,
        actor: item.actor,
        conversation: item.conversation.trim() || subject.label,
        title: item.title,
        text: item.text,
        subject,
      })
    }

    // Preserve idempotency for retries that omit `occurredAt` by reusing the original stored timestamp
    // when the same deterministic externalId / Idempotency-Key already exists (content conflicts still 409).
    if (!dryRun && defaultTsEventIndices.length > 0) {
      const lookupIds = [...new Set(defaultTsEventIndices.map((i) => normalizedEvents[i]!.externalId))]
      const existing = await this.db.query<{ external_id: string; occurred_at: string | number }>(
        'SELECT external_id, occurred_at FROM source_events WHERE source_id=$1 AND external_id = ANY($2::text[])',
        [id, lookupIds],
      )
      if (existing.rows.length > 0) {
        const tsById = new Map(existing.rows.map((r) => [r.external_id, new Date(Number(r.occurred_at)).toISOString()]))
        for (const i of defaultTsEventIndices) {
          const ev = normalizedEvents[i]!
          const prevIso = tsById.get(ev.externalId)
          if (prevIso) ev.occurredAt = prevIso
        }
      }
    }

    const discovered = [...discoveredMap.values()]
    const eventIds = normalizedEvents.map((e) => e.externalId)

    if (dryRun) {
      let wouldAccept = 0
      let wouldFilter = 0
      for (const e of normalizedEvents) {
        if (monitoring.mode === 'all' || activeMap.get(e.subject.id) === e.subject.kind) {
          wouldAccept++
        } else {
          wouldFilter++
        }
      }
      return {
        ok: true,
        dryRun: true,
        sourceId: id,
        receivedAt: now,
        monitoringMode: monitoring.mode,
        wouldAccept,
        wouldFilter,
        eventIds,
        discoveredSubjects: discovered.length,
        resolvedSubjects: discovered,
        ...(wouldFilter > 0
          ? {
              hint: 'One or more events would be filtered because their subject.id/kind is not enabled in monitoring.targets (mode="selected").',
            }
          : {}),
      }
    }

    const res = await this.ingest(id, { events: normalizedEvents })
    if (discovered.length > 0) {
      await this.publishCatalog(id, { subjects: discovered }).catch(() => undefined)
    }
    return {
      ok: true,
      ...res,
      eventIds,
      discoveredSubjects: discovered.length,
      ...(res.filtered > 0
        ? {
            hint: 'Some events were filtered because their subject is not enabled in monitoring.targets (mode="selected"). Newly seen subjects were added to the source directory so you can enable them in Sources → Monitoring targets.',
          }
        : {}),
    }
  }

  async heartbeat(
    id: string,
    raw: unknown,
  ): Promise<{ ok: true; receivedAt: number }> {
    const a = HeartbeatInput.parse(raw)
    const receivedAt = Date.now()
    const r = await this.db.query(
      `UPDATE information_sources SET last_heartbeat_at=$2,error_code=$3,updated_at=$2 WHERE id=$1 AND paused=false`,
      [
        id,
        receivedAt,
        a.status === 'error' ? (a.errorCode ?? 'E_BRIDGE_FAILED') : null,
      ],
    )
    if (!r.rowCount) throw new ProtocolError('E_FORBIDDEN', 'source is paused')
    return { ok: true, receivedAt }
  }

  async events(
    id: string,
    before: string | undefined,
    limit = 50,
  ): Promise<{ events: Record<string, unknown>[]; nextCursor: string | null }> {
    const source = await this.get(id)
    const rows = (
      await this.db.query<{
        id: string
        external_id: string
        occurred_at: number
        received_at: number
        kind: string
        actor: string
        conversation: string
        title: string
        text: string
        subject_id: string | null
      }>(
        `SELECT id::text,external_id,occurred_at,received_at,kind,actor,conversation,title,text,subject_id FROM source_events WHERE source_id=$1 AND ($2::bigint IS NULL OR id<$2::bigint) ORDER BY id DESC LIMIT $3`,
        [id, before ?? null, limit + 1],
      )
    ).rows
    const more = rows.length > limit
    const shown = rows.slice(0, limit)
    return {
      events: shown.map((e) => ({
        id: e.id,
        externalId: e.external_id,
        occurredAt: new Date(e.occurred_at).toISOString(),
        receivedAt: e.received_at,
        kind: e.kind,
        actor: e.actor,
        conversation: e.conversation,
        title: e.title,
        text: e.text,
        subjectId: e.subject_id,
        monitorNote:
          source.monitoring.targets.find((t) => t.id === e.subject_id)?.note ??
          '',
      })),
      nextCursor: more ? (shown.at(-1)?.id ?? null) : null,
    }
  }
}
