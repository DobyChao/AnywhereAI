import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScannedDeviceAgentSchema, SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { buildDynamicCliAgent, scanHostCliAgents } from '../src/agent-host-scanner.ts'
import { scanZCodeAgent, findZCode } from '../src/adapters/zcode.ts'
import { createRegisteredAdapter, isKnownAgentId } from '../src/adapters/registry.ts'
import { validateCustomAcpAgent } from '../src/adapters/acp-dialects.ts'
import type { AdapterSession } from '../src/adapters/types.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aa zcode '))
  const bin = join(dir, process.platform === 'win32' ? 'zcode.cmd' : 'zcode')
  const script = process.platform === 'win32' ? join(dir, 'zcode.cjs') : bin
  if (script !== bin) writeFileSync(bin, '@node "%~dp0\\zcode.cjs" %*\r\n')
  writeFileSync(script, String.raw`#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === '--version') console.log('zcode 0.18.0')
else if (args[0] === '--help') console.log('zcode --prompt --json --mode --resume')
else {
  require('node:fs').appendFileSync('calls.jsonl', JSON.stringify(args) + '\n')
  const prompt = args.at(-1)
  if (prompt === 'wait') setTimeout(() => {}, 30000)
  else if (prompt === 'bad') console.log('{}')
  else if (prompt === 'reject') { console.error('Unsupported --mode value: plan'); process.exitCode = 1 }
  else console.log(JSON.stringify({ sessionId: 'sess_example', response: 'ready', projection: { status: 'idle' } }))
}
`, { mode: 0o755 })
  return { dir, bin }
}

function watch(session: AdapterSession) {
  const events: SessionEventDraft[] = []
  const done = new Promise<void>(resolve => {
    const off = session.onEvent(e => {
      events.push(e)
      if (e.kind === 'turn_ended') { off(); resolve() }
    })
  })
  return async () => {
    await done
    events.forEach(e => SessionEventDraftSchema.parse(e))
    const last = events.at(-1)!
    assert.equal(last.kind, 'turn_ended')
    return { events, outcome: last.outcome }
  }
}

