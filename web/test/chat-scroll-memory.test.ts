import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  __resetChatScrollMemory,
  CHAT_SCROLL_STORAGE_KEY,
  chatScrollKeyMatchesDeletion,
  chatScrollMemorySize,
  clampRestoredAnchorOffsetY,
  clearChatScrollPositions,
  computeFallbackScrollTop,
  deleteChatScrollPosition,
  deleteChatScrollPositions,
  extractSeqFromKey,
  flushChatScrollMemory,
  loadChatScrollPosition,
  LOCAL_STORAGE_TTL_MS,
  makeChatScrollMemoryKey,
  MAX_SCROLL_ANCHORS,
  MAX_SCROLL_MEMORY_ENTRIES,
  parseChatScrollTarget,
  resolveExplicitScrollTarget,
  resolveSavedScrollTarget,
  saveChatScrollPosition,
  stripChatScrollTargetParams,
  subscribeChatScrollDeletion,
  type ChatScrollDeletionEvent,
  type ScrollGroupDescriptor,
} from '../src/features/orca-chat/chatScrollMemory.ts'
import { TranscriptFolder } from '../src/lib/agentEvents.ts'
import { createUnreadReplyTrackerState, stepUnreadReplies } from '../src/features/orca-chat/unreadReplies.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

function createMemoryStorage(opts?: { throwOnSet?: boolean }): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (opts?.throwOnSet) throw new Error('QuotaExceededError')
      map.set(k, String(v))
    },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
  }
}

function installMockWindow(ls: Storage, ss: Storage): () => void {
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevLs = g.localStorage
  const prevSs = g.sessionStorage
  g.localStorage = ls
  g.sessionStorage = ss
  g.window = {
    localStorage: ls,
    sessionStorage: ss,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }
  g.document = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  return () => {
    g.window = prevWin
    g.document = prevDoc
    g.localStorage = prevLs
    g.sessionStorage = prevSs
  }
}

test('chatScrollMemory: saves/loads atBottom vs multi-anchor history, isolates scopes, and enforces LRU + max anchors', () => {
  const ls = createMemoryStorage()
  const ss = createMemoryStorage()
  const restore = installMockWindow(ls, ss)
  try {
    __resetChatScrollMemory(true)

    const keyA = makeChatScrollMemoryKey('https://hub-a.example', 'ses_1')
    const keyB = makeChatScrollMemoryKey('https://hub-b.example', 'ses_1')
    const keyDemo = makeChatScrollMemoryKey('demo', 'ses_1')
    assert.notEqual(keyA, keyB)
    assert.notEqual(keyA, keyDemo)
    assert.equal(makeChatScrollMemoryKey('demo', '   '), '')

    // Historical position with > MAX_SCROLL_ANCHORS anchors is trimmed cleanly to MAX_SCROLL_ANCHORS
    saveChatScrollPosition(keyA, {
      atBottom: false,
      scrollTop: 1420.34,
      scrollRatio: 0.423456,
      anchors: [
        { key: 'assistant:m10#s100', offsetY: -18.24, seq: 100, groupIndex: 10 },
        { key: 'user:u11', offsetY: 120.8, groupIndex: 11 },
        { key: 'assistant:m12#s120', offsetY: 260, seq: 120, groupIndex: 12 },
        { key: 'proc:tc13', offsetY: 400, groupIndex: 13 },
        { key: 'assistant:m14#s140', offsetY: 540, seq: 140, groupIndex: 14 },
      ],
    }, { flush: true })

    const loadedA = loadChatScrollPosition(keyA)
    assert.ok(loadedA)
    assert.equal(loadedA.atBottom, false)
    assert.equal(loadedA.scrollTop, 1420.3)
    assert.equal(loadedA.scrollRatio, 0.4235)
    assert.equal(loadedA.anchors.length, MAX_SCROLL_ANCHORS)
    assert.deepEqual(loadedA.anchors[0], { key: 'assistant:m10#s100', offsetY: -18.2, seq: 100, groupIndex: 10 })

    // atBottom: true strips anchors so tail-follow memory stays lean
    saveChatScrollPosition(keyB, {
      atBottom: true,
      scrollTop: 9000,
      scrollRatio: 1,
      anchors: [{ key: 'assistant:m99#s990', offsetY: 0, seq: 990 }],
    }, { flush: true })
    const loadedB = loadChatScrollPosition(keyB)
    assert.ok(loadedB)
    assert.equal(loadedB.atBottom, true)
    assert.equal(loadedB.anchors.length, 0)

    // LRU cap: insert MAX_SCROLL_MEMORY_ENTRIES + 12 sessions while touching keyA so keyA stays hot
    for (let i = 0; i < MAX_SCROLL_MEMORY_ENTRIES + 12; i++) {
      if (i === 50) assert.ok(loadChatScrollPosition(keyA), 'touch keyA to promote LRU recency')
      saveChatScrollPosition(makeChatScrollMemoryKey('demo', `s_${i}`), {
        atBottom: false,
        scrollTop: i * 10,
        scrollRatio: 0.5,
        anchors: [{ key: `user:u_${i}`, offsetY: 0 }],
      })
    }
    flushChatScrollMemory()
    assert.equal(chatScrollMemorySize(), MAX_SCROLL_MEMORY_ENTRIES)
    assert.ok(loadChatScrollPosition(keyA), 'recently accessed keyA must survive LRU eviction')
    assert.equal(loadChatScrollPosition(keyB), null, 'untouched oldest entry must be evicted')
    assert.equal(loadChatScrollPosition(makeChatScrollMemoryKey('demo', 's_0')), null)
    assert.ok(loadChatScrollPosition(makeChatScrollMemoryKey('demo', `s_${MAX_SCROLL_MEMORY_ENTRIES + 11}`)))
  } finally {
    __resetChatScrollMemory(true)
    restore()
  }
})

