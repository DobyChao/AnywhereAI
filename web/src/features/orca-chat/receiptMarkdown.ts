/**
 * Defensive Markdown repair for sub-session completion receipt bubbles (`executedOn`).
 *
 * New receipts produced by Hub preserve structured multi-line Markdown and balanced delimiters;
 * this lightweight guard ensures even legacy persisted receipts (where an older single-line
 * `…` truncation sliced through `**bold**`, inline backticks, or a fenced code block) never
 * bleed bold/code formatting across the rest of the bubble.
 *
 * Valid, balanced Markdown is returned verbatim with zero mutation.
 */

interface FenceState {
  char: '`' | '~'
  len: number
}

interface Span {
  start: number
  end: number
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const WORD_OR_CJK_CHAR_RE = /[\p{L}\p{N}\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u
const ASCII_WORD_RE = /[A-Za-z0-9]/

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

function findMatchingBackticks(s: string, from: number, len: number): number {
  let i = from
  while (i < s.length) {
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

function findCodeSpans(line: string): Span[] {
  const spans: Span[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] === '`' && !isEscaped(line, i)) {
      const run = countRun(line, i, '`')
      const close = findMatchingBackticks(line, i + run, run)
      if (close >= 0) {
        spans.push({ start: i, end: close + run })
        i = close + run
        continue
      }
      i += run
      continue
    }
    i++
  }
  return spans
}

function inSpans(idx: number, spans: readonly Span[]): boolean {
  for (const sp of spans) {
    if (idx >= sp.start && idx < sp.end) return true
  }
  return false
}

function findDelimiterPositions(line: string, delim: '***' | '**' | '__' | '~~', codeSpans: readonly Span[]): number[] {
  const out: number[] = []
  const ch = delim[0]!
  const len = delim.length
  let i = 0
  while (i + len <= line.length) {
    if (inSpans(i, codeSpans)) { i++; continue }
    if (line.startsWith(delim, i) && !isEscaped(line, i)) {
      const prev = i > 0 ? line[i - 1]! : ''
      const next = i + len < line.length ? line[i + len]! : ''
      if (prev !== ch && next !== ch && !(delim === '__' && ASCII_WORD_RE.test(prev) && ASCII_WORD_RE.test(next))) {
        out.push(i)
        i += len
        continue
      }
    }
    i++
  }
  return out
}

function repairSegment(seg: string, side: 'head' | 'tail' | 'strict'): string {
  if (!seg) return seg
  let out = seg

  // 1) Unmatched inline backticks
  const unmatchedTicks: Array<{ idx: number; len: number }> = []
  let i = 0
  while (i < out.length) {
    if (out[i] === '`' && !isEscaped(out, i)) {
      const run = countRun(out, i, '`')
      const close = findMatchingBackticks(out, i + run, run)
      if (close >= 0) {
        i = close + run
        continue
      }
      unmatchedTicks.push({ idx: i, len: run })
      i += run
      continue
    }
    i++
  }
  if (unmatchedTicks.length > 0) {
    if (side === 'head' && unmatchedTicks.length === 1 && out.slice(unmatchedTicks[0]!.idx + unmatchedTicks[0]!.len).trim().length > 0) {
      out = out + '`'.repeat(unmatchedTicks[0]!.len)
    } else {
      for (let k = unmatchedTicks.length - 1; k >= 0; k--) {
        const u = unmatchedTicks[k]!
        out = out.slice(0, u.idx) + out.slice(u.idx + u.len)
      }
    }
  }

  // 2) Unmatched strong / strike delimiters
  for (const delim of ['***', '**', '__', '~~'] as const) {
    const codeSpans = findCodeSpans(out)
    const positions = findDelimiterPositions(out, delim, codeSpans)
    if (positions.length % 2 === 0) continue
    if (side === 'head') {
      const lastPos = positions[positions.length - 1]!
      const after = out.slice(lastPos + delim.length)
      const trimmedAfter = after.trimEnd()
      if (
        trimmedAfter.length > 0
        && !/^\s/.test(after)
        && WORD_OR_CJK_CHAR_RE.test(trimmedAfter[trimmedAfter.length - 1]!)
      ) {
        out = out.slice(0, lastPos + delim.length) + trimmedAfter + delim
      } else {
        out = out.slice(0, lastPos) + after
      }
    } else if (side === 'tail') {
      const firstPos = positions[0]!
      out = out.slice(0, firstPos) + out.slice(firstPos + delim.length)
    } else {
      const lastPos = positions[positions.length - 1]!
      out = out.slice(0, lastPos) + out.slice(lastPos + delim.length)
    }
  }

  return out
}

/**
 * Repair any unbalanced Markdown fences, inline code spans, or bold/strike delimiters in a
 * receipt bubble text. Returns the original string untouched when already balanced.
 */
export function sanitizeReceiptMarkdown(text: string): string {
  if (!text) return text
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  let curFence: FenceState | null = null
  let changed = false
  const outLines: string[] = new Array(lines.length)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (curFence === null) {
      const openM = FENCE_OPEN_RE.exec(line)
      if (openM && (openM[1]![0] === '~' || !(openM[2] ?? '').includes('`'))) {
        curFence = { char: openM[1]![0] as '`' | '~', len: openM[1]!.length }
        outLines[i] = line
        continue
      }
      let nextLine: string
      if (line.includes(' … ')) {
        const idx = line.indexOf(' … ')
        const left = repairSegment(line.slice(0, idx), 'head')
        const right = repairSegment(line.slice(idx + 3), 'tail')
        nextLine = `${left} … ${right}`
      } else if (line.endsWith('…')) {
        nextLine = `${repairSegment(line.slice(0, -1), 'head')}…`
      } else {
        nextLine = repairSegment(line, 'strict')
      }
      if (nextLine !== line) changed = true
      outLines[i] = nextLine
    } else {
      const closeM = FENCE_CLOSE_RE.exec(line)
      if (closeM && closeM[1]![0] === curFence.char && closeM[1]!.length >= curFence.len) {
        curFence = null
      }
      outLines[i] = line
    }
  }

  if (curFence !== null) {
    outLines.push(curFence.char.repeat(curFence.len))
    changed = true
  }
  return changed ? outLines.join('\n') : text
}
