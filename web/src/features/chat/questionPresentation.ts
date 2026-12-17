/** Presentation adapter for platform answers. DSH/Claude/Codex wire values never become raw chat JSON. */
import type { QuestionNode } from '../../lib/agentEvents'

export function answerLabel(question: QuestionNode['questions'][number], value: string): string {
  if (question.secret) return '••••••'
  let values: string[] = [value]
  if (question.multi) {
    try { const parsed: unknown = JSON.parse(value); if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) values = parsed } catch { /* plain free text */ }
  }
  return values.map((v) => question.options.find((o) => o.id === v)?.label ?? v).join(' · ')
}

export function isQuestionTool(name: string): boolean {
  return /(?:ask[_-]?(?:user(?:[_-]?question)?|question)|requestUserInput|user[_-]?questions|questionnaire)/i.test(name)
}

export function questionToolDetails(input: unknown): { text: string; options: string[] }[] {
  if (typeof input === 'string') { try { input = JSON.parse(input) } catch { return [] } }
  if (!input || typeof input !== 'object') return []
  const questions = (input as Record<string, unknown>).questions
  if (!Array.isArray(questions)) return []
  return questions.flatMap((q: unknown) => {
    if (!q || typeof q !== 'object') return []
    const data = q as Record<string, unknown>
    const text = [data.question, data.text, data.header].find((v) => typeof v === 'string')
    if (typeof text !== 'string') return []
    const options = Array.isArray(data.options) ? data.options.flatMap((o: unknown) => {
      if (typeof o === 'string') return [o]
      if (!o || typeof o !== 'object') return []
      const option = o as Record<string, unknown>
      return typeof option.label === 'string' ? [option.label] : []
    }) : []
    return [{ text, options }]
  })
}

export function recommendedOption(label: string): { label: string; recommended: boolean } {
  const withoutSuffix = label.replace(/\s*[（(](?:recommended|推荐|建議|建议)[）)]\s*$/i, '')
  if (withoutSuffix !== label && withoutSuffix.trim().length > 0) {
    return { label: withoutSuffix, recommended: true }
  }
  const withoutPrefix = label.replace(/^\s*[（(](?:recommended|推荐|建議|建议)[）)]\s*/i, '')
  if (withoutPrefix !== label && withoutPrefix.trim().length > 0) {
    return { label: withoutPrefix, recommended: true }
  }
  return { label, recommended: false }
}
