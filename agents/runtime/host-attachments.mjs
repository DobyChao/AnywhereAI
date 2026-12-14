// Shared DSH attachment preparation for host.mjs (Chief/Bots) and ordinary-host.mjs (ordinary DSH).
// Converts AnywhereAI LocalAttachment[] into DSH PromptContentPart[] or CommandSubmitAttachment[],
// staging non-image files and non-raster images via ctx.get('fileUploads'), always attaching the
// platform host path + Hub attachment_id reference (so even text-only models can inspect or forward
// attachments across devices), and gracefully degrading image -> file -> text-path on any DSH
// admission/storage error so sending an image never collapses into E_INTERNAL.
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'

export const RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const EXT_TO_RASTER_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const DEFAULT_FS = { readFile, stat, createReadStream }
// Cap inline base64 image payloads so a multi-image prompt never inflates 200+ MB inside host/IPC RAM;
// oversized images degrade cleanly to staged file attachments + host-path references.
const MAX_SINGLE_INLINE_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_INLINE_IMAGE_BYTES = 24 * 1024 * 1024

function cleanSingleLine(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\r\n\u0000-\u001f]+/g, ' ').trim()
}

function stripDataUrlPrefix(b64) {
  const trimmed = b64.trim()
  const m = /^data:[^,]*;base64,([\s\S]*)$/i.exec(trimmed)
  const payload = m ? m[1] : trimmed
  return payload.replace(/\s+/g, '')
}

/** Detect true raster image MIME from leading magic bytes so extension/header mismatches do not trigger IMAGE_TYPE_MISMATCH. */
export function sniffRasterMime(buf) {
  if (!buf || buf.length < 3) return undefined
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  return undefined
}

function inferRasterMime(att) {
  const raw = typeof att?.mediaType === 'string' ? att.mediaType.trim().toLowerCase() : ''
  if (raw !== '') {
    return RASTER_IMAGE_MIMES.has(raw) ? raw : undefined
  }
  if (att?.kind !== 'image') return undefined
  const ext = extname(String(att.name || att.localPath || '')).toLowerCase()
  const mapped = EXT_TO_RASTER_MIME.get(ext)
  if (mapped) return mapped
  // Only default to image/png if raw base64Image was supplied without extension/mediaType.
  return typeof att?.base64Image === 'string' && att.base64Image.length > 0 ? 'image/png' : undefined
}

