/** Session discovery types (sessions.md §3 rule 5). Own work. */
import type { EngineSessionMeta } from '../adapters/types.ts'

export interface RecentMessage { role: 'user' | 'agent'; text: string; at?: number | undefined }

export interface DiscoveredSession extends EngineSessionMeta {
  /** Absolute path of the transcript file (kept for incremental rescans; never sent to the hub). */
  file: string
  recent: RecentMessage[]
  /** Lines that could not be parsed (malformed / unknown shape). Diagnostic only. */
  skippedLines: number
  /** Schema generation guess; `unknown` when no known marker was found. */
  format: string
}

export interface SkippedBackgroundPluginSession {
  engineRef: string
  title: string
  cwd?: string | undefined
  lastAt?: number | undefined
  createdAt?: number | undefined
  file: string
  backgroundPlugin: string
  backgroundPluginReason: string
}

export interface ScanOptions {
  /** Explicit root. There is NO default: the real ~/.claude / ~/.codex is only scanned when the caller passes it. */
  root: string
  /** Messages kept per session (default 6). */
  recentLimit?: number
  /** Bytes read from the head / tail of each file (default 64 KiB / 64 KiB): never loads a whole large transcript. */
  headBytes?: number
  tailBytes?: number
  /** Only files modified at/after this epoch ms. */
  modifiedSince?: number
  /** Cap on files visited. */
  maxFiles?: number
  /** Whether to include subagent/sidechain transcripts in the result (default true). */
  includeSubagents?: boolean
  /** Whether to include background plugin observer sessions (e.g. claude-mem). Defaults to false for store scans and true for explicit `files` lookups. */
  includeBackgroundPlugins?: boolean
  /** Optional callback invoked for each background plugin observer session skipped when `includeBackgroundPlugins` is false. */
  onSkippedBackgroundPlugin?: (session: SkippedBackgroundPluginSession) => void
  /** Parse exactly these transcript files (already located) instead of walking the store. */
  files?: string[]
}