test('chatScrollMemory: sessionStorage overlays localStorage (tab isolation) + localStorage TTL expiry + delete/clear', () => {
  const ls = createMemoryStorage()
  const ss = createMemoryStorage()
  const restore = installMockWindow(ls, ss)
  try {
    const now = Date.now()
    const keyShared = makeChatScrollMemoryKey('https://hub.example', 'ses_shared')
    const keyExpired = makeChatScrollMemoryKey('https://hub.example', 'ses_expired')
    const keyDemo = makeChatScrollMemoryKey('demo', 'ses_demo')

    ls.setItem(CHAT_SCROLL_STORAGE_KEY, JSON.stringify({
      [keyShared]: { v: 1, atBottom: false, scrollTop: 500, scrollRatio: 0.25, anchors: [{ key: 'user:ls_anchor', offsetY: 12 }], updatedAt: now - 1000 },
      [keyExpired]: { v: 1, atBottom: false, scrollTop: 300, scrollRatio: 0.15, anchors: [{ key: 'user:old', offsetY: 0 }], updatedAt: now - LOCAL_STORAGE_TTL_MS - 60_000 },
      [keyDemo]: { v: 1, atBottom: false, scrollTop: 220, scrollRatio: 0.2, anchors: [{ key: 'user:demo_1', offsetY: 8 }], updatedAt: now - 500 },
    }))
    // Tab-local sessionStorage overrides keyShared to atBottom: true
    ss.setItem(CHAT_SCROLL_STORAGE_KEY, JSON.stringify({
      [keyShared]: { v: 1, atBottom: true, scrollTop: 2000, scrollRatio: 1, anchors: [], updatedAt: now },
    }))

    __resetChatScrollMemory(false)
    const shared = loadChatScrollPosition(keyShared)
    assert.equal(shared?.atBottom, true, 'sessionStorage must take precedence over localStorage for tab isolation')
    assert.equal(loadChatScrollPosition(keyExpired), null, 'expired localStorage entries must not hydrate')
    assert.equal(loadChatScrollPosition(keyDemo)?.anchors[0]?.key, 'user:demo_1', 'fresh non-expired localStorage entry hydrates across restarts')

    // Deleting a single session removes it from memory + both storages
    deleteChatScrollPosition(keyDemo)
    assert.equal(loadChatScrollPosition(keyDemo), null)
    assert.equal(JSON.parse(ss.getItem(CHAT_SCROLL_STORAGE_KEY) || '{}')[keyDemo], undefined)
    assert.equal(JSON.parse(ls.getItem(CHAT_SCROLL_STORAGE_KEY) || '{}')[keyDemo], undefined)

    // Scoped clear only removes that hub scope
    saveChatScrollPosition(keyDemo, { atBottom: false, scrollTop: 100, scrollRatio: 0.1, anchors: [{ key: 'user:d', offsetY: 0 }] }, { flush: true })
    clearChatScrollPositions('https://hub.example')
    assert.equal(loadChatScrollPosition(keyShared), null)
    assert.ok(loadChatScrollPosition(keyDemo), 'scoped clear must preserve unrelated scopes')
  } finally {
    __resetChatScrollMemory(true)
    restore()
  }
})

