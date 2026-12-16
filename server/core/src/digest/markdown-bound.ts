/**
 * Markdown-aware bounding and delimiter repair for chat receipts, task summaries,
 * and long turn captures.
 *
 * Guarantees:
 * - Never collapses block-level `\n` structure into a single line (headings, `---`,
 *   lists, tables, blockquotes, and fenced code blocks remain valid Markdown).
 * - Prefers complete line / paragraph boundaries when truncating over-long replies.
 * - Never leaves unclosed fenced code blocks (```` ``` ```` / `~~~`), inline code spans,
 *   paired emphasis (`**`, `***`, `__`, `~~`, `*`), or broken links across truncation cuts.
 * - Uses `\n\n…\n\n` between multi-line head and tail slices so the ellipsis sits in its own
 *   paragraph (preventing Setext `---` heading misfires or list/blockquote absorption).
 */
import { safeSlice } from './summarize.ts'

interface FenceState {
  char: '`' | '~'
  len: number
  info: string
}

interface LineFenceInfo {
  before: FenceState | null
  after: FenceState | null
  opens: boolean
  closes: boolean
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const HEADING_ONLY_RE = /^[ ]{0,3}#{1,6}[ \t]+\S/
const SENTENCE_END_RE = /[。！？.!?；;]/
const WORD_OR_CJK_CHAR_RE = /[\p{L}\p{N}\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u
const ASCII_WORD_RE = /[A-Za-z0-9]/

function analyzeFences(lines: readonly string[], initialFence: FenceState | null = null): LineFenceInfo[] {
  const out: LineFenceInfo[] = new Array(lines.length)
  let cur: FenceState | null = initialFence
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const before = cur
    let opens = false
    let closes = false
    if (cur === null) {
      const m = FENCE_OPEN_RE.exec(line)
      if (m) {
        const marker = m[1]!
        const info = m[2] ?? ''
        // CommonMark: backtick info strings cannot contain backticks.
        if (marker[0] === '~' || !info.includes('`')) {
          cur = { char: marker[0] as '`' | '~', len: marker.length, info: info.trim() }
          opens = true
        }
      }
    } else {
      const m = FENCE_CLOSE_RE.exec(line)
      if (m && m[1]![0] === cur.char && m[1]!.length >= cur.len) {
        cur = null
        closes = true
      }
    }
    out[i] = { before, after: cur, opens, closes }
  }
  return out
}

function closingFenceFor(fence: FenceState): string {
  return fence.char.repeat(fence.len)
}

function openingFenceFor(fence: FenceState): string {
  return fence.info ? `${fence.char.repeat(fence.len)}${fence.info}` : fence.char.repeat(fence.len)
}

interface Span {
  start: number
  end: number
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

/** Find matching backtick run of exact length `len` starting at or after `from`. */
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

/** Return inline code span intervals `[start, end)` on a single line. */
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

/** Find Markdown inline link / image span `[label](dest)` starting at `[` or `![`. */
function matchInlineLinkAt(line: string, start: number, codeSpans: readonly Span[]): number {
  let pos = start
  if (line[pos] === '!') pos++
  if (line[pos] !== '[') return -1
  pos++
  let bracketDepth = 1
  while (pos < line.length && bracketDepth > 0) {
    if (inSpans(pos, codeSpans)) {
      const sp = codeSpans.find((c) => pos >= c.start && pos < c.end)!
      pos = sp.end
      continue
    }
    if (line[pos] === '\\') { pos += 2; continue }
    if (line[pos] === '[') bracketDepth++
    else if (line[pos] === ']') bracketDepth--
    pos++
  }
  if (bracketDepth !== 0 || line[pos] !== '(') return -1
  pos++
  let parenDepth = 1
  let inAngle = false
  let quote: '"' | "'" | null = null
  while (pos < line.length && parenDepth > 0) {
    const ch = line[pos]!
    if (quote) {
      if (ch === '\\') { pos += 2; continue }
      if (ch === quote) quote = null
      pos++
      continue
    }
    if (inAngle) {
      if (ch === '>') inAngle = false
      pos++
      continue
    }
    if (ch === '\\') { pos += 2; continue }
    if (ch === '<' && line[pos - 1] === '(') { inAngle = true; pos++; continue }
    if (ch === '"' || ch === "'") { quote = ch; pos++; continue }
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    pos++
  }
  return parenDepth === 0 ? pos : -1
}

/** Find non-overlapping outer inline Markdown spans (code, links/images, paired emphasis/strike) on one line. */
function findProtectedInlineSpans(line: string): Span[] {
  const codeSpans = findCodeSpans(line)
  const raw: Span[] = [...codeSpans]

  // Links & images
  let i = 0
  while (i < line.length) {
    if (inSpans(i, codeSpans)) { i++; continue }
    if ((line[i] === '[' || (line[i] === '!' && line[i + 1] === '[')) && !isEscaped(line, i)) {
      const end = matchInlineLinkAt(line, i, codeSpans)
      if (end > i) {
        raw.push({ start: i, end })
        i = end
        continue
      }
    }
    i++
  }

  // Paired `***`, `**`, `__`, `~~`, and flanking `*`
  for (const delim of ['***', '**', '__', '~~', '*'] as const) {
    const positions = findDelimiterPositions(line, delim, codeSpans)
    for (let k = 0; k + 1 < positions.length; k += 2) {
      raw.push({ start: positions[k]!, end: positions[k + 1]! + delim.length })
    }
  }

  if (raw.length <= 1) return raw
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Span[] = []
  for (const sp of raw) {
    const prev = merged[merged.length - 1]
    if (!prev || sp.start >= prev.end) merged.push({ ...sp })
    else if (sp.end > prev.end) prev.end = sp.end
  }
  return merged
}

/** Check if a delimiter occurrence at `[idx, idx + len)` is a real Markdown emphasis/strike marker (not list bullet, arithmetic `*`, or snake_case `_`). */
function isValidDelimiterOccurrence(line: string, idx: number, delim: '***' | '**' | '__' | '~~' | '*'): boolean {
  if (isEscaped(line, idx)) return false
  const ch = delim[0]!
  const len = delim.length
  const prev = idx > 0 ? line[idx - 1]! : ''
  const next = idx + len < line.length ? line[idx + len]! : ''

  // Require exact run length so `**` is not matched inside `***` and `*` is not matched inside `**`.
  if (prev === ch || next === ch) return false

  if (delim === '*') {
    // List bullet at start of line (`* item`)
    if (/^[ \t]*$/.test(line.slice(0, idx)) && (next === ' ' || next === '\t')) return false
    // Space-surrounded `*` (e.g., `2 * 3`)
    if ((!prev || /\s/.test(prev)) && (!next || /\s/.test(next))) return false
  }
  if (delim === '__') {
    // Intra-word `__` like `foo__bar`
    if (ASCII_WORD_RE.test(prev) && ASCII_WORD_RE.test(next)) return false
  }
  return true
}

function findDelimiterPositions(line: string, delim: '***' | '**' | '__' | '~~' | '*', codeSpans: readonly Span[]): number[] {
  const out: number[] = []
  const len = delim.length
  let i = 0
  while (i + len <= line.length) {
    if (inSpans(i, codeSpans)) { i++; continue }
    if (line.startsWith(delim, i) && isValidDelimiterOccurrence(line, i, delim)) {
      out.push(i)
      i += len
      continue
    }
    i++
  }
  return out
}

/** Repair unbalanced inline code, emphasis, strike, or broken links on a single truncated line. */
function repairInlineSegment(seg: string, side: 'head' | 'tail' | 'strict'): string {
  if (!seg) return seg
  let out = seg

  // 1) Strip dangling incomplete Markdown link syntax at the cut edge.
  if (side === 'head') {
    // Cut inside `[label](https://...` or `![alt](path...`
    const openLink = out.match(/!?\[[^\]\n]*\]\([^)\n]*$/)
    if (openLink && openLink.index !== undefined && !inSpans(openLink.index, findCodeSpans(out))) {
      out = out.slice(0, openLink.index).trimEnd()
    }
  } else {
    // Cut leaving orphan `...)` fragment from a dropped `[label](...` at the very start
    const orphanClose = out.match(/^[^[\n()]*\)/)
    if (orphanClose && !out.slice(0, orphanClose[0].length).includes('(') && orphanClose[0].length <= 160) {
      const rest = out.slice(orphanClose[0].length).trimStart()
      if (rest.length > 0 && /[:/.?#]/.test(orphanClose[0])) out = rest
    }
  }

  // 2) Balance unmatched inline backtick runs.
  {
    const unmatched: Array<{ idx: number; len: number }> = []
    let i = 0
    while (i < out.length) {
      if (out[i] === '`' && !isEscaped(out, i)) {
        const run = countRun(out, i, '`')
        const close = findMatchingBackticks(out, i + run, run)
        if (close >= 0) {
          i = close + run
          continue
        }
        unmatched.push({ idx: i, len: run })
        i += run
        continue
      }
      i++
    }
    if (unmatched.length > 0) {
      if (side === 'head') {
        const last = unmatched[unmatched.length - 1]!
        const after = out.slice(last.idx + last.len)
        if (after.trim().length > 0 && unmatched.length === 1) {
          out = out + '`'.repeat(last.len)
        } else {
          // Strip all unmatched backtick runs from right to left.
          for (let k = unmatched.length - 1; k >= 0; k--) {
            const u = unmatched[k]!
            out = out.slice(0, u.idx) + out.slice(u.idx + u.len)
          }
        }
      } else {
        for (let k = unmatched.length - 1; k >= 0; k--) {
          const u = unmatched[k]!
          out = out.slice(0, u.idx) + out.slice(u.idx + u.len)
        }
      }
    }
  }

  // 3) Balance unmatched `***`, `**`, `__`, `~~`, `*` outside inline code spans.
  const delims: readonly ('***' | '**' | '__' | '~~' | '*')[] = side === 'head' || side === 'tail'
    ? ['***', '**', '__', '~~', '*']
    : ['***', '**', '__', '~~']
  for (const delim of delims) {
    const codeSpans = findCodeSpans(out)
    const positions = findDelimiterPositions(out, delim, codeSpans)
    if (positions.length % 2 === 0) continue
    if (side === 'head') {
      const lastPos = positions[positions.length - 1]!
      const after = out.slice(lastPos + delim.length)
      const trimmedAfter = after.trimEnd()
      // Only close when the delimiter actually opens non-whitespace content and ends on a word/CJK char;
      // otherwise strip the dangling marker so no stray delimiter or accidental bold/italic bleed survives.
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
      // Tail cut: the FIRST delimiter is the orphan closer left behind when the opening marker was sliced off.
      const firstPos = positions[0]!
      out = out.slice(0, firstPos) + out.slice(firstPos + delim.length)
    } else {
      // Untruncated line safety pass: strip the last dangling strong/strike marker only (never mutate single `*`).
      const lastPos = positions[positions.length - 1]!
      out = out.slice(0, lastPos) + out.slice(lastPos + delim.length)
    }
  }

  return out
}

/**
 * Repair broken Markdown delimiters in an already-truncated text (e.g., legacy single-line
 * `compressText` / `truncateText` fallback strings containing ` … ` or ending with `…`).
 * Leaves already-balanced Markdown untouched.
 */
export function repairTruncatedMarkdown(text: string): string {
  if (!text) return text
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const fences = analyzeFences(lines)
  const outLines: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const f = fences[i]!
    if (f.before !== null || f.opens || f.closes) {
      outLines.push(line)
      continue
    }
    if (line.includes(' … ')) {
      const idx = line.indexOf(' … ')
      const left = repairInlineSegment(line.slice(0, idx), 'head')
      const right = repairInlineSegment(line.slice(idx + 3), 'tail')
      outLines.push(`${left} … ${right}`)
    } else if (line.endsWith('…')) {
      const body = repairInlineSegment(line.slice(0, -1), 'head')
      outLines.push(`${body}…`)
    } else if (line.startsWith('…')) {
      const body = repairInlineSegment(line.slice(1), 'tail')
      outLines.push(`…${body}`)
    } else {
      // Untruncated line: only repair clearly unbalanced strong/code/strike delimiters (never touch globs like `file_*.png`).
      outLines.push(repairInlineSegment(line, 'strict'))
    }
  }

  // Close any unclosed fenced code block left dangling at EOF.
  const endFence = fences[fences.length - 1]?.after ?? null
  if (endFence !== null) {
    outLines.push(closingFenceFor(endFence))
  }
  return outLines.join('\n')
}

function sliceSingleLineHead(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  if (maxChars <= 0) return ''

  const spans = findProtectedInlineSpans(line)
  let cut = maxChars
  // Never cut through the middle of a protected inline span if snapping back leaves useful text.
  for (const sp of spans) {
    if (sp.start < cut && cut < sp.end) {
      if (sp.start >= Math.floor(maxChars * 0.25)) {
        cut = sp.start
      }
      break
    }
  }

  // Prefer snapping back to a sentence boundary or whitespace within the last 30%.
  const minSnap = Math.floor(cut * 0.7)
  let snapped = cut
  let foundSentence = false
  for (let i = cut - 1; i >= minSnap; i--) {
    if (SENTENCE_END_RE.test(line[i]!) && !inSpans(i, spans)) {
      snapped = i + 1
      foundSentence = true
      break
    }
  }
  if (!foundSentence) {
    for (let i = cut - 1; i >= minSnap; i--) {
      if (line[i] === ' ' && !inSpans(i, spans)) {
        snapped = i
        break
      }
    }
  }

  let result = repairInlineSegment(safeSlice(line, 0, snapped).trimEnd(), 'head')
  if (result.length > maxChars) {
    // Leave room for closing delimiters (`***` / `` ` ``) so repair never exceeds `maxChars`.
    const tighter = Math.max(0, maxChars - 4)
    result = repairInlineSegment(safeSlice(line, 0, tighter).trimEnd(), 'head')
  }
  if (result.length > maxChars) {
    result = repairInlineSegment(safeSlice(line, 0, maxChars).trimEnd(), 'strict')
  }
  if (result.length > maxChars) {
    result = safeSlice(result, 0, maxChars).trimEnd()
  }
  return result
}

function sliceSingleLineTail(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  if (maxChars <= 0) return ''

  const spans = findProtectedInlineSpans(line)
  let start = line.length - maxChars
  // Never start inside a protected inline span if snapping forward leaves useful text.
  for (const sp of spans) {
    if (sp.start < start && start < sp.end) {
      if (line.length - sp.end >= Math.floor(maxChars * 0.25)) {
        start = sp.end
      }
      break
    }
  }

  const maxSnap = Math.min(line.length - 1, start + Math.floor(maxChars * 0.3))
  let snapped = start
  let foundSentence = false
  for (let i = start; i <= maxSnap; i++) {
    if (SENTENCE_END_RE.test(line[i]!) && !inSpans(i, spans)) {
      snapped = i + 1
      foundSentence = true
      break
    }
  }
  if (!foundSentence) {
    for (let i = start; i <= maxSnap; i++) {
      if (line[i] === ' ' && !inSpans(i, spans)) {
        snapped = i + 1
        break
      }
    }
  }

  let result = repairInlineSegment(safeSlice(line, snapped).trimStart(), 'tail')
  if (result.length > maxChars) {
    result = safeSlice(result, result.length - maxChars).trimStart()
    result = repairInlineSegment(result, 'tail')
  }
  while (result.length > maxChars && result.length > 0) {
    result = safeSlice(result, 1).trimStart()
  }
  return result
}

/**
 * Take complete Markdown lines from the top of `lines` within `budget` characters,
 * keeping fenced code blocks balanced and dropping dangling trailing headings.
 */
function takeMarkdownHead(
  lines: readonly string[],
  fences: readonly LineFenceInfo[],
  budget: number,
): { text: string; linesUsed: number } {
  if (lines.length === 0 || budget <= 0) return { text: '', linesUsed: 0 }

  const kept: string[] = []
  let usedLen = 0
  let linesUsed = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const f = fences[i]!
    const addLen = (kept.length > 0 ? 1 : 0) + line.length
    const closeCost = f.after ? 1 + closingFenceFor(f.after).length : 0
    if (usedLen + addLen + closeCost <= budget) {
      kept.push(line)
      usedLen += addLen
      linesUsed = i + 1
    } else {
      // If complete lines used less than half the budget because line `i` is a single oversized
      // prose paragraph (not a fence/heading/table), safely slice line `i` at a span-safe boundary
      // rather than wasting most of the budget.
      const sepCost = kept.length > 0 ? 1 : 0
      const remaining = budget - usedLen - sepCost - closeCost
      const isTableOrHeading = /^[ \t]*\|/.test(line) || HEADING_ONLY_RE.test(line)
      if (usedLen < budget * 0.5 && remaining >= 120 && !f.opens && !f.closes && f.before === null && !isTableOrHeading) {
        const partial = sliceSingleLineHead(line, remaining)
        if (partial.length > 0) {
          kept.push(partial)
          usedLen += sepCost + partial.length
          linesUsed = i + 1
        }
      }
      break
    }
  }

