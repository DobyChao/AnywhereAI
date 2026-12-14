/**
 * Gmail & Generic IMAP Email cloud connector (zero external dependencies, built on `node:tls` / `node:net`).
 * Strictly read-only (`EXAMINE` + `BODY.PEEK[]`): NEVER alters `\Seen` unread flags in the user's mailbox.
 * Supports Gmail, QQ Mail, 163, iCloud, Fastmail, and Custom IMAP servers, with RFC2047 header decoding,
 * Modified UTF-7 mailbox names, MIME multipart/base64/quoted-printable, and UTF-8 / GB18030 charsets.
 * Also supports XOAUTH2 authentication slot for future Gmail OAuth2 upgrades.
 */
import * as tls from 'node:tls'
import * as net from 'node:net'
import { ProtocolError } from '@anywhereai/protocol'
import { IMAP_PRESETS } from '../catalog.ts'
import type { SourceSubject } from '../types.ts'
import {
  type CloudConnector,
  type ConnectorRuntimeCtx,
  type ConnectorSyncResult,
  type ConnectorTestResult,
  type NormalizedEvent,
  clampText,
  num,
  safeErrMsg,
  sleepAbortable,
  str,
} from './types.ts'

// ── Modified UTF-7 decoder for IMAP folder names (RFC 3501 §5.1.3) ──────────────────────────────────
export function decodeImapUtf7(name: string): string {
  return name.replace(/&([A-Za-z0-9+,]*)-/g, (_m, b64: string) => {
    if (!b64) return '&'
    try {
      const std = b64.replace(/,/g, '/')
      const raw = Buffer.from(std, 'base64')
      let out = ''
      for (let i = 0; i + 1 < raw.length; i += 2) {
        out += String.fromCharCode((raw[i]! << 8) | raw[i + 1]!)
      }
      return out
    } catch {
      return `&${b64}-`
    }
  })
}

// ── MIME & RFC2047 decoding ─────────────────────────────────────────────────────────────────────────
function decodeCharset(buf: Uint8Array, charsetRaw?: string): string {
  // Strip optional RFC 2231 language tag (e.g. `UTF-8*zh-CN` -> `utf-8`)
  const stripped = (charsetRaw || 'utf-8').split('*')[0] || 'utf-8'
  const cs = stripped.toLowerCase().trim().replace(/^["']|["']$/g, '')
  const map: Record<string, string> = {
    gb2312: 'gb18030',
    gbk: 'gb18030',
    gb18030: 'gb18030',
    big5: 'big5',
    'iso-8859-1': 'latin1',
    latin1: 'latin1',
    'us-ascii': 'utf-8',
    ascii: 'utf-8',
    'utf-8': 'utf-8',
    utf8: 'utf-8',
  }
  const target = map[cs] ?? cs
  try {
    return new TextDecoder(target, { fatal: false }).decode(buf)
  } catch {
    return Buffer.from(buf).toString('utf8')
  }
}

function hasNonLatin1Chars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return true
  }
  return false
}

function decodeQuotedPrintable(input: string, isHeader = false): Buffer {
  const s = isHeader ? input.replace(/_/g, ' ') : input.replace(/=\r?\n/g, '')
  const chunks: Buffer[] = []
  let literalStart = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && i + 2 < s.length && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      if (i > literalStart) {
        const seg = s.slice(literalStart, i)
        chunks.push(Buffer.from(seg, hasNonLatin1Chars(seg) ? 'utf8' : 'binary'))
      }
      chunks.push(Buffer.from([parseInt(s.slice(i + 1, i + 3), 16)]))
      i += 2
      literalStart = i + 1
    }
  }
  if (literalStart < s.length) {
    const seg = s.slice(literalStart)
    chunks.push(Buffer.from(seg, hasNonLatin1Chars(seg) ? 'utf8' : 'binary'))
  }
  return Buffer.concat(chunks)
}