test('chatScrollMemory: handles storage QuotaExceededError and corrupt JSON gracefully', () => {
  const ls = createMemoryStorage({ throwOnSet: true })
  const ss = createMemoryStorage({ throwOnSet: true })
  // Seed corrupt payload via raw mock before throw
  const corruptLs: Storage = { ...ls, getItem: () => '{bad json' }
  const restore = installMockWindow(corruptLs, ss)
  try {
    __resetChatScrollMemory(false)
    assert.equal(loadChatScrollPosition('demo::ses_x'), null)
    assert.doesNotThrow(() => {
      saveChatScrollPosition('demo::ses_x', {
        atBottom: false,
        scrollTop: 100,
        scrollRatio: 0.3,
        anchors: [{ key: 'user:u1', offsetY: 0 }],
      }, { flush: true })
    })
    assert.equal(loadChatScrollPosition('demo::ses_x')?.scrollTop, 100)
  } finally {
    __resetChatScrollMemory(true)
    restore()
  }
})

test('chatScrollMemory: tight quota falls back to trimmed hot entries and lifecycle pagehide flushes dirty writes', () => {
  const map = new Map<string, string>()
  const quotaLs: Storage = {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (v.length > 5_000) throw new Error('QuotaExceededError')
      map.set(k, v)
    },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
  }
  const ss = createMemoryStorage()
  const winListeners = new Map<string, Set<() => void>>()
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevLs = g.localStorage
  const prevSs = g.sessionStorage
  g.localStorage = quotaLs
  g.sessionStorage = ss
  g.window = {
    localStorage: quotaLs,
    sessionStorage: ss,
    addEventListener: (t: string, fn: () => void) => {
      let set = winListeners.get(t); if (!set) { set = new Set(); winListeners.set(t, set) }
      set.add(fn)
    },
    removeEventListener: (t: string, fn: () => void) => { winListeners.get(t)?.delete(fn) },
    dispatchEvent: () => true,
  }
  g.document = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  try {
    __resetChatScrollMemory(true)
    for (let i = 0; i < 80; i++) {
      saveChatScrollPosition(makeChatScrollMemoryKey('demo', `q_${i}`), {
        atBottom: false,
        scrollTop: i * 50,
        scrollRatio: 0.4,
        anchors: [{ key: `assistant:msg_${i}#s${i + 1}`, offsetY: -12, seq: i + 1 }],
      })
    }
    // Trigger pagehide -> must flush dirty writes AND fall back to trimmed hot entries in quotaLs
    for (const fn of winListeners.get('pagehide') ?? []) fn()
    const persisted = JSON.parse(quotaLs.getItem(CHAT_SCROLL_STORAGE_KEY) || '{}') as Record<string, unknown>
    const keys = Object.keys(persisted)
    assert.equal(keys.length, 24, 'tight quota storage should keep the hottest 24 entries instead of dropping all')
    assert.ok(persisted['demo::q_79'], 'newest entry must survive trimmed quota fallback')
    assert.equal(persisted['demo::q_0'], undefined, 'oldest entry should be omitted in trimmed fallback')
  } finally {
    __resetChatScrollMemory(true)
    g.window = prevWin
    g.document = prevDoc
    g.localStorage = prevLs
    g.sessionStorage = prevSs
  }
})

