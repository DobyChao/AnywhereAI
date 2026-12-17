/**
 * Pure selection helpers for the External Session Importer (`ImportSessionModal`).
 * Kept framework-free so multi-select, Shift+Click range selection, and cross-filter
 * selection preservation can be unit-tested directly under `node --test`.
 */

export interface ExternalSessionRow {
  agentId: string
  engine: string
  engineRef: string
  title: string
  cwd?: string
  model?: string
  createdAt?: number
  lastAt?: number
  messageCount?: number
  sourceStore?: string
  sourceLabel?: string
  importedSessionId?: string
  matchedProjectId?: string
  matchedProjectName?: string
  canImportHistory?: boolean
  isBackgroundPlugin?: boolean
  backgroundPlugin?: string
}

export interface ExternalSessionsQueryInput {
  agentFilter?: string
  query?: string
  limit: number
  includeBackgroundPlugins?: boolean
}

/** Build query parameters for `GET /api/v1/devices/:id/external-sessions`. */
export function buildExternalSessionsQuery(input: ExternalSessionsQueryInput): Record<string, string> {
  const trimmed = input.query?.trim() ?? ''
  return {
    ...(input.agentFilter ? { agentId: input.agentFilter } : {}),
    ...(trimmed ? { query: trimmed } : {}),
    ...(input.includeBackgroundPlugins ? { includeBackgroundPlugins: '1' } : {}),
    limit: String(input.limit),
  }
}

export const rowKeyOf = (row: Pick<ExternalSessionRow, 'agentId' | 'engineRef'>) => `${row.agentId}\u0000${row.engineRef}`

/**
 * Reconcile selected sessions when a fresh list arrives (e.g. after refresh, search, or agent filter change).
 * - Preserves selections that are currently outside the active search/agent filter.
 * - Drops selections that have since become imported (`importedSessionId` set).
 * - Refreshes metadata for visible selected rows.
 */
export function reconcileSelectionAfterLoad(
  current: Map<string, ExternalSessionRow>,
  loaded: readonly ExternalSessionRow[],
): Map<string, ExternalSessionRow> {
  if (current.size === 0) return current
  let changed = false
  const next = new Map(current)
  for (const row of loaded) {
    const key = rowKeyOf(row)
    if (!next.has(key)) continue
    if (row.importedSessionId) {
      next.delete(key)
      changed = true
    } else if (next.get(key) !== row) {
      next.set(key, row)
      changed = true
    }
  }
  return changed ? next : current
}

/**
 * Toggle a single row or Shift+Click contiguous range of importable rows in the visible list.
 * Already-imported rows are never selectable and are skipped during range selection.
 */
export function toggleRowSelection(
  current: Map<string, ExternalSessionRow>,
  visibleItems: readonly ExternalSessionRow[],
  targetRow: ExternalSessionRow,
  opts: { shiftKey?: boolean; anchorKey?: string | null } = {},
): { next: Map<string, ExternalSessionRow>; anchorKey: string | null } {
  const prevAnchor = opts.anchorKey ?? null
  if (targetRow.importedSessionId) {
    return { next: current, anchorKey: prevAnchor }
  }
  const targetKey = rowKeyOf(targetRow)
  const willSelect = !current.has(targetKey)
  const next = new Map(current)

  if (opts.shiftKey && prevAnchor) {
    const anchorIdx = visibleItems.findIndex((r) => rowKeyOf(r) === prevAnchor)
    const targetIdx = visibleItems.findIndex((r) => rowKeyOf(r) === targetKey)
    if (anchorIdx >= 0 && targetIdx >= 0) {
      const start = Math.min(anchorIdx, targetIdx)
      const end = Math.max(anchorIdx, targetIdx)
      for (let i = start; i <= end; i++) {
        const r = visibleItems[i]!
        if (r.importedSessionId) continue
        const k = rowKeyOf(r)
        if (willSelect) next.set(k, r)
        else next.delete(k)
      }
      return { next, anchorKey: targetKey }
    }
  }

  if (willSelect) next.set(targetKey, targetRow)
  else next.delete(targetKey)
  return { next, anchorKey: targetKey }
}

/**
 * Select all visible importable rows, or deselect all visible importable rows if all are already selected.
 * Selections outside the current filter/search are preserved so multi-agent / multi-query batch picking works.
 */
export function toggleVisibleSelection(
  current: Map<string, ExternalSessionRow>,
  visibleImportable: readonly ExternalSessionRow[],
): Map<string, ExternalSessionRow> {
  if (visibleImportable.length === 0) return current
  const allSelected = visibleImportable.every((r) => current.has(rowKeyOf(r)))
  const next = new Map(current)
  if (allSelected) {
    for (const r of visibleImportable) next.delete(rowKeyOf(r))
  } else {
    for (const r of visibleImportable) next.set(rowKeyOf(r), r)
  }
  return next
}