export function decodeRfc2047(raw: string): string {
  // Collapse whitespace between adjacent encoded-words per RFC 2047 §6.2
  const collapsed = raw.replace(/\?=\s+=\?/g, '?==?')
  const re = /=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi
  let out = ''
  let lastIdx = 0
  let pendingCs = ''
  let pendingBufs: Buffer[] = []

  const flush = () => {
    if (pendingBufs.length > 0) {
      out += decodeCharset(Buffer.concat(pendingBufs), pendingCs)
      pendingBufs = []
      pendingCs = ''
    }
  }

  for (const m of collapsed.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > lastIdx) {
      flush()
      out += collapsed.slice(lastIdx, idx)
    }
    const csRaw = m[1] || 'utf-8'
    const csNorm = (csRaw.split('*')[0] || 'utf-8').toLowerCase().trim()
    const enc = (m[2] || 'B').toUpperCase()
    const data = m[3] || ''
    try {
      const buf = enc === 'B' ? Buffer.from(data, 'base64') : decodeQuotedPrintable(data, true)
      // Concatenate adjacent same-charset encoded-words BEFORE charset decoding so split multi-byte UTF-8 decodes cleanly.
      if (pendingBufs.length > 0 && pendingCs === csNorm) {
        pendingBufs.push(buf)
      } else {
        flush()
        pendingCs = csNorm
        pendingBufs.push(buf)
      }
    } catch {
      flush()
      out += data
    }
    lastIdx = idx + m[0].length
  }
  flush()
  if (lastIdx < collapsed.length) out += collapsed.slice(lastIdx)
  return out
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function parseHeaders(rawHeaderBlock: string): Map<string, string> {
  const unfolded = rawHeaderBlock.replace(/\r?\n[ \t]+/g, ' ')
  const map = new Map<string, string>()
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim().toLowerCase()
    const v = line.slice(idx + 1).trim()
    if (!map.has(k)) map.set(k, v)
  }
  return map
}

function extractBodyPart(rawPart: string, depth = 0): { plain?: string; html?: string } {
  if (depth > 6) return {}
  const sep = rawPart.search(/\r?\n\r?\n/)
  if (sep < 0) return { plain: rawPart.trim() }
  const headerStr = rawPart.slice(0, sep)
  const bodyStr = rawPart.slice(sep).replace(/^\r?\n\r?\n/, '')
  const headers = parseHeaders(headerStr)
  const ct = headers.get('content-type') || 'text/plain; charset=utf-8'
  const cte = (headers.get('content-transfer-encoding') || '').toLowerCase().trim()
  const cd = (headers.get('content-disposition') || '').toLowerCase()
  if (cd.startsWith('attachment')) return {}

  const boundaryMatch = ct.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i)
  if (/^multipart\//i.test(ct) && boundaryMatch) {
    const boundary = boundaryMatch[1] || boundaryMatch[2] || ''
    const parts = bodyStr.split(`--${boundary}`)
    let plain: string | undefined
    let html: string | undefined
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!
      if (part.startsWith('--')) break
      const cleaned = part.replace(/^[ \t]*\r?\n/, '')
      const sub = extractBodyPart(cleaned, depth + 1)
      if (sub.plain && !plain) plain = sub.plain
      if (sub.html && !html) html = sub.html
    }
    return { ...(plain ? { plain } : {}), ...(html ? { html } : {}) }
  }

  const csMatch = ct.match(/charset\s*=\s*(?:"([^"]+)"|([^\s;]+))/i)
  const charset = csMatch?.[1] || csMatch?.[2] || 'utf-8'
  let buf: Buffer
  if (cte === 'base64') {
    buf = Buffer.from(bodyStr.replace(/\s+/g, ''), 'base64')
  } else if (cte === 'quoted-printable') {
    buf = decodeQuotedPrintable(bodyStr, false)
  } else {
    buf = Buffer.from(bodyStr, hasNonLatin1Chars(bodyStr) ? 'utf8' : 'binary')
  }
  const decoded = decodeCharset(buf, charset).trim()
  if (/^text\/html/i.test(ct)) return { html: decoded }
  if (/^text\//i.test(ct)) return { plain: decoded }
  return {}
}

export interface ParsedEmail {
  subject: string
  from: string
  date: string
  messageId: string
  text: string
}

export function parseRfc822(rawEmail: string | Buffer): ParsedEmail {
  const isBuf = Buffer.isBuffer(rawEmail)
  const rawStr = isBuf ? rawEmail.toString('binary') : rawEmail
  const sep = rawStr.search(/\r?\n\r?\n/)
  // Decode raw RFC 6532 UTF-8 headers cleanly when coming from IMAP wire bytes.
  const headerStr = isBuf
    ? (sep >= 0 ? rawEmail.subarray(0, sep) : rawEmail).toString('utf8')
    : (sep >= 0 ? rawStr.slice(0, sep) : rawStr)
  const headers = parseHeaders(headerStr)
  const subject = decodeRfc2047(headers.get('subject') || '').trim()
  const from = decodeRfc2047(headers.get('from') || '').trim()
  const dateHeader = headers.get('date') || ''
  const parsedDate = Date.parse(dateHeader)
  const date = Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : new Date().toISOString()
  const messageId = (headers.get('message-id') || '').replace(/[<>\s]/g, '')
  const body = extractBodyPart(rawStr)
  const text = clampText(body.plain || (body.html ? stripHtml(body.html) : '') || subject || '[空邮件]')
  return { subject, from, date, messageId, text }
}

