/**
 * Shared LLM gateway presets and real-catalog selection helpers for QuickApiModal & ModelApiForm.
 *
 * Design invariant:
 * - Presets only provide endpoint/protocol convenience and ranking hints (`preferredModels`).
 * - We NEVER inject fake/hardcoded models into a gateway's catalog; selectable models always come
 *   either from the gateway's real `/models` response or explicit user entry.
 */
import type { GatewayModelEntry, ModelInput } from '../../lib/setup'
import { isApiError } from '../../lib/api/client'

export const MAX_ENABLED_MODELS = 64
export const AUTO_SELECT_ALL_THRESHOLD = 20
export const LARGE_CATALOG_AUTO_LIMIT = 8

export interface GatewayPreset {
  id: string
  label: string
  protocol: ModelInput['protocol']
  url: string
  keyPlaceholder: string
  /** Ranking hints used ONLY to choose default/initial selection from models actually returned by the gateway. */
  preferredModels: readonly string[]
}

export const GATEWAY_PRESETS: readonly GatewayPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'anthropic',
    url: 'https://api.deepseek.com/anthropic',
    keyPlaceholder: 'sk-...',
    preferredModels: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    url: 'https://api.openai.com/v1',
    keyPlaceholder: 'sk-...',
    preferredModels: ['gpt-5.2', 'gpt-5', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o4-mini', 'o3'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    protocol: 'anthropic',
    url: 'https://api.anthropic.com',
    keyPlaceholder: 'sk-ant-...',
    preferredModels: [
      'claude-sonnet-4-5',
      'claude-opus-4-5',
      'claude-sonnet-4-20250514',
      'claude-opus-4-20250514',
      'claude-3-7-sonnet-20250219',
      'claude-3-5-sonnet-20241022',
      'claude-3-5-haiku-20241022',
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    url: 'https://openrouter.ai/api/v1',
    keyPlaceholder: 'sk-or-...',
    preferredModels: [
      'anthropic/claude-sonnet-4',
      'openai/gpt-4.1',
      'deepseek/deepseek-chat-v3-0324',
      'google/gemini-2.5-pro',
    ],
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    protocol: 'openai',
    url: 'https://api.siliconflow.cn/v1',
    keyPlaceholder: 'sk-...',
    preferredModels: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen3-235B-A22B'],
  },
  {
    id: 'qwen',
    label: 'Qwen',
    protocol: 'openai',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyPlaceholder: 'sk-...',
    preferredModels: ['qwen3-max', 'qwen-max', 'qwen-plus', 'qwen-turbo'],
  },
  {
    id: 'moonshot',
    label: 'Kimi',
    protocol: 'openai',
    url: 'https://api.moonshot.cn/v1',
    keyPlaceholder: 'sk-...',
    preferredModels: ['kimi-k2-0905-preview', 'kimi-k2-0711-preview', 'moonshot-v1-128k', 'moonshot-v1-32k'],
  },
  {
    id: 'zhipu',
    label: 'GLM',
    protocol: 'openai',
    url: 'https://open.bigmodel.cn/api/paas/v4',
    keyPlaceholder: '...',
    preferredModels: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5', 'glm-4.7', 'glm-4.6', 'glm-4.5', 'glm-4-plus', 'glm-4-air'],
  },
  {
    id: 'zhipu-coding',
    label: 'GLM Coding',
    protocol: 'openai',
    url: 'https://open.bigmodel.cn/api/coding/paas/v4',
    keyPlaceholder: '...',
    preferredModels: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-4.7', 'glm-4.6', 'glm-4.5'],
  },
  {
    id: 'gemini',
    label: 'Gemini',
    protocol: 'openai',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyPlaceholder: 'AIza...',
    preferredModels: ['gemini-2.5-pro', 'gemini-2.5-flash', 'models/gemini-2.5-pro', 'models/gemini-2.5-flash'],
  },
  {
    id: 'custom',
    label: 'Custom',
    protocol: 'openai',
    url: '',
    keyPlaceholder: 'sk-...',
    preferredModels: [],
  },
]

