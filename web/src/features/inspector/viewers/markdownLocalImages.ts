/**
 * Pure Markdown local-image discovery, path resolution, MIME sniffing, and state-aware rewriting
 * for right-sidebar Markdown previews (covering SSH remote, local, and paired devices).
 *
 * Zero DOM / React / network dependencies so every edge case is unit-testable directly in Node.
 */
import { dirnameOfPath, parseFileUri, resolveChatFilePath } from '../../chat/fileLinks.ts'
import { imageMimeFromPath } from '../../../pages/docs/docMedia.ts'

/** Hard per-image inline preview size ceiling (10 MiB, matching platform attachment image cap). */
export const MAX_MD_LOCAL_IMAGE_BYTES = 10 * 1024 * 1024
/** Hard cap on distinct local images fetched for a single Markdown preview. */
export const MAX_MD_LOCAL_IMAGES = 60

export const LOCAL_IMG_READY_SCHEME = 'aa-local-img:'
export const LOCAL_IMG_LOADING_SCHEME = 'aa-md-img-loading:'
export const LOCAL_IMG_ERROR_SCHEME = 'aa-md-img-error:'

export type ResolvedMarkdownImageTarget =
  | { kind: 'external'; url: string }
  | { kind: 'hub-asset'; key: string; urlPath: string }
  | { kind: 'local'; key: string; resolvedPath: string; displayPath: string }
  | { kind: 'unsafe' }

export interface MarkdownLocalImageRef {
  key: string
  kind: 'local' | 'hub-asset'
  /** Concrete device/session path (for `local`) or Hub API path (for `hub-asset`). */
  fetchPath: string
  /** Original human-readable path as written or decoded for error/loading messages. */
  displayPath: string
  /** Whether clicking the rendered image can open it as a device file in `ImageViewer`. */
  openablePath?: string
}

export interface MarkdownImageOccurrence {
  start: number
  end: number
  syntax: 'inline' | 'reference' | 'html'
  alt: string
  rawSrc: string
  title?: string
  target: ResolvedMarkdownImageTarget
  /** True when the image sits inside an enclosing Markdown link `[...](url)`, where nested `[...](...)` is invalid. */
  insideLink: boolean
}

export interface ParsedMarkdownImages {
  occurrences: MarkdownImageOccurrence[]
  localRefs: MarkdownLocalImageRef[]
}

export type LocalImageLoadState =
  | { status: 'loading'; displayPath: string }
  | { status: 'ready'; blobUrl: string; displayPath: string; openablePath?: string; mimeType: string; size: number }
  | { status: 'error'; displayPath: string; reason: string }

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
])

const EXTERNAL_SCHEME_RE = /^(?:https?|data|blob):/i
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|about|mailto|tel):/i
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/
const GENERIC_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const REF_DEF_RE = /^[ ]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/

function safeDecodeUriSegment(raw: string): string {
  if (!raw.includes('%')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    // Decode only valid `%XX` byte runs so literal `%` like `100%_loss.png` never throws.
    return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try { return decodeURIComponent(seq) } catch { return seq }
    })
  }
}

function normalizeRefId(id: string): string {
  return id.trim().replace(/\s+/g, ' ').toLowerCase()
}

function stripQueryHash(raw: string): string {
  return raw.split('#')[0]!.split('?')[0]!.trim()
}

/**
 * Classify and resolve a Markdown image `src` relative to the Markdown file's directory `dirnameOfPath(mdFilePath)`.
 * Skips `http(s)://`, `data:`, `blob:` external URLs and rejects unsafe schemes (`javascript:`, etc.).
 */
