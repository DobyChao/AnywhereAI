/**
 * Classification of background plugin observer sessions (e.g. claude-mem) and
 * search query filtering with `-keyword` / `-"phrase"` exclusion syntax for
 * external session discovery.
 */
import { isObj, str } from './lines.ts'

export interface BackgroundPluginMatch {
  /** Short identifier of the background plugin, e.g. 'claude-mem' or 'observer'. */
  plugin: string
  /** Diagnostic reason category for testing and observability. */
  reason: string
}

export interface BackgroundPluginProbe {
  engine?: string | undefined
  cwd?: string | undefined
  title?: string | undefined
  firstUser?: string | undefined
  /** Transcript file path on disk (used for literal observer segment or encoded-dir fallback when cwd is absent). */
  file?: string | undefined
  /** Explicit observer/plugin metadata extracted from transcript JSONL records. */
  metaPlugin?: string | undefined
}

const KNOWN_PLUGIN_TAGS = new Set(['claude-mem', 'claude-mem-observer', 'memory-observer'])

/**
 * Extract an explicit background plugin / observer tag from a transcript JSONL record,
 * when a plugin annotates its synthetic sessions directly.
 */
export function extractBackgroundPluginMeta(rec: Record<string, unknown>): string | undefined {
  const directFlag = rec.isObserver === true || rec.observerSession === true || rec.isBackgroundPlugin === true
  const rawTag = str(rec.backgroundPlugin) ?? str(rec.plugin) ?? str(rec.source) ?? str(rec.origin)
  const normTag = rawTag?.trim().toLowerCase()
  if (directFlag) {
    if (normTag === 'claude-mem-observer') return 'claude-mem'
    return normTag && normTag.length <= 60 ? normTag : 'observer'
  }
  if (normTag && KNOWN_PLUGIN_TAGS.has(normTag)) {
    return normTag.startsWith('claude-mem') ? 'claude-mem' : normTag
  }
  const meta = isObj(rec.metadata) ? rec.metadata : undefined
  if (meta) {
    if (meta.isObserver === true || meta.observerSession === true || meta.isBackgroundPlugin === true) {
      const mt = (str(meta.backgroundPlugin) ?? str(meta.plugin) ?? str(meta.source))?.trim().toLowerCase()
      if (mt === 'claude-mem-observer') return 'claude-mem'
      return mt && mt.length <= 60 ? mt : 'observer'
    }
    const mt = (str(meta.backgroundPlugin) ?? str(meta.plugin) ?? str(meta.source))?.trim().toLowerCase()
    if (mt && KNOWN_PLUGIN_TAGS.has(mt)) {
      return mt.startsWith('claude-mem') ? 'claude-mem' : mt
    }
  }
  return undefined
}

const PROMPT_SIGNATURES: ReadonlyArray<{ re: RegExp; plugin: string; reason: string }> = [
  // claude-mem tool payload condenser observer prompt
  { re: /^condense the tool payload below\b/i, plugin: 'claude-mem', reason: 'prompt_condense_payload' },
  // claude-mem primary-session observation stream XML wrapper
  { re: /^<observed_from_primary_session\b/i, plugin: 'claude-mem', reason: 'prompt_observed_xml' },
  // claude-mem continuing memory observer prompt
  { re: /^hello memory agent,\s*you are continuing to observe\b/i, plugin: 'claude-mem', reason: 'prompt_memory_agent' },
  // claude-mem specialized observer system/user prompt
  { re: /^you are (?:a )?claude-mem,\s*a specialized observer\b/i, plugin: 'claude-mem', reason: 'prompt_claude_mem_observer' },
]

function splitPathSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter(Boolean).map((seg) => seg.toLowerCase())
}

function matchObserverPathSegments(p: string): BackgroundPluginMatch | undefined {
  const segs = splitPathSegments(p)
  if (segs.length === 0) return undefined
  const hasClaudeMemDotDir = segs.includes('.claude-mem')
  if (segs.includes('observer-sessions')) {
    return {
      plugin: hasClaudeMemDotDir ? 'claude-mem' : 'observer',
      reason: 'cwd_observer_sessions',
    }
  }
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === '.claude-mem' && (segs[i + 1] === 'observer' || segs[i + 1] === 'observers')) {
      return { plugin: 'claude-mem', reason: 'cwd_observer_sessions' }
    }
  }
  return undefined
}

function matchPromptSignature(text: string | undefined): BackgroundPluginMatch | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed || trimmed === '(untitled)') return undefined
  for (const sig of PROMPT_SIGNATURES) {
    if (sig.re.test(trimmed)) return { plugin: sig.plugin, reason: sig.reason }
  }
  return undefined
}

function matchEncodedProjectDir(file: string): BackgroundPluginMatch | undefined {
  const segs = file.split(/[\\/]+/).filter(Boolean)
  if (segs.length < 2) return undefined
  const parentDir = segs[segs.length - 2]!
  if (/(?:^|-)--?claude-mem-observer-sessions(?:-|$)/i.test(parentDir)) {
    return { plugin: 'claude-mem', reason: 'encoded_project_dir' }
  }
  if (/(?:^|-)observer-sessions(?:--[a-z0-9_-]+|-\d+)?$/i.test(parentDir)) {
    return { plugin: 'observer', reason: 'encoded_project_dir' }
  }
  return undefined
}

/**
 * Identify whether an external session belongs to a background plugin observer
 * (e.g. claude-mem's observer-sessions directory or synthetic observer prompts).
 *
 * Designed for high precision: never matches normal user sessions that merely
 * live in a repo named `claude-mem` or discuss `claude-mem` mid-prompt.
 */
