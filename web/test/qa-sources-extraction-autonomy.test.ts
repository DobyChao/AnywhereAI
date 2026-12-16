import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { build, type Plugin } from 'esbuild'
import {
  buildTextImportPayload,
  chatMetadata,
  chunkTextForImport,
  extractDocumentTitle,
  extractNormalizedSubjects,
  scopeImport,
  subjectForTextDocument,
} from '../src/pages/sources/importScope.ts'
import {
  buildFolderBridgeCommand,
  buildQuickPushCurl,
  buildQuickPushNode,
  buildQuickPushPython,
  buildSourceConfigJson,
  detectImapPresetFromEmail,
  diagnoseConnectorError,
  guideHeaderKey,
  imapPasswordLabelKey,
  isBridgeSource,
  isInboxSubject,
  isLegacyOAuthProvider,
  isMailSource,
  providerGuideSteps,
  secretUpdateLabelKey,
  supportsAllMode,
  targetIdGuidance,
} from '../src/pages/sources/sourceGuidance.ts'
import type { MonitorTarget } from '../src/lib/api/sources.ts'
import type { Candidate, ExtractionPolicy } from '../src/lib/api/extraction.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const sourcesDir = resolve(webRoot, 'src/pages/sources')
const extractionDir = resolve(webRoot, 'src/features/extraction')
const settingsDir = resolve(webRoot, 'src/pages/settings')

async function loadAllI18n(lang: 'zh' | 'en'): Promise<Record<string, string>> {
  const dir = resolve(webRoot, 'src/i18n', lang)
  const dict: Record<string, string> = {}
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.ts')) continue
    const mod = (await import(pathToFileURL(join(dir, f)).href)) as { default?: Record<string, string> }
    Object.assign(dict, mod.default ?? {})
  }
  return dict
}

const webRequire = createRequire(join(webRoot, 'package.json'))

const makeSsrBundlePlugin = (): Plugin => ({
  name: 'qa-ssr-shims',
  setup(b) {
    b.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
      path: webRequire.resolve(args.path),
      external: true,
    }))
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'empty-xterm' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-xterm' }, () => ({
      contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
      loader: 'js',
    }))
    b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({ path: args.path, namespace: 'empty-pdfjs' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-pdfjs' }, () => ({
      contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) }); export default {}',
      loader: 'js',
    }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/.*\.(ts|tsx)$/ }, (args) => {
      if (/i18n\.tsx$|pagePreload\.ts$/.test(args.path)) return undefined
      const src = readFileSync(args.path, 'utf8')
      if (!src.includes('useSyncExternalStore')) return undefined
      const patched = src.replace(
        /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
        "import {$1useSyncExternalStore as __origSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T) => __origSync(sub, snap, snap))",
      )
      return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
    })
  },
})

/* ===================== 1. SOURCES & MANUAL IMPORT ===================== */