const ENDPOINT_SUFFIX_RE = /\/+(chat\/completions|completions|responses|messages|models)(\?[^#]*)?(#.*)?$/i

export function normGatewayUrl(raw: string, protocol?: ModelInput['protocol']): string {
  let s = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!s) return ''
  if (ENDPOINT_SUFFIX_RE.test(s)) {
    s = s.replace(ENDPOINT_SUFFIX_RE, '')
  } else {
    s = s.replace(/#.*$/, '')
  }
  s = s.replace(/\/+$/, '')
  if (protocol === 'anthropic' && /\/v1$/i.test(s)) {
    s = s.replace(/\/v1$/i, '').replace(/\/+$/, '')
  }
  return s
}

export function canonicalGatewayKey(raw: string, protocol?: ModelInput['protocol']): string {
  const norm = normGatewayUrl(raw, protocol)
  if (!norm) return ''
  try {
    const u = new URL(norm)
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}${u.search}`
  } catch {
    return norm.toLowerCase()
  }
}

export function sameGatewayUrl(a: string, b: string, protocol?: ModelInput['protocol']): boolean {
  const ka = canonicalGatewayKey(a, protocol)
  const kb = canonicalGatewayKey(b, protocol)
  return Boolean(ka && kb && ka === kb)
}

/** True once the input looks like a real http(s) URL with a valid host (safe to trigger debounced auto-fetch). */
export function isValidGatewayUrl(raw: string): boolean {
  const cleaned = normGatewayUrl(raw)
  if (!cleaned) return false
  try {
    const u = new URL(cleaned)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (u.username || u.password || u.search || u.hash) return false
    const host = u.hostname
    if (!host) return false
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true
    return host.includes('.') && !host.endsWith('.')
  } catch {
    return false
  }
}

/** True when `raw` uses plain `http://` targeting a non-loopback host (requires explicit user confirmation). */
export function isInsecureHttpGatewayUrl(raw: string): boolean {
  const cleaned = normGatewayUrl(raw)
  if (!cleaned) return false
  try {
    const u = new URL(cleaned)
    if (u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase()
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') return false
    return true
  } catch {
    return false
  }
}

export function detectPresetForUrl(url: string, protocol: ModelInput['protocol']): string {
  const norm = canonicalGatewayKey(url, protocol).toLowerCase()
  if (!norm) return 'custom'
  for (const p of GATEWAY_PRESETS) {
    if (p.id === 'custom') continue
    const pNorm = canonicalGatewayKey(p.url, p.protocol).toLowerCase()
    if (norm === pNorm && p.protocol === protocol) return p.id
    // Also match bare host without `/v1` or `/anthropic` (e.g. `https://api.anthropic.com/v1` -> anthropic,
    // and `https://api.deepseek.com` / `https://api.deepseek.com/v1` / `https://api.deepseek.com/anthropic` -> deepseek)
    const strippedInput = norm.replace(/\/(anthropic|v\d+)$/i, '').replace(/\/v\d+$/i, '')
    const strippedPreset = pNorm.replace(/\/(anthropic|v\d+)$/i, '').replace(/\/v\d+$/i, '')
    if (strippedInput === strippedPreset && (p.protocol === protocol || p.id === 'deepseek')) return p.id
  }
  return 'custom'
}

const NON_CHAT_MODEL_RE =
  /(^|[/_:-])(text-embedding|embedding|embed|bge|rerank|whisper|tts|dall-e|gpt-image|image-gen|sora|moderation|omni-moderation|transcribe|speech|realtime|audio-preview|davinci|babbage|curie|ada|flux|stable-diffusion|kolors|cosyvoice|fish-speech|sensevoice|funasr|sdxl|wan2|cogview|cogvideo|veo|imagen)([/_:-]|$)/i

/** Heuristic to skip obvious non-chat models (embeddings, TTS, image gen, Whisper) ONLY when auto-selecting defaults. */
export function isLikelyChatModel(id: string): boolean {
  return !NON_CHAT_MODEL_RE.test(id.trim())
}

/** Parse one or more user-typed model IDs separated by commas, semicolons, or newlines. */
export function parseCustomModelIds(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[\n,;]+/)) {
    const id = part.trim()
    if (!id || id.length > 200 || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Compute initial selected models + default model after fetching a gateway's real `/models` catalog.
 * - If the user already has models selected for this gateway, preserve their selection.
 * - For small/medium gateways (<= 20 chat models, e.g. DeepSeek, Anthropic, Kimi, GLM, Gemini, custom):
 *   auto-select ALL returned chat models so Chief & DSH can switch freely across the whole gateway!
 * - For huge aggregators (> 20 chat models, e.g. OpenAI, OpenRouter, SiliconFlow):
 *   auto-select matching preferred models (topped up to 8 chat models) while showing all models in the searchable list.
 */
export function pickInitialGatewaySelection(
  fetchedModels: readonly GatewayModelEntry[],
  presetId: string,
  currentSelected: readonly string[],
  currentPrimary: string,
): { selected: string[]; primary: string } {
  if (currentSelected.length > 0) {
    const cleanSelected = currentSelected.slice(0, MAX_ENABLED_MODELS)
    const primary = currentPrimary && cleanSelected.includes(currentPrimary) ? currentPrimary : cleanSelected[0]!
    return { selected: cleanSelected, primary }
  }
  if (fetchedModels.length === 0) {
    return { selected: [], primary: '' }
  }

  const chatModels = fetchedModels.filter((m) => isLikelyChatModel(m.id))
  const pool = chatModels.length > 0 ? chatModels : fetchedModels
  const poolIds = pool.map((m) => m.id)

  const preset = GATEWAY_PRESETS.find((p) => p.id === presetId)
  const preferredMatches: string[] = []
  const seenPref = new Set<string>()
  for (const pref of preset?.preferredModels ?? []) {
    const prefLow = pref.toLowerCase()
    const exact = poolIds.find((id) => id.toLowerCase() === prefLow)
    const prefix = exact ?? poolIds.find((id) => id.toLowerCase().startsWith(prefLow + '-') || id.toLowerCase().endsWith('/' + prefLow))
    if (prefix && !seenPref.has(prefix)) {
      seenPref.add(prefix)
      preferredMatches.push(prefix)
    }
  }

  if (poolIds.length <= AUTO_SELECT_ALL_THRESHOLD) {
    const selected = poolIds.slice(0, MAX_ENABLED_MODELS)
    const primary = preferredMatches[0] ?? selected[0] ?? ''
    return { selected, primary }
  }

  const selected: string[] = []
  const seenSel = new Set<string>()
  for (const id of preferredMatches) {
    if (selected.length >= LARGE_CATALOG_AUTO_LIMIT) break
    seenSel.add(id)
    selected.push(id)
  }
  for (const id of poolIds) {
    if (selected.length >= LARGE_CATALOG_AUTO_LIMIT) break
    if (seenSel.has(id)) continue
    seenSel.add(id)
    selected.push(id)
  }
  return { selected, primary: selected[0] ?? '' }
}

/**
 * Extract structured `{ code, detail }` from Desktop IPC (`SetupActionError`) or Hub REST (`ApiError`)
 * gateway failures so the UI can display both the localized guidance and the upstream gateway's exact reason.
 */
export function extractModelGatewayError(
  err: unknown,
  fallbackCode = 'E_MODEL_CONNECTION',
): { code: string; detail: string } {
  if (isApiError(err)) {
    const details = err.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : undefined
    const gatewayCode = typeof details?.['gatewayError'] === 'string' && /^E_[A-Z_]+$/.test(details['gatewayError'])
      ? details['gatewayError']
      : (details?.['reason'] === 'insecure' ? 'E_HTTPS_REQUIRED' : undefined)
    const code = gatewayCode ?? err.code
    const upstreamDetail = typeof details?.['upstreamDetail'] === 'string' ? details['upstreamDetail'].trim() : ''
    let detail = upstreamDetail
    if (!detail && code !== 'E_HTTPS_REQUIRED' && err.message && !/^E_[A-Z_]+$/.test(err.message.trim())) {
      const stripped = err.message.replace(/^E_[A-Z_]+:\s*/, '').trim()
      if (stripped && !/^(Model rejected by gateway|API key rejected by gateway|Failed to verify model|Could not reach model gateway|Gateway does not expose a model list endpoint|Unexpected non-JSON response|Unexpected Anthropic payload)$/i.test(stripped)) {
        detail = stripped
      }
    }
    return { code, detail }
  }
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown; detail?: unknown }
    const rawCode = typeof rec.code === 'string' && /^E_[A-Z_]+$/.test(rec.code)
      ? rec.code
      : (typeof rec.message === 'string' && /^E_[A-Z_]+$/.test(rec.message) ? rec.message : fallbackCode)
    const detail = typeof rec.detail === 'string' ? rec.detail.trim() : ''
    return { code: rawCode, detail }
  }
  return { code: fallbackCode, detail: '' }
}
