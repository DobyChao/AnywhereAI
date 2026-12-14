/**
 * Vault document binary asset storage (`document_assets` table + `${AA_DATA_DIR}/doc-assets/<p>/<sha256>`).
 * Supports embedded images and safe read-only multimodal assets (`.pdf`, `.csv`, `.tsv`, audio/video)
 * referenced from Markdown (`![alt](path)` / `![[path]]`) and HTML documents, with bidirectional sync to
 * `MarkdownVault` on disk and Obsidian-compatible relative/basename lookup. Own work.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, type ReadStream } from 'node:fs'
import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { decodeBasicHtmlEntities, IMAGE_ASSET_EXT_BY_MIME, imageMimeFromPath, isImageAssetPath, MAX_PATH_LEN, MAX_SEGMENTS } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { isSafeDocPath, type AgentAccess } from './types.ts'
import { agentLockOf, isOrgDocPath, isSealedPath } from './paths.ts'

/** Embedded Vault document assets stay capped at 25 MiB (installers use Attachments / Device Downloads up to 100 MiB). */
export const DOC_ASSET_MAX_BYTES = 25 * 1024 * 1024

/** Safe read-only multimodal Vault asset extensions (excluding active HTML/SVG inline vectors). */
export const MULTIMODAL_ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
})

export const MULTIMODAL_ASSET_EXT_BY_MIME: Readonly<Record<string, string>> = Object.freeze({
  'application/pdf': '.pdf',
  'text/csv': '.csv',
  'text/comma-separated-values': '.csv',
  'text/tab-separated-values': '.tsv',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/ogg': '.ogg',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
})

const VAULT_ASSET_EXT_BY_MIME: Readonly<Record<string, string>> = Object.freeze({
  ...IMAGE_ASSET_EXT_BY_MIME,
  ...MULTIMODAL_ASSET_EXT_BY_MIME,
})