  if (kept.length === 0) {
    // Even the first line exceeds budget: slice the first line safely.
    const first = lines[0]!
    const f0 = fences[0]!
    if (f0.opens) return { text: '', linesUsed: 0 }
    return { text: sliceSingleLineHead(first, budget), linesUsed: 1 }
  }

  // Trim trailing blank lines and dangling heading-only lines right before the ellipsis.
  while (kept.length > 1) {
    const lastIdx = kept.length - 1
    const lastLine = kept[lastIdx]!.trim()
    const inFence = fences[lastIdx]!.before !== null || fences[lastIdx]!.opens
    if (lastLine === '' && !inFence) {
      kept.pop()
      linesUsed--
      continue
    }
    if (!inFence && HEADING_ONLY_RE.test(kept[lastIdx]!)) {
      kept.pop()
      linesUsed--
      continue
    }
    break
  }

  // If the last kept line is a fence opener with zero body lines inside it, drop the empty opener.
  if (kept.length > 1 && fences[kept.length - 1]!.opens) {
    kept.pop()
    linesUsed--
    while (kept.length > 1 && kept[kept.length - 1]!.trim() === '' && fences[kept.length - 1]!.before === null) {
      kept.pop()
      linesUsed--
    }
  }

  // If we ended inside an open fence, close it cleanly so code styling never leaks past `…`.
  const endFence = kept.length > 0 ? fences[kept.length - 1]!.after : null
  if (endFence !== null) {
    kept.push(closingFenceFor(endFence))
  }