test('REGRESSION S1: importScope handles BOM frontmatter, non-positive chunk limits, outlook kind, malformed JSON/null inputs, and ChatLab empty groupId', () => {
  // UTF-8 BOM before YAML frontmatter & before H1 heading
  const bomFm = '\uFEFF---\ntitle: "Quarterly Roadmap"\n---\n\nBody text'
  assert.equal(extractDocumentTitle(bomFm, 'fallback.md'), 'Quarterly Roadmap', 'must parse YAML frontmatter after UTF-8 BOM')
  const bomH1 = '\uFEFF# Release Notes\n\nDetails here'
  assert.equal(extractDocumentTitle(bomH1, 'fallback.md'), 'Release Notes', 'must parse H1 after UTF-8 BOM')

  // Frontmatter without title falls through to H1; plain text falls back to filename
  assert.equal(extractDocumentTitle('---\nauthor: Alex\n---\n# Real Title\nbody', 'x.md'), 'Real Title')
  assert.equal(extractDocumentTitle('just plain notes without headings', 'standup-2026.txt'), 'standup-2026')
  assert.equal(extractDocumentTitle('   ', '.md'), 'Document')

  // chunkTextForImport: must NEVER infinite-loop on maxChars <= 0 or NaN!
  assert.ok(chunkTextForImport('hello world', 0).length === 1, 'maxChars=0 must fall back safely without infinite loop')
  assert.ok(chunkTextForImport('hello world', -100).length === 1, 'negative maxChars must fall back safely')
  assert.ok(chunkTextForImport('hello world', Number.NaN).length === 1, 'NaN maxChars must fall back safely')
  assert.deepEqual(chunkTextForImport('   \n\n  '), [])

  // Long paragraph & multi-section splitting respects maxChars bound
  const longDoc = '# Sec 1\n' + 'a'.repeat(120) + '\n\n# Sec 2\n' + 'b'.repeat(250)
  const chunks = chunkTextForImport(longDoc, 100)
  assert.ok(chunks.length >= 4)
  assert.ok(chunks.every((c) => c.length <= 100), 'every chunk must stay within maxChars')

  // Outlook sourceKind must map to mailbox / email (not feed / note!)
  const outlookSubj = subjectForTextDocument('outlook', 'Q4 Budget', 'budget.txt')
  assert.equal(outlookSubj.kind, 'mailbox', 'outlook text import subject kind must be mailbox')
  assert.ok(outlookSubj.id.startsWith('mailbox:'))
  const outlookPayload = buildTextImportPayload({
    raw: 'Budget review email body',
    sourceKind: 'outlook',
    subject: outlookSubj,
    batchId: 'b_out',
  })
  assert.equal(outlookPayload.events[0].kind, 'email', 'outlook text import event kind must be email')

  // scopeImport: null / undefined / primitive MUST throw Error('E_VALIDATION'), NEVER TypeError!
  for (const bad of [null, undefined, 'string', 42, true, {}]) {
    assert.throws(
      () => scopeImport(bad, [], 'selected'),
      (e: unknown) => e instanceof Error && e.message === 'E_VALIDATION',
      `scopeImport(${JSON.stringify(bad)}) must throw E_VALIDATION, not TypeError`,
    )
  }

  // scopeImport: normalized events with null elements or incomplete subject MUST throw E_VALIDATION / E_SUBJECT_REQUIRED, NEVER TypeError!
  assert.throws(
    () => scopeImport({ format: 'normalized', events: [null] }, [], 'selected'),
    (e: unknown) => e instanceof Error && (e.message === 'E_VALIDATION' || e.message === 'E_SUBJECT_REQUIRED'),
  )
  assert.throws(
    () => scopeImport({ format: 'normalized', events: [{ text: 'hi', subject: {} }] }, [], 'selected'),
    (e: unknown) => e instanceof Error && e.message === 'E_SUBJECT_REQUIRED',
    'empty subject {} without id/kind must throw E_SUBJECT_REQUIRED in selected mode',
  )

  // scopeImport: selected vs all mode & disabled target filtering
  const targets: MonitorTarget[] = [
    { id: 'feed:ops', kind: 'feed', label: 'Ops', enabled: true, note: '' },
    { id: 'feed:muted', kind: 'feed', label: 'Muted', enabled: false, note: '' },
  ]
  const normInput = {
    format: 'normalized',
    events: [
      { text: 'a', subject: { id: 'feed:ops', kind: 'feed', label: 'Ops' } },
      { text: 'b', subject: { id: 'feed:muted', kind: 'feed', label: 'Muted' } },
      { text: 'c', subject: { id: 'feed:other', kind: 'feed', label: 'Other' } },
    ],
  }
  const scopedSel = scopeImport(normInput, targets, 'selected')
  assert.equal(scopedSel.filtered, 2)
  assert.equal((scopedSel.input as { events: unknown[] }).events.length, 1)

  const scopedAll = scopeImport(normInput, [], 'all')
  assert.equal(scopedAll.filtered, 0)
  assert.equal((scopedAll.input as { events: unknown[] }).events.length, 3)

  // ChatLab empty string groupId falls back to meta.name
  const chatlabEmptyGroupId = {
    format: 'chatlab',
    data: {
      chatlab: { version: '1.0' },
      meta: { platform: 'wechat', type: 'group', groupId: '', name: 'CoreTeam' },
      messages: [{ content: 'hi' }],
    },
  }
  const clTargets: MonitorTarget[] = [
    { id: 'wechat:group:CoreTeam', kind: 'group', label: 'CoreTeam', enabled: true, note: '' },
  ]
  const clRes = scopeImport(chatlabEmptyGroupId, clTargets, 'selected')
  assert.equal(clRes.filtered, 0, 'empty groupId should fall back to meta.name')
  assert.ok(clRes.input !== null)

  // chatMetadata & extractNormalizedSubjects defensive handling
  assert.deepEqual(chatMetadata(null), { chatlab: undefined, meta: undefined })
  assert.deepEqual(extractNormalizedSubjects(null), [])
  assert.deepEqual(
    extractNormalizedSubjects({
      events: [
        null,
        { subject: { id: 'meeting:s1', kind: 'meeting', label: 'Sync 1' } },
        { subject: { id: 'meeting:s1', kind: 'meeting', label: 'Sync 1' } },
        { subject: { id: 'meeting:incomplete' } },
      ],
    }),
    [{ id: 'meeting:s1', kind: 'meeting', label: 'Sync 1' }],
  )
})

test('REGRESSION S2: copyable curl/Python/Node snippets include targetId for selected-mode sources and safely escape quotes', () => {
  // Curl escapes single quotes inside -d '...'
  const curlWithQuote = buildQuickPushCurl({
    hubUrl: 'https://hub.example.invalid/',
    token: 'aai_tok',
    lang: 'en',
    sampleSubjectId: "feed:bob's-notes",
  })
  assert.ok(!curlWithQuote.includes(`"targetId":"feed:bob's-notes"`), 'unescaped single quote breaks POSIX single-quoted curl body')
  assert.ok(curlWithQuote.includes(`feed:bob'\\''s-notes`), 'single quote must be POSIX-escaped in curl -d payload')

  // Python snippet MUST support sampleSubjectId (targetId) and escape quotes/backslashes safely
  const py = (buildQuickPushPython as (opts: Record<string, unknown>) => string)({
    hubUrl: 'https://hub.example.invalid/',
    token: 'aai_tok"1',
    lang: 'en',
    sampleSubjectId: 'feishu:chat:oc_123',
  })
  assert.ok(py.includes('"targetId": "feishu:chat:oc_123"'), 'Python quick-push snippet must include targetId when sampleSubjectId is set')
  assert.ok(py.includes('aai_tok\\"1'), 'Python snippet must escape double quotes in token')

  // Node snippet MUST support sampleSubjectId (targetId) and escape quotes safely
  const js = (buildQuickPushNode as (opts: Record<string, unknown>) => string)({
    hubUrl: 'https://hub.example.invalid/',
    token: 'aai_tok"2',
    lang: 'zh',
    sampleSubjectId: 'slack:channel:C01234',
  })
  assert.ok(js.includes('targetId: "slack:channel:C01234"') || js.includes('"targetId": "slack:channel:C01234"'), 'Node quick-push snippet must include targetId when sampleSubjectId is set')
  assert.ok(js.includes('aai_tok\\"2'), 'Node snippet must escape double quotes in token')

  // CredentialDialog in sources/index.tsx MUST pass sampleSubjectId to Python and Node builders too!
  const sourcesIndexSrc = readFileSync(join(sourcesDir, 'index.tsx'), 'utf8')
  assert.match(sourcesIndexSrc, /buildQuickPushPython\(\{[^}]*sampleSubjectId[^}]*\}\)/)
  assert.match(sourcesIndexSrc, /buildQuickPushNode\(\{[^}]*sampleSubjectId[^}]*\}\)/)

  // Verify config JSON & CLI commands remain exact
  const cfg = JSON.parse(buildSourceConfigJson({ hubUrl: 'https://hub.example.invalid///', sourceId: 'src_9', token: 'tok', kind: 'meeting' }))
  assert.equal(cfg.hubUrl, 'https://hub.example.invalid')
  assert.equal(cfg.format, 'normalized')
  assert.ok(buildFolderBridgeCommand('./cfg.json', 'webhook').includes('--subject-kind feed'))
})

