/** Tolerant JSONL reading: head + tail windows only (including `.jsonl.zst` zstd archives), malformed lines counted and skipped. Own work. */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import * as zlib from 'node:zlib'

export interface JsonlWindow { head: unknown[]; tail: unknown[]; skipped: number; size: number }

const MAX_ZST_READ_BYTES = 24 * 1024 * 1024

function readTailSync(file: string, maxBytes: number): { text: string; truncated: boolean } {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    if (size <= 0) return { text: '', truncated: false }
    const truncated = size > maxBytes
    const len = truncated ? maxBytes : size
    const start = truncated ? size - len : 0
    const buf = Buffer.allocUnsafe(len)
    let offset = 0
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    return { text: buf.subarray(0, offset).toString('utf8'), truncated }
  } finally {
    closeSync(fd)
  }
}

/** Read a plain UTF-8 text file or a `.zst` zstd-compressed file into a bounded UTF-8 string. */
export function readPossiblyZstText(file: string, maxBytes = MAX_ZST_READ_BYTES): { text: string; truncated: boolean } {
  if (file.toLowerCase().endsWith('.zst')) {
    const zstdDecompress = (zlib as unknown as {
      zstdDecompressSync?: (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer
    }).zstdDecompressSync
    if (typeof zstdDecompress !== 'function') return { text: '', truncated: false }
    const fd = openSync(file, 'r')
    let compressed: Buffer
    try {
      const size = fstatSync(fd).size
      if (size > maxBytes) return { text: '', truncated: true }
      compressed = Buffer.allocUnsafe(size)
      let offset = 0
      while (offset < size) {
        const n = readSync(fd, compressed, offset, size - offset, offset)
        if (n <= 0) break
        offset += n
      }
      if (offset < size) compressed = compressed.subarray(0, offset)
    } finally {
      closeSync(fd)
    }
    // Cap decompressed allocation to avoid OOM on high-ratio zstd logs (e.g. repeated event storms).
    const hardOutputCap = Math.max(maxBytes * 2, 32 * 1024 * 1024)
    let decompressed: Buffer
    try {
      decompressed = zstdDecompress(compressed, { maxOutputLength: hardOutputCap })
    } catch {
      return { text: '', truncated: true }
    }
    if (decompressed.length <= maxBytes) {
      return { text: decompressed.toString('utf8'), truncated: false }
    }
    return { text: decompressed.subarray(decompressed.length - maxBytes).toString('utf8'), truncated: true }
  }
  return readTailSync(file, maxBytes)
}

function readRange(fd: number, start: number, length: number): string {
  const buf = Buffer.alloc(length)
  const n = readSync(fd, buf, 0, length, start)
  return buf.subarray(0, n).toString('utf8')
}

function parseLines(text: string, dropFirst: boolean, dropLast: boolean, out: unknown[]): number {
  const lines = text.split('\n')
  if (dropFirst) lines.shift()
  if (dropLast) lines.pop()
  let skipped = 0
  for (const l of lines) {
    const t = l.trim()
    if (t === '') continue
    try { out.push(JSON.parse(t)) } catch { skipped++ }
  }
  return skipped
}

/** Read the first `headBytes` and the last `tailBytes` of a JSONL (or `.jsonl.zst`) file (partial first/last lines of a window are dropped). */
export function readJsonlWindow(file: string, headBytes = 65_536, tailBytes = 65_536): JsonlWindow {
  if (file.toLowerCase().endsWith('.zst')) {
    try {
      const { text } = readPossiblyZstText(file, MAX_ZST_READ_BYTES)
      const head: unknown[] = []
      const tail: unknown[] = []
      const size = Buffer.byteLength(text, 'utf8')
      if (size <= headBytes + tailBytes) {
        const skipped = parseLines(text, false, false, head)
        return { head, tail: [], skipped, size }
      }
      const buf = Buffer.from(text, 'utf8')
      let skipped = parseLines(buf.subarray(0, headBytes).toString('utf8'), false, true, head)
      skipped += parseLines(buf.subarray(buf.length - tailBytes).toString('utf8'), true, false, tail)
      return { head, tail, skipped, size }
    } catch {
      return { head: [], tail: [], skipped: 0, size: 0 }
    }
  }
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const head: unknown[] = []
    const tail: unknown[] = []
    if (size <= headBytes + tailBytes) {
      const skipped = parseLines(readRange(fd, 0, size), false, false, head)
      return { head, tail: [], skipped, size }
    }
    let skipped = parseLines(readRange(fd, 0, headBytes), false, true, head)
    skipped += parseLines(readRange(fd, size - tailBytes, tailBytes), true, false, tail)
    return { head, tail, skipped, size }
  } finally { closeSync(fd) }
}

export const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** Timestamp (ISO string or epoch s/ms) -> epoch ms. */
export function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? undefined : t }
  return undefined
}

/** Text of a message content that is either a string or an array of blocks. Tool blocks are ignored. */
export function textOfContent(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((b) => (isObj(b) && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') ? str(b.text) ?? '' : '')).filter(Boolean).join('\n')
}

export const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)