test('chatScrollMemory: deletion subscriptions fire even for unflushed keys (prevents unmount resurrection)', () => {
  const ls = createMemoryStorage()
  const ss = createMemoryStorage()
  const restore = installMockWindow(ls, ss)
  try {
    __resetChatScrollMemory(true)
    const events: ChatScrollDeletionEvent[] = []
    const unsub = subscribeChatScrollDeletion((ev) => events.push(ev))
    const keyUnflushed = makeChatScrollMemoryKey('local-app', 'ses_never_flushed')
    // Deleting a key not yet in memory must still notify subscribers so mounted transcripts suppress unmount save.
    deleteChatScrollPosition(keyUnflushed)
    assert.equal(events.length, 1)
    assert.equal(chatScrollKeyMatchesDeletion(keyUnflushed, events[0]!), true)
    assert.equal(chatScrollKeyMatchesDeletion('local-app::ses_other', events[0]!), false)

    // Batch deletion + scoped clear notifications
    const k1 = makeChatScrollMemoryKey('local-app', 'ses_b1')
    const k2 = makeChatScrollMemoryKey('local-app', 'ses_b2')
    saveChatScrollPosition(k1, { atBottom: false, scrollTop: 100, scrollRatio: 0.2, anchors: [{ key: 'user:u1', offsetY: 0 }] }, { flush: true })
    saveChatScrollPosition(k2, { atBottom: false, scrollTop: 200, scrollRatio: 0.4, anchors: [{ key: 'user:u2', offsetY: 0 }] }, { flush: true })
    deleteChatScrollPositions('local-app', ['ses_b1', 'ses_b2'])
    assert.equal(loadChatScrollPosition(k1), null)
    assert.equal(loadChatScrollPosition(k2), null)
    assert.equal(events.length, 3)

    clearChatScrollPositions('local-app')
    assert.equal(chatScrollKeyMatchesDeletion('local-app::ses_any', events[3]!), true)
    assert.equal(chatScrollKeyMatchesDeletion('demo::ses_any', events[3]!), false)
    unsub()
  } finally {
    __resetChatScrollMemory(true)
    restore()
  }
})

test('stripChatScrollTargetParams & clampRestoredAnchorOffsetY: strip one-shot URL targets and prevent collapsed-block overshoot', () => {
  assert.equal(stripChatScrollTargetParams('msg=m1%23s42'), '')
  assert.equal(stripChatScrollTargetParams('?seq=108&tab=files&bottom=1'), 'tab=files')
  assert.equal(stripChatScrollTargetParams('find=ablation&foo=1&q=bar&anchor=u1&key=k&message=m&tail=1'), 'foo=1')
  assert.equal(stripChatScrollTargetParams(undefined), '')

  // Normal reading spot inside a tall block: exact sub-pixel preservation
  assert.equal(clampRestoredAnchorOffsetY(-420.5, 1200, 700), -420.5)
  assert.equal(clampRestoredAnchorOffsetY(16, 120, 700), 16)
  // Collapsed Bot turn drawer (was 2500px with offsetY=-1800, now collapsed to 120px): pins cleanly at top (0) instead of overshooting!
  assert.equal(clampRestoredAnchorOffsetY(-1800, 120, 700), 0)
  // Viewport shrank dramatically (desktop -> phone): clamps anchor back inside visible viewport
  assert.equal(clampRestoredAnchorOffsetY(680, 100, 400), 352)
  assert.equal(clampRestoredAnchorOffsetY(Number.NaN, 100, 700), 0)
})