test('ZCode CLI scan, selection, direct prompt and explicit resume across reopen', { timeout: 20_000 }, async t => {
  const { dir, bin } = fixture()
  const adapter = buildDynamicCliAgent('zcode', { homeDir: dir, defaultCwd: dir, extraSearchDirs: [dir] }).adapter
  t.after(async () => { await adapter.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const scan = await scanHostCliAgents({ homeDir: dir, searchPath: dir, skipShellRefresh: true, selectedIds: ['zcode'] })
  const card = ScannedDeviceAgentSchema.parse(scan.find(a => a.id === 'zcode'))
  assert.equal(card.installed, true)
  assert.equal(card.selected, true)
  assert.equal(card.path, bin)
  assert.equal(card.transport, undefined)
  assert.ok(isKnownAgentId('zcode'))
  assert.throws(() => validateCustomAcpAgent({ id: 'zcode', command: 'zcode', name: 'other' }))
  assert.equal((await adapter.detect()).signedIn, 'unknown')
  assert.equal(adapter.kind, 'zcode')
  assert.equal(adapter.capabilities().resume, true)
  assert.deepEqual(await adapter.listModels(), [])
  const prompt = '说明 "A&B" | $HOME %PATH%\nnext'
  let engineRef: string | undefined
  for (const mode of ['write', 'full'] as const) {
    const session = await adapter.open({ sessionId: 's1', cwd: dir, mode, engineRef })
    const read = watch(session)
    await session.prompt('00000000-0000-4000-8000-000000000001', prompt)
    const { events, outcome } = await read()
    assert.equal(outcome.kind, 'completed')
    assert.ok(events.some(e => e.kind === 'text_delta' && e.text === 'ready'))
    engineRef = await session.whenEngineRef()
    assert.equal(engineRef, 'sess_example')
    await session.close()
  }
  const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(calls[0], ['--cwd', dir, '--mode', 'edit', '--json', '--prompt', prompt])
  assert.deepEqual(calls[1], ['--cwd', dir, '--mode', 'yolo', '--json', '--resume', 'sess_example', '--prompt', prompt])
})

test('ZCode sends attachment-only turns with a CLI prompt while preserving the original user message', { timeout: 15_000 }, async t => {
  const { dir, bin } = fixture()
  const adapter = createRegisteredAdapter('zcode', { command: bin })
  t.after(async () => { await adapter.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const session = await adapter.open({ sessionId: 's1', cwd: dir, mode: 'write' })
  const file = { id: 'att_1', name: 'notes & data.txt', kind: 'file' as const, mediaType: 'text/plain' }
  const localPath = join(dir, file.name)
  writeFileSync(localPath, 'example')
  const attachment = { ...file, localPath }
  for (const text of ['', '  \n', 'Summarize this file.']) {
    const read = watch(session)
    await session.prompt(crypto.randomUUID(), text, undefined, [attachment])
    const { events, outcome } = await read()
    assert.equal(outcome.kind, 'completed')
    const message = events.find(e => e.kind === 'user_message')
    assert.equal(message?.input, text)
    assert.deepEqual(message?.attachments, [file])
  }
  const calls: string[][] = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
  assert.equal(calls.length, 3)
  for (const [index, args] of calls.entries()) {
    assert.deepEqual(args.slice(0, -1), ['--cwd', dir, '--mode', 'edit', '--json',
      ...(index ? ['--resume', 'sess_example'] : []), '--attach', localPath, '--prompt'])
    if (index === 2) assert.equal(args.at(-1), 'Summarize this file.')
    else assert.match(args.at(-1)!, /attach/i)
  }
  await session.close()
})

test('ZCode rejects empty input and missing local attachments before spawning the CLI', async t => {
  const { dir, bin } = fixture()
  const adapter = createRegisteredAdapter('zcode', { command: bin })
  t.after(async () => { await adapter.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const session = await adapter.open({ sessionId: 's1', cwd: dir, system: 'System context' })
  await assert.rejects(session.prompt(crypto.randomUUID(), '  '), { code: 'E_VALIDATION' })
  await assert.rejects(session.prompt(crypto.randomUUID(), '', undefined, [
    { id: 'att_1', name: 'missing.txt', kind: 'file', localPath: '' },
  ]), { code: 'E_VALIDATION' })
  assert.equal(existsSync(join(dir, 'calls.jsonl')), false)
  assert.equal(session.state(), 'idle')
  await session.close()
})

test('ZCode rejects incomplete results and unsupported read mode, cancels and never retries at higher permission', { timeout: 15_000 }, async t => {
  const { dir, bin } = fixture()
  const adapter = createRegisteredAdapter('zcode', { command: bin })
  t.after(async () => { await adapter.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const session = await adapter.open({ sessionId: 's1', cwd: dir, mode: 'read' })
  for (const input of ['reject', 'bad', 'wait']) {
    const read = watch(session)
    await session.prompt('00000000-0000-4000-8000-000000000002', input)
    if (input === 'wait') await session.cancel()
    const { outcome } = await read()
    assert.equal(outcome.kind, input === 'wait' ? 'aborted' : 'failed')
    assert.equal(session.state(), 'idle')
  }
  assert.doesNotMatch(readFileSync(join(dir, 'calls.jsonl'), 'utf8'), /yolo|edit|build/)
  await session.close()
  assert.equal(await session.whenEngineRef(), undefined)
})

test('ZCode discovery ignores an unrelated command and the Windows Electron GUI', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-zcode-gui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (process.platform === 'win32') {
    mkdirSync(join(dir, 'resources'))
    writeFileSync(join(dir, 'resources', 'app.asar'), '')
    writeFileSync(join(dir, 'ZCode.exe'), '')
    assert.equal(findZCode('zcode', dir), undefined)
  }
  writeFileSync(join(dir, process.platform === 'win32' ? 'zcode.cmd' : 'zcode'), process.platform === 'win32' ? '@echo other' : '#!/bin/sh\necho other\n', { mode: 0o755 })
  assert.equal((await scanZCodeAgent({ selected: false, searchPath: dir })).installed, false)
})