// ── Minimal IMAP4rev1 Client over TLS/TCP with proper literal `{N}` framing ─────────────────────────
function imapQuote(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

interface ImapLine {
  line: string
  literals: Buffer[]
}

class ImapClient {
  private sock: net.Socket | tls.TLSSocket
  private buf: Buffer = Buffer.alloc(0)
  private tagSeq = 0
  private closed = false
  private waiters: Array<{ resolve: (v: ImapLine) => void; reject: (e: Error) => void }> = []
  private queue: ImapLine[] = []
  private currentLine = ''
  private currentLiterals: Buffer[] = []
  private expectedLiteral = -1
  private readonly signal?: AbortSignal
  private readonly onAbort?: () => void

  private constructor(sock: net.Socket | tls.TLSSocket, signal?: AbortSignal) {
    this.sock = sock
    this.signal = signal
    sock.on('data', (chunk: Buffer) => this.onData(chunk))
    sock.on('error', (err) => this.failAll(err))
    sock.on('close', () => {
      this.closed = true
      if (this.signal && this.onAbort) this.signal.removeEventListener('abort', this.onAbort)
      this.failAll(new Error('IMAP connection closed'))
    })
    if (signal) {
      this.onAbort = () => {
        this.failAll(new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'IMAP connection aborted'))
        this.close()
      }
      if (signal.aborted) {
        this.onAbort()
      } else {
        signal.addEventListener('abort', this.onAbort, { once: true })
      }
    }
  }

  static async connect(opts: {
    host: string
    port: number
    useTls: boolean
    timeoutMs?: number
    rejectUnauthorized?: boolean
    signal?: AbortSignal
  }): Promise<ImapClient> {
    if (opts.signal?.aborted) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'IMAP connect aborted')
    }
    const timeoutMs = opts.timeoutMs ?? 15_000
    const sock = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        cleanup()
        s.destroy()
        reject(new ProtocolError('E_CONNECTOR_UNAVAILABLE', `IMAP connect timeout (${opts.host}:${opts.port})`))
      }, timeoutMs)
      timer.unref?.()
      const onAbort = () => {
        cleanup()
        s.destroy()
        reject(new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'IMAP connect aborted'))
      }
      const onConnect = () => {
        cleanup()
        s.off('error', onErr)
        resolve(s)
      }
      const onErr = (err: Error) => {
        cleanup()
        reject(new ProtocolError('E_CONNECTOR_UNAVAILABLE', `IMAP connect failed: ${err.message}`))
      }
      const s = opts.useTls
        ? tls.connect({
            host: opts.host,
            port: opts.port,
            ...(net.isIP(opts.host) ? {} : { servername: opts.host }),
            rejectUnauthorized: opts.rejectUnauthorized ?? true,
          }, onConnect)
        : net.connect({ host: opts.host, port: opts.port }, onConnect)
      s.once('error', onErr)
      opts.signal?.addEventListener('abort', onAbort, { once: true })
    })
    const client = new ImapClient(sock, opts.signal)
    // Consume server greeting (`* OK ...`)
    const greeting = await client.nextLine(timeoutMs)
    if (!greeting.line.startsWith('* OK') && !greeting.line.startsWith('* PREAUTH')) {
      client.close()
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Unexpected IMAP greeting: ${greeting.line.slice(0, 100)}`)
    }
    return client
  }

  private failAll(err: Error): void {
    const ws = this.waiters.splice(0)
    for (const w of ws) w.reject(err)
  }

  private emitLine(item: ImapLine): void {
    const w = this.waiters.shift()
    if (w) w.resolve(item)
    else this.queue.push(item)
  }

  private onData(chunk: Buffer): void {
    const MAX_IMAP_LITERAL_RETAIN = 4 * 1024 * 1024
    const MAX_IMAP_LINE_BYTES = 1 * 1024 * 1024
    // Stream-consume active literal bytes directly without O(N²) full-buffer concatenation per TCP chunk.
    let offset = 0
    if (this.expectedLiteral >= 0 && this.buf.length === 0) {
      const take = Math.min(this.expectedLiteral, chunk.length)
      const curLit = this.currentLiterals[this.currentLiterals.length - 1]
      if (curLit) {
        const remainingCap = Math.max(0, MAX_IMAP_LITERAL_RETAIN - curLit.length)
        if (remainingCap > 0) {
          this.currentLiterals[this.currentLiterals.length - 1] = Buffer.concat([curLit, chunk.subarray(0, Math.min(take, remainingCap))])
        }
      } else {
        this.currentLiterals.push(Buffer.from(chunk.subarray(0, Math.min(take, MAX_IMAP_LITERAL_RETAIN))))
      }
      this.expectedLiteral -= take
      offset = take
      if (this.expectedLiteral === 0) this.expectedLiteral = -1
      if (offset >= chunk.length) return
    }
    const tail = offset > 0 ? chunk.subarray(offset) : chunk
    this.buf = this.buf.length ? Buffer.concat([this.buf, tail]) : tail
    while (this.buf.length > 0) {
      if (this.expectedLiteral >= 0) {
        const take = Math.min(this.expectedLiteral, this.buf.length)
        const slice = this.buf.subarray(0, take)
        this.buf = this.buf.subarray(take)
        const curLit = this.currentLiterals[this.currentLiterals.length - 1]
        if (curLit) {
          const remainingCap = Math.max(0, MAX_IMAP_LITERAL_RETAIN - curLit.length)
          if (remainingCap > 0) {
            this.currentLiterals[this.currentLiterals.length - 1] = Buffer.concat([curLit, slice.subarray(0, Math.min(slice.length, remainingCap))])
          }
        } else {
          this.currentLiterals.push(Buffer.from(slice.subarray(0, Math.min(slice.length, MAX_IMAP_LITERAL_RETAIN))))
        }
        this.expectedLiteral -= take
        if (this.expectedLiteral === 0) this.expectedLiteral = -1
        else return
        continue
      }
      const idx = this.buf.indexOf('\r\n')
      if (idx < 0) {
        if (this.buf.length > MAX_IMAP_LINE_BYTES) {
          this.buf = Buffer.alloc(0)
          this.failAll(new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'IMAP response line exceeded safety limit'))
          this.close()
        }
        return
      }
      const segment = this.buf.subarray(0, idx).toString('utf8')
      this.buf = this.buf.subarray(idx + 2)
      const litMatch = segment.match(/\{(\d+)\}$/)
      if (litMatch) {
        this.currentLine += segment + '\r\n'
        this.expectedLiteral = parseInt(litMatch[1]!, 10)
        // Reserve a slot for this literal so multi-chunk streaming appends into the right literal entry.
        this.currentLiterals.push(Buffer.alloc(0))
        if (this.expectedLiteral === 0) this.expectedLiteral = -1
        continue
      }
      const fullLine = this.currentLine + segment
      const lits = this.currentLiterals
      this.currentLine = ''
      this.currentLiterals = []
      this.emitLine({ line: fullLine, literals: lits })
    }
  }

  private nextLine(timeoutMs = 20_000): Promise<ImapLine> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!)
    if (this.closed) return Promise.reject(new Error('IMAP connection closed'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(entry)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'IMAP response timeout'))
      }, timeoutMs)
      timer.unref?.()
      const entry = {
        resolve: (v: ImapLine) => { clearTimeout(timer); resolve(v) },
        reject: (e: Error) => { clearTimeout(timer); reject(e) },
      }
      this.waiters.push(entry)
    })
  }

  async command(cmd: string, timeoutMs = 25_000): Promise<{ status: 'OK' | 'NO' | 'BAD'; text: string; untagged: ImapLine[] }> {
    const tag = `A${++this.tagSeq}`
    const untagged: ImapLine[] = []
    this.sock.write(`${tag} ${cmd}\r\n`)
    while (true) {
      const item = await this.nextLine(timeoutMs)
      if (item.line.startsWith(`${tag} `)) {
        const rest = item.line.slice(tag.length + 1)
        const m = rest.match(/^(OK|NO|BAD)\s*(.*)$/i)
        const status = ((m?.[1] || 'BAD').toUpperCase()) as 'OK' | 'NO' | 'BAD'
        return { status, text: m?.[2] || rest, untagged }
      }
      // Handle RFC 7628 / XOAUTH2 error continuation so AUTHENTICATE never hangs waiting for tagged NO.
      if (item.line.startsWith('+ ') && /^AUTHENTICATE\b/i.test(cmd)) {
        this.sock.write('\r\n')
      }
      untagged.push(item)
    }
  }

  async login(username: string, password: string, authMode?: string): Promise<void> {
    if (authMode === 'oauth2') {
      const xoauth2 = Buffer.from(`user=${username}\x01auth=Bearer ${password}\x01\x01`, 'utf8').toString('base64')
      const r = await this.command(`AUTHENTICATE XOAUTH2 ${xoauth2}`)
      if (r.status !== 'OK') {
        throw new ProtocolError('E_CONNECTOR_AUTH', `IMAP XOAUTH2 failed: ${r.text}`)
      }
      return
    }
    const r = await this.command(`LOGIN ${imapQuote(username)} ${imapQuote(password)}`)
    if (r.status !== 'OK') {
      throw new ProtocolError('E_CONNECTOR_AUTH', `IMAP login rejected: ${r.text}`)
    }
  }

  async listMailboxes(): Promise<Array<{ rawName: string; label: string }>> {
    const r = await this.command('LIST "" "*"')
    if (r.status !== 'OK') return [{ rawName: 'INBOX', label: 'INBOX' }]
    const out: Array<{ rawName: string; label: string }> = []
    const seen = new Set<string>()
    for (const item of r.untagged) {
      // * LIST (\HasNoChildren) "/" "INBOX"  OR  * LIST (\HasNoChildren) "/" {11}\r\nWork "2026"
      const m = item.line.match(/^\*\s+LIST\s+\(([^)]*)\)\s+(?:"(?:\\.|[^"])*"|NIL)\s+([\s\S]+)$/i)
      if (!m) continue
      const flags = m[1] || ''
      if (/\\(Noselect|Trash|Junk|Drafts)/i.test(flags)) continue
      let rawName = (m[2] || '').trim()
      if (/^\{\d+\}$/.test(rawName) && item.literals[0]) {
        rawName = item.literals[0].toString('utf8')
      } else if (rawName.startsWith('"') && rawName.endsWith('"')) {
        rawName = rawName.slice(1, -1).replace(/\\(["\\])/g, '$1')
      }
      if (!rawName || seen.has(rawName)) continue
      seen.add(rawName)
      out.push({ rawName, label: decodeImapUtf7(rawName) })
    }
    const inboxIdx = out.findIndex((f) => f.rawName.toUpperCase() === 'INBOX')
    if (inboxIdx < 0) {
      out.unshift({ rawName: 'INBOX', label: 'INBOX' })
    } else if (inboxIdx > 0) {
      const [inbox] = out.splice(inboxIdx, 1)
      if (inbox) out.unshift(inbox)
    }
    return out
  }

  async examine(mailbox: string): Promise<{ exists: number; uidValidity: string; uidNext: number }> {
    const r = await this.command(`EXAMINE ${imapQuote(mailbox)}`)
    if (r.status !== 'OK') {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Cannot open mailbox ${mailbox}: ${r.text}`)
    }
    let exists = 0
    let uidValidity = '0'
    let uidNext = 0
    for (const u of r.untagged) {
      const ex = u.line.match(/^\*\s+(\d+)\s+EXISTS/i)
      if (ex) exists = parseInt(ex[1]!, 10)
      const uv = u.line.match(/UIDVALIDITY\s+(\d+)/i)
      if (uv) uidValidity = uv[1]!
      const un = u.line.match(/UIDNEXT\s+(\d+)/i)
      if (un) uidNext = parseInt(un[1]!, 10)
    }
    return { exists, uidValidity, uidNext }
  }

  async uidSearch(criteria: string): Promise<number[]> {
    const r = await this.command(`UID SEARCH ${criteria}`)
    if (r.status !== 'OK') return []
    const uids: number[] = []
    for (const u of r.untagged) {
      const m = u.line.match(/^\*\s+SEARCH\s*(.*)$/i)
      if (!m || !m[1]?.trim()) continue
      for (const tok of m[1].trim().split(/\s+/)) {
        const n = parseInt(tok, 10)
        if (Number.isFinite(n) && n > 0) uids.push(n)
      }
    }
    return uids
  }

  async uidFetchRaw(uids: number[]): Promise<Array<{ uid: number; raw: Buffer }>> {
    if (!uids.length) return []
    const out: Array<{ uid: number; raw: Buffer }> = []
    // Fetch in small UID slices (5 at a time) so one poll never buffers 50+ full MIME messages in RAM at once.
    const BATCH = 5
    for (let i = 0; i < uids.length; i += BATCH) {
      const slice = uids.slice(i, i + BATCH)
      const seq = slice.join(',')
      const r = await this.command(`UID FETCH ${seq} (UID BODY.PEEK[])`, 45_000)
      if (r.status !== 'OK') continue
      for (const u of r.untagged) {
        const m = u.line.match(/UID\s+(\d+)/i)
        if (!m) continue
        const uid = parseInt(m[1]!, 10)
        const lit = u.literals[0]
        if (!lit) continue
        out.push({ uid, raw: lit })
      }
    }
    return out
  }

  async logout(): Promise<void> {
    if (this.closed) return
    try { await this.command('LOGOUT', 3_000) } catch { /* ignore */ }
    this.close()
  }

  close(): void {
    this.closed = true
    if (this.signal && this.onAbort) this.signal.removeEventListener('abort', this.onAbort)
    try { this.sock.destroy() } catch { /* ignore */ }
  }
}