test('REGRESSION S3 & S4: scope enforcement, manual text import in all-mode, ClawBot QR race guard, and TargetEditor kind sync', async () => {
  // Scope enforcement pure helpers in sourceGuidance.ts
  const guidanceMod = (await import('../src/pages/sources/sourceGuidance.ts')) as Record<string, unknown>
  assert.equal(typeof guidanceMod.canSaveMonitoringScope, 'function', 'sourceGuidance must export canSaveMonitoringScope')
  assert.equal(typeof guidanceMod.canResumeSourceScope, 'function', 'sourceGuidance must export canResumeSourceScope')
  const canSave = guidanceMod.canSaveMonitoringScope as (opts: {
    mode: 'all' | 'selected'
    canAllowAll: boolean
    targets: MonitorTarget[]
  }) => boolean
  const canResume = guidanceMod.canResumeSourceScope as (opts: {
    mode?: 'all' | 'selected'
    targets?: MonitorTarget[]
  }) => boolean

  const disabledTargets: MonitorTarget[] = [
    { id: 'feishu:chat:1', kind: 'group', label: 'Team', enabled: false, note: '' },
  ]
  const enabledTargets: MonitorTarget[] = [
    { id: 'feishu:chat:1', kind: 'group', label: 'Team', enabled: true, note: '' },
  ]

  // Cannot save selected mode with empty target list OR only disabled targets!
  assert.equal(canSave({ mode: 'selected', canAllowAll: false, targets: [] }), false)
  assert.equal(canSave({ mode: 'selected', canAllowAll: false, targets: disabledTargets }), false, 'selected mode with 0 enabled targets must be blocked')
  assert.equal(canSave({ mode: 'selected', canAllowAll: true, targets: disabledTargets }), false, 'all-capable source switched to selected mode with 0 enabled targets must be blocked')
  assert.equal(canSave({ mode: 'selected', canAllowAll: false, targets: enabledTargets }), true)
  assert.equal(canSave({ mode: 'all', canAllowAll: true, targets: [] }), true)
  assert.equal(canSave({ mode: 'all', canAllowAll: false, targets: [] }), false, 'non-all-capable source cannot save mode=all with empty targets')

  // Cannot resume a paused source in selected mode with 0 enabled targets!
  assert.equal(canResume({ mode: 'selected', targets: [] }), false)
  assert.equal(canResume({ mode: 'selected', targets: disabledTargets }), false)
  assert.equal(canResume({ mode: 'selected', targets: enabledTargets }), true)
  assert.equal(canResume({ mode: 'all', targets: [] }), true)

  // S4a/S4b/S4d: verify sources/index.tsx wires scope enforcement, allows mode=all text import, accepts .markdown, and guards JSON.parse("null")
  const sourcesSrc = readFileSync(join(sourcesDir, 'index.tsx'), 'utf8')
  assert.ok(sourcesSrc.includes('canSaveMonitoringScope'), 'sources/index.tsx must enforce canSaveMonitoringScope on Save Targets')
  assert.ok(sourcesSrc.includes('canResumeSourceScope'), 'sources/index.tsx must enforce canResumeSourceScope before resuming paused selected-mode source')
  assert.equal(
    /\(format === 'text' && !manualSubject\)/.test(sourcesSrc),
    false,
    'Import button must NOT be permanently disabled for mode=all sources when manualSubject is empty',
  )
  assert.ok(sourcesSrc.includes('accept=".json,.txt,.md,.markdown"'), 'SourceDetails file input must accept .markdown')
  assert.equal(
    /Array\.isArray\(data\)\s*\?\s*data\s*:\s*data\.events/.test(sourcesSrc),
    false,
    'importRecords must guard null JSON before reading data.events',
  )

  // S4c: SourceSetupModal fills fallback subject when event has subject: null / incomplete
  const modalSrc = readFileSync(join(sourcesDir, 'SourceSetupModal.tsx'), 'utf8')
  assert.equal(
    /!\('subject' in ev\)/.test(modalSrc),
    false,
    'SourceSetupModal must handle subject: null or missing id instead of only !("subject" in ev)',
  )

  // S3: ClawbotQrCard must guard async poll/generate races with a generation counter and clear timers before rescheduling
  const qrSrc = readFileSync(join(sourcesDir, 'ClawbotQrCard.tsx'), 'utf8')
  assert.match(qrSrc, /genRef/, 'ClawbotQrCard must use a generation ref to ignore stale poll/start completions after refresh or unmount')

  // S3b: Existing OAuth sources (e.g. feishu_oauth) must expose OAuthReconnectBox in auth_required, error, and settings views with generation guard
  assert.ok(sourcesSrc.includes('OAuthReconnectBox'), 'sources/index.tsx must wire OAuthReconnectBox for existing OAuth sources')
  assert.ok(sourcesSrc.includes('oauthProviderForSource'), 'sources/index.tsx must resolve oauthProviderForSource for OAuth reconnect')
  const oauthBoxSrc = readFileSync(join(sourcesDir, 'OAuthReconnectBox.tsx'), 'utf8')
  assert.match(oauthBoxSrc, /genRef/, 'OAuthReconnectBox must guard async polls with a generation ref')
  assert.ok(oauthBoxSrc.includes('anywhereai:oauth'), 'OAuthReconnectBox must listen for OAuth callback postMessage')
  assert.ok(oauthBoxSrc.includes('openExternal'), 'OAuthReconnectBox must fall back to openExternal in desktop/mobile shells')

  // S4d: TargetEditor syncs default subjectKind when kind prop changes
  const targetEditorSrc = readFileSync(join(sourcesDir, 'TargetEditor.tsx'), 'utf8')
  assert.match(targetEditorSrc, /useEffect/, 'TargetEditor must sync subjectKind when kind prop changes')
})

/* ===================== 2. EXTRACTION TRIAGE & AUTONOMY ===================== */

