/**
 * Shared dynamic width range & clamping for the desktop/web right-hand Inspector sidebar (Chat & Inbox).
 *
 * Design:
 * - Narrower floor (`INSPECTOR_MIN_W = 240px`): keeps workspace tab pills, `+` button, and panel toolbars
 *   crisp while letting users tuck the right sidebar tightly to reclaim main canvas space.
 * - Dynamic wider ceiling: scales with the actual `[main + inspector]` split workspace width instead of
 *   a small hardcoded cap, leaving at least `INSPECTOR_MAIN_MIN_W = 320px` for the main conversation /
 *   review stage and capping at `INSPECTOR_MAX_WORKSPACE_RATIO = 0.80` on ultrawide displays so the main
 *   column never collapses to a sliver.
 * - Non-destructive preference persistence: saved widths survive temporary window narrowing (sanitized up
 *   to `INSPECTOR_PERSIST_MAX_W = 4096px`) and smoothly restore as the window or split container widens.
 */

export const INSPECTOR_MIN_W = 240
export const INSPECTOR_MAIN_MIN_W = 320
export const INSPECTOR_MAX_WORKSPACE_RATIO = 0.8
export const INSPECTOR_PERSIST_MAX_W = 4096

export interface InspectorBoundsInput {
  /** Width of the horizontal split container (e.g. `.page.chat` or `.inbox-split`). */
  containerWidth: number
  /** Width occupied by the left sibling pane inside the split container (e.g. `.chat-list` or `.inbox-rail`). */
  leftPaneWidth: number
  /** Lower bound for the Inspector width (defaults to `INSPECTOR_MIN_W = 240`). */
  minWidth?: number
  /** Minimum width preserved for the primary content pane (defaults to `INSPECTOR_MAIN_MIN_W = 320`). */
  minMainWidth?: number
  /** Maximum fraction of the `[main + inspector]` workspace that the Inspector may occupy (defaults to `0.80`). */
  maxWorkspaceRatio?: number
}

export interface InspectorWidthRange {
  min: number
  max: number
  workspaceWidth: number
}

export function computeInspectorWidthRange(input: InspectorBoundsInput): InspectorWidthRange {
  const min = Math.max(160, Math.round(Number.isFinite(input.minWidth) ? (input.minWidth as number) : INSPECTOR_MIN_W))
  const minMain = Math.max(0, Math.round(Number.isFinite(input.minMainWidth) ? (input.minMainWidth as number) : INSPECTOR_MAIN_MIN_W))
  const ratioRaw = Number.isFinite(input.maxWorkspaceRatio) ? (input.maxWorkspaceRatio as number) : INSPECTOR_MAX_WORKSPACE_RATIO
  const ratio = Math.min(0.95, Math.max(0.4, ratioRaw))

  const containerW = Number.isFinite(input.containerWidth) && input.containerWidth > 0 ? input.containerWidth : 0
  const leftW = Number.isFinite(input.leftPaneWidth) && input.leftPaneWidth > 0 ? input.leftPaneWidth : 0
  const workspaceWidth = Math.max(0, containerW - leftW)

  if (workspaceWidth <= 0) {
    return { min, max: min, workspaceWidth: 0 }
  }

  const maxByMain = Math.floor(workspaceWidth - minMain)
  const maxByRatio = Math.floor(workspaceWidth * ratio)
  const max = Math.max(min, Math.min(maxByMain, maxByRatio))
  return { min, max, workspaceWidth: Math.round(workspaceWidth) }
}

/** Clamp an effective Inspector width into the dynamic `[min, max]` range for the current layout geometry. */
export function clampInspectorWidth(value: number, input: InspectorBoundsInput): number {
  const { min, max } = computeInspectorWidthRange(input)
  if (!Number.isFinite(value)) return min
  return Math.round(Math.min(max, Math.max(min, value)))
}

/**
 * Sanitize a persisted Inspector width read from storage WITHOUT truncating to a narrow screen cap,
 * so a wide preference saved on a large monitor survives temporary window narrowing and restores cleanly.
 */
export function sanitizePersistedInspectorWidth(raw: unknown, fallback: number): number {
  const safeFallback = Number.isFinite(fallback) ? Math.round(Math.min(INSPECTOR_PERSIST_MAX_W, Math.max(INSPECTOR_MIN_W, fallback))) : 380
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return safeFallback
  return Math.round(Math.min(INSPECTOR_PERSIST_MAX_W, Math.max(INSPECTOR_MIN_W, raw)))
}

/** Balanced initial width when the user has not dragged the Inspector yet. */
export function defaultInspectorWidthFor(viewportWidth: number, opts?: { ratio?: number; min?: number; max?: number }): number {
  const ratio = opts?.ratio ?? 0.3
  const lo = opts?.min ?? 360
  const hi = opts?.max ?? 440
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return Math.round((lo + hi) / 2)
  return Math.round(Math.min(hi, Math.max(lo, viewportWidth * ratio)))
}

/**
 * Measure live split-container and left-pane widths from the DOM, falling back safely to viewport
 * dimensions before first paint or in non-DOM/hidden keep-alive states.
 */
export function measureInspectorContainerBounds(opts: {
  containerEl?: HTMLElement | null
  containerSelector?: string
  leftPaneSelector: string
  fallbackOuterRailW: number
  fallbackLeftPaneW: number
  minWidth?: number
  minMainWidth?: number
  maxWorkspaceRatio?: number
}): InspectorBoundsInput {
  let containerWidth = 0
  let leftPaneWidth = 0
  const container =
    opts.containerEl
    ?? (typeof document !== 'undefined' && opts.containerSelector
      ? document.querySelector<HTMLElement>(opts.containerSelector)
      : null)

  if (container) {
    const rect = container.getBoundingClientRect()
    if (rect.width > 0) {
      containerWidth = rect.width
      const leftEl = container.querySelector<HTMLElement>(opts.leftPaneSelector)
      if (leftEl) {
        const leftRect = leftEl.getBoundingClientRect()
        if (leftRect.width > 0) leftPaneWidth = leftRect.width
      }
    }
  }

  if (containerWidth <= 0) {
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280
    containerWidth = Math.max(0, vw - opts.fallbackOuterRailW)
    leftPaneWidth = opts.fallbackLeftPaneW
  }

  return {
    containerWidth,
    leftPaneWidth,
    minWidth: opts.minWidth,
    minMainWidth: opts.minMainWidth,
    maxWorkspaceRatio: opts.maxWorkspaceRatio,
  }
}