function extOfAssetPath(filePath: string): string {
  const clean = filePath.trim().split(/[?#]/, 1)[0]?.trim() ?? ''
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot).toLowerCase()
}

export function isMultimodalAssetPath(filePath: string): boolean {
  return Object.hasOwn(MULTIMODAL_ASSET_MIME_BY_EXT, extOfAssetPath(filePath))
}

/** True for supported Vault asset paths: existing image assets plus safe multimodal assets (never `.html`/`.htm`). */
export function isVaultAssetPath(filePath: string): boolean {
  return isImageAssetPath(filePath) || isMultimodalAssetPath(filePath)
}

export function vaultAssetMimeFromPath(filePath: string): string | null {
  const img = imageMimeFromPath(filePath)
  if (img) return img
  const ext = extOfAssetPath(filePath)
  return Object.hasOwn(MULTIMODAL_ASSET_MIME_BY_EXT, ext) ? MULTIMODAL_ASSET_MIME_BY_EXT[ext]! : null
}

const DOC_ASSET_LOCK_NS = 727_012
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

export interface DocAssetRow {
  path: string
  sha256: string
  media_type: string
  size_bytes: number
  session: string
  agent_access: AgentAccess
  owner_doc_path: string | null
  created_at: number
  updated_at: number
}

export interface SavedDocAsset {
  path: string
  mediaType: string
  size: number
  sha256: string
  url: string
  updatedAt: number
}

export type AssetMirrorEvent =
  | { kind: 'put'; path: string; sha256: string; data?: Buffer }
  | { kind: 'delete'; path: string }

const assetMirrors = new WeakMap<Db, (ev: AssetMirrorEvent) => Promise<void>>()

export function registerAssetMirror(db: Db, fn: (ev: AssetMirrorEvent) => Promise<void>): () => void {
  assetMirrors.set(db, fn)
  return () => {
    if (assetMirrors.get(db) === fn) assetMirrors.delete(db)
  }
}

export function encodeAssetUrlPath(assetPath: string): string {
  return `/api/v1/docs/assets/${assetPath.split('/').map((s) => encodeURIComponent(s)).join('/')}`
}

function safeDecodeSegments(raw: string): string {
  return raw
    .split('/')
    .map((seg) => {
      try { return decodeURIComponent(seg) } catch { return seg }
    })
    .join('/')
}

/** Normalize a POSIX-like relative path without escaping above root; returns null if it escapes root or is empty. */
function normalizePosix(raw: string): string | null {
  const parts: string[] = []
  for (const seg of raw.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    if (/[\u0000-\u001f\u007f]/.test(seg)) return null
    parts.push(seg)
  }
  const joined = parts.join('/')
  return joined && isSafeDocPath(joined) ? joined : null
}

/**
 * Compute ordered candidate vault-relative asset paths for a Markdown/HTML image reference.
 * Handles explicit vault paths (`notes/assets/a.png`), doc-relative paths (`./assets/a.png`, `../img/a.png`),
 * leading-slash vault paths (`/notes/assets/a.png`), and URL-encoded spaces (`my%20pic.png`).
 */
export function assetResolutionCandidates(rawTarget: string, fromDoc?: string): string[] {
  const trimmed = rawTarget.trim().split(/[?#]/, 1)[0]?.trim() ?? ''
  if (!trimmed) return []

  const variants = [trimmed]
  const decoded = safeDecodeSegments(trimmed)
  if (decoded !== trimmed) variants.unshift(decoded)

  const docDir = fromDoc && fromDoc.includes('/') ? fromDoc.slice(0, fromDoc.lastIndexOf('/')) : ''
  const out: string[] = []
  const add = (p: string | null) => {
    if (p && !out.includes(p)) out.push(p)
  }

  for (const v of variants) {
    const slashNorm = v.replace(/\\/g, '/')
    if (slashNorm.startsWith('/')) {
      add(normalizePosix(slashNorm.slice(1)))
      continue
    }
    if (slashNorm.startsWith('./') || slashNorm.startsWith('../')) {
      if (docDir) add(normalizePosix(`${docDir}/${slashNorm}`))
      add(normalizePosix(slashNorm))
      continue
    }
    if (docDir) add(normalizePosix(`${docDir}/${slashNorm}`))
    add(normalizePosix(slashNorm))
  }
  return out
}

function normalizeMime(raw: string | undefined): string {
  return (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function canonicalAssetMime(norm: string): string | null {
  if (!norm) return null
  if (norm === 'image/jpg') return 'image/jpeg'
  if (norm === 'text/comma-separated-values') return 'text/csv'
  if (norm === 'audio/mp3') return 'audio/mpeg'
  if (norm === 'audio/wave' || norm === 'audio/x-wav') return 'audio/wav'
  if (norm === 'audio/x-m4a') return 'audio/mp4'
  if (norm === 'audio/x-flac') return 'audio/flac'
  return VAULT_ASSET_EXT_BY_MIME[norm] ? norm : null
}

export function resolveDocAssetMime(filePath: string, rawMediaType?: string): string | null {
  const fromPath = vaultAssetMimeFromPath(filePath)
  const norm = normalizeMime(rawMediaType)
  // If an explicit non-generic Content-Type was provided, reject unsupported/active MIME types (e.g. text/html)
  // even if the filename carries an allowed extension.
  if (norm && norm !== 'application/octet-stream' && !VAULT_ASSET_EXT_BY_MIME[norm]) {
    return null
  }
  if (fromPath) return fromPath
  return canonicalAssetMime(norm)
}

/** Validate magic bytes for raster formats and reject active script/XSS payloads in SVG uploads. */
export function validateImagePayload(mediaType: string, data: Buffer): string | null {
  switch (mediaType) {
    case 'image/png':
      return data.length >= 8 &&
        data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
        data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
        ? null
        : 'payload does not match PNG signature'
    case 'image/jpeg':
      return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
        ? null
        : 'payload does not match JPEG signature'
    case 'image/gif': {
      const head = data.subarray(0, 6).toString('ascii')
      return head === 'GIF87a' || head === 'GIF89a' ? null : 'payload does not match GIF signature'
    }
    case 'image/webp':
      return data.length >= 12 &&
        data.subarray(0, 4).toString('ascii') === 'RIFF' &&
        data.subarray(8, 12).toString('ascii') === 'WEBP'
        ? null
        : 'payload does not match WebP signature'
    case 'image/bmp':
      return data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d
        ? null
        : 'payload does not match BMP signature'
    case 'image/x-icon':
    case 'image/vnd.microsoft.icon':
      return data.length >= 4 && data[0] === 0x00 && data[1] === 0x00 && (data[2] === 0x01 || data[2] === 0x02) && data[3] === 0x00
        ? null
        : 'payload does not match ICO signature'
    case 'image/avif':
      return data.length >= 12 && data.subarray(4, 8).toString('ascii') === 'ftyp'
        ? null
        : 'payload does not match AVIF signature'
    case 'image/svg+xml': {
      if (data.includes(0x00)) return 'SVG payload contains NUL bytes'
      const text = data.toString('utf8')
      const noComments = text.replace(/<!--[\s\S]*?-->/g, '')
      const decoded = decodeBasicHtmlEntities(noComments)
      if (!/<\s*svg\b/i.test(noComments)) return 'payload does not contain an <svg> root element'
      if (
        /<\s*script\b/i.test(noComments) ||
        /<[a-z][^>]*[\s/]on[a-z]+\s*=/i.test(noComments) ||
        /<\s*(?:foreignObject|iframe|embed|object|applet)\b/i.test(noComments) ||
        /(?:javascript|vbscript)\s*:/i.test(decoded) ||
        /data\s*:\s*text\/html/i.test(decoded) ||
        /<\s*(?:set|animate)\b[^>]*attributeName\s*=\s*["']?\s*(?:on[a-z]+|href|xlink:href)/i.test(noComments)
      ) {
        return 'SVG payload contains blocked active script/XSS constructs'
      }
      return null
    }
    default:
      return 'unsupported image media type'
  }
}

const ACTIVE_MARKUP_SNIFF_RE = /^\s*(?:<!doctype\s+html\b|<\s*html\b|<\s*svg\b|<\s*script\b)/i

/** Validate raster image magic bytes, SVG XSS guards, PDF signatures, CSV/TSV NUL safety, and audio/video anti-sniffing. */
export function validateDocAssetPayload(mediaType: string, data: Buffer): string | null {
  if (mediaType.startsWith('image/')) {
    return validateImagePayload(mediaType, data)
  }
  switch (mediaType) {
    case 'application/pdf':
      return data.length >= 5 && data.subarray(0, 5).toString('ascii') === '%PDF-'
        ? null
        : 'payload does not match PDF signature'
    case 'text/csv':
    case 'text/tab-separated-values':
      return data.includes(0x00) ? 'tabular text payload contains NUL bytes' : null
    case 'video/mp4':
    case 'video/webm':
    case 'video/quicktime':
    case 'video/x-m4v':
    case 'video/ogg':
    case 'audio/mpeg':
    case 'audio/wav':
    case 'audio/mp4':
    case 'audio/ogg':
    case 'audio/aac':
    case 'audio/flac': {
      const head = data.subarray(0, Math.min(data.length, 256)).toString('utf8')
      if (ACTIVE_MARKUP_SNIFF_RE.test(head)) {
        return 'media payload starts with blocked active markup'
      }
      return null
    }
    default:
      return 'unsupported document asset media type'
  }
}

function sanitizeAssetSegment(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|#^\[\]]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 72)
  return cleaned || 'image'
}

export function buildSuggestedAssetPath(opts: {
  docPath?: string | undefined
  fileName?: string | undefined
  mediaType?: string | undefined
  uniqueSuffix?: string | undefined
}): string {
  let dir = 'assets'
  let isSealedDoc = false
  if (opts.docPath && isSafeDocPath(opts.docPath)) {
    const top = opts.docPath.split('/')[0] ?? ''
    isSealedDoc = top.toLowerCase() === 'sealed'
    if (top.toLowerCase() !== 'system') {
      const parent = opts.docPath.includes('/') ? opts.docPath.slice(0, opts.docPath.lastIndexOf('/')) : ''
      dir = parent ? `${parent}/assets` : 'assets'
    }
  }
  const rawName = (opts.fileName ?? '').trim().replace(/^.*[\\/]/, '')
  const extFromName = rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.')).toLowerCase() : ''
  const validExt = extFromName && isVaultAssetPath('x' + extFromName)
    ? extFromName
    : (VAULT_ASSET_EXT_BY_MIME[normalizeMime(opts.mediaType)] ?? '.png')
  const rawStem = extFromName && rawName.toLowerCase().endsWith(extFromName)
    ? rawName.slice(0, -extFromName.length)
    : rawName
  const suffix = opts.uniqueSuffix ? `-${opts.uniqueSuffix}` : ''
  if (
    dir.length + 2 + suffix.length + validExt.length > MAX_PATH_LEN ||
    dir.split('/').length + 1 > MAX_SEGMENTS
  ) {
    dir = isSealedDoc ? 'sealed/assets' : 'assets'
  }
  const maxStemLen = Math.max(1, Math.min(72, MAX_PATH_LEN - dir.length - 1 - suffix.length - validExt.length))
  const stem = sanitizeAssetSegment(rawStem || 'image').slice(0, maxStemLen) || 'image'
  return `${dir}/${stem}${suffix}${validExt}`
}

async function ensureBlobOnDisk(dest: string, data: Buffer): Promise<void> {
  let have = false
  try {
    const st = await stat(dest)
    have = st.isFile() && st.size === data.length
  } catch { /* write below */ }
  if (!have) {
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const tmp = `${dest}.tmp-${randomBytes(6).toString('hex')}`
    try {
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, dest)
    } catch (e) {
      await unlink(tmp).catch(() => undefined)
      throw e
    }
  }
}

export class DocAssetStore {
  private readonly db: Db
  private readonly log: Log | undefined
  private readonly now: () => number
  readonly rootDir: string

  constructor(opts: { db: Db; dataDir: string; log?: Log; now?: () => number }) {
    this.db = opts.db
    this.log = opts.log
    this.now = opts.now ?? Date.now
    this.rootDir = join(opts.dataDir, 'doc-assets')
  }

  blobPath(sha256: string): string {
    return join(this.rootDir, sha256.slice(0, 2), sha256)
  }

  blobExists(sha256: string): boolean {
    return /^[0-9a-f]{64}$/.test(sha256) && existsSync(this.blobPath(sha256))
  }

  openReadStream(sha256: string, range?: { start: number; end: number }): ReadStream {
    return range
      ? createReadStream(this.blobPath(sha256), { start: range.start, end: range.end })
      : createReadStream(this.blobPath(sha256))
  }

  validateAssetPath(path: string, opts: { allowSealed?: boolean } = {}): string {
    const clean = path.trim().replace(/^\/+|\/+$/g, '')
    if (!isSafeDocPath(clean)) {
      throw new ProtocolError('E_VALIDATION', 'invalid document asset path', { path })
    }
    const segs = clean.split('/')
    if (segs.length > MAX_SEGMENTS + 1) {
      throw new ProtocolError('E_VALIDATION', 'document asset path is too deep', { path })
    }
    if (segs[0]?.toLowerCase() === 'system') {
      throw new ProtocolError('E_FORBIDDEN', 'assets cannot be stored under system/')
    }
    if (!opts.allowSealed && segs[0]?.toLowerCase() === 'sealed') {
      throw new ProtocolError('E_FORBIDDEN', 'agent tokens cannot write sealed assets')
    }
    if (!isVaultAssetPath(clean)) {
      throw new ProtocolError('E_VALIDATION', 'unsupported document asset extension', { path })
    }
    return clean
  }

  async save(input: {
    path?: string | undefined
    docPath?: string | undefined
    fileName?: string | undefined
    data: Buffer
    mediaType?: string | undefined
    session?: string | undefined
    allowSealed?: boolean | undefined
    mirror?: boolean | undefined
  }): Promise<SavedDocAsset> {
    if (input.data.length === 0) {
      throw new ProtocolError('E_VALIDATION', 'empty asset body is not allowed', { reason: 'empty_body' })
    }
    if (input.data.length > DOC_ASSET_MAX_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `asset exceeds ${String(DOC_ASSET_MAX_BYTES)} byte limit`, {
        maxBytes: DOC_ASSET_MAX_BYTES,
        sizeBytes: input.data.length,
      })
    }

    const normInputMime = normalizeMime(input.mediaType)
    if (normInputMime && normInputMime !== 'application/octet-stream' && !VAULT_ASSET_EXT_BY_MIME[normInputMime]) {
      throw new ProtocolError('E_VALIDATION', 'unsupported document asset media type', { mediaType: normInputMime })
    }

    const sha256 = createHash('sha256').update(input.data).digest('hex')
    let targetPath: string
    if (input.path && input.path.trim() !== '') {
      targetPath = this.validateAssetPath(input.path, { allowSealed: input.allowSealed !== false })
    } else {
      const rawName = (input.fileName ?? '').trim().replace(/^.*[\\/]/, '')
      const extFromName = rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.')).toLowerCase() : ''
      const hasValidNameExt = Boolean(extFromName && isVaultAssetPath('x' + extFromName))
      const hasValidMime = Boolean(normInputMime && VAULT_ASSET_EXT_BY_MIME[normInputMime])
      if (!hasValidNameExt && !hasValidMime) {
        throw new ProtocolError('E_VALIDATION', 'unsupported document asset extension or media type', {
          ...(input.fileName ? { fileName: input.fileName } : {}),
          ...(normInputMime ? { mediaType: normInputMime } : {}),
        })
      }
      const base = buildSuggestedAssetPath({
        docPath: input.docPath,
        fileName: input.fileName,
        mediaType: input.mediaType,
      })
      const existing = await this.get(base)
      if (!existing || existing.sha256 === sha256) {
        targetPath = this.validateAssetPath(base, { allowSealed: input.allowSealed !== false })
      } else {
        targetPath = this.validateAssetPath(
          buildSuggestedAssetPath({
            docPath: input.docPath,
            fileName: input.fileName,
            mediaType: input.mediaType,
            uniqueSuffix: sha256.slice(0, 6),
          }),
          { allowSealed: input.allowSealed !== false },
        )
      }
    }

    const mediaType = resolveDocAssetMime(targetPath, input.mediaType)
    if (!mediaType) {
      throw new ProtocolError('E_VALIDATION', 'unsupported document asset media type', { path: targetPath })
    }
    const payloadErr = validateDocAssetPayload(mediaType, input.data)
    if (payloadErr) {
      throw new ProtocolError('E_VALIDATION', payloadErr, { path: targetPath, mediaType })
    }

    const ts = this.now()
    const session = input.session || 'ui'
    const dest = this.blobPath(sha256)
    const cleanDocPath = input.docPath && isSafeDocPath(input.docPath.trim()) ? input.docPath.trim() : null

    if (input.allowSealed === false && cleanDocPath !== null) {
      if (isSealedPath(cleanDocPath) || agentLockOf(cleanDocPath) !== undefined || isOrgDocPath(cleanDocPath)) {
        throw new ProtocolError('E_FORBIDDEN', 'agent tokens cannot attach assets to restricted documents')
      }
      const docRow = (await this.db.query<{ agent_access: AgentAccess }>('SELECT agent_access FROM documents WHERE path = $1', [cleanDocPath])).rows[0]
      if (docRow && docRow.agent_access !== 'open') {
        throw new ProtocolError('E_FORBIDDEN', 'agent tokens cannot attach assets to restricted documents')
      }
    }

    let effectiveAccess: AgentAccess = isSealedPath(targetPath) || (cleanDocPath !== null && isSealedPath(cleanDocPath)) ? 'none' : 'open'
    if (effectiveAccess === 'open' && cleanDocPath !== null) {
      const docRow = (await this.db.query<{ agent_access: AgentAccess }>('SELECT agent_access FROM documents WHERE path = $1', [cleanDocPath])).rows[0]
      if (docRow?.agent_access) effectiveAccess = docRow.agent_access
    }

    await this.db.tx(async (tx) => {
      const prev = (await tx.query<{ sha256: string; agent_access: AgentAccess }>('SELECT sha256, agent_access FROM document_assets WHERE path = $1 FOR UPDATE', [targetPath])).rows[0]
      if (input.allowSealed === false && prev && prev.agent_access !== 'open') {
        throw new ProtocolError('E_FORBIDDEN', 'agent tokens cannot overwrite restricted assets')
      }
      const lockHashes = [...new Set(prev && prev.sha256 !== sha256 ? [sha256, prev.sha256] : [sha256])].sort()
      for (const h of lockHashes) {
        await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [DOC_ASSET_LOCK_NS, h])
      }
      await ensureBlobOnDisk(dest, input.data)
      await tx.query(
        `INSERT INTO document_assets (path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         ON CONFLICT (path) DO UPDATE SET
           sha256 = EXCLUDED.sha256,
           media_type = EXCLUDED.media_type,
           size_bytes = EXCLUDED.size_bytes,
           session = EXCLUDED.session,
           agent_access = CASE WHEN EXCLUDED.agent_access = 'none' THEN 'none' ELSE EXCLUDED.agent_access END,
           owner_doc_path = COALESCE(EXCLUDED.owner_doc_path, document_assets.owner_doc_path),
           updated_at = EXCLUDED.updated_at`,
        [targetPath, sha256, mediaType, input.data.length, session, effectiveAccess, cleanDocPath, ts],
      )
      if (prev && prev.sha256 !== sha256) {
        const stillUsed = await tx.query('SELECT 1 FROM document_assets WHERE sha256 = $1 LIMIT 1', [prev.sha256])
        if ((stillUsed.rowCount ?? 0) === 0) {
          await unlink(this.blobPath(prev.sha256)).catch(() => undefined)
        }
      }
    })

    if (input.mirror !== false) {
      try {
        if (effectiveAccess === 'none' || isSealedPath(targetPath)) {
          // Zero plaintext persistence of sealed/hidden assets on bot-readable Vault mirror.
          await assetMirrors.get(this.db)?.({ kind: 'delete', path: targetPath })
        } else {
          // Pass only `(path, sha256)` — blob is already durable on disk, avoiding pinning 25 MiB Buffers in Vault queues.
          await assetMirrors.get(this.db)?.({ kind: 'put', path: targetPath, sha256 })
        }
      } catch (e) {
        this.log?.warn({ code: 'E_VAULT_ASSET_MIRROR', path: targetPath, error: e instanceof Error ? e.message : String(e) }, 'asset saved in DB; vault disk mirror failed')
      }
    }

    return {
      path: targetPath,
      mediaType,
      size: input.data.length,
      sha256,
      url: encodeAssetUrlPath(targetPath),
      updatedAt: ts,
    }
  }

  async syncDocAccess(docPath: string, access: AgentAccess): Promise<string[]> {
    const r = await this.db.query<{ path: string; sha256: string }>(
      `UPDATE document_assets SET agent_access = $2, updated_at = $3 WHERE owner_doc_path = $1 RETURNING path, sha256`,
      [docPath, isSealedPath(docPath) ? 'none' : access, this.now()],
    )
    const mirror = assetMirrors.get(this.db)
    if (mirror && r.rows.length > 0) {
      for (const row of r.rows) {
        if (access === 'none' || isSealedPath(row.path)) {
          await mirror({ kind: 'delete', path: row.path }).catch(() => undefined)
        }
      }
    }
    return r.rows.map((x) => x.path)
  }

  async get(path: string): Promise<DocAssetRow | null> {
    if (!isSafeDocPath(path)) return null
    const r = await this.db.query<DocAssetRow>(
      'SELECT path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at FROM document_assets WHERE path = $1',
      [path],
    )
    const row = r.rows[0]
    if (!row) return null
    return { ...row, size_bytes: Number(row.size_bytes), created_at: Number(row.created_at), updated_at: Number(row.updated_at) }
  }

  /**
   * Resolve a Markdown/HTML image reference to a stored asset row.
   * Checks doc-relative & vault-root exact paths first, then Obsidian short-name basename matching.
   */
  async resolve(rawTarget: string, opts: { fromDoc?: string | undefined; excludeSealed?: boolean | undefined } = {}): Promise<DocAssetRow | null> {
    const candidates = assetResolutionCandidates(rawTarget, opts.fromDoc)
    const allowed = (row: DocAssetRow): boolean => {
      if (!opts.excludeSealed) return true
      if (row.agent_access === 'none') return false
      return !isSealedPath(row.path)
    }

    if (candidates.length > 0) {
      const r = await this.db.query<DocAssetRow>(
        'SELECT path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at FROM document_assets WHERE path = ANY($1::text[])',
        [candidates],
      )
      const byPath = new Map(r.rows.map((row) => [row.path, { ...row, size_bytes: Number(row.size_bytes), created_at: Number(row.created_at), updated_at: Number(row.updated_at) }]))
      for (const cand of candidates) {
        const hit = byPath.get(cand)
        if (hit && allowed(hit) && this.blobExists(hit.sha256)) return hit
      }
    }

    // Obsidian short-link / basename fallback (e.g. `![[v3-dark-desktop-chat3.png]]` -> `notes/assets/v3-dark-desktop-chat3.png`)
    const clean = safeDecodeSegments(rawTarget.trim().split(/[?#]/, 1)[0]?.trim() ?? '').replace(/\\/g, '/')
    if (!clean || clean.includes('/')) return null
    const suffix = `%/${likeEscape(clean)}`
    const visClause = opts.excludeSealed
      ? ` AND agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'`
      : ''
    const r = await this.db.query<DocAssetRow>(
      `SELECT path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at
         FROM document_assets
        WHERE (lower(path) = lower($1) OR lower(path) LIKE lower($2) ESCAPE '\\')${visClause}
        ORDER BY length(path) ASC, path COLLATE "C" ASC
        LIMIT 25`,
      [clean, suffix],
    )
    const matches = r.rows
      .map((row) => ({ ...row, size_bytes: Number(row.size_bytes), created_at: Number(row.created_at), updated_at: Number(row.updated_at) }))
      .filter((row) => allowed(row) && this.blobExists(row.sha256))
    if (matches.length === 0) return null

    const docDir = opts.fromDoc && opts.fromDoc.includes('/') ? opts.fromDoc.slice(0, opts.fromDoc.lastIndexOf('/')) : ''
    if (docDir) {
      const inDocAssets = matches.find((m) => m.path.startsWith(`${docDir}/assets/`))
      if (inDocAssets) return inDocAssets
      const inDocDir = matches.find((m) => m.path.startsWith(`${docDir}/`))
      if (inDocDir) return inDocDir
    }
    return matches[0] ?? null
  }

  async list(opts: { prefix?: string | undefined; excludeSealed?: boolean | undefined; limit?: number | undefined } = {}): Promise<SavedDocAsset[]> {
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2_000)
    const where: string[] = []
    const args: unknown[] = []
    if (opts.prefix) {
      args.push(likeEscape(opts.prefix) + '%')
      where.push(`path LIKE $${String(args.length)} ESCAPE '\\'`)
    }
    if (opts.excludeSealed) {
      where.push(`agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'`)
    }
    args.push(limit)
    const r = await this.db.query<DocAssetRow>(
      `SELECT path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at
         FROM document_assets
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY path COLLATE "C"
        LIMIT $${String(args.length)}`,
      args,
    )
    return r.rows.map((row) => ({
      path: row.path,
      mediaType: row.media_type,
      size: Number(row.size_bytes),
      sha256: row.sha256,
      url: encodeAssetUrlPath(row.path),
      updatedAt: Number(row.updated_at),
    }))
  }

  async listAllRows(opts: { excludeSealed?: boolean } = {}): Promise<DocAssetRow[]> {
    const where = opts.excludeSealed
      ? `WHERE agent_access <> 'none' AND lower(path) <> 'sealed' AND lower(path) NOT LIKE 'sealed/%'`
      : ''
    const r = await this.db.query<DocAssetRow>(
      `SELECT path, sha256, media_type, size_bytes, session, agent_access, owner_doc_path, created_at, updated_at FROM document_assets ${where} ORDER BY path COLLATE "C"`,
    )
    return r.rows.map((row) => ({ ...row, size_bytes: Number(row.size_bytes), created_at: Number(row.created_at), updated_at: Number(row.updated_at) }))
  }

  async remove(path: string, opts: { mirror?: boolean | undefined } = {}): Promise<boolean> {
    if (!isSafeDocPath(path)) return false
    const removedSha = await this.db.tx(async (tx) => {
      const existing = (await tx.query<{ sha256: string }>('SELECT sha256 FROM document_assets WHERE path = $1', [path])).rows[0]
      if (!existing) return null
      await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [DOC_ASSET_LOCK_NS, existing.sha256])
      await tx.query('DELETE FROM document_assets WHERE path = $1', [path])
      const stillUsed = await tx.query('SELECT 1 FROM document_assets WHERE sha256 = $1 LIMIT 1', [existing.sha256])
      if ((stillUsed.rowCount ?? 0) === 0) {
        await unlink(this.blobPath(existing.sha256)).catch(() => undefined)
      }
      return existing.sha256
    })
    if (removedSha === null) return false
    if (opts.mirror !== false) {
      try {
        await assetMirrors.get(this.db)?.({ kind: 'delete', path })
      } catch (e) {
        this.log?.warn({ code: 'E_VAULT_ASSET_MIRROR', path, error: e instanceof Error ? e.message : String(e) }, 'asset deleted from DB; vault disk cleanup failed')
      }
    }
    return true
  }
}