test('resolveSavedScrollTarget: handles atBottom, primary key, secondary fallback anchor, Bot card inner key, seq match, need_older, and offset fallback', () => {
  const groups: ScrollGroupDescriptor[] = [
    { keys: ['user:u10', 'u10'], seqs: [100] },
    { keys: ['proc:tc10', 'assistant:m10#s105', 'm10#s105'], seqs: [105, 108] },
    { keys: ['user:u11', 'u11'], seqs: [110] },
    { keys: ['assistant:m11#s115', 'm11#s115'], seqs: [115] },
  ]

  // 1) atBottom -> bottom
  assert.deepEqual(
    resolveSavedScrollTarget({ v: 1, atBottom: true, scrollTop: 800, scrollRatio: 1, anchors: [], updatedAt: 1 }, groups),
    { kind: 'bottom' },
  )

  // 2) Exact primary key match
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 320,
      scrollRatio: 0.4,
      anchors: [{ key: 'user:u11', offsetY: -14.5, seq: 110 }],
      updatedAt: 1,
    }, groups),
    { kind: 'anchor', groupIndex: 2, key: 'user:u11', offsetY: -14.5 },
  )

  // 3) First anchor vanished (e.g. collapsed block), 2nd anchor matches Bot card's inner key and returns group's DOM key!
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 200,
      scrollRatio: 0.2,
      anchors: [
        { key: 'proc:gone_block', offsetY: -20 },
        { key: 'assistant:m10#s105', offsetY: 32, seq: 105 },
      ],
      updatedAt: 1,
    }, groups),
    { kind: 'anchor', groupIndex: 1, key: 'proc:tc10', offsetY: 32 },
  )

  // 4) Key changed after refold, durable seq matches exact or nearest within loaded range
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 500,
      scrollRatio: 0.5,
      anchors: [{ key: 'assistant:renamed_key', offsetY: 10, seq: 114 }],
      updatedAt: 1,
    }, groups),
    { kind: 'anchor', groupIndex: 3, key: 'assistant:m11#s115', offsetY: 10 },
  )

  // 5) Saved seq strictly older than currently loaded window -> need_older
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 150,
      scrollRatio: 0.1,
      anchors: [{ key: 'assistant:old#s42', offsetY: -8, seq: 42 }],
      updatedAt: 1,
    }, groups),
    { kind: 'need_older', targetSeq: 42, fallbackScrollTop: 150, fallbackScrollRatio: 0.1 },
  )

  // 6) Neither key nor seq found -> offset fallback
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 260,
      scrollRatio: 0.35,
      anchors: [{ key: 'user:missing', offsetY: 0 }],
      updatedAt: 1,
    }, groups),
    { kind: 'offset', scrollTop: 260, scrollRatio: 0.35 },
  )

  // Fallback clamping math
  assert.equal(computeFallbackScrollTop(260, 0.35, 1000), 260)
  assert.equal(computeFallbackScrollTop(1500, 0.5, 800), 400)
  assert.equal(computeFallbackScrollTop(100, 0.5, 0), 0)
  assert.equal(extractSeqFromKey('assistant:m1#s77'), 77)
  assert.equal(extractSeqFromKey('notice_93'), 93)
  assert.equal(extractSeqFromKey('user:plain_id'), undefined)
})