export function resolveMarkdownLocalImageTarget(
  rawSrc: string,
  mdFilePath: string,
): ResolvedMarkdownImageTarget {
  let trimmed = rawSrc.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  if (!trimmed || trimmed.startsWith('#') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { kind: 'unsafe' }
  }
  if (UNSAFE_SCHEME_RE.test(trimmed)) {
    return { kind: 'unsafe' }
  }
  if (EXTERNAL_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
    return { kind: 'external', url: trimmed }
  }
  if (trimmed.startsWith('/api/v1/attachments/') || trimmed.startsWith('/api/v1/docs/assets/')) {
    return { kind: 'hub-asset', key: `hub:${trimmed}`, urlPath: trimmed }
  }

  let resolvedPath: string
  let displayPath: string
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUri(trimmed)
    if (!parsed) return { kind: 'unsafe' }
    resolvedPath = resolveChatFilePath(parsed.path).path
    displayPath = parsed.path
  } else {
    if (!WINDOWS_ABS_RE.test(trimmed) && GENERIC_SCHEME_RE.test(trimmed)) {
      return { kind: 'unsafe' }
    }
    const clean = stripQueryHash(trimmed)
    if (!clean || /[\u0000-\u001f\u007f]/.test(clean)) return { kind: 'unsafe' }
    const decoded = safeDecodeUriSegment(clean)
    if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded)) return { kind: 'unsafe' }
    const baseDir = dirnameOfPath(mdFilePath)
    resolvedPath = resolveChatFilePath(decoded, { baseDir }).path
    displayPath = decoded
  }

  if (!resolvedPath || /[\u0000-\u001f\u007f]/.test(resolvedPath)) {
    return { kind: 'unsafe' }
  }
  return {
    kind: 'local',
    key: `file:${resolvedPath}`,
    resolvedPath,
    displayPath,
  }
}

/**
 * Determine a safe image MIME type from HTTP `Content-Type`, file extension, or magic bytes.
 * Returns `null` when the bytes do not appear to be a supported image format.
 */
export function sniffImageMime(
  bytes: Uint8Array,
  pathHint: string,
  serverMime?: string,
): string | null {
  if (bytes.byteLength === 0) return null
  const cleanServer = serverMime?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (cleanServer && cleanServer !== 'application/octet-stream') {
    if (ALLOWED_IMAGE_MIMES.has(cleanServer)) {
      return cleanServer === 'image/jpg' ? 'image/jpeg' : cleanServer
    }
    // Server explicitly reported a non-image MIME (e.g., text/plain, text/html, application/json).
    return null
  }

  // Magic-byte sniffing (handles SSH remote raw reads returning `application/octet-stream` or extensionless images).
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif'
  }
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon'
  }
  if (bytes.byteLength >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'image/avif'
  }

  // Fallback to extension-based lookup (e.g. `.svg` / `.png` / `.webp`)
  const byExt = imageMimeFromPath(pathHint)
  if (byExt && ALLOWED_IMAGE_MIMES.has(byExt)) {
    if (byExt === 'image/svg+xml') {
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
      return /<svg\b/i.test(head) ? 'image/svg+xml' : null
    }
    return byExt
  }

  // Detect extensionless SVG
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.byteLength, 512))).trimStart()
  if (/^(?:<\?xml[\s\S]*?)?<svg\b/i.test(head)) {
    return 'image/svg+xml'
  }
  return null
}

interface TextRange {
  start: number
  end: number
}