  return { text: kept.join('\n').trimEnd(), linesUsed }
}

/**
 * Take complete Markdown lines from the bottom of `lines` within `budget` characters,
 * starting at or after `minLineIdx` and preserving balanced fenced code blocks.
 */
function takeMarkdownTail(
  lines: readonly string[],
  fences: readonly LineFenceInfo[],
  budget: number,
  minLineIdx = 0,
): string {
  if (lines.length === 0 || budget <= 0 || minLineIdx >= lines.length) return ''

  let startIdx = lines.length
  let usedLen = 0

  for (let i = lines.length - 1; i >= minLineIdx; i--) {
    const line = lines[i]!
    const f = fences[i]!
    const addLen = (startIdx < lines.length ? 1 : 0) + line.length
    const openCost = f.before && !f.closes ? openingFenceFor(f.before).length + 1 : 0
    if (usedLen + addLen + openCost <= budget) {
      startIdx = i
      usedLen += addLen
    } else {
      break
    }
  }

  if (startIdx >= lines.length) {
    // Even the last line alone exceeds budget: slice the last non-empty line safely.
    let lastNonEmpty = lines.length - 1
    while (lastNonEmpty > minLineIdx && lines[lastNonEmpty]!.trim() === '') lastNonEmpty--
    const lastLine = lines[lastNonEmpty]!
    const lf = fences[lastNonEmpty]!
    if (lf.before !== null || lf.closes) {
      // Plain slice inside a code block — wrap in matching fence if room permits.
      const fence = lf.before ?? { char: '`' as const, len: 3, info: '' }
      const openLine = openingFenceFor(fence)
      const closeLine = closingFenceFor(fence)
      const innerBudget = budget - openLine.length - closeLine.length - 2
      if (innerBudget > 20) {
        return `${openLine}\n${safeSlice(lastLine, Math.max(0, lastLine.length - innerBudget))}\n${closeLine}`
      }
      return safeSlice(lastLine, Math.max(0, lastLine.length - budget)).trimStart()
    }
    return sliceSingleLineTail(lastLine, budget)
  }

  const slice = lines.slice(startIdx)
  let firstOffset = startIdx

  // Drop leading blank lines outside fences.
  while (slice.length > 1 && slice[0]!.trim() === '' && fences[firstOffset]!.before === null) {
    slice.shift()
    firstOffset++
  }

  // If the very first kept line is an orphan closing fence (the body above it was dropped), drop it.
  if (slice.length > 0 && fences[firstOffset]!.closes) {
    slice.shift()
    firstOffset++
    while (slice.length > 1 && slice[0]!.trim() === '' && fences[firstOffset]!.before === null) {
      slice.shift()
      firstOffset++
    }
  }

  if (slice.length === 0) return ''

  // If the first kept line sits inside an open fence, prepend the matching opening fence.
  const startFence = fences[firstOffset]!.before
  if (startFence !== null) {
    const openLine = openingFenceFor(startFence)
    if (openLine.length + 1 + slice.join('\n').length <= budget) {
      slice.unshift(openLine)
    } else {
      // Skip ahead to the line right after this fence closes so no orphan closing fence leaks.
      let afterClose = firstOffset
      while (afterClose < lines.length && !fences[afterClose]!.closes) afterClose++
      if (afterClose + 1 < lines.length) {
        return takeMarkdownTail(lines, fences, budget, afterClose + 1)
      }
    }
  }

  // Ensure EOF fence is closed if the original text itself had an unclosed fence.
  const endFence = fences[lines.length - 1]!.after
  if (endFence !== null) {
    const closeLine = closingFenceFor(endFence)
    if (slice.join('\n').length + 1 + closeLine.length <= budget) {
      slice.push(closeLine)
    }
  }

  return slice.join('\n').trimStart()
}

export interface BoundMarkdownOptions {
  /** Primary conclusion heading/section pattern to prioritize when truncating. */
  conclusionPattern?: RegExp
  /** Secondary fallback section pattern (e.g. deliverables) if `conclusionPattern` is absent. */
  fallbackSectionPattern?: RegExp
  /** Fraction of budget allocated to tail when no conclusion section is found (default 0.5). */
  tailShare?: number
}

/**
 * Bound Markdown text to `maxChars` while preserving valid block structure,
 * line/paragraph boundaries, fenced code blocks, and balanced inline formatting.
 */
export function boundMarkdownText(
  text: string,
  maxChars: number,
  opts: BoundMarkdownOptions = {},
): string {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 0) return ''
  if (maxChars <= 24) {
    const firstLine = normalized.split('\n')[0] ?? normalized
    return sliceSingleLineHead(firstLine, Math.max(1, maxChars - 1)) + '…'
  }