test('parseChatScrollTarget & resolveExplicitScrollTarget: parses explicit jump routes and resolves bare IDs / seqs', () => {
  assert.equal(parseChatScrollTarget(undefined), null)
  assert.equal(parseChatScrollTarget('foo=bar'), null)
  assert.deepEqual(parseChatScrollTarget('msg=m1#s42'), { token: 'msg=m1#s42', anchorKey: 'm1#s42' })
  assert.deepEqual(parseChatScrollTarget('?seq=108'), { token: 'seq=108', seq: 108 })
  assert.deepEqual(parseChatScrollTarget('find=ablation'), { token: 'find=ablation', findQuery: 'ablation' })
  assert.deepEqual(parseChatScrollTarget('bottom=1'), { token: 'bottom=1', toBottom: true })

  const groups: ScrollGroupDescriptor[] = [
    { keys: ['user:u10', 'u10'], seqs: [100] },
    { keys: ['assistant:m10#s105', 'm10#s105'], seqs: [105] },
  ]
  assert.deepEqual(
    resolveExplicitScrollTarget({ token: 'msg=m10#s105', anchorKey: 'm10#s105' }, groups),
    { kind: 'match', groupIndex: 1, key: 'assistant:m10#s105' },
  )
  assert.deepEqual(
    resolveExplicitScrollTarget({ token: 'seq=100', seq: 100 }, groups),
    { kind: 'match', groupIndex: 0, key: 'user:u10' },
  )
  assert.deepEqual(
    resolveExplicitScrollTarget({ token: 'seq=50', seq: 50 }, groups),
    { kind: 'need_older' },
  )
  // Embedded `#s<seq>` inside `?msg=` without explicit `?seq=` must also trigger `need_older` when strictly older
  assert.deepEqual(
    resolveExplicitScrollTarget({ token: 'msg=m1#s42', anchorKey: 'm1#s42' }, groups),
    { kind: 'need_older' },
  )
  // Exact seq match on a secondary anchor must beat fuzzy nearest-seq on a merged primary anchor
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 300,
      scrollRatio: 0.3,
      anchors: [
        { key: 'assistant:merged#s102', offsetY: -10, seq: 102 },
        { key: 'assistant:renamed#s105', offsetY: 120, seq: 105 },
      ],
      updatedAt: 1,
    }, groups),
    { kind: 'anchor', groupIndex: 1, key: 'assistant:m10#s105', offsetY: 120 },
  )
  // If topmost anchor is strictly older than loaded window, request `need_older` rather than aligning only a lower anchor
  assert.deepEqual(
    resolveSavedScrollTarget({
      v: 1,
      atBottom: false,
      scrollTop: 200,
      scrollRatio: 0.2,
      anchors: [
        { key: 'assistant:old#s90', offsetY: -10, seq: 90 },
        { key: 'assistant:m10#s105', offsetY: 120, seq: 105 },
      ],
      updatedAt: 1,
    }, groups),
    { kind: 'need_older', targetSeq: 90, fallbackScrollTop: 200, fallbackScrollRatio: 0.2 },
  )
})

test('unreadReplies: cold hydration ending on a historical user message does NOT trigger newTailUser auto-scroll', () => {
  const folder = new TranscriptFolder()
  // Start empty (simulating cold mount while loading snapshot)
  let state = createUnreadReplyTrackerState([], {}, false)
  assert.equal(state.initialized, false)

  // Historical snapshot arrives whose tail happens to be a user message from 'you'
  folder.pushAll([
    { t: 'user', id: 'u1', text: 'First prompt', from: 'you', at: 1000 },
    { t: 'turn.start', turn: 1, at: 1010 },
    { t: 'text.delta', id: 'a1', text: 'First reply', at: 1020 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 1030 },
    { t: 'user', id: 'u2', text: 'Second historical prompt', from: 'you', at: 2000 },
  ])
  let snap = folder.snapshot()
  let res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  state = res.next
  assert.equal(state.initialized, true)
  assert.equal(res.newTailUser, false, 'initial history hydration must never force-scroll away from restored position')
  assert.equal(res.delta, 0)

  // Afterwards, a genuinely NEW user prompt from 'you' arrives -> MUST signal newTailUser = true
  folder.push({ t: 'user', id: 'u3', text: 'Live new prompt', from: 'you', at: 3000 })
  snap = folder.snapshot()
  res = stepUnreadReplies(state, { nodes: snap.nodes, turns: snap.turns, running: false, following: false })
  assert.equal(res.newTailUser, true)
  assert.equal(res.delta, 0)
})

