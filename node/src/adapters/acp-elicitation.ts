/**
 * ACP `elicitation/create` / `session/request_form` JSON Schema parser and answer encoder.
 *
 * Supports the ACP / MCP 2025-11-25 form-elicitation schema subset:
 *  - Single-select choices: `oneOf` / `anyOf` (`{ const, title, description? }`) and `enum` (+ optional `enumNames`)
 *  - Multi-select choices: `type: "array"` with `items.anyOf` / `items.oneOf` / `items.enum` (+ optional `enumNames`)
 *  - Companion free-form "Other" fields: optional string `<key>_other` paired with choice field `<key>`
 *    (e.g. Antigravity `agy` `ask_question` emits `q1` + `q1_other`, `q2` + `q2_other`) merged into a single
 *    question with `allowOther: true` and routed back to `<key>_other` when the user types custom text.
 *  - Primitive `boolean`, `integer`, `number`, and plain `string` fields with schema-typed response encoding.
 */
import type { AppQuestion } from '@anywhereai/protocol'
import { clampChars } from '../link/sanitize.ts'

type PrimitiveChoice = string | number | boolean

interface ParsedChoiceOption {
  id: string
  label: string
  hint?: string
  wireValue: PrimitiveChoice
}

type FieldValueKind = 'string' | 'scalar' | 'array' | 'boolean' | 'integer' | 'number'

export interface ParsedElicitationField {
  questionId: string
  schemaKey: string
  otherKey?: string
  valueKind: FieldValueKind
  options: ParsedChoiceOption[]
  optionById: Map<string, ParsedChoiceOption>
  optionByLabel: Map<string, ParsedChoiceOption>
}