  const lines = normalized.split('\n')
  const fences = analyzeFences(lines)

  // Single-line input: use span-safe mid-line head + tail with ` … `.
  if (lines.length === 1) {
    const sep = ' … '
    const avail = Math.max(16, maxChars - sep.length)
    const tailShare = opts.tailShare ?? 0.45
    const tailBudget = Math.max(8, Math.floor(avail * tailShare))
    const headBudget = Math.max(8, avail - tailBudget)
    const headPart = sliceSingleLineHead(lines[0]!, headBudget)
    const tailPart = sliceSingleLineTail(lines[0]!, tailBudget)
    if (!headPart) return tailPart.slice(0, maxChars)
    if (!tailPart) return headPart.slice(0, maxChars)
    const joined = `${headPart}${sep}${tailPart}`
    return joined.length <= maxChars ? joined : sliceSingleLineHead(lines[0]!, maxChars - 1) + '…'
  }

  const sep = '\n\n…\n\n'
  const avail = Math.max(40, maxChars - sep.length)

  // 1) Look for an explicit conclusion / deliverables section outside code fences.
  let conclIdx = -1
  let fallbackIdx = -1
  if (opts.conclusionPattern || opts.fallbackSectionPattern) {
    for (let i = 0; i < lines.length; i++) {
      if (fences[i]!.before !== null || fences[i]!.opens) continue
      const trimmed = lines[i]!.trim()
      if (!trimmed) continue
      if (opts.fallbackSectionPattern?.test(trimmed)) {
        if (fallbackIdx === -1) fallbackIdx = i
      } else if (opts.conclusionPattern?.test(trimmed)) {
        if (conclIdx === -1) conclIdx = i
      }
    }
    if (conclIdx === -1) conclIdx = fallbackIdx
  }