function resolveImapParams(config: Record<string, unknown>, secret: Record<string, unknown>) {
  const presetId = str(config.preset, 'gmail')
  const preset = IMAP_PRESETS.find((p) => p.id === presetId)
  const host = str(config.host) || preset?.host || ''
  const port = num(config.port, preset?.port ?? 993)
  const useTls = config.tls === undefined ? (preset?.tls ?? true) : Boolean(config.tls)
  const username = str(config.username) || str(secret.username)
  const authMode = str(config.authMode, 'password')
  const rawPass = str(secret.password) || str(secret.appPassword) || str(secret.accessToken)
  // Google/QQ/163 display 16-char app passwords in space-separated groups; strip whitespace so pasting works directly.
  const password =
    authMode !== 'oauth2' && (presetId === 'gmail' || presetId === 'qq' || presetId === 'netease163')
      ? rawPass.replace(/\s+/g, '')
      : rawPass
  const rejectUnauthorized = config.rejectUnauthorized === undefined ? true : Boolean(config.rejectUnauthorized)
  return { host, port, useTls, username, password, authMode, rejectUnauthorized }
}

function mailboxSubject(rawName: string, label: string): SourceSubject {
  return {
    id: `email:folder:${rawName}`,
    kind: 'mailbox',
    label: (label || rawName).slice(0, 200),
  }
}