/** Return sorted ranges of text OUTSIDE CommonMark fenced code blocks (` ``` ` / `~~~`) and HTML comments. */
function findNonCodeRanges(md: string): TextRange[] {
  const ranges: TextRange[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let pos = 0
  let activeStart: number | null = null

  while (pos < md.length) {
    const nl = md.indexOf('\n', pos)
    const lineEnd = nl === -1 ? md.length : nl + 1
    const lineText = nl === -1 ? md.slice(pos) : md.slice(pos, nl).replace(/\r$/, '')

    if (fenceChar === null) {
      const m = FENCE_OPEN_RE.exec(lineText)
      if (m && (m[1]![0] === '~' || !(m[2] ?? '').includes('`'))) {
        if (activeStart !== null && pos > activeStart) {
          ranges.push({ start: activeStart, end: pos })
          activeStart = null
        }
        fenceChar = m[1]![0] as '`' | '~'
        fenceLen = m[1]!.length
      } else if (activeStart === null) {
        activeStart = pos
      }
    } else {
      const m = FENCE_CLOSE_RE.exec(lineText)
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
    }
    pos = lineEnd
  }
  if (activeStart !== null && md.length > activeStart) {
    ranges.push({ start: activeStart, end: md.length })
  }
  return ranges
}

function isEscaped(s: string, idx: number): boolean {
  let slashes = 0
  for (let i = idx - 1; i >= 0 && s[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function countRun(s: string, idx: number, ch: string): number {
  let j = idx
  while (j < s.length && s[j] === ch) j++
  return j - idx
}

function findMatchingBackticks(s: string, from: number, end: number, len: number): number {
  let i = from
  while (i < end) {
    if (s[i] === '`') {
      const run = countRun(s, i, '`')
      if (run === len) return i
      i += run
      continue
    }
    i++
  }
  return -1
}

function parseMdImageDest(rawDest: string): { src: string; title?: string } {
  const s = rawDest.trim()
  if (!s) return { src: '' }
  if (s.startsWith('<')) {
    const close = s.indexOf('>')
    if (close > 1) {
      const src = s.slice(1, close).trim()
      const after = s.slice(close + 1).trim()
      const tm = /^(?:"([^"]*)"|'([^']*)'|\(([^)]*)\))$/.exec(after)
      const title = tm ? (tm[1] ?? tm[2] ?? tm[3] ?? '').trim() : undefined
      return title ? { src, title } : { src }
    }
  }
  const withTitle = /^(.+?)\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\))$/.exec(s)
  if (withTitle) {
    const src = withTitle[1]!.trim()
    const title = (withTitle[2] ?? withTitle[3] ?? withTitle[4] ?? '').trim()
    return title ? { src, title } : { src }
  }
  return { src: s }
}

/** Parse attributes from an HTML `<img ...>` tag string. */
function parseHtmlImgTag(tag: string): { src: string; alt: string; title?: string } | null {
  const attrs: Record<string, string> = {}
  const attrRe = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  // Skip leading `<img`
  const inner = tag.replace(/^<img\b/i, '').replace(/\/?>$/, '')
  let m: RegExpExecArray | null
  while ((m = attrRe.exec(inner)) !== null) {
    const name = m[1]!.toLowerCase()
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    if (!(name in attrs)) attrs[name] = val
  }
  const src = attrs['src']?.trim() ?? ''
  if (!src) return null
  const alt = (attrs['alt'] ?? '').trim()
  const title = attrs['title']?.trim() || undefined
  return title ? { src, alt, title } : { src, alt }
}

/** Match an HTML tag starting at `start` (`<img...>`), respecting quoted attribute values containing `>`. */
function matchHtmlTagEnd(s: string, start: number, limit: number): number {
  let i = start + 1
  let quote: '"' | "'" | null = null
  while (i < limit) {
    const ch = s[i]!
    if (quote) {
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue }
    if (ch === '>') return i + 1
    i++
  }
  return -1
}

/** Detect if a single-element `<p ...><img ...></p>` or `<div ...><img ...></div>` wraps an image tag cleanly. */
function expandSimpleHtmlImageWrapper(
  md: string,
  imgStart: number,
  imgEnd: number,
  rangeStart: number,
  rangeEnd: number,
): { start: number; end: number } {
  // Check immediately preceding `<p ...>` or `<div ...>` (with optional whitespace only between wrapper and `<img>`).
  const before = md.slice(rangeStart, imgStart)
  const openMatch = /(?:^|\n)([ \t]*<(p|div)\b[^>]*>[ \t]*(?:\r?\n[ \t]*)?)$/i.exec(before)
  if (!openMatch) return { start: imgStart, end: imgEnd }
  const tagName = openMatch[2]!.toLowerCase()
  const after = md.slice(imgEnd, rangeEnd)
  const closeRe = new RegExp(`^(?:[ \\t]*\\r?\\n[ \\t]*)?[ \\t]*<\\/${tagName}>[ \\t]*(?=\\r?\\n|$)`, 'i')
  const closeMatch = closeRe.exec(after)
  if (!closeMatch) return { start: imgStart, end: imgEnd }
  const wrapperStart = imgStart - openMatch[1]!.length
  const wrapperEnd = imgEnd + closeMatch[0].length
  return { start: wrapperStart, end: wrapperEnd }
}

/** Heuristic check for whether `![...](...)` sits inside an enclosing Markdown link `[ ... ](url)`. */
function isInsideMarkdownLink(md: string, imgStart: number, imgEnd: number, rangeStart: number, rangeEnd: number): boolean {
  // Look back on the same line for an unmatched `[` (not `![`).
  const lineStart = Math.max(rangeStart, md.lastIndexOf('\n', imgStart - 1) + 1)
  let openBracket = -1
  for (let i = imgStart - 1; i >= lineStart; i--) {
    if (md[i] === ']' && !isEscaped(md, i)) break
    if (md[i] === '[' && !isEscaped(md, i)) {
      if (i > lineStart && md[i - 1] === '!') break
      openBracket = i
      break
    }
  }
  if (openBracket < 0) return false
  // Look forward on the same line for `](` closing that outer link.
  const lineEndIdx = md.indexOf('\n', imgEnd)
  const lineEnd = lineEndIdx === -1 ? rangeEnd : Math.min(rangeEnd, lineEndIdx)
  const after = md.slice(imgEnd, lineEnd)
  return /^[^[\n]*\]\(/.test(after)
}

/**
 * Scan Markdown outside fenced code blocks and inline code spans for:
 * - inline Markdown images `![alt](src "title")`
 * - reference-style Markdown images `![alt][id]`, `![id][]`, `![id]`
 * - inline HTML `<img src="...">` (including `<p align="center"><img ...></p>` wrappers)
 */
export function extractMarkdownLocalImages(
  markdown: string,
  mdFilePath: string,
): ParsedMarkdownImages {
  if (!markdown) return { occurrences: [], localRefs: [] }
  const nonCodeRanges = findNonCodeRanges(markdown)
  if (nonCodeRanges.length === 0) return { occurrences: [], localRefs: [] }

  // Pass 1: collect Markdown reference definitions `[id]: dest "title"` outside code fences.
  const refDefs = new Map<string, { rawSrc: string; title?: string }>()
  for (const range of nonCodeRanges) {
    let pos = range.start
    while (pos < range.end) {
      const nl = markdown.indexOf('\n', pos)
      const lineEnd = nl === -1 || nl >= range.end ? range.end : nl
      const line = markdown.slice(pos, lineEnd).replace(/\r$/, '')
      const m = REF_DEF_RE.exec(line)
      if (m) {
        const id = normalizeRefId(m[1]!)
        if (id && !refDefs.has(id)) {
          const rawSrc = (m[2] ?? m[3] ?? '').trim()
          if (rawSrc) refDefs.set(id, { rawSrc })
        }
      }
      pos = nl === -1 || nl >= range.end ? range.end : nl + 1
    }
  }

  // Pass 2: scan occurrences outside code fences, inline code spans, and HTML comments.
  const occurrences: MarkdownImageOccurrence[] = []
  const localRefByKey = new Map<string, MarkdownLocalImageRef>()

  const registerLocal = (target: ResolvedMarkdownImageTarget) => {
    if (target.kind === 'local') {
      if (!localRefByKey.has(target.key) && localRefByKey.size < MAX_MD_LOCAL_IMAGES) {
        localRefByKey.set(target.key, {
          key: target.key,
          kind: 'local',
          fetchPath: target.resolvedPath,
          displayPath: target.displayPath,
          openablePath: target.resolvedPath,
        })
      }
    } else if (target.kind === 'hub-asset') {
      if (!localRefByKey.has(target.key) && localRefByKey.size < MAX_MD_LOCAL_IMAGES) {
        localRefByKey.set(target.key, {
          key: target.key,
          kind: 'hub-asset',
          fetchPath: target.urlPath,
          displayPath: target.urlPath,
        })
      }
    }
  }

  for (const range of nonCodeRanges) {
    let i = range.start
    while (i < range.end) {
      const ch = markdown[i]!

      // Skip inline code spans (exact backtick count match).
      if (ch === '`' && !isEscaped(markdown, i)) {
        const run = countRun(markdown, i, '`')
        const close = findMatchingBackticks(markdown, i + run, range.end, run)
        i = close >= 0 ? close + run : i + run
        continue
      }

      // Skip HTML comments `<!-- ... -->`.
      if (ch === '<' && markdown.startsWith('<!--', i)) {
        const endComment = markdown.indexOf('-->', i + 4)
        i = endComment >= 0 && endComment < range.end ? endComment + 3 : range.end
        continue
      }

      // Inline HTML `<img ...>`
      if (ch === '<' && /^<img(?=[\s/>])/i.test(markdown.slice(i, Math.min(range.end, i + 6)))) {
        const tagEnd = matchHtmlTagEnd(markdown, i, range.end)
        if (tagEnd > i) {
          const parsed = parseHtmlImgTag(markdown.slice(i, tagEnd))
          if (parsed) {
            const target = resolveMarkdownLocalImageTarget(parsed.src, mdFilePath)
            registerLocal(target)
            const span = expandSimpleHtmlImageWrapper(markdown, i, tagEnd, range.start, range.end)
            occurrences.push({
              start: span.start,
              end: span.end,
              syntax: 'html',
              alt: parsed.alt,
              rawSrc: parsed.src,
              ...(parsed.title ? { title: parsed.title } : {}),
              target,
              insideLink: isInsideMarkdownLink(markdown, span.start, span.end, range.start, range.end),
            })
            i = span.end
            continue
          }
          i = tagEnd
          continue
        }
      }

      // Markdown inline or reference image `![...]`
      if (ch === '!' && i + 1 < range.end && markdown[i + 1] === '[' && !isEscaped(markdown, i)) {
        // Ignore Obsidian wikilink `![[...]]` (handled separately if ever needed).
        if (i + 2 < range.end && markdown[i + 2] === '[') {
          i += 2
          continue
        }
        // Parse `[alt]`
        let p = i + 2
        let depth = 1
        while (p < range.end && depth > 0) {
          if (markdown[p] === '\n' && markdown[p + 1] === '\n') break
          if (markdown[p] === '\\') { p += 2; continue }
          if (markdown[p] === '`') {
            const run = countRun(markdown, p, '`')
            const close = findMatchingBackticks(markdown, p + run, range.end, run)
            p = close >= 0 ? close + run : p + run
            continue
          }
          if (markdown[p] === '[') depth++
          else if (markdown[p] === ']') depth--
          p++
        }
        if (depth === 0) {
          const alt = markdown.slice(i + 2, p - 1)

          // Case 1: inline `![alt](dest)`
          if (p < range.end && markdown[p] === '(') {
            let q = p + 1
            let pDepth = 1
            let inAngle = false
            let quote: '"' | "'" | null = null
            while (q < range.end && pDepth > 0) {
              const c = markdown[q]!
              if (c === '\n') break
              if (quote) {
                if (c === '\\') { q += 2; continue }
                if (c === quote) quote = null
                q++
                continue
              }
              if (inAngle) {
                if (c === '>') inAngle = false
                q++
                continue
              }
              if (c === '\\') { q += 2; continue }
              if (c === '<' && q === p + 1) { inAngle = true; q++; continue }
              if (c === '"' || c === "'") { quote = c; q++; continue }
              if (c === '(') pDepth++
              else if (c === ')') pDepth--
              q++
            }
            if (pDepth === 0) {
              const rawInner = markdown.slice(p + 1, q - 1)
              const { src, title } = parseMdImageDest(rawInner)
              if (src) {
                const target = resolveMarkdownLocalImageTarget(src, mdFilePath)
                registerLocal(target)
                occurrences.push({
                  start: i,
                  end: q,
                  syntax: 'inline',
                  alt,
                  rawSrc: src,
                  ...(title ? { title } : {}),
                  target,
                  insideLink: isInsideMarkdownLink(markdown, i, q, range.start, range.end),
                })
                i = q
                continue
              }
            }
          }

          // Case 2: full or collapsed reference `![alt][id]` / `![id][]`
          if (p < range.end && markdown[p] === '[') {
            let q = p + 1
            while (q < range.end && markdown[q] !== ']' && markdown[q] !== '\n') {
              if (markdown[q] === '\\') { q += 2; continue }
              q++
            }
            if (q < range.end && markdown[q] === ']') {
              const rawId = markdown.slice(p + 1, q)
              const refId = normalizeRefId(rawId || alt)
              const def = refId ? refDefs.get(refId) : undefined
              if (def) {
                const target = resolveMarkdownLocalImageTarget(def.rawSrc, mdFilePath)
                registerLocal(target)
                occurrences.push({
                  start: i,
                  end: q + 1,
                  syntax: 'reference',
                  alt,
                  rawSrc: def.rawSrc,
                  ...(def.title ? { title: def.title } : {}),
                  target,
                  insideLink: isInsideMarkdownLink(markdown, i, q + 1, range.start, range.end),
                })
                i = q + 1
                continue
              }
            }
          }

          // Case 3: shortcut reference `![id]`
          const shortcutId = normalizeRefId(alt)
          const shortcutDef = shortcutId ? refDefs.get(shortcutId) : undefined
          if (shortcutDef) {
            const target = resolveMarkdownLocalImageTarget(shortcutDef.rawSrc, mdFilePath)
            registerLocal(target)
            occurrences.push({
              start: i,
              end: p,
              syntax: 'reference',
              alt,
              rawSrc: shortcutDef.rawSrc,
              ...(shortcutDef.title ? { title: shortcutDef.title } : {}),
              target,
              insideLink: isInsideMarkdownLink(markdown, i, p, range.start, range.end),
            })
            i = p
            continue
          }
        }
      }

      i++
    }
  }

  return {
    occurrences,
    localRefs: [...localRefByKey.values()],
  }
}

function escapeMdAlt(alt: string): string {
  return alt.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\r?\n/g, ' ')
}

function escapeMdLinkLabel(label: string): string {
  return label.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\r?\n/g, ' ')
}