export interface ParsedAcpElicitationForm {
  action: string
  callId?: string
  questions: AppQuestion[]
  fields: Map<string, ParsedElicitationField>
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isPrimitiveChoice(v: unknown): v is PrimitiveChoice {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function resolveSchemaType(def: Record<string, unknown>): string | undefined {
  if (typeof def['type'] === 'string') return def['type']
  if (Array.isArray(def['type'])) {
    return def['type'].find((t): t is string => typeof t === 'string' && t !== 'null')
  }
  return undefined
}

function extractChoicesFromNode(node: Record<string, unknown> | undefined): ParsedChoiceOption[] {
  if (!node) return []

  const extractTitled = (rawList: unknown): ParsedChoiceOption[] => {
    if (!Array.isArray(rawList)) return []
    const out: ParsedChoiceOption[] = []
    const seenIds = new Set<string>()
    for (const item of rawList) {
      if (out.length >= 100) break
      if (!isRec(item)) continue
      let wireValue: PrimitiveChoice | undefined
      if (isPrimitiveChoice(item['const'])) {
        wireValue = item['const']
      } else if (Array.isArray(item['enum']) && item['enum'].length === 1 && isPrimitiveChoice(item['enum'][0])) {
        wireValue = item['enum'][0]
      }
      if (wireValue === undefined) continue
      const rawId = String(wireValue)
      const baseId = (rawId || `opt_${out.length + 1}`).slice(0, 200)
      let id = baseId
      if (seenIds.has(id)) {
        let suffix = 2
        while (seenIds.has(`${baseId.slice(0, 190)}_${suffix}`)) suffix++
        id = `${baseId.slice(0, 190)}_${suffix}`
      }
      seenIds.add(id)
      const titleStr = typeof item['title'] === 'string' && item['title'].trim() ? item['title'].trim() : rawId
      const label = clampChars(titleStr || id, 2_000)
      const descStr = typeof item['description'] === 'string' && item['description'].trim() ? item['description'].trim() : undefined
      const hint = descStr && descStr !== titleStr ? clampChars(descStr, 2_000) : undefined
      out.push({ id, label, ...(hint ? { hint } : {}), wireValue })
    }
    return out
  }

  // Prefer titled `oneOf` / `anyOf` (MCP 2025-11-25 & ACP spec)
  const fromOneOf = extractTitled(node['oneOf'])
  if (fromOneOf.length > 0) return fromOneOf
  const fromAnyOf = extractTitled(node['anyOf'])
  if (fromAnyOf.length > 0) return fromAnyOf

  // Plain `enum` (+ optional `enumNames`)
  if (Array.isArray(node['enum'])) {
    const names = Array.isArray(node['enumNames']) ? node['enumNames'] : []
    const out: ParsedChoiceOption[] = []
    const seenIds = new Set<string>()
    for (let i = 0; i < node['enum'].length && out.length < 100; i++) {
      const val = node['enum'][i]
      if (!isPrimitiveChoice(val)) continue
      const rawId = String(val)
      const baseId = (rawId || `opt_${out.length + 1}`).slice(0, 200)
      let id = baseId
      if (seenIds.has(id)) {
        let suffix = 2
        while (seenIds.has(`${baseId.slice(0, 190)}_${suffix}`)) suffix++
        id = `${baseId.slice(0, 190)}_${suffix}`
      }
      seenIds.add(id)
      const rawName = typeof names[i] === 'string' && names[i].trim() ? names[i].trim() : rawId
      out.push({ id, label: clampChars(rawName || id, 2_000), wireValue: val })
    }
    return out
  }

  return []
}

function isPlainOtherStringSchema(def: unknown): boolean {
  if (!isRec(def)) return false
  const t = resolveSchemaType(def)
  if (t !== undefined && t !== 'string') return false
  if (Array.isArray(def['enum']) || Array.isArray(def['oneOf']) || Array.isArray(def['anyOf'])) return false
  if (isRec(def['items'])) return false
  return true
}

interface RawPropertyAnalysis {
  key: string
  def: Record<string, unknown>
  valueKind: FieldValueKind
  options: ParsedChoiceOption[]
  isChoiceField: boolean
}

function analyzeProperty(key: string, def: unknown): RawPropertyAnalysis {
  const d = isRec(def) ? def : {}
  const schemaType = resolveSchemaType(d)

  if (schemaType === 'array') {
    const items = isRec(d['items']) ? d['items'] : undefined
    const opts = extractChoicesFromNode(items)
    return { key, def: d, valueKind: 'array', options: opts, isChoiceField: opts.length > 0 }
  }

  const opts = extractChoicesFromNode(d)
  if (opts.length > 0) {
    return { key, def: d, valueKind: 'scalar', options: opts, isChoiceField: true }
  }

  if (schemaType === 'boolean') {
    return {
      key,
      def: d,
      valueKind: 'boolean',
      options: [
        { id: 'true', label: 'Yes', wireValue: true },
        { id: 'false', label: 'No', wireValue: false },
      ],
      isChoiceField: false,
    }
  }

  if (schemaType === 'integer' || schemaType === 'number') {
    return { key, def: d, valueKind: schemaType, options: [], isChoiceField: false }
  }

  return { key, def: d, valueKind: 'string', options: [], isChoiceField: false }
}

/** Parse an ACP `elicitation/create` or `session/request_form` request into platform `AppQuestion[]` + answer metadata. */
export function parseAcpElicitationForm(params: Record<string, unknown> | undefined): ParsedAcpElicitationForm {
  const rawMessage = typeof params?.['message'] === 'string' && params['message'].trim()
    ? params['message'].trim()
    : undefined
  const toolCallId = typeof params?.['toolCallId'] === 'string' && params['toolCallId'].trim()
    ? params['toolCallId'].trim().slice(0, 200)
    : undefined
  const schema = isRec(params?.['requestedSchema']) ? params['requestedSchema'] : undefined
  const props = isRec(schema?.['properties']) ? schema['properties'] : {}
  const requiredSet = new Set(
    Array.isArray(schema?.['required'])
      ? schema['required'].filter((x): x is string => typeof x === 'string')
      : [],
  )

  const entries = Object.entries(props)
  const analyses = entries.map(([key, def]) => analyzeProperty(key, def))

  // Pair choice properties `<key>` with optional free-form string companion `<key>_other`
  // so they render as one question with "Other…" instead of duplicating every question.
  const companionOther = new Map<string, string>()
  const consumedKeys = new Set<string>()
  for (const a of analyses) {
    if (!a.isChoiceField) continue
    const otherKey = `${a.key}_other`
    if (
      Object.prototype.hasOwnProperty.call(props, otherKey)
      && !requiredSet.has(otherKey)
      && !consumedKeys.has(otherKey)
      && isPlainOtherStringSchema(props[otherKey])
    ) {
      companionOther.set(a.key, otherKey)
      consumedKeys.add(otherKey)
    }
  }

  const questions: AppQuestion[] = []
  const fields = new Map<string, ParsedElicitationField>()
  const seenQuestionIds = new Set<string>()

  for (const a of analyses) {
    if (consumedKeys.has(a.key)) continue
    if (questions.length >= 50) break

    const baseQId = (a.key || `q_${questions.length + 1}`).slice(0, 200)
    let questionId = baseQId
    if (seenQuestionIds.has(questionId)) {
      let suffix = 2
      while (seenQuestionIds.has(`${baseQId.slice(0, 190)}_${suffix}`)) suffix++
      questionId = `${baseQId.slice(0, 190)}_${suffix}`
    }
    seenQuestionIds.add(questionId)

    const desc = typeof a.def['description'] === 'string' && a.def['description'].trim() ? a.def['description'].trim() : undefined
    const title = typeof a.def['title'] === 'string' && a.def['title'].trim() ? a.def['title'].trim() : undefined
    const text = clampChars(desc ?? title ?? a.key, 10_000)
    const header = title && desc && title !== desc ? clampChars(title, 500) : undefined

    const otherKey = companionOther.get(a.key)
    const allowOther = otherKey !== undefined
      ? true
      : a.valueKind === 'boolean'
        ? false
        : a.options.length === 0

    const appQuestion: AppQuestion = {
      id: questionId,
      text,
      ...(header ? { header } : {}),
      options: a.options.map((o) => ({
        id: o.id,
        label: o.label,
        ...(o.hint ? { hint: o.hint } : {}),
      })),
      ...(a.valueKind === 'array' ? { multi: true } : {}),
      allowOther,
    }
    questions.push(appQuestion)

    const optionById = new Map<string, ParsedChoiceOption>()
    const optionByLabel = new Map<string, ParsedChoiceOption>()
    for (const o of a.options) {
      optionById.set(o.id, o)
      if (!optionByLabel.has(o.label)) optionByLabel.set(o.label, o)
    }

    fields.set(questionId, {
      questionId,
      schemaKey: a.key,
      ...(otherKey ? { otherKey } : {}),
      valueKind: a.valueKind,
      options: a.options,
      optionById,
      optionByLabel,
    })
  }

  const finalQuestions: AppQuestion[] = questions.length > 0
    ? questions
    : [{ id: 'answer', text: clampChars(rawMessage ?? 'The agent asks a question', 10_000), options: [], allowOther: true }]

  const action = clampChars(rawMessage ?? finalQuestions[0]?.text ?? 'The agent asks a question', 2_000)

  return {
    action,
    ...(toolCallId ? { callId: toolCallId } : {}),
    questions: finalQuestions,
    fields,
  }
}

function decodeMultiAnswer(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((v): v is string => typeof v === 'string')) {
      return parsed.map((v) => v.trim()).filter((v) => v.length > 0)
    }
  } catch {
    // Plain single-value fallback
  }
  return [trimmed]
}