export function classifyBackgroundPluginSession(probe: BackgroundPluginProbe): BackgroundPluginMatch | undefined {
  if (probe.metaPlugin) {
    return { plugin: probe.metaPlugin, reason: 'transcript_meta' }
  }

  const promptMatch = matchPromptSignature(probe.firstUser) ?? matchPromptSignature(probe.title)
  const cwdMatch = probe.cwd ? matchObserverPathSegments(probe.cwd) : undefined

  if (cwdMatch) {
    // Prefer specific plugin attribution (e.g. 'claude-mem') when prompt also matches.
    return promptMatch ? { plugin: promptMatch.plugin, reason: cwdMatch.reason } : cwdMatch
  }

  if (promptMatch) return promptMatch

  if (probe.file) {
    const fileSegMatch = matchObserverPathSegments(probe.file)
    if (fileSegMatch) return { plugin: fileSegMatch.plugin, reason: 'file_observer_sessions' }
    if (!probe.cwd) {
      const encodedMatch = matchEncodedProjectDir(probe.file)
      if (encodedMatch) return encodedMatch
    }
  }

  return undefined
}

export interface ParsedExternalQuery {
  include: string[]
  exclude: string[]
}

/**
 * Parse an external session search query supporting:
 * - Positive terms and quoted phrases (`refactor`, `"fix auth"`, `my-app`, `--fork-session`)
 * - Exclusion keywords (`-observer`, `-observer-sessions`)
 * - Exclusion quoted phrases (`-"Condense the tool payload"`, `- "Condense the tool payload"`)
 *
 * Bare `-` (e.g. mid-typing or `Title - Subtitle` separator) is ignored so it never
 * causes unexpected exclusions or flicker.
 */
export function parseExternalSessionQuery(raw: string | undefined): ParsedExternalQuery {
  const include: string[] = []
  const exclude: string[] = []
  if (!raw) return { include, exclude }
  const s = raw.trim()
  if (!s) return { include, exclude }

  let i = 0
  const n = s.length

  const readQuoted = (quote: string): string => {
    i++ // skip opening quote
    let buf = ''
    while (i < n) {
      const ch = s[i]!
      if (ch === '\\' && i + 1 < n && (s[i + 1] === quote || s[i + 1] === '\\')) {
        buf += s[i + 1]!
        i += 2
        continue
      }
      if (ch === quote) {
        i++ // skip closing quote
        break
      }
      buf += ch
      i++
    }
    return buf
  }

  while (i < n) {
    while (i < n && /\s/.test(s[i]!)) i++
    if (i >= n) break

    const ch = s[i]!
    if (ch === '"' || ch === "'") {
      const val = readQuoted(ch).trim().toLowerCase()
      if (val) include.push(val)
      continue
    }

    if (ch === '-') {
      const next = i + 1 < n ? s[i + 1] : undefined
      if (next === undefined) {
        i++
        continue
      }
      // `- "phrase"` / `- 'phrase'` exclusion syntax; leave `foo - bar` intact as separator.
      if (/\s/.test(next)) {
        let j = i + 1
        while (j < n && /\s/.test(s[j]!)) j++
        if (j < n && (s[j] === '"' || s[j] === "'")) {
          i = j
          const val = readQuoted(s[i]!).trim().toLowerCase()
          if (val) exclude.push(val)
          continue
        }
        i++
        continue
      }
      // Preserve `--flag` CLI tokens as positive search terms.
      if (next === '-') {
        const start = i
        while (i < n && !/\s/.test(s[i]!)) i++
        const val = s.slice(start, i).toLowerCase()
        if (val) include.push(val)
        continue
      }
      // `-"phrase"` or `-'phrase'`
      if (next === '"' || next === "'") {
        i++
        const val = readQuoted(next).trim().toLowerCase()
        if (val) exclude.push(val)
        continue
      }
      // `-keyword`
      i++
      const start = i
      while (i < n && !/\s/.test(s[i]!)) i++
      const val = s.slice(start, i).toLowerCase()
      if (val) exclude.push(val)
      continue
    }

    const start = i
    while (i < n && !/\s/.test(s[i]!)) i++
    const val = s.slice(start, i).toLowerCase()
    if (val) include.push(val)
  }

  return { include, exclude }
}

export interface SearchableExternalSession {
  title: string
  cwd?: string | undefined
  engineRef: string
  sourceLabel?: string | undefined
  agentId: string
  backgroundPlugin?: string | undefined
}

/**
 * Evaluate a parsed search query against an external session item.
 * All positive terms must match at least one field; no excluded term may match any field.
 */
export function matchesExternalSessionQuery(
  item: SearchableExternalSession,
  parsed: ParsedExternalQuery,
): boolean {
  if (parsed.include.length === 0 && parsed.exclude.length === 0) return true
  const fields = [
    item.title.toLowerCase(),
    item.cwd?.toLowerCase() ?? '',
    item.engineRef.toLowerCase(),
    item.sourceLabel?.toLowerCase() ?? '',
    item.agentId.toLowerCase(),
    item.backgroundPlugin?.toLowerCase() ?? '',
  ]
  const contains = (term: string): boolean => fields.some((f) => f.includes(term))
  for (const inc of parsed.include) {
    if (!contains(inc)) return false
  }
  for (const exc of parsed.exclude) {
    if (contains(exc)) return false
  }
  return true
}