function wrapUrlForMarkdown(url: string): string {
  if (/[\s()<>]/.test(url)) return `<${url.replace(/[<>]/g, (c) => encodeURIComponent(c))}>`
  return url
}

export interface RewriteMarkdownImagesLabels {
  loading: (displayPath: string, alt: string) => string
  failed: (displayPath: string, alt: string, reason: string) => string
}

/**
 * Rewrite parsed Markdown image occurrences according to their current load states:
 * - Ready local images become `![alt](aa-local-img:<encodedKey>)` (resolved synchronously via `pathImages`).
 * - Loading local images become styled loading pills (`aa-md-img-loading:...`) or inline labels inside links.
 * - Failed local images become readable fallback badges with path + reason (`aa-md-img-error:...`).
 * - Inline HTML `<img src="https://...">` tags are converted to safe Markdown images so `MarkdownText` renders them.
 */
export function rewriteMarkdownWithLocalImages(
  markdown: string,
  parsed: ParsedMarkdownImages,
  states: ReadonlyMap<string, LocalImageLoadState>,
  labels: RewriteMarkdownImagesLabels,
): { markdown: string; readyBlobByDestination: ReadonlyMap<string, string>; openablePathByBlobUrl: ReadonlyMap<string, string> } {
  const readyBlobByDestination = new Map<string, string>()
  const openablePathByBlobUrl = new Map<string, string>()

  if (parsed.occurrences.length === 0) {
    return { markdown, readyBlobByDestination, openablePathByBlobUrl }
  }

  const parts: string[] = []
  let cursor = 0

  for (const occ of parsed.occurrences) {
    if (occ.start < cursor) continue
    if (occ.start > cursor) parts.push(markdown.slice(cursor, occ.start))

    if (occ.target.kind === 'external') {
      if (occ.syntax === 'html') {
        // Convert safe external HTML `<img src="https://...">` into Markdown image syntax so `MarkdownText` renders it.
        const safeAlt = escapeMdAlt(occ.alt)
        const wrapped = wrapUrlForMarkdown(occ.target.url)
        parts.push(`![${safeAlt}](${wrapped})`)
      } else {
        parts.push(markdown.slice(occ.start, occ.end))
      }
      cursor = occ.end
      continue
    }

    if (occ.target.kind === 'unsafe') {
      // Never convert unsafe schemes into active images; leave original text untouched.
      parts.push(markdown.slice(occ.start, occ.end))
      cursor = occ.end
      continue
    }

    const key = occ.target.key
    const displayPath = occ.target.kind === 'local' ? occ.target.displayPath : occ.target.urlPath
    const state = states.get(key)
    const encodedKey = encodeURIComponent(key)

    if (state?.status === 'ready') {
      const dest = `${LOCAL_IMG_READY_SCHEME}${encodedKey}`
      readyBlobByDestination.set(dest, state.blobUrl)
      if (state.openablePath) {
        openablePathByBlobUrl.set(state.blobUrl, state.openablePath)
      }
      const safeAlt = escapeMdAlt(occ.alt || displayPath)
      parts.push(`![${safeAlt}](${dest})`)
    } else if (state?.status === 'error') {
      const label = labels.failed(state.displayPath || displayPath, occ.alt, state.reason)
      if (occ.insideLink) {
        parts.push(label)
      } else {
        parts.push(`[${escapeMdLinkLabel(label)}](${LOCAL_IMG_ERROR_SCHEME}${encodedKey})`)
      }
    } else {
      const label = labels.loading(state?.displayPath || displayPath, occ.alt)
      if (occ.insideLink) {
        parts.push(label)
      } else {
        parts.push(`[${escapeMdLinkLabel(label)}](${LOCAL_IMG_LOADING_SCHEME}${encodedKey})`)
      }
    }

    cursor = occ.end
  }

  if (cursor < markdown.length) parts.push(markdown.slice(cursor))
  return {
    markdown: parts.join(''),
    readyBlobByDestination,
    openablePathByBlobUrl,
  }
}
