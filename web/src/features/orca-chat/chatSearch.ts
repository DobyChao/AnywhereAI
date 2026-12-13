/**
 * Pure virtual-scroll-compatible in-conversation search helpers (Batch 4 · G2.2 / CHAT-11).
 *
 * Searches the underlying block/node array directly (rather than mounted DOM) so hits inside
 * unmounted virtualized rows (>160 message groups) are discovered and jumped to via `scrollToIndex`.
 */

export interface SearchableBlockLike {
  key: string
  k: string
  n?: {
    k?: string
    text?: string
    label?: string
    summary?: string
    name?: string
    title?: string
    detail?: string
    output?: string
    input?: unknown
    message?: string
  }
  tools?: ReadonlyArray<{
    name?: string
    label?: string
    summary?: string
    output?: string
    input?: unknown
  }>
  items?: ReadonlyArray<{
    k?: string
    text?: string
    summary?: string
    name?: string
    output?: string
    input?: unknown
    hub?: { text?: string }
    procNodes?: ReadonlyArray<{
      k?: string
      text?: string
      name?: string
      title?: string
      summary?: string
      output?: string
      input?: unknown
    }>
  }>
}

export interface ChatSearchMatch {
  groupIndex: number
  key: string
  count: number
}

function collectTextFromInput(input: unknown): string {
  if (!input) return ''
  if (typeof input === 'string') return input
  if (typeof input === 'object') {
    const rec = input as Record<string, unknown>
    const parts: string[] = []
    for (const k of ['command', 'cmd', 'path', 'file_path', 'pattern', 'query', 'prompt', 'url', 'description', 'title']) {
      if (typeof rec[k] === 'string') parts.push(rec[k] as string)
    }
    return parts.join(' ')
  }
  return ''
}

export function extractGroupSearchText(group: readonly SearchableBlockLike[]): string {
  const parts: string[] = []
  for (const b of group) {
    if (b.n) {
      const n = b.n
      if (n.text) parts.push(n.text)
      if (n.title) parts.push(n.title)
      if (n.label) parts.push(n.label)
      if (n.summary) parts.push(n.summary)
      if (n.detail) parts.push(n.detail)
      if (n.message) parts.push(n.message)
      if (n.name) parts.push(n.name)
      if (n.output) parts.push(n.output)
      const inp = collectTextFromInput(n.input)
      if (inp) parts.push(inp)
    }
    if (b.tools) {
      for (const tool of b.tools) {
        if (tool.name) parts.push(tool.name)
        if (tool.label) parts.push(tool.label)
        if (tool.summary) parts.push(tool.summary)
        if (tool.output) parts.push(tool.output)
        const inp = collectTextFromInput(tool.input)
        if (inp) parts.push(inp)
      }
    }
    if (b.items) {
      for (const it of b.items) {
        if (it.text) parts.push(it.text)
        if (it.summary) parts.push(it.summary)
        if (it.name) parts.push(it.name)
        if (it.output) parts.push(it.output)
        const inp = collectTextFromInput(it.input)
        if (inp) parts.push(inp)
        if (it.hub?.text) parts.push(it.hub.text)
        if (it.procNodes) {
          for (const pn of it.procNodes) {
            if (pn.text) parts.push(pn.text)
            if (pn.title) parts.push(pn.title)
            if (pn.summary) parts.push(pn.summary)
            if (pn.name) parts.push(pn.name)
            if (pn.output) parts.push(pn.output)
            const pin = collectTextFromInput(pn.input)
            if (pin) parts.push(pin)
          }
        }
      }
    }
  }
  return parts.join('\n')
}

export function findChatMatches(
  groups: ReadonlyArray<ReadonlyArray<SearchableBlockLike>>,
  rawQuery: string,
): ChatSearchMatch[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return []
  const matches: ChatSearchMatch[] = []
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!
    const hay = extractGroupSearchText(group).toLowerCase()
    if (!hay) continue
    let count = 0
    let pos = 0
    while (true) {
      const hit = hay.indexOf(q, pos)
      if (hit < 0) break
      count++
      pos = hit + q.length
    }
    if (count > 0) {
      matches.push({
        groupIndex: i,
        key: group[0]?.key ?? String(i),
        count,
      })
    }
  }
  return matches
}

export function stepSearchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return 0
  return (current + delta + total) % total
}