export async function resolveRasterImage(att, fsImpl = DEFAULT_FS, { maxBytes = MAX_SINGLE_INLINE_IMAGE_BYTES } = {}) {
  const declared = inferRasterMime(att)
  if (!declared) return undefined
  if (typeof att.base64Image === 'string' && att.base64Image.trim() !== '') {
    const data = stripDataUrlPrefix(att.base64Image)
    if (data !== '') {
      const approxBytes = Math.floor((data.length * 3) / 4)
      if (maxBytes > 0 && approxBytes > maxBytes) return undefined
      let mediaType = declared
      try {
        const sniffed = sniffRasterMime(Buffer.from(data.slice(0, 32), 'base64'))
        if (sniffed) mediaType = sniffed
      } catch { /* ignore invalid prefix during sniff */ }
      return {
        mediaType,
        data,
        ...(typeof att.name === 'string' && att.name !== '' ? { name: att.name } : {}),
      }
    }
  }
  if (typeof att.localPath === 'string' && att.localPath !== '') {
    try {
      if (maxBytes > 0 && typeof fsImpl.stat === 'function') {
        const info = await fsImpl.stat(att.localPath).catch(() => undefined)
        if (info && typeof info.size === 'number' && info.size > maxBytes) return undefined
      }
      const buf = await fsImpl.readFile(att.localPath)
      if (buf && buf.length > 0) {
        if (maxBytes > 0 && buf.length > maxBytes) return undefined
        const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
        const mediaType = sniffRasterMime(rawBuf) ?? declared
        return {
          mediaType,
          data: rawBuf.toString('base64'),
          ...(typeof att.name === 'string' && att.name !== '' ? { name: att.name } : {}),
        }
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

async function isReadableFile(localPath, fsImpl) {
  if (typeof localPath !== 'string' || localPath === '') return false
  try {
    const info = await fsImpl.stat(localPath)
    if (info && typeof info.isFile === 'function' && !info.isFile()) return false
    return true
  } catch {
    return false
  }
}

/**
 * Format a single-line, projector-strippable reference describing where the attachment lives on the
 * host and its Hub `attachment_id` so both multimodal and text-only models (e.g. Chief on DeepSeek)
 * can inspect the file or forward it to another device agent via `attachments: ["att_..."]`.
 */
export function formatAttachmentReference(att, { readable = false, inlineDelivered = false } = {}) {
  const label = att?.kind === 'image' ? 'image' : 'file'
  const id = cleanSingleLine(att?.id)
  const name = cleanSingleLine(att?.name) || id || 'attachment'
  const mediaType = cleanSingleLine(att?.mediaType)
  const localPath = cleanSingleLine(att?.localPath)
  const metaParts = []
  if (mediaType) metaParts.push(mediaType)
  if (id) metaParts.push(`attachment_id=${id}`)

  if (readable && localPath) {
    const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''
    return `[Attached ${label}: ${name}${meta} at ${localPath}]`
  }
  if (inlineDelivered) {
    if (metaParts.length === 0) return undefined
    return `[Attached ${label}: ${name} (${metaParts.join(', ')})]`
  }
  const unavailableParts = [...metaParts, 'unavailable on host']
  return `[Attached ${label}: ${name} (${unavailableParts.join(', ')})]`
}

function logAttachmentFallback(stage, error) {
  try {
    const reason = error?.details?.reason ?? error?.cause?.details?.reason ?? error?.code ?? error?.name ?? 'unknown'
    const msg = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
    console.error(JSON.stringify({ level: 'warn', code: 'W_DSH_ATTACHMENT_FALLBACK', stage, reason: String(reason), message: msg }))
  } catch { /* logging must never break delivery */ }
}

export async function stageFileAttachment({ ctx, sessionId, att, fsImpl = DEFAULT_FS }) {
  const fileUploads = ctx?.get?.('fileUploads')
  const name = typeof att?.name === 'string' && att.name !== '' ? att.name : undefined
  const readable = await isReadableFile(att?.localPath, fsImpl)

  if (fileUploads && typeof fileUploads.uploadStream === 'function') {
    try {
      if (readable) {
        const stream = typeof fsImpl.createReadStream === 'function'
          ? fsImpl.createReadStream(att.localPath)
          : [await fsImpl.readFile(att.localPath)]
        const uploaded = await fileUploads.uploadStream({
          sessionId,
          data: stream,
          ...(name !== undefined ? { name } : {}),
        })
        return { type: 'file', receiptId: uploaded.receiptId }
      }
      if (typeof att?.base64Image === 'string' && att.base64Image.trim() !== '') {
        const data = stripDataUrlPrefix(att.base64Image)
        if (data !== '') {
          const buf = Buffer.from(data, 'base64')
          const uploaded = await fileUploads.uploadStream({
            sessionId,
            data: [buf],
            ...(name !== undefined ? { name } : {}),
          })
          return { type: 'file', receiptId: uploaded.receiptId }
        }
      }
    } catch (error) {
      logAttachmentFallback('fileUploads.uploadStream', error)
    }
  }

  // Secondary staging fallback if a host/test provides `attachments.saveFile` + `fileUploads.stage`.
  const attachmentStore = ctx?.get?.('attachments')
  if (fileUploads && typeof fileUploads.stage === 'function' && attachmentStore && typeof attachmentStore.saveFile === 'function') {
    try {
      let bytes
      if (readable) bytes = await fsImpl.readFile(att.localPath)
      else if (typeof att?.base64Image === 'string' && att.base64Image.trim() !== '') {
        const data = stripDataUrlPrefix(att.base64Image)
        if (data !== '') bytes = Buffer.from(data, 'base64')
      }
      if (bytes) {
        const ref = await attachmentStore.saveFile({ data: bytes, ...(name !== undefined ? { name } : {}) })
        const controller = ctx?.get?.('sessionController')
        const resolved = controller && typeof controller.resolveAgent === 'function'
          ? await controller.resolveAgent(sessionId).catch(() => undefined)
          : undefined
        const agent = resolved && 'agent' in resolved ? resolved.agent : resolved
        if (agent) {
          const receiptId = fileUploads.stage(agent, { type: 'file', attachment: ref })
          return { type: 'file', receiptId }
        }
      }
    } catch (error) {
      logAttachmentFallback('attachments.saveFile', error)
    }
  }

  return { type: 'text', text: formatAttachmentReference(att, { readable, inlineDelivered: false }) }
}

export async function buildPromptContent({ ctx, sessionId, text, attachments, forceFiles = false, forceTextOnly = false, fsImpl = DEFAULT_FS }) {
  const content = []
  const trailingRefs = []
  if (typeof text === 'string' && text.trim() !== '') {
    content.push({ type: 'text', text })
  }
  let totalInlineBytes = 0
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    const readable = await isReadableFile(att.localPath, fsImpl)
    if (forceTextOnly) {
      trailingRefs.push({ type: 'text', text: formatAttachmentReference(att, { readable, inlineDelivered: false }) })
      continue
    }
    const remainingBudget = Math.max(0, MAX_TOTAL_INLINE_IMAGE_BYTES - totalInlineBytes)
    if (!forceFiles && remainingBudget > 0) {
      const img = await resolveRasterImage(att, fsImpl, { maxBytes: Math.min(MAX_SINGLE_INLINE_IMAGE_BYTES, remainingBudget) })
      if (img) {
        totalInlineBytes += Math.floor((img.data.length * 3) / 4)
        content.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        const ref = formatAttachmentReference(att, { readable, inlineDelivered: true })
        if (ref) trailingRefs.push({ type: 'text', text: ref })
        continue
      }
    }
    const staged = await stageFileAttachment({ ctx, sessionId, att, fsImpl })
    if (staged.type === 'file') {
      content.push(staged)
      const ref = formatAttachmentReference(att, { readable, inlineDelivered: true })
      if (ref) trailingRefs.push({ type: 'text', text: ref })
    } else {
      trailingRefs.push(staged)
    }
  }
  content.push(...trailingRefs)
  if (content.length === 0) {
    content.push({ type: 'text', text: typeof text === 'string' ? text : '' })
  }
  return content
}

export async function buildCommandSubmittedAttachments({ ctx, sessionId, attachments, forceFiles = false, fsImpl = DEFAULT_FS }) {
  const out = []
  let totalInlineBytes = 0
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att || typeof att !== 'object') continue
    const remainingBudget = Math.max(0, MAX_TOTAL_INLINE_IMAGE_BYTES - totalInlineBytes)
    if (!forceFiles && remainingBudget > 0) {
      const img = await resolveRasterImage(att, fsImpl, { maxBytes: Math.min(MAX_SINGLE_INLINE_IMAGE_BYTES, remainingBudget) })
      if (img) {
        totalInlineBytes += Math.floor((img.data.length * 3) / 4)
        out.push({
          type: 'image',
          mediaType: img.mediaType,
          data: img.data,
          ...(img.name !== undefined ? { name: img.name } : {}),
        })
        continue
      }
    }
    const staged = await stageFileAttachment({ ctx, sessionId, att, fsImpl })
    if (staged.type === 'file') out.push(staged)
  }
  return out
}

const ATTACHMENT_ERROR_REASONS = new Set([
  'MODEL_DOES_NOT_SUPPORT_IMAGES',
  'UNSUPPORTED_IMAGE_TYPE',
  'IMAGE_TYPE_MISMATCH',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE',
  'IMAGE_LIMIT_EXCEEDED',
  'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_UNAVAILABLE',
  'FILE_NOT_STAGED',
  'FILE_TOO_LARGE',
  'SUBAGENT_FILE_UNSUPPORTED',
])

const ATTACHMENT_ERROR_CODES = new Set([
  'session/attachment-invalid',
  'subagent/attachment-invalid',
  'attachment/invalid',
  'attachment/write-failed',
])

export function isUnsupportedImageError(error) {
  if (!error || typeof error !== 'object') return false
  const reason = error?.details?.reason ?? error?.cause?.details?.reason
  if (typeof reason === 'string' && ATTACHMENT_ERROR_REASONS.has(reason)) return true
  const code = error?.code ?? error?.cause?.code
  if (typeof code === 'string' && ATTACHMENT_ERROR_CODES.has(code)) return true
  const msg = String(error?.message ?? '')
  return /MODEL_DOES_NOT_SUPPORT_IMAGES|UNSUPPORTED_IMAGE_TYPE|IMAGE_TYPE_MISMATCH|INVALID_IMAGE|IMAGE_TOO_LARGE|IMAGE_TOO_MANY_PIXELS|IMAGE_DIMENSION_TOO_LARGE|ATTACHMENT_WRITE_FAILED|FILE_NOT_STAGED|SUBAGENT_FILE_UNSUPPORTED|does not support image input|Image type .* is not accepted|Could not load the "sharp" module|unsupported image format|session\/attachment-invalid/i.test(msg)
}

/** Map DSH RemoteError codes onto known AnywhereAI protocol error codes so host failures stay diagnostic instead of opaque E_INTERNAL. */
export function mapDshCommandErrorCode(error, fallbackCode = 'E_CHIEF_COMMAND_FAILED') {
  if (!error || typeof error !== 'object') return fallbackCode
  const rawCode = typeof error.code === 'string' ? error.code : ''
  if (/^E_[A-Z0-9_]+$/.test(rawCode)) return rawCode
  if (rawCode === 'session/not-found') return 'E_SESSION_NOT_FOUND'
  if (rawCode === 'session/attachment-invalid' || rawCode === 'subagent/attachment-invalid' || rawCode === 'gateway/bad-request') {
    return 'E_INPUT_REJECTED'
  }
  return fallbackCode
}

export async function sendPromptWithAttachments({ ctx, controller, sessionId, requestId, text, attachments, signal, fsImpl = DEFAULT_FS }) {
  if (!controller || typeof controller.prompt !== 'function') {
    throw Object.assign(new Error('E_DSH_SESSION_CONTROLLER'), { code: 'E_DSH_SESSION_CONTROLLER' })
  }
  const abortSignal = signal ?? new AbortController().signal
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0
  const content = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: false, forceTextOnly: false, fsImpl })
  const hasImagePart = content.some((p) => p?.type === 'image')
  const hasFilePart = content.some((p) => p?.type === 'file')
  try {
    return await controller.prompt({
      requestId,
      sessionId,
      mode: 'queue',
      content,
    }, abortSignal)
  } catch (error) {
    if (!hasAttachments || !isUnsupportedImageError(error)) {
      throw error
    }
    // Tier 2: if images failed admission (text-only model, sharp missing, MIME mismatch, size cap, etc.),
    // degrade to staged file receipts + host path/attachment_id references.
    if (hasImagePart) {
      logAttachmentFallback('prompt.image->file', error)
      const fileContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: false, fsImpl })
      const fileTierHasFile = fileContent.some((p) => p?.type === 'file')
      try {
        return await controller.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: fileContent,
        }, abortSignal)
      } catch (fileErr) {
        if (!fileTierHasFile || !isUnsupportedImageError(fileErr)) throw fileErr
        logAttachmentFallback('prompt.file->text', fileErr)
        const textOnlyContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: true, fsImpl })
        return await controller.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: textOnlyContent,
        }, abortSignal)
      }
    }
    // Tier 3: file receipt admission failed directly -> degrade to pure text with host path + attachment_id.
    if (hasFilePart) {
      logAttachmentFallback('prompt.file->text', error)
      const textOnlyContent = await buildPromptContent({ ctx, sessionId, text, attachments, forceFiles: true, forceTextOnly: true, fsImpl })
      return await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: textOnlyContent,
      }, abortSignal)
    }
    throw error
  }
}