async function loadExtractionLogicBundle(t: test.TestContext) {
  mkdirSync('/tmp/aa-qa-sources/web', { recursive: true })
  const outDir = mkdtempSync('/tmp/aa-qa-sources/web/logic-')
  t.after(() => {
    rmSync(outDir, { recursive: true, force: true })
  })
  const outFile = join(outDir, 'logic-entry.cjs')
  await build({
    stdin: {
      contents: `
        export {
          isBatchEligibleCandidate,
          isForbiddenBatchTarget,
          revertChangesetsReverse,
        } from './src/pages/inbox/batchTriage'
        export {
          candidateCardsOf,
          canAutoAccept,
          confidenceTier,
          diffRows,
          docPatchPayloadOf,
          failedTaskCandidatesOf,
          parseExtractionInbox,
          policyPresetOf,
          sideEffectTone,
          taskCandidatesOf,
          taskPayloadOf,
          todoPayloadOf,
        } from './src/lib/api/extraction'
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: outFile,
    plugins: [makeSsrBundlePlugin()],
    logLevel: 'silent',
  })
  return webRequire(outFile)
}

test('Extraction 3-way candidate triage, batch eligibility, protected paths, and reverse undo', async (t) => {
  const {
    isBatchEligibleCandidate,
    isForbiddenBatchTarget,
    revertChangesetsReverse,
    candidateCardsOf,
    canAutoAccept,
    confidenceTier,
    diffRows,
    docPatchPayloadOf,
    failedTaskCandidatesOf,
    parseExtractionInbox,
    sideEffectTone,
    taskCandidatesOf,
    taskPayloadOf,
    todoPayloadOf,
  } = await loadExtractionLogicBundle(t)
  const mkCand = (overrides: Partial<Candidate>): Candidate => ({
    id: 'cand_1',
    sourceId: 'src_1',
    kind: 'todo',
    title: 'Follow up',
    confidence: 0.9,
    evidence: [{ sourceId: 'src_1', externalId: 'ext_1', quote: 'Please review' }],
    payload: { target: { path: 'todos/work', section: 'Today', base_revision: 1 }, line: { text: 'Review doc' }, why: 'Requested' },
    status: 'pending',
    createdAt: Date.now(),
    ...overrides,
  })

  const todoCand = mkCand({ id: 'c_todo', kind: 'todo' })
  const appendCand = mkCand({
    id: 'c_append',
    kind: 'doc_patch',
    payload: { target: { path: 'notes/weekly', base_revision: 1, create: false }, patch: { op: 'append', text: '- Item' }, why: 'Note' },
  })
  const replaceCand = mkCand({
    id: 'c_replace',
    kind: 'doc_patch',
    payload: { target: { path: 'notes/weekly', base_revision: 1, create: false }, patch: { op: 'replace_text', find: 'a', text: 'b' }, why: 'Edit' },
  })
  const protectedCand = mkCand({
    id: 'c_agents',
    kind: 'doc_patch',
    payload: { target: { path: 'system/AGENTS.md', base_revision: 1, create: false }, patch: { op: 'append', text: 'bad' }, why: 'Unsafe' },
  })
  const sealedCand = mkCand({
    id: 'c_sealed',
    kind: 'todo',
    payload: { target: { path: 'sealed/private', section: 'S', base_revision: 1 }, line: { text: 'x' }, why: 'Unsafe' },
  })
  const taskPending = mkCand({
    id: 'c_task_p',
    kind: 'task',
    status: 'pending',
    payload: { goal: 'Prepare slides', doneWhen: ['Deck ready'], sideEffectsHint: [], why: 'Asked' },
  })
  const taskFailed = mkCand({
    id: 'c_task_f',
    kind: 'task',
    status: 'needs_review',
    decisionReason: 'Agent timed out',
    payload: { goal: 'Run benchmark', doneWhen: ['Report'], sideEffectsHint: [], why: 'Asked' },
  })

  const inbox = { candidates: [todoCand, appendCand, replaceCand, protectedCand, sealedCand, taskPending, taskFailed], proposals: [], acceptances: [], confirmations: [] }
  assert.equal(candidateCardsOf(inbox).length, 5)
  assert.deepEqual(taskCandidatesOf(inbox).map((c) => c.id), ['c_task_p'])
  assert.deepEqual(failedTaskCandidatesOf(inbox).map((c) => c.id), ['c_task_f'])

  // Batch eligibility & protected path guards
  assert.equal(isBatchEligibleCandidate(todoCand), true)
  assert.equal(isBatchEligibleCandidate(appendCand), true)
  assert.equal(isBatchEligibleCandidate(replaceCand), false, 'replace_text must not be batch-eligible')
  assert.equal(isBatchEligibleCandidate(protectedCand), false, 'system/AGENTS.md must never be batch-eligible')
  assert.equal(isBatchEligibleCandidate(sealedCand), false, 'sealed/ must never be batch-eligible')
  assert.equal(isBatchEligibleCandidate(taskPending), false, 'task candidates must not be batch-eligible')
  assert.equal(isBatchEligibleCandidate(taskFailed), false, 'needs_review must not be batch-eligible')
  assert.equal(isForbiddenBatchTarget('system/AGENTS.md'), true)
  assert.equal(isForbiddenBatchTarget('projects/p1/_module.md'), true)
  assert.equal(isForbiddenBatchTarget('sealed/journal'), true)
  assert.equal(isForbiddenBatchTarget('../escape'), true)
  assert.equal(isForbiddenBatchTarget('notes/meeting-1'), false)

  // Payload guards on malformed / null inputs
  assert.equal(docPatchPayloadOf(null), undefined)
  assert.equal(todoPayloadOf({ target: { path: 'x' } }), undefined)
  assert.equal(taskPayloadOf({ goal: 'g', doneWhen: [] }), undefined)
  assert.equal(confidenceTier(0.8), 'high')
  assert.equal(confidenceTier(0.6), 'medium')
  assert.equal(confidenceTier(0.2), 'low')
  assert.equal(sideEffectTone('external_send'), 'danger')
  assert.equal(sideEffectTone('device_tool'), 'warn')
  assert.equal(sideEffectTone('doc_write'), 'agent')
  assert.equal(canAutoAccept([{ kind: 'doc_write', detail: 'ok' }]), true)
  assert.equal(canAutoAccept([{ kind: 'doc_write', detail: 'ok' }, { kind: 'external_send', detail: 'mail' }]), false)
  assert.equal(canAutoAccept([]), false)
  assert.deepEqual(diffRows({ added: ['+1', '+2'], removed: ['-1'] }, 2), {
    rows: [{ kind: 'removed', text: '-1' }, { kind: 'added', text: '+1' }],
    omitted: 1,
  })

  // Reverse-order undo verification
  const order: string[] = []
  const rev = await revertChangesetsReverse(['cs_1', 'cs_2', 'cs_3'], async (id) => {
    order.push(id)
    return { ok: id !== 'cs_2' }
  })
  assert.deepEqual(order, ['cs_3', 'cs_2', 'cs_1'])
  assert.equal(rev.reverted, 2)
  assert.deepEqual(rev.failed, ['cs_2'])

  // Malformed inbox parse drops garbage safely
  const parsed = parseExtractionInbox({ candidates: [null, { id: 'bad' }], proposals: [123], acceptances: [{}] })
  assert.deepEqual(parsed, { candidates: [], proposals: [], acceptances: [], confirmations: [] })
})

test('REGRESSION E1/E2/E3/E4/E5: ExtractionCards, CompletedInboxDetail, Autonomy, ExtractionAnalysis & MonitorSessionDrawer fixes', async (t) => {
  const { policyPresetOf } = await loadExtractionLogicBundle(t)
  const cardsSrc = readFileSync(join(extractionDir, 'ExtractionCards.tsx'), 'utf8')
  const completedSrc = readFileSync(join(extractionDir, 'CompletedInboxDetail.tsx'), 'utf8')
  const analysisSrc = readFileSync(join(extractionDir, 'ExtractionAnalysis.tsx'), 'utf8')
  const drawerSrc = readFileSync(join(extractionDir, 'MonitorSessionDrawer.tsx'), 'utf8')
  const monitorSrc = readFileSync(join(extractionDir, 'MonitorCard.tsx'), 'utf8')
  const autonomySrc = readFileSync(join(settingsDir, 'Autonomy.tsx'), 'utf8')

  // E1: CandidateCard.approve checks res.ok, hydrates docSync, and attaches Undo when changesetId present
  assert.match(cardsSrc, /const res = await decideCandidate\(candidate\.id,\s*\{\s*action:\s*'approve'/, 'CandidateCard.approve must inspect decideCandidate result')
  assert.match(cardsSrc, /docBackend\(\)\.revert/, 'CandidateCard.approve must offer undo via docBackend().revert when changesetId is returned')

  // E1: CandidateCard.retry and FailedTaskCandidateCard.retry MUST check boolean return value of retryCandidate!
  const rawIgnoredRetries = [...cardsSrc.matchAll(/^\s*await retryCandidate\(candidate\.id\)/gm)]
  assert.equal(rawIgnoredRetries.length, 0, 'retryCandidate boolean result must never be ignored (would show false green toast when ok===false)')

  // E2: TaskProposalCard never sends acceptance: 'auto' when autoAllowed is false
  assert.match(cardsSrc, /acceptance:\s*autoAllowed\s*&&\s*autoAccept\s*\?\s*'auto'\s*:\s*'user'/, 'auto acceptance must be gated by autoAllowed')

  // E3: Safe timestamp formatting across all extraction components (no bare `new Date(...).toISOString()` that crashes on NaN/Infinity!)
  for (const [name, src] of [
    ['ExtractionCards.tsx', cardsSrc],
    ['CompletedInboxDetail.tsx', completedSrc],
    ['MonitorCard.tsx', monitorSrc],
  ] as const) {
    assert.equal(
      /new Date\([^)]+\)\.toISOString\(\)/.test(src),
      false,
      `${name} must use safe timestamp formatting helper instead of raw new Date(...).toISOString()`,
    )
  }

  // E3: AcceptanceCard contextLinkCount counts docLinks when onPreviewDoc is provided without onOpenDoc
  assert.match(
    cardsSrc,
    /\(\(onOpenDoc \|\| onPreviewDoc\) \? docLinks\.length : 0\)/,
    'contextLinkCount must include docLinks when onPreviewDoc is provided',
  )

  // E3: AcceptanceCard & CompletedInboxDetail guard link hrefs against javascript:/data: URLs
  assert.match(cardsSrc, /safeExternalHref/, 'ExtractionCards must sanitize acceptance link hrefs against non-http(s) URLs')
  assert.match(completedSrc, /safeExternalHref/, 'CompletedInboxDetail must sanitize acceptance link hrefs against non-http(s) URLs')

  // E4: Autonomy.tsx synchronous busyRef / per-key lock (prevents Enter+blur double PUT & silently dropped cross-row clicks) + hub reload + alive checks
  assert.match(autonomySrc, /useHub/, 'Autonomy must reload when active hub changes')
  assert.match(autonomySrc, /busyKeysRef/, 'Autonomy must use a synchronous ref set to prevent Enter+blur double PUT and allow independent rows')
  assert.match(autonomySrc, /if \(raw === String\(src\.policy\.dailyCap\)\) return/, 'commitDailyCap must not fire unintended PUT on unchanged server cap')
  assert.match(autonomySrc, /if \(p === 'hands_off'\) setPendingHandsOff\(src\)/, 'L3 hands_off must always require explicit confirmation dialog')

  // E5: ExtractionAnalysis stale load guard & MonitorSessionDrawer interval stability
  assert.match(analysisSrc, /loadReqRef/, 'ExtractionAnalysis must guard against stale load() responses')
  assert.equal(
    /\},\s*\[open,\s*pageLive,\s*meta,\s*target\?\.state/.test(drawerSrc),
    false,
    'MonitorSessionDrawer polling effect should depend on meta?.state rather than full meta object',
  )

  // Verify L1 / L2 / L3 policyPresetOf semantics
  const p = (defaultLevel: ExtractionPolicy['defaultLevel'], rules: ExtractionPolicy['rules']): ExtractionPolicy => ({
    sourceId: 'src_1',
    defaultLevel,
    rules,
  })
  assert.equal(policyPresetOf(p('approve', [])), 'conservative')
  assert.equal(policyPresetOf(p('approve', [{ zone: 'any', level: 'auto_append', threshold: 0.85, dailyCap: 20 }])), 'daily')
  assert.equal(policyPresetOf(p('auto_all', [])), 'hands_off')
})

test('REGRESSION E3 (SSR): real React components render malformed/null payloads, invalid timestamps, and javascript: links safely without throwing', async (t) => {
  const g = globalThis as unknown as Record<string, unknown>
  const prevWindow = g.window, prevSelf = g.self, prevLocation = g.location, prevStorage = g.localStorage, prevDoc = g.document
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: (i: number) => [...store.keys()][i] ?? null,
  }
  const fakeWin = {
    innerWidth: 1280,
    location: { protocol: 'https:', origin: 'https://app.example.invalid', href: 'https://app.example.invalid/', hash: '', search: '' },
    localStorage: fakeStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  }
  g.window = fakeWin
  g.self = fakeWin
  g.location = fakeWin.location
  g.localStorage = fakeStorage
  g.document = {
    compatMode: 'CSS1Compat',
    body: {},
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  mkdirSync('/tmp/aa-qa-sources/web', { recursive: true })
  const outDir = mkdtempSync('/tmp/aa-qa-sources/web/ssr-')
  t.after(() => {
    g.window = prevWindow; g.self = prevSelf; g.location = prevLocation; g.localStorage = prevStorage; g.document = prevDoc
    rmSync(outDir, { recursive: true, force: true })
  })

  const outFile = join(outDir, 'ssr-entry.cjs')
  await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { I18nProvider } from './src/lib/i18n'
        import { StoreProvider } from './src/lib/store'
        import { CandidateCard, FailedTaskCandidateCard, TaskProposalCard, AcceptanceCard, SessionConfirmCard, clampMarkdownPreview, safeExternalHref } from './src/features/extraction/ExtractionCards'
        import { CompletedInboxDetail, completedOutcomeMeta } from './src/features/extraction/CompletedInboxDetail'
        import { MonitorCard } from './src/features/extraction/MonitorCard'
        import { Autonomy } from './src/pages/settings/Autonomy'
        import { CalendarConflictCard } from './src/pages/calendar/CalendarConflictCard'
        import { CalendarSyncDrawer } from './src/pages/calendar/CalendarSyncDrawer'
        import { MonthGrid } from './src/pages/calendar/MonthGrid'
        import { TimeGrid } from './src/pages/calendar/TimeGrid'
        import { ClawbotQrCard } from './src/pages/sources/ClawbotQrCard'
        import { TargetEditor } from './src/pages/sources/TargetEditor'

        const wrap = (node) => React.createElement(StoreProvider, null, React.createElement(I18nProvider, { lang: 'en' }, node))
        export const render = (node) => renderToStaticMarkup(wrap(node))
        export {
          React,
          CandidateCard,
          FailedTaskCandidateCard,
          TaskProposalCard,
          AcceptanceCard,
          SessionConfirmCard,
          CompletedInboxDetail,
          completedOutcomeMeta,
          MonitorCard,
          Autonomy,
          CalendarConflictCard,
          CalendarSyncDrawer,
          MonthGrid,
          TimeGrid,
          ClawbotQrCard,
          TargetEditor,
          clampMarkdownPreview,
          safeExternalHref,
        }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    outfile: outFile,
    plugins: [makeSsrBundlePlugin()],
    logLevel: 'silent',
  })

  const mod = webRequire(outFile)
  const { React, render } = mod

  // 1. safeExternalHref rejects XSS schemes
  assert.equal(mod.safeExternalHref('javascript:alert(1)'), null)
  assert.equal(mod.safeExternalHref('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(mod.safeExternalHref('https://example.com/a'), 'https://example.com/a')

  // 2. clampMarkdownPreview preserves wikilinks, closes code fences, and NEVER splits surrogate pairs (emoji)
  const emojiStr = 'a'.repeat(9) + '🔥' + 'b'.repeat(20) // '🔥' occupies indices 9 & 10
  const clampedEmoji = mod.clampMarkdownPreview(emojiStr, 10)
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clampedEmoji),
    false,
    'clampMarkdownPreview must never leave a lone high UTF-16 surrogate',
  )
  const fenced = '```ts\nconst x = 1\n' + 'y'.repeat(50)
  const clampedFence = mod.clampMarkdownPreview(fenced, 20)
  assert.equal((clampedFence.match(/^```/gm) ?? []).length % 2, 0, 'unclosed code fence must be closed')

  // 3. CandidateCard with invalid timestamp (NaN), missing evidence array, and malformed payload MUST render safely!
  const candHtml = render(
    React.createElement(mod.CandidateCard, {
      candidate: {
        id: 'cand_bad',
        sourceId: 'src_1',
        kind: 'doc_patch',
        title: 'Corrupted candidate',
        confidence: Number.NaN,
        evidence: undefined,
        payload: { broken: true },
        status: 'pending',
        createdAt: Number.NaN,
      },
      onChanged: async () => {},
    }),
  )
  assert.ok(candHtml.includes('Corrupted candidate'))

  // 4. FailedTaskCandidateCard with out-of-range timestamp (1e20) & missing evidence renders safely
  const failTaskHtml = render(
    React.createElement(mod.FailedTaskCandidateCard, {
      candidate: {
        id: 'cand_ft',
        sourceId: 'src_1',
        kind: 'task',
        title: 'Stuck task',
        confidence: 0.4,
        evidence: undefined,
        payload: null,
        status: 'needs_review',
        createdAt: 1e20,
      },
      onChanged: async () => {},
    }),
  )
  assert.ok(failTaskHtml.includes('Stuck task'))

  // 5. AcceptanceCard with javascript: link & NaN createdAt does NOT emit href="javascript:..." and does NOT throw
  const accHtml = render(
    React.createElement(mod.AcceptanceCard, {
      acceptance: {
        id: 'acc_xss',
        status: 'pending',
        title: 'Deliverable',
        summary: 'Done',
        links: [
          { url: 'javascript:alert(1)', title: 'Evil' },
          { url: 'https://example.com/report', title: 'Report' },
        ],
        createdAt: Number.NaN,
      },
      onChanged: async () => {},
    }),
  )
  assert.ok(accHtml.includes('https://example.com/report'))
  assert.equal(accHtml.includes('javascript:alert'), false, 'javascript: link must be stripped from rendered AcceptanceCard')

  // 6. CompletedInboxDetail with expired confirmation & deferred proposal & NaN timestamps renders safely
  const doneHtml = render(
    React.createElement(mod.CompletedInboxDetail, {
      item: {
        kind: 'confirmation',
        id: 'conf_1',
        decidedAt: Number.NaN,
        confirmation: {
          id: 'conf_1',
          sessionId: 'ses_1',
          action: 'agent_stop',
          reason: undefined,
          dropQueue: false,
          requestedBy: 'chief',
          status: 'expired',
          createdAt: Number.NaN,
          sessionTitle: undefined,
          sessionState: 'idle',
          privacy: 'normal',
          agentId: 'ag_1',
          deviceId: null,
        },
      },
    }),
  )
  assert.ok(doneHtml.includes('completed-confirmation-conf_1'))

  // 7. Autonomy offline banner renders cleanly when not connected to hub
  const autoHtml = render(React.createElement(mod.Autonomy, {}))
  assert.ok(autoHtml.includes('autonomy-offline-banner'))

  // 8. MonitorCard renders cleanly in idle/no-hub state
  const monHtml = render(React.createElement(mod.MonitorCard, {}))
  assert.ok(monHtml.includes('sources-monitor'))

  // 9. CalendarConflictCard & CalendarSyncDrawer render cleanly with edge timestamps
  const conflictHtml = render(
    React.createElement(mod.CalendarConflictCard, {
      conflict: {
        id: 'cf_1',
        accountId: 'acc_1',
        provider: 'caldav',
        connectionName: 'Work Cal',
        eventId: 'ev_1',
        docPath: 'calendar/2026-03.md',
        local: { title: 'Local Sync', start: '2026-03-15', end: '2026-03-15', allDay: true },
        remote: { title: 'Remote Sync', start: '2026-03-15T10:00:00', end: '2026-03-15T11:00:00' },
        status: 'pending',
        createdAt: 1e20,
      },
    }),
  )
  assert.ok(conflictHtml.includes('Local Sync') && conflictHtml.includes('Remote Sync'))

  const syncDrawerHtml = render(
    React.createElement(mod.CalendarSyncDrawer, {
      live: true,
      accounts: [
        {
          id: 'cal_1',
          provider: 'ics',
          name: 'Team Feed',
          direction: 'pull',
          status: 'connected',
          paused: false,
          pollIntervalSec: 900,
          lastSyncAt: 1e20,
          lastError: null,
          lastErrorCode: null,
          hasCredentials: false,
          conflictCount: 0,
          createdAt: 0,
        },
      ],
      conflicts: [],
      loading: false,
      error: null,
      onRefresh: async () => {},
    }),
  )
  assert.ok(syncDrawerHtml.includes('Team Feed'))

  // 10. TaskProposalCard & SessionConfirmCard with malformed/null fields & NaN timestamps render cleanly
  const propHtml = render(
    React.createElement(mod.TaskProposalCard, {
      proposal: {
        id: 'prop_bad',
        title: 'Malformed Proposal',
        goal: undefined,
        doneWhen: undefined,
        target: undefined,
        message: undefined,
        sideEffects: undefined,
        risk: 'low',
        contentHash: '',
        status: 'pending',
        createdAt: Number.NaN,
        updatedAt: Number.NaN,
      },
      onChanged: async () => {},
      onDispatchFailed: () => {},
    }),
  )
  assert.ok(propHtml.includes('Malformed Proposal'))

  const confHtml = render(
    React.createElement(mod.SessionConfirmCard, {
      confirmation: {
        id: 'conf_bad',
        sessionId: 'ses_1',
        action: 'session_archive',
        reason: undefined,
        dropQueue: true,
        requestedBy: 'chief',
        status: 'pending',
        createdAt: Number.NaN,
        sessionTitle: undefined,
        sessionState: 'idle',
        privacy: 'normal',
        agentId: 'ag_1',
        deviceId: null,
      },
      onChanged: async () => {},
    }),
  )
  assert.ok(confHtml.includes('session-confirm-card-conf_bad'))

  // 11. ClawbotQrCard & TargetEditor render cleanly
  const qrHtml = render(React.createElement(mod.ClawbotQrCard, { onConfirmed: () => {} }))
  assert.ok(qrHtml.includes('sources-clawbot-card'))
  const teHtml = render(
    React.createElement(mod.TargetEditor, {
      value: [{ id: 'feishu:chat:1', kind: 'group', label: 'Core', enabled: true, note: '' }],
      onChange: () => {},
      manual: true,
      kind: 'feishu',
    }),
  )
  assert.ok(teHtml.includes('Core'))

  // 12. MonthGrid & TimeGrid render AI pending + confirmed + all-day + conflict events cleanly
  const day1 = new Date(2026, 2, 15, 0, 0, 0, 0)
  const gridItems = [
    { id: 'e1', title: 'Confirmed Sync', start: new Date(2026, 2, 15, 10, 0), end: new Date(2026, 2, 15, 11, 0), allDay: false, status: 'confirmed', by: 'sync' },
    { id: 'e2', title: 'AI Tentative', start: new Date(2026, 2, 15, 10, 30), end: new Date(2026, 2, 15, 11, 30), allDay: false, status: 'pending', by: 'agent' },
    { id: 'e3', title: 'Offsite Day', start: new Date(2026, 2, 15, 0, 0), end: new Date(2026, 2, 15, 23, 59), allDay: true, status: 'confirmed', by: 'human' },
  ]
  const conflictMapSample = new Map([['e1', [gridItems[1]]], ['e2', [gridItems[0]]]])
  const timeHtml = render(
    React.createElement(mod.TimeGrid, {
      days: [day1],
      items: gridItems,
      conflicts: conflictMapSample,
      selectedId: 'e2',
      onlyPending: false,
      phone: false,
      canDrag: true,
      onSelect: () => {},
      onBlank: () => {},
      onMove: () => {},
    }),
  )
  assert.ok(timeHtml.includes('Confirmed Sync') && timeHtml.includes('AI Tentative') && timeHtml.includes('Offsite Day') && timeHtml.includes('is-conflict'))
})

test('Sources, Extraction & Autonomy i18n completeness: every static and dynamic key exists in both zh and en', async () => {
  const zh = await loadAllI18n('zh')
  const en = await loadAllI18n('en')

  const files = [
    ...readdirSync(sourcesDir).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => join(sourcesDir, f)),
    ...readdirSync(extractionDir).filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => join(extractionDir, f)),
    join(settingsDir, 'Sources.tsx'),
    join(settingsDir, 'Autonomy.tsx'),
  ]

  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]\s*(?:,|\))/g)) {
      const k = m[1]
      assert.ok(zh[k], `missing zh key ${k} in ${file}`)
      assert.ok(en[k], `missing en key ${k} in ${file}`)
    }
  }

  const dynamicGroups: Record<string, string[]> = {
    'sources.kind.': ['email', 'outlook', 'feishu', 'slack', 'discord', 'telegram', 'wechat', 'meeting', 'webhook'],
    'sources.guide.': ['email', 'outlook', 'feishu', 'slack', 'discord', 'telegram', 'wechat', 'meeting', 'webhook'],
    'sources.simple.card.': ['email', 'feishu', 'wechat', 'slack', 'discord', 'telegram', 'meeting', 'webhook'],
    'sources.wizard.step.': ['method', 'connect', 'scope'],
    'sources.subject.': ['person', 'group', 'channel', 'meeting', 'mailbox', 'feed'],
    'sources.state.': ['inactive', 'fresh', 'stale', 'error', 'paused', 'device_offline', 'auth_required', 'connecting'],
    'sources.placement.': ['cloud', 'local_device', 'bridge', 'manual'],
    'sources.placementHint.': ['cloud', 'local_device', 'bridge', 'manual'],
    'sources.tab.': ['monitor', 'analysis', 'connect', 'events', 'settings'],
    'sources.custom.tab.': ['curl', 'config', 'python', 'node'],
    'sources.monitor.tone.': ['online', 'offline', 'builtin', 'disabled'],
    'sources.analysis.runBlocked.': ['paused', 'cloud_off', 'model', 'unknown'],
    'sources.analysis.kind.': ['doc_patch', 'todo', 'task'],
    'sources.analysis.policy.': ['conservative', 'daily', 'hands_off', 'conservativeHint', 'dailyHint', 'handsOffHint'],
    'sources.analysis.windows.state.': ['closed', 'processing', 'done', 'skipped', 'failed'],
    'sources.analysis.windows.drawer.sessionState.': ['idle', 'running', 'waiting_user', 'queued', 'archived'],
    'inbox.extract.blocker.kind.': ['credential', 'permission', 'decision', 'input'],
    'inbox.extract.kind.': ['doc_patch', 'todo', 'task'],
    'inbox.extract.confidence.': ['high', 'medium', 'low'],
    'inbox.extract.prio.': ['high', 'medium', 'low'],
    'inbox.extract.proposal.risk.': ['low', 'medium', 'high'],
    'inbox.extract.proposal.permission.': ['read', 'write', 'full'],
    'inbox.extract.proposal.sideEffect.': ['doc_write', 'external_send', 'device_tool', 'spend', 'delete'],
    'settings.auto.matrix.': ['none', 'read', 'act'],
  }

  for (const [prefix, values] of Object.entries(dynamicGroups)) {
    for (const v of values) {
      const k = prefix + v
      assert.ok(zh[k], `missing zh dynamic key ${k}`)
      assert.ok(en[k], `missing en dynamic key ${k}`)
    }
  }

  // Also verify every helper in sourceGuidance resolves to valid zh & en keys
  for (const preset of ['gmail', 'qq', 'netease163', 'icloud', 'fastmail', 'custom'] as const) {
    assert.ok(zh[imapPasswordLabelKey(preset)] && en[imapPasswordLabelKey(preset)])
    const head = guideHeaderKey('imap', { imapPresetId: preset })
    assert.ok(head && zh[head] && en[head])
    for (const step of providerGuideSteps('imap', { imapPresetId: preset })) {
      assert.ok(zh[step.textKey] && en[step.textKey])
    }
  }
  for (const prov of ['imap', 'feishu_app', 'slack_socket', 'discord_bot', 'telegram_bot'] as const) {
    assert.ok(zh[secretUpdateLabelKey(prov)] && en[secretUpdateLabelKey(prov)])
  }
  assert.equal(isLegacyOAuthProvider('gmail_oauth'), true)
  assert.equal(supportsAllMode('email', 'imap'), true)
  assert.equal(isBridgeSource('webhook'), true)
  assert.equal(isMailSource('outlook', 'outlook_oauth'), true)
  assert.equal(isInboxSubject({ id: 'email:folder:INBOX', label: 'INBOX' }), true)
  assert.deepEqual(detectImapPresetFromEmail('a@gmail.com'), { presetId: 'gmail' })
  assert.ok(targetIdGuidance('wechat').placeholder.length > 0)
  assert.ok(diagnoseConnectorError({ provider: 'imap', imapPresetId: 'gmail', errorCode: 'E_CONNECTOR_AUTH' }))
})