/** Encode platform `Record<string, string>` answers into an ACP `elicitation/create` `content` object matching `requestedSchema`. */
export function encodeAcpElicitationAnswers(
  parsed: ParsedAcpElicitationForm,
  answers: Record<string, string>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {}

  for (const [qId, rawVal] of Object.entries(answers)) {
    const field = parsed.fields.get(qId)
    if (!field) {
      content[qId] = rawVal
      continue
    }

    if (field.valueKind === 'array') {
      const values = decodeMultiAnswer(rawVal)
      if (field.options.length > 0) {
        const selected: PrimitiveChoice[] = []
        const custom: string[] = []
        for (const v of values) {
          const byId = field.optionById.get(v)
          if (byId) {
            selected.push(byId.wireValue)
            continue
          }
          if (!field.otherKey) {
            const byLabel = field.optionByLabel.get(v)
            if (byLabel) {
              selected.push(byLabel.wireValue)
              continue
            }
          }
          custom.push(v)
        }
        if (selected.length > 0) {
          content[field.schemaKey] = selected
        }
        if (custom.length > 0) {
          if (field.otherKey) {
            content[field.otherKey] = custom.join(', ')
          } else {
            content[field.schemaKey] = [...selected, ...custom]
          }
        }
      } else if (values.length > 0) {
        content[field.schemaKey] = values
      }
      continue
    }

    if (field.valueKind === 'boolean') {
      const norm = rawVal.trim().toLowerCase()
      if (norm === 'true' || norm === 'yes' || norm === '1') {
        content[field.schemaKey] = true
      } else if (norm === 'false' || norm === 'no' || norm === '0') {
        content[field.schemaKey] = false
      } else {
        content[field.schemaKey] = rawVal
      }
      continue
    }

    if (field.valueKind === 'integer' || field.valueKind === 'number') {
      const trimmed = rawVal.trim()
      const n = Number(trimmed)
      if (trimmed !== '' && Number.isFinite(n)) {
        content[field.schemaKey] = field.valueKind === 'integer' ? Math.trunc(n) : n
      } else {
        content[field.schemaKey] = rawVal
      }
      continue
    }

    if (field.options.length > 0) {
      const byId = field.optionById.get(rawVal)
      if (byId) {
        content[field.schemaKey] = byId.wireValue
        continue
      }
      if (field.otherKey) {
        if (rawVal.trim().length > 0) {
          content[field.otherKey] = rawVal
        }
        continue
      }
      const byLabel = field.optionByLabel.get(rawVal)
      if (byLabel) {
        content[field.schemaKey] = byLabel.wireValue
        continue
      }
      content[field.schemaKey] = rawVal
      continue
    }

    content[field.schemaKey] = rawVal
  }

  return content
}
