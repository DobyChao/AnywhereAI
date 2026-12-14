// SSE parsing + reconnecting subscription. Pure: fetch and sleep are injected.
import type { HubClient } from './hub-client.ts'

export interface SseMessage {
  id: string | undefined
  event: string
  data: string
}

const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024
const MAX_SSE_DATA_CHARS = 4 * 1024 * 1024

/** Incremental text/event-stream parser (CRLF/LF/CR, multi-line data, comments, id/event/retry). */
export class SseParser {
  private buffer = ''
  private id: string | undefined
  private event = ''
  private data: string[] = []
  private dataChars = 0
  lastEventId: string | undefined
  retryMs: number | undefined

  push(chunk: string): SseMessage[] {
    this.buffer += chunk
    if (this.buffer.length > MAX_SSE_BUFFER_CHARS) {
      this.buffer = ''
      this.event = ''
      this.data = []
      this.dataChars = 0
      this.id = undefined
      throw new Error('E_SSE_BUFFER_OVERFLOW')
    }
    const out: SseMessage[] = []
    let index: number
    while ((index = this.nextLineEnd()) >= 0) {
      const line = this.buffer.slice(0, index)
      const skip = this.buffer[index] === '\r' && this.buffer[index + 1] === '\n' ? 2 : 1
      this.buffer = this.buffer.slice(index + skip)
      const message = this.line(line)
      if (message !== undefined) out.push(message)
    }
    return out
  }

  private nextLineEnd(): number {
    for (let i = 0; i < this.buffer.length; i += 1) {
      const c = this.buffer[i]
      if (c === '\n') return i
      if (c === '\r') return i === this.buffer.length - 1 ? -1 : i
    }
    return -1
  }

  private line(line: string): SseMessage | undefined {
    if (line === '') {
      if (this.data.length === 0 && this.event === '') { this.id = undefined; return undefined }
      const message: SseMessage = { id: this.id, event: this.event === '' ? 'message' : this.event, data: this.data.join('\n') }
      this.event = ''
      this.data = []
      this.dataChars = 0
      if (this.id !== undefined) this.lastEventId = this.id
      this.id = undefined
      return message
    }
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      this.dataChars += value.length + 1
      if (this.dataChars > MAX_SSE_DATA_CHARS) {
        this.event = ''
        this.data = []
        this.dataChars = 0
        this.id = undefined
        throw new Error('E_SSE_EVENT_OVERFLOW')
      }
      this.data.push(value)
    }
    else if (field === 'event') this.event = value
    else if (field === 'id' && !value.includes('\0')) this.id = value
    else if (field === 'retry' && /^\d+$/.test(value)) this.retryMs = Number(value)
    return undefined
  }
}

export interface SubscribeOptions {
  hub: HubClient
  onMessage: (message: SseMessage) => void
  onState?: (state: 'connecting' | 'open' | 'closed' | 'error', detail?: string) => void
  backoffInitialMs: number
  backoffMaxMs: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return }
  const timer = setTimeout(done, ms)
  signal.addEventListener('abort', done, { once: true })
  function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
})

/** Runs until `signal` aborts. Reconnects with exponential backoff, resuming with Last-Event-ID. */
export async function subscribe(options: SubscribeOptions, signal: AbortSignal): Promise<void> {
  const sleep = options.sleep ?? abortableSleep
  let delay = options.backoffInitialMs
  let lastEventId: string | undefined
  while (!signal.aborted) {
    options.onState?.('connecting')
    try {
      const response = await options.hub.openEvents(signal, lastEventId)
      if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
      options.onState?.('open')
      const parser = new SseParser()
      if (lastEventId !== undefined) parser.lastEventId = lastEventId
      const decoder = new TextDecoder()
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        delay = options.backoffInitialMs
        for (const message of parser.push(decoder.decode(chunk, { stream: true }))) options.onMessage(message)
        lastEventId = parser.lastEventId ?? lastEventId
      }
      options.onState?.('closed')
    } catch (error) {
      if (signal.aborted) break
      options.onState?.('error', error instanceof Error ? error.message : 'error')
    }
    if (signal.aborted) break
    await sleep(delay, signal)
    delay = Math.min(delay * 2, options.backoffMaxMs)
  }
}
