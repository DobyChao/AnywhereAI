/**
 * Regression tests for:
 * - Bug 1 (frontend): Markdown AST verification for bounded receipt bubbles & legacy receipt sanitization.
 * - Bug 2 (frontend): Right-sidebar Markdown preview local/SSH image discovery, path resolution,
 *   syntax coverage (inline, titles, reference defs, inline <img>, code fence/span skipping),
 *   MIME sniffing, concurrency-limited LRU blob cache, size cap, ref-counting, and refresh invalidation.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfm } from 'micromark-extension-gfm'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { sanitizeReceiptMarkdown } from '../src/features/orca-chat/receiptMarkdown.ts'
import {
  extractMarkdownLocalImages,
  LOCAL_IMG_ERROR_SCHEME,
  LOCAL_IMG_LOADING_SCHEME,
  LOCAL_IMG_READY_SCHEME,
  MAX_MD_LOCAL_IMAGE_BYTES,
  resolveMarkdownLocalImageTarget,
  rewriteMarkdownWithLocalImages,
  sniffImageMime,
  type LocalImageLoadState,
} from '../src/features/inspector/viewers/markdownLocalImages.ts'
import {
  acquireMarkdownLocalImage,
  clearMarkdownImageCache,
  getMarkdownImageCacheStats,
  invalidateMarkdownLocalImages,
  LocalImageLoadError,
  MAX_MD_IMAGE_CACHE,
  MAX_MD_IMAGE_CONCURRENCY,
  peekCachedMarkdownImage,
} from '../src/features/inspector/viewers/markdownImageCache.ts'

// Minimal valid 1x1 PNG header + payload bytes
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')

function parseMd(text: string) {
  return fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
}

function collectNodes(node: any, kind: string, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (node.type === kind) out.push(node)
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectNodes(c, kind, out)
  }
  return out
}

function nodeText(node: any): string {
  if (!node) return ''
  if (typeof node.value === 'string') return node.value
  if (Array.isArray(node.children)) return node.children.map(nodeText).join('')
  return ''
}

// ── Bug 1: Receipt Bubble Markdown AST & Sanitization ─────────────────────────────────────────────────────

test('Bug 1: structured multi-line receipt Markdown parses into heading, thematicBreak, list, code, and exact strong spans', () => {
  const receipt = [
    '### 排查结论',
    '',
    '已完成 **核心修复** 并补充单测：',
    '',
    '- **改动一**：保留换行',
    '- **改动二**：安全截断',
    '',
    '---',
    '',
    '```ts',
    'const s = "**not bold**"',
    '```',
    '',
    '…',
    '',
    '### 最终结果',
    '',
    '全部 **36/36** 用例通过，无多余加粗。',
  ].join('\n')

  assert.equal(sanitizeReceiptMarkdown(receipt), receipt, 'balanced Markdown must pass through verbatim')
  const ast = parseMd(receipt)
  assert.equal(collectNodes(ast, 'heading').length, 2)
  assert.equal(collectNodes(ast, 'thematicBreak').length, 1)
  assert.equal(collectNodes(ast, 'list').length, 1)
  assert.equal(collectNodes(ast, 'code').length, 1)

  const strongTexts = collectNodes(ast, 'strong').map(nodeText)
  assert.deepEqual(strongTexts, ['核心修复', '改动一', '改动二', '36/36'])
})

test('Bug 1: sanitizeReceiptMarkdown heals legacy single-line broken bold/backticks/fence without bleeding bold across text', () => {
  const legacyBroken = '开篇 **被劈断的前半 … 被劈断的后半** 后续普通文字不应该加粗 **真正粗体** `未闭合代码'
  const healed = sanitizeReceiptMarkdown(legacyBroken)
  const ast = parseMd(healed)
  const strongTexts = collectNodes(ast, 'strong').map(nodeText)
  assert.ok(strongTexts.includes('真正粗体'), 'intact bold must stay bold')
  assert.ok(
    !strongTexts.some((s) => s.includes('后续普通文字不应该加粗')),
    `ordinary text must NOT bleed into bold, got strong spans: ${JSON.stringify(strongTexts)}`,
  )
  assert.ok(!healed.includes('`未闭合代码') || healed.includes('`未闭合代码`'), 'unclosed inline backtick must be repaired')

  const unclosedFence = '### 日志\n\n```python\nprint("hello")'
  const healedFence = sanitizeReceiptMarkdown(unclosedFence)
  assert.ok(healedFence.endsWith('\n```'), 'unclosed fenced code block must be closed')
})

// ── Bug 2: Markdown Local / SSH Image Path Resolution & Extraction ────────────────────────────────────────

test('Bug 2: resolveMarkdownLocalImageTarget resolves relative, parent, absolute, home, URL-encoded, and Chinese paths; skips external/unsafe', () => {
  const mdPath = '/home/researcher/exp/reports/summary.md'

  assert.deepEqual(resolveMarkdownLocalImageTarget('fig01.png', mdPath), {
    kind: 'local',
    key: 'file:/home/researcher/exp/reports/fig01.png',
    resolvedPath: '/home/researcher/exp/reports/fig01.png',
    displayPath: 'fig01.png',
  })

  assert.deepEqual(resolveMarkdownLocalImageTarget('./figures/a.png?v=2#top', mdPath), {
    kind: 'local',
    key: 'file:/home/researcher/exp/reports/figures/a.png',
    resolvedPath: '/home/researcher/exp/reports/figures/a.png',
    displayPath: './figures/a.png',
  })

  assert.deepEqual(resolveMarkdownLocalImageTarget('../shared/plot.svg', mdPath), {
    kind: 'local',
    key: 'file:/home/researcher/exp/shared/plot.svg',
    resolvedPath: '/home/researcher/exp/shared/plot.svg',
    displayPath: '../shared/plot.svg',
  })

  assert.deepEqual(resolveMarkdownLocalImageTarget('/data/artifacts/loss.png', mdPath), {
    kind: 'local',
    key: 'file:/data/artifacts/loss.png',
    resolvedPath: '/data/artifacts/loss.png',
    displayPath: '/data/artifacts/loss.png',
  })

  assert.deepEqual(resolveMarkdownLocalImageTarget('~/plots/curve.webp', mdPath), {
    kind: 'local',
    key: 'file:~/plots/curve.webp',
    resolvedPath: '~/plots/curve.webp',
    displayPath: '~/plots/curve.webp',
  })

  // URL-encoded Chinese + spaces
  assert.deepEqual(resolveMarkdownLocalImageTarget('./%E5%9B%BE%E8%A1%A8/%E7%BB%93%E6%9E%9C%201.png', mdPath), {
    kind: 'local',
    key: 'file:/home/researcher/exp/reports/图表/结果 1.png',
    resolvedPath: '/home/researcher/exp/reports/图表/结果 1.png',
    displayPath: './图表/结果 1.png',
  })

  // Raw Chinese + literal `%`
  assert.deepEqual(resolveMarkdownLocalImageTarget('<./图表/100%_准确率.png>', mdPath), {
    kind: 'local',
    key: 'file:/home/researcher/exp/reports/图表/100%_准确率.png',
    resolvedPath: '/home/researcher/exp/reports/图表/100%_准确率.png',
    displayPath: './图表/100%_准确率.png',
  })

  // External links are skipped from local fetch
  assert.equal(resolveMarkdownLocalImageTarget('https://cdn.example.com/a.png', mdPath).kind, 'external')
  assert.equal(resolveMarkdownLocalImageTarget('http://example.com/b.jpg', mdPath).kind, 'external')
  assert.equal(resolveMarkdownLocalImageTarget('data:image/png;base64,AAAA', mdPath).kind, 'external')
  assert.equal(resolveMarkdownLocalImageTarget('blob:http://127.0.0.1/abc', mdPath).kind, 'external')

  // Hub assets
  assert.equal(resolveMarkdownLocalImageTarget('/api/v1/attachments/att_123', mdPath).kind, 'hub-asset')
  assert.equal(resolveMarkdownLocalImageTarget('/api/v1/docs/assets/p.png', mdPath).kind, 'hub-asset')

  // Unsafe schemes rejected
  assert.equal(resolveMarkdownLocalImageTarget('javascript:alert(1)', mdPath).kind, 'unsafe')
  assert.equal(resolveMarkdownLocalImageTarget('vbscript:msgbox(1)', mdPath).kind, 'unsafe')
  assert.equal(resolveMarkdownLocalImageTarget('#section-1', mdPath).kind, 'unsafe')
})

test('Bug 2: extractMarkdownLocalImages handles inline, titled, reference, HTML <img>, and skips fenced/inline code', () => {
  const mdPath = '/remote/proj/README.md'
  const md = [
    '# Report',
    '',
    '![Fig 1](fig01.png)',
    '![Fig 2](./figures/loss(v2).png "Training Loss")',
    '![中文图](<./中文目录/图 1.png> \'标题\')',
    '![Ref full][arch-fig]',
    '![collapsed-fig][]',
    '![shortcut-fig]',
    '<p align="center"><img src="../shared/overview.svg" alt="Overview" width="600" /></p>',
    '<img src="https://example.com/ext.png" alt="External" />',
    '<img src="javascript:alert(1)" alt="Bad" />',
    '[![Badge](./badges/pass.png)](https://ci.example.com)',
    '',
    'Inline code must be skipped: `![fake1](nope1.png)` and ``<img src="nope2.png">``',
    '',
    '```markdown',
    '![fake_in_backtick_fence](nope3.png)',
    '<img src="nope4.png" />',
    '[fake-ref]: nope5.png',
    '```',
    '',
    '~~~html',
    '<img src="nope6.png" />',
    '~~~',
    '',
    '<!-- ![commented](nope7.png) -->',
    '',
    '[arch-fig]: ./diagrams/arch.png "Architecture"',
    '[collapsed-fig]: ./diagrams/%E6%9E%B6%E6%9E%84.png',
    '[shortcut-fig]: /abs/global.webp',
  ].join('\n')

  const parsed = extractMarkdownLocalImages(md, mdPath)
  const paths = parsed.localRefs.map((r) => r.fetchPath)
  assert.deepEqual(paths, [
    '/remote/proj/fig01.png',
    '/remote/proj/figures/loss(v2).png',
    '/remote/proj/中文目录/图 1.png',
    '/remote/proj/diagrams/arch.png',
    '/remote/proj/diagrams/架构.png',
    '/abs/global.webp',
    '/remote/shared/overview.svg',
    '/remote/proj/badges/pass.png',
  ])

  // Verify NO code-block / inline-code / comment images leaked in
  for (const nope of ['nope1', 'nope2', 'nope3', 'nope4', 'nope5', 'nope6', 'nope7']) {
    assert.ok(!paths.some((p) => p.includes(nope)), `${nope} must be skipped`)
  }

  // Verify badge inside link detected
  const badgeOcc = parsed.occurrences.find((o) => o.rawSrc === './badges/pass.png')
  assert.equal(badgeOcc?.insideLink, true)

  // Verify rewrite across ready / loading / error states
  const states = new Map<string, LocalImageLoadState>([
    ['file:/remote/proj/fig01.png', { status: 'ready', blobUrl: 'blob:test/fig01', displayPath: 'fig01.png', openablePath: '/remote/proj/fig01.png', mimeType: 'image/png', size: 16 }],
    ['file:/remote/proj/figures/loss(v2).png', { status: 'loading', displayPath: './figures/loss(v2).png' }],
    ['file:/remote/shared/overview.svg', { status: 'error', displayPath: '../shared/overview.svg', reason: '文件不存在' }],
  ])

  const rewritten = rewriteMarkdownWithLocalImages(md, parsed, states, {
    loading: (p) => `Loading:${p}`,
    failed: (p, _alt, r) => `Failed:${p}(${r})`,
  })

  // Ready image rewritten to `aa-local-img:` + registered in readyBlobByDestination & openablePathByBlobUrl
  const fig1Dest = `${LOCAL_IMG_READY_SCHEME}${encodeURIComponent('file:/remote/proj/fig01.png')}`
  assert.ok(rewritten.markdown.includes(`![Fig 1](${fig1Dest})`))
  assert.equal(rewritten.readyBlobByDestination.get(fig1Dest), 'blob:test/fig01')
  assert.equal(rewritten.openablePathByBlobUrl.get('blob:test/fig01'), '/remote/proj/fig01.png')

  // Loading image rewritten to loading pill
  assert.ok(rewritten.markdown.includes(`[Loading:./figures/loss(v2).png](${LOCAL_IMG_LOADING_SCHEME}`))

  // Failed <p align="center"><img ...></p> unwrapped into readable error badge with path + reason
  assert.ok(rewritten.markdown.includes(`[Failed:../shared/overview.svg(文件不存在)](${LOCAL_IMG_ERROR_SCHEME}`))
  assert.ok(!rewritten.markdown.includes('<p align="center">'), 'simple image-only <p> wrapper should unwrap cleanly')

  // External HTML <img> converted to Markdown image; unsafe javascript: left inert
  assert.ok(rewritten.markdown.includes('![External](https://example.com/ext.png)'))
  assert.ok(!rewritten.markdown.includes('![Bad](javascript:'))

  // Badge inside link must NOT emit nested `[...](...)` while loading
  assert.ok(rewritten.markdown.includes('[Loading:./badges/pass.png](https://ci.example.com)'))

  // Code blocks untouched verbatim
  assert.ok(rewritten.markdown.includes('![fake_in_backtick_fence](nope3.png)'))
  assert.ok(rewritten.markdown.includes('<img src="nope6.png" />'))
})

test('Bug 2: sniffImageMime identifies magic bytes even under octet-stream and rejects non-images', () => {
  assert.equal(sniffImageMime(PNG_BYTES, '/remote/noext', 'application/octet-stream'), 'image/png')
  assert.equal(sniffImageMime(JPEG_BYTES, '/remote/pic.jpg', 'application/octet-stream'), 'image/jpeg')
  assert.equal(sniffImageMime(SVG_BYTES, '/remote/diag.svg', 'application/octet-stream'), 'image/svg+xml')
  assert.equal(sniffImageMime(new TextEncoder().encode('hello plain text'), '/remote/fake.png', 'text/plain'), null)
  assert.equal(sniffImageMime(new TextEncoder().encode('not svg text'), '/remote/fake.svg', 'application/octet-stream'), null)
})

test('Bug 2: markdownImageCache enforces concurrency limit, size cap, LRU eviction, ref-counted revoke, and refresh invalidation', async () => {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  let seq = 0
  const revoked: string[] = []
  ;(URL as any).createObjectURL = () => `blob:mock/${++seq}`
  ;(URL as any).revokeObjectURL = (u: string) => { revoked.push(u) }

  try {
    clearMarkdownImageCache()

    // 1) Concurrency limit (MAX_MD_IMAGE_CONCURRENCY = 4)
    let inFlight = 0
    let peakInFlight = 0
    const handles = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        acquireMarkdownLocalImage('scope1', `file:/img_${i}.png`, `/img_${i}.png`, async () => {
          inFlight++
          peakInFlight = Math.max(peakInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 15))
          inFlight--
          return { bytes: PNG_BYTES, mimeType: 'image/png', size: PNG_BYTES.byteLength }
        }),
      ),
    )
    assert.equal(peakInFlight, MAX_MD_IMAGE_CONCURRENCY, 'must bound concurrent fetches to 4')

    // 2) Cache hit returns same blobUrl without calling loader again
    let hitLoaderCalls = 0
    const cachedHit = await acquireMarkdownLocalImage('scope1', 'file:/img_0.png', '/img_0.png', async () => {
      hitLoaderCalls++
      return { bytes: PNG_BYTES, mimeType: 'image/png' }
    })
    assert.equal(hitLoaderCalls, 0)
    assert.equal(cachedHit.blobUrl, handles[0]!.blobUrl)
    const peeked = peekCachedMarkdownImage('scope1', 'file:/img_0.png')
    assert.ok(peeked)

    // 3) Refresh invalidation: revokes old blob ONLY after pinned consumers release, and fetches fresh bytes!
    const oldUrl = handles[0]!.blobUrl
    invalidateMarkdownLocalImages('scope1', ['file:/img_0.png'])
    assert.ok(!revoked.includes(oldUrl), 'must NOT revoke pinned blob while viewers hold refs')

    let refreshLoaderCalls = 0
    const refreshed = await acquireMarkdownLocalImage('scope1', 'file:/img_0.png', '/img_0.png', async () => {
      refreshLoaderCalls++
      return { bytes: JPEG_BYTES, mimeType: 'image/jpeg' }
    }, { bypassCache: true })
    assert.equal(refreshLoaderCalls, 1)
    assert.notEqual(refreshed.blobUrl, oldUrl, 'refresh must yield a fresh blob URL')
    assert.equal(refreshed.mimeType, 'image/jpeg')

    // Releasing pinned old handles triggers deferred revocation of oldUrl once the final ref drops to 0
    handles[0]!.release()
    cachedHit.release()
    assert.equal(revoked.includes(oldUrl), false, 'still 1 ref held by peeked handle')
    peeked!.release()
    assert.equal(revoked.includes(oldUrl), true, 'revoked immediately once final ref drops to 0')
    for (let i = 1; i < handles.length; i++) handles[i]!.release()
    refreshed.release()

    // 4) Size limit enforcement
    await assert.rejects(
      () => acquireMarkdownLocalImage('scope1', 'file:/huge.png', '/huge.png', async () => ({
        bytes: PNG_BYTES,
        mimeType: 'image/png',
        size: MAX_MD_LOCAL_IMAGE_BYTES + 1,
      })),
      (err: unknown) => err instanceof LocalImageLoadError && err.code === 'too_large',
    )

    // 5) LRU eviction beyond MAX_MD_IMAGE_CACHE revokes unreferenced oldest blobs
    clearMarkdownImageCache()
    revoked.length = 0
    const createdUrls: string[] = []
    for (let i = 0; i < MAX_MD_IMAGE_CACHE + 5; i++) {
      const h = await acquireMarkdownLocalImage('lru', `file:/p_${i}.png`, `/p_${i}.png`, async () => ({
        bytes: PNG_BYTES,
        mimeType: 'image/png',
      }))
      createdUrls.push(h.blobUrl)
      h.release()
    }
    assert.equal(getMarkdownImageCacheStats().size, MAX_MD_IMAGE_CACHE)
    for (let i = 0; i < 5; i++) {
      assert.ok(revoked.includes(createdUrls[i]!), `evicted oldest blob #${i} must be revoked`)
    }
    // 6) Aborting caller 1 while queued behind MAX_MD_IMAGE_CONCURRENCY must NOT poison deduplicated caller 2
    clearMarkdownImageCache()
    const ctl1 = new AbortController()
    const blockers = Array.from({ length: MAX_MD_IMAGE_CONCURRENCY }, (_, i) =>
      acquireMarkdownLocalImage('abort-race', `file:/blk_${i}.png`, `/blk_${i}.png`, async () => {
        await new Promise((r) => setTimeout(r, 30))
        return { bytes: PNG_BYTES, mimeType: 'image/png' }
      }),
    )
    const p1 = acquireMarkdownLocalImage('abort-race', 'file:/queued.png', '/queued.png', async () => ({
      bytes: PNG_BYTES,
      mimeType: 'image/png',
    }), { signal: ctl1.signal })
    const p2 = acquireMarkdownLocalImage('abort-race', 'file:/queued.png', '/queued.png', async () => ({
      bytes: PNG_BYTES,
      mimeType: 'image/png',
    }))
    ctl1.abort()
    await assert.rejects(p1, (err: unknown) => err instanceof LocalImageLoadError && err.code === 'aborted')
    const res2 = await p2
    assert.ok(res2.blobUrl.startsWith('blob:mock/'))
    res2.release()
    for (const h of await Promise.all(blockers)) h.release()
  } finally {
    clearMarkdownImageCache()
    ;(URL as any).createObjectURL = origCreate
    ;(URL as any).revokeObjectURL = origRevoke
  }
})