  if (conclIdx > 0) {
    const beforeLines = lines.slice(0, conclIdx)
    const beforeFences = fences.slice(0, conclIdx)
    const conclLines = lines.slice(conclIdx)
    const conclFences = fences.slice(conclIdx)
    const conclFull = conclLines.join('\n').trim()

    if (conclFull.length > 0 && beforeLines.some((l) => l.trim() !== '')) {
      const conclBudget = Math.min(conclFull.length, Math.floor(avail * 0.65))
      const headBudget = Math.max(40, avail - conclBudget)
      const head = takeMarkdownHead(beforeLines, beforeFences, headBudget)

      let conclPart: string
      if (conclFull.length <= conclBudget) {
        conclPart = conclFull
      } else {
        // Keep the conclusion heading line plus as much of the conclusion as fits cleanly.
        const headingLine = conclLines[0]!
        const restLines = conclLines.slice(1)
        const restFences = conclFences.slice(1)
        const subBudget = conclBudget - headingLine.length - sep.length
        if (HEADING_ONLY_RE.test(headingLine) && subBudget >= 80 && restLines.length > 0) {
          const restTail = takeMarkdownTail(restLines, restFences, subBudget, 0)
          conclPart = restTail ? `${headingLine}${sep}${restTail}` : takeMarkdownTail(conclLines, conclFences, conclBudget, 0)
        } else {
          conclPart = takeMarkdownTail(conclLines, conclFences, conclBudget, 0)
        }
      }

      if (head.text && conclPart) {
        const combined = `${head.text}${sep}${conclPart}`
        if (combined.length <= maxChars) return combined
      }
    }
  }