test('sessionStore.storeDropSession clears persisted scroll memory for the deleted session', async () => {
  const ls = createMemoryStorage()
  const ss = createMemoryStorage()
  const restore = installMockWindow(ls, ss)
  try {
    const out = await build({
      stdin: {
        contents: `
          export { storeEnsure, storeDropSession, __resetStore } from './src/features/live/sessionStore.ts'
          export { setHub, clearHub, hubKey, stableHubKey } from './src/lib/api/index.ts'
          export {
            saveChatScrollPosition,
            loadChatScrollPosition,
            makeChatScrollMemoryKey,
            __resetChatScrollMemory,
          } from './src/features/orca-chat/chatScrollMemory.ts'
        `,
        resolveDir: webRoot,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      write: false,
      platform: 'node',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
    })
    const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
    mod.__resetStore()
    mod.__resetChatScrollMemory(true)
    const hub = { url: 'http://127.0.0.1:4100', token: 'tok_secret' }
    mod.setHub(hub)
    const hk = mod.hubKey(hub)
    const space = mod.stableHubKey(hub)
    const memKey = mod.makeChatScrollMemoryKey(space, 'ses_del_1')
    mod.storeEnsure(hk, 'ses_del_1')
    mod.saveChatScrollPosition(memKey, {
      atBottom: false,
      scrollTop: 420,
      scrollRatio: 0.4,
      anchors: [{ key: 'user:u1', offsetY: -10 }],
    }, { flush: true })
    assert.ok(mod.loadChatScrollPosition(memKey))
    mod.storeDropSession(hk, 'ses_del_1')
    assert.equal(mod.loadChatScrollPosition(memKey), null, 'dropping deleted session must clear its scroll memory')

    // Same-origin hub (`url: ''` -> `stableHubKey(hub) === ''` -> scroll memory key `'default::<sid>'`)
    const sameOriginHub = { url: '', token: 'tok_same_origin' }
    mod.setHub(sameOriginHub)
    const sameHk = mod.hubKey(sameOriginHub)
    const sameSpace = mod.stableHubKey(sameOriginHub)
    assert.equal(sameSpace, '')
    const sameMemKey = mod.makeChatScrollMemoryKey(sameSpace, 'ses_same_origin_del')
    assert.equal(sameMemKey, 'default::ses_same_origin_del')
    mod.storeEnsure(sameHk, 'ses_same_origin_del')
    mod.saveChatScrollPosition(sameMemKey, {
      atBottom: false,
      scrollTop: 310,
      scrollRatio: 0.3,
      anchors: [{ key: 'user:u_so', offsetY: 0 }],
    }, { flush: true })
    assert.ok(mod.loadChatScrollPosition(sameMemKey))
    mod.storeDropSession(sameHk, 'ses_same_origin_del')
    assert.equal(mod.loadChatScrollPosition(sameMemKey), null, 'same-origin hub deletion must also clear default::<sid> scroll memory')

    mod.clearHub()
    mod.__resetStore()
    mod.__resetChatScrollMemory(true)
  } finally {
    restore()
  }
})

test('static contract: OrcaTranscript, chat/index.tsx, and Agents.tsx wire scroll memory, race guards, and deletion cleanup', () => {
  const transcriptSrc = readFileSync(resolve(webRoot, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  const chatSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
  const agentsSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Agents.tsx'), 'utf8')

  assert.ok(transcriptSrc.includes('scrollMemoryKey?: string'), 'OrcaTranscriptProps must accept scrollMemoryKey')
  assert.ok(transcriptSrc.includes('scrollTarget?: ChatScrollTarget | null'), 'OrcaTranscriptProps must accept scrollTarget')
  assert.ok(transcriptSrc.includes('onConsumeScrollTarget?: (token: string) => void'), 'OrcaTranscriptProps must accept onConsumeScrollTarget')
  assert.ok(transcriptSrc.includes('if (!el || !activePageRef.current || !hasMeasurableViewport(el)) return'), 'onScroll must ignore hidden/unmeasured keep-alive DOM')
  assert.ok(transcriptSrc.includes('const canFlush = Boolean(key && landed.current && !restoringRef.current)'), 'unmount must never clobber saved position while loading or restoring')
  assert.ok(transcriptSrc.includes('subscribeChatScrollDeletion('), 'OrcaTranscript must subscribe to scroll-memory deletions to prevent unmount resurrection')
  assert.ok(transcriptSrc.includes('clampRestoredAnchorOffsetY('), 'OrcaTranscript must clamp anchor offsets when blocks shrink/collapse')
  assert.ok(transcriptSrc.includes('restoringOlderRef.current'), 'OrcaTranscript must guard in-flight need_older fetches against user-cancel and ResizeObserver races')
  assert.ok(transcriptSrc.includes('olderProgressRef.current'), 'OrcaTranscript must abort need_older immediately on zero-progress error/empty batches')
  assert.ok(transcriptSrc.includes('justHandledTargetRef.current'), 'Keep-Alive repair must not overwrite an explicit scrollTarget applied in the same commit')
  assert.ok(transcriptSrc.includes('wasHiddenForResizeRef.current'), 'Scroller ResizeObserver must not mistake hidden window resizes for keyboard shrink')
  assert.ok(transcriptSrc.includes('setViewportReadyTick('), 'Scroller ResizeObserver must trigger landing/repair when viewport transitions 0 -> measurable')

  // Verify same-instance scrollMemoryKey switch NEVER reads post-commit DOM of the new session via captureVisibleSnapshot()
  const keySwitchIdx = transcriptSrc.indexOf('const prevScrollMemoryKeyRef = useRef(scrollMemoryKey)')
  const unmountIdx = transcriptSrc.indexOf('useLayoutEffect(() => () => {', keySwitchIdx)
  assert.ok(keySwitchIdx > 0 && unmountIdx > keySwitchIdx)
  const keySwitchBlock = transcriptSrc.slice(keySwitchIdx, unmountIdx)
  assert.ok(!keySwitchBlock.includes('captureVisibleSnapshot()'), 'scrollMemoryKey switch must only flush key-verified lastGoodSnapshotRef, never new-session DOM')
  assert.ok(keySwitchBlock.includes('lastGoodSnapshotRef.current?.key === prevKey'), 'scrollMemoryKey switch must verify snapshot ownership')
  assert.ok(keySwitchBlock.includes('unreadTracker.current = createUnreadReplyTrackerState([], {}, false)'), 'scrollMemoryKey switch must reset unreadTracker')
  assert.ok(keySwitchBlock.includes('progMarks.clear()'), 'scrollMemoryKey switch must clear stale programmatic marks')

  assert.ok(chatSrc.includes('scrollMemoryKey={makeChatScrollMemoryKey('), 'Conversation must pass scoped scrollMemoryKey to Transcript')
  assert.ok(chatSrc.includes('scrollTarget={routeScrollTarget}'), 'ChatPageInner must forward explicit routeScrollTarget to Conversation')
  assert.ok(chatSrc.includes('onConsumeScrollTarget={handleConsumeScrollTarget}'), 'ChatPageInner must strip one-shot scroll target query params once applied')
  assert.ok(chatSrc.includes('<PageActiveProvider value={activePage && !inspector.expanded}>'), 'Conversation must treat fullscreen inspector hide as inactive viewport for scroll preservation')
  assert.ok(chatSrc.includes('deleteChatScrollPosition('), 'chat/index.tsx must clear scroll memory on demo deletions')
  assert.ok(chatSrc.includes('deleteChatScrollPositions('), 'chat/index.tsx must clear scroll memory on bot deletions')
  assert.ok(agentsSrc.includes('deleteChatScrollPositions('), 'settings/Agents.tsx must clear scroll memory on bot deletions')
})