function rawFolderFromSubjectId(subjectId: string): string {
  return subjectId.startsWith('email:folder:') ? subjectId.slice('email:folder:'.length) : subjectId
}

async function syncImapOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
  const p = resolveImapParams(ctx.config, ctx.secret)
  if (!p.host || !p.username || !p.password) {
    throw new ProtocolError('E_CONNECTOR_CONFIG', 'IMAP host, username and password/app-password are required')
  }
  const client = await ImapClient.connect({
    host: p.host,
    port: p.port,
    useTls: p.useTls,
    rejectUnauthorized: p.rejectUnauthorized,
    signal: ctx.signal,
  })
  try {
    await client.login(p.username, p.password, p.authMode)
    const folders = await client.listMailboxes()
    const subjects = folders.map((f) => mailboxSubject(f.rawName, f.label))

    const fresh = await ctx.reload()
    const inboxSubjects = subjects.filter(
      (s) => s.id.toUpperCase() === 'EMAIL:FOLDER:INBOX' || s.label.toUpperCase() === 'INBOX',
    )
    const enabled: SourceSubject[] =
      fresh.monitoring.mode === 'all'
        ? (inboxSubjects.length > 0 ? inboxSubjects : [{ id: 'email:folder:INBOX', kind: 'mailbox', label: 'INBOX' }])
        : fresh.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

    const cursors: Record<string, string> = { ...(fresh.state.cursors ?? {}) }
    const maxBatch = Math.min(Math.max(num(ctx.config.maxPerSync, 30), 1), 100)
    const events: NormalizedEvent[] = []
    const failures: unknown[] = []

    for (const target of enabled) {
      if (ctx.signal.aborted) break
      const rawFolder = rawFolderFromSubjectId(target.id)
      try {
        const info = await client.examine(rawFolder)
        const prevCursor = cursors[target.id] || ''
        const [prevVal, prevUidStr] = prevCursor.split(':')
        const validityChanged = Boolean(prevCursor && prevVal !== info.uidValidity)
        const prevUid = prevVal === info.uidValidity ? parseInt(prevUidStr || '0', 10) : 0

        if (info.exists === 0) {
          if (validityChanged) {
            cursors[target.id] = `${info.uidValidity}:0`
          }
          continue
        }

        let candidateUids: number[]
        if (prevUid > 0) {
          candidateUids = (await client.uidSearch(`UID ${prevUid + 1}:*`))
            .filter((u) => u > prevUid)
            .sort((a, b) => a - b)
        } else {
          const allUids = (await client.uidSearch('ALL')).sort((a, b) => a - b)
          candidateUids = allUids.slice(-maxBatch)
        }

        if (candidateUids.length === 0) {
          if ((!prevCursor || validityChanged) && info.uidNext > 1) {
            cursors[target.id] = `${info.uidValidity}:${info.uidNext - 1}`
          } else if (validityChanged) {
            cursors[target.id] = `${info.uidValidity}:0`
          }
          continue
        }

        const batch = candidateUids.slice(0, maxBatch)
        const fetched = (await client.uidFetchRaw(batch)).sort((a, b) => a.uid - b.uid)
        let maxUid = prevUid
        for (const msg of fetched) {
          if (msg.uid > maxUid) maxUid = msg.uid
          const parsed = parseRfc822(msg.raw)
          events.push({
            externalId: `imap:${rawFolder}:${info.uidValidity}:${msg.uid}`,
            occurredAt: parsed.date,
            kind: 'email',
            actor: parsed.from.slice(0, 300),
            conversation: target.label,
            title: parsed.subject.slice(0, 500),
            text: parsed.text,
            subject: target,
          })
        }
        if (maxUid > prevUid) {
          cursors[target.id] = `${info.uidValidity}:${maxUid}`
        }
      } catch (err) {
        if (ctx.signal.aborted) throw err
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') throw err
        failures.push(err)
        ctx.log.warn({ sourceId: ctx.sourceId, folder: rawFolder, err: safeErrMsg(err) }, 'imap folder sync skipped')
      }
    }

    if (enabled.length > 0 && failures.length === enabled.length) {
      const first = failures[0]
      if (first instanceof ProtocolError) throw first
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', safeErrMsg(first))
    }

    return {
      subjects,
      events,
      statePatch: {
        cursors,
        accountLabel: p.username,
        lastSyncAt: Date.now(),
      },
    }
  } finally {
    await client.logout()
  }
}