  // 2) General line-aware head + tail split.
  const tailShare = opts.tailShare ?? 0.5
  const headBudget = Math.max(20, Math.floor(avail * (1 - tailShare)))
  const head = takeMarkdownHead(lines, fences, headBudget)
  const tailBudget = Math.max(20, avail - head.text.length)
  const tailText = takeMarkdownTail(lines, fences, tailBudget, head.linesUsed)

  if (head.text && tailText) {
    const combined = `${head.text}${sep}${tailText}`
    if (combined.length <= maxChars) return combined
  }
  if (head.text) {
    const fallback = `${head.text}\n\n…`
    if (fallback.length <= maxChars) return fallback
    return takeMarkdownHead(lines, fences, maxChars - 3).text + '\n\n…'
  }
  if (tailText) {
    const fallback = `…\n\n${tailText}`
    if (fallback.length <= maxChars) return fallback
  }
  return sliceSingleLineHead(lines[0] ?? normalized, Math.max(1, maxChars - 1)) + '…'
}

/**
 * Markdown-safe join of separately buffered `head` and `tail` chunks (used by `TurnFold`
 * `TextCollector` when a raw assistant reply exceeds `LIMITS.digest.replyText`).
 */
export function boundMarkdownHeadTailParts(
  headChunk: string,
  tailChunk: string,
  maxChars: number,
): string {
  const sep = '\n\n…\n\n'
  const avail = Math.max(40, maxChars - sep.length)
  const tailBudget = Math.min(tailChunk.length, Math.max(80, Math.floor(avail * 0.2)))
  const headBudget = Math.max(80, avail - tailBudget)

  const headLines = headChunk.replace(/\r\n?/g, '\n').split('\n')
  const headFences = analyzeFences(headLines)
  const headPart = takeMarkdownHead(headLines, headFences, headBudget).text

  // Drop the first (likely mid-line sliced) partial line of `tailChunk` when multiple lines exist.
  let cleanTail = tailChunk.replace(/\r\n?/g, '\n')
  const firstNl = cleanTail.indexOf('\n')
  if (firstNl >= 0 && firstNl < cleanTail.length - 1) {
    cleanTail = cleanTail.slice(firstNl + 1)
  }
  const tailLines = cleanTail.split('\n')
  const tailFences = analyzeFences(tailLines)
  // If `tailChunk` has an odd number of fences (started inside a code block), skip past the orphan closing fence.
  let minTailIdx = 0
  for (let i = 0; i < tailLines.length; i++) {
    if (tailFences[i]!.opens && tailFences[tailLines.length - 1]!.after !== null) {
      // Unclosed fence at EOF in tail chunk means the first fence line was actually a closing fence.
      minTailIdx = i + 1
      break
    }
  }
  const tailPart = takeMarkdownTail(tailLines, tailFences, Math.max(40, avail - headPart.length), minTailIdx)

  if (headPart && tailPart) {
    const combined = `${headPart}${sep}${tailPart}`
    if (combined.length <= maxChars) return combined
  }
  return boundMarkdownText(headChunk, maxChars)
}
