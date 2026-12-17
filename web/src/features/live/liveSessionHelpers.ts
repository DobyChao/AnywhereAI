/**
 * Pure session visibility, cache-patching, and cross-session answer key helpers for `useLive.ts`.
 * Zero React dependencies so unit tests exercise the exact runtime functions directly.
 */
import { put, sameJsonValue, snapshot } from '../../lib/cache'
import { visibleSession } from '../../lib/api/mappers'
import type { SessionMeta } from '../../lib/api/protocol'

/** Composite key isolating identical `requestId`s across distinct sessions in `AnswerTracker`. */
export function sessionAnswerKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`
}

/**
 * Visible user-facing live session predicate:
 * excludes both `kind === 'ask-fork'` side-channel forks AND `worker === true` background
 * worker sessions (Monitor Bot / Briefing Bot periodic runs) so they never leak into normal lists.
 */
export function isVisibleLiveSession(
  meta: Pick<SessionMeta, 'kind' | 'worker'> | null | undefined,
): boolean {
  if (!meta) return false
  return visibleSession(meta as SessionMeta) && meta.worker !== true
}

/**
 * Strip heavy per-session slash-command catalogs (often 10–30 KB each) from list entries so the top-100 session list
 * stays compact (~30–50 KB instead of 600 KB–1.5 MB) and always persists cleanly across client restarts.
 * Active chat views fetch full per-session commands via `/snapshot`, `GET /sessions/:id`, and `/commands`.
 */
export function stripHeavySessionListFields(meta: SessionMeta): SessionMeta {
  if (!meta || meta.commands === undefined) return meta
  const { commands: _dropped, ...slim } = meta
  return slim
}

/**
 * Apply an authoritative SSE `meta` frame to `live:<hk>:sessions`.
 * Returns `true` when the frame was fully handled (including intentionally ignoring absent
 * hidden `worker` / `ask-fork` sessions so callers do NOT fire redundant REST list refetches).
 */
export function patchCachedSessionMeta(hk: string, rawMeta: SessionMeta, persistKey?: string): boolean {
  const meta = stripHeavySessionListFields(rawMeta)
  const key = `live:${hk}:sessions`
  const persistTarget: boolean | string = persistKey ?? true
  const cur = snapshot<SessionMeta[]>(key, persistKey)
  if (!cur) return !isVisibleLiveSession(meta)
  const idx = cur.value.findIndex((s) => s.id === meta.id)
  if (!isVisibleLiveSession(meta)) {
    if (idx < 0) return true
    const next = cur.value.slice()
    next.splice(idx, 1)
    put(key, next, persistTarget)
    return true
  }
  if (idx < 0) {
    // Upsert newly-opened / on-demand hydrated visible session; never evict `meta` itself if older than row #100.
    const sorted = [meta, ...cur.value].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    let next = sorted.slice(0, 100)
    if (!next.some((s) => s.id === meta.id)) {
      next = [...sorted.slice(0, 99), meta]
    }
    put(key, next, persistTarget)
    return true
  }
  const prev = cur.value[idx]!
  const merged: SessionMeta = {
    ...prev,
    ...meta,
    workingMode: meta.workingMode,
    backgroundTasks: meta.backgroundTasks,
    ...((prev.lastReadAt ?? 0) > (meta.lastReadAt ?? 0) ? { lastReadAt: prev.lastReadAt } : {}),
    ...((prev.lastUnreadAt ?? 0) > (meta.lastUnreadAt ?? 0) ? { lastUnreadAt: prev.lastUnreadAt } : {}),
  }
  if (merged.workingMode === undefined) delete merged.workingMode
  if (merged.backgroundTasks === undefined) delete merged.backgroundTasks
  // Several live hooks apply the same SSE frame; once the cache already holds it, skip the copy and the notify fan-out.
  if (sameJsonValue(prev, merged)) return true
  const next = cur.value.slice()
  next[idx] = merged
  put(key, next, persistTarget)
  return true
}

/** Optimistically remove a permanently deleted session from `live:<hk>:sessions` and its persisted snapshot. */
export function removeCachedSession(hk: string, sessionId: string, persistKey?: string): boolean {
  const key = `live:${hk}:sessions`
  const persistTarget: boolean | string = persistKey ?? true
  const cur = snapshot<SessionMeta[]>(key, persistKey)
  if (!cur) return false
  const idx = cur.value.findIndex((s) => s.id === sessionId)
  if (idx < 0) return false
  const next = cur.value.slice()
  next.splice(idx, 1)
  put(key, next, persistTarget)
  return true
}