export const imapConnector: CloudConnector = {
  provider: 'imap',

  async test(config, secret): Promise<ConnectorTestResult> {
    const p = resolveImapParams(config, secret)
    if (!p.host || !p.username || !p.password) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: 'Host, email address, and app password are required.',
      }
    }
    let client: ImapClient | null = null
    try {
      client = await ImapClient.connect({
        host: p.host,
        port: p.port,
        useTls: p.useTls,
        rejectUnauthorized: p.rejectUnauthorized,
      })
      await client.login(p.username, p.password, p.authMode)
      const folders = await client.listMailboxes()
      return {
        ok: true,
        accountLabel: p.username,
        subjects: folders.map((f) => mailboxSubject(f.rawName, f.label)),
      }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    } finally {
      if (client) await client.logout()
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    return syncImapOnce(ctx)
  },

  async run(ctx): Promise<void> {
    const pollIntervalMs = Math.max(num(ctx.config.pollIntervalMs, 120_000), 2_000)
    let backoffMs = 5_000
    await ctx.setStatus('connecting', null)

    while (!ctx.signal.aborted) {
      try {
        const res = await syncImapOnce(ctx)
        backoffMs = 5_000
        if (res.subjects.length > 0) await ctx.publishCatalog(res.subjects)
        if (res.events.length > 0) await ctx.ingest(res.events)
        await ctx.saveState({
          ...(res.statePatch ?? {}),
          status: 'connected',
          message: null,
        })
        await ctx.heartbeat('ok')
        await ctx.setStatus('connected', null)
        await sleepAbortable(pollIntervalMs, ctx.signal)
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        ctx.log.warn({ sourceId: ctx.sourceId, err: msg }, 'imap poll error')
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 60_000)
      }
    }
  },
}
