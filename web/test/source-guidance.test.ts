import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import zhSources from '../src/i18n/zh/sources.ts'
import enSources from '../src/i18n/en/sources.ts'
import type { SourceKind } from '../src/lib/api/sources.ts'
import {
  buildFolderBridgeCommand,
  buildQuickPushCurl,
  buildQuickPushNode,
  buildQuickPushPython,
  buildSourceConfigJson,
  customSourcesDocUrl,
  detectImapPresetFromEmail,
  diagnoseConnectorError,
  guideHeaderKey,
  imapPasswordLabelKey,
  isBridgeSource,
  isInboxSubject,
  isLegacyOAuthProvider,
  isMailSource,
  oauthProviderForSource,
  providerGuideSteps,
  secretUpdateLabelKey,
  supportsAllMode,
  targetIdGuidance,
} from '../src/pages/sources/sourceGuidance.ts'
import {
  buildTextImportPayload,
  chunkTextForImport,
  extractDocumentTitle,
  scopeImport,
  subjectForTextDocument,
} from '../src/pages/sources/importScope.ts'
import { cleanKindTitle, splitSourceDisplay } from '../src/pages/sources/sourceDisplay.ts'

test('sourceGuidance detects email presets and defaults mail/bot sources to all-mode', () => {
  assert.equal(supportsAllMode('email', 'imap'), true)
  assert.equal(supportsAllMode('email', 'gmail_oauth'), true)
  assert.equal(supportsAllMode('outlook', 'outlook_oauth'), true)
  assert.equal(supportsAllMode('wechat', 'wechat_clawbot'), true)
  assert.equal(supportsAllMode('telegram', 'telegram_bot'), true)
  assert.equal(supportsAllMode('webhook', 'external_bridge'), true)
  assert.equal(supportsAllMode('webhook'), true)
  assert.equal(supportsAllMode('feishu', 'feishu_app'), false)
  assert.equal(supportsAllMode('slack', 'slack_oauth'), false)

  assert.equal(isBridgeSource('webhook', 'external_bridge'), true)
  assert.equal(isBridgeSource('wechat', 'external_bridge', 'bridge'), true)
  assert.equal(isBridgeSource('email', 'gmail_oauth', 'cloud'), false)

  assert.equal(isMailSource('email', 'imap'), true)
  assert.equal(isMailSource('outlook', 'outlook_oauth'), true)
  assert.equal(isMailSource('feishu', 'feishu_oauth'), false)

  assert.deepEqual(detectImapPresetFromEmail('Alice@gmail.com'), { presetId: 'gmail' })
  assert.deepEqual(detectImapPresetFromEmail('user@foxmail.com'), { presetId: 'qq' })
  assert.deepEqual(detectImapPresetFromEmail('bob@163.com'), { presetId: 'netease163' })
  assert.deepEqual(detectImapPresetFromEmail('carol@icloud.com'), { presetId: 'icloud' })
  assert.deepEqual(detectImapPresetFromEmail('dave@fastmail.com'), { presetId: 'fastmail' })
  assert.deepEqual(detectImapPresetFromEmail('eve@outlook.com'), { outlookNotice: true })
  assert.deepEqual(detectImapPresetFromEmail('work@company.org'), {})

  assert.equal(isInboxSubject({ id: 'gmail:label:INBOX', label: 'INBOX' }), true)
  assert.equal(isInboxSubject({ id: 'email:folder:INBOX', label: 'INBOX' }), true)
  assert.equal(isInboxSubject({ id: 'outlook:folder:abc', label: 'Inbox' }), true)
  assert.equal(isInboxSubject({ id: 'email:folder:Sent', label: 'Sent' }), false)
})

test('sourceGuidance exposes direct official links and valid i18n keys for all providers and target types', () => {
  const zh = zhSources as Record<string, string>
  const en = enSources as Record<string, string>

  const gmailSteps = providerGuideSteps('imap', { imapPresetId: 'gmail' })
  assert.ok(gmailSteps.some((s) => s.link?.url === 'https://myaccount.google.com/apppasswords'))
  assert.ok(gmailSteps.some((s) => s.link?.url === 'https://myaccount.google.com/signinoptions/two-step-verification'))

  const checkSteps = (steps: ReturnType<typeof providerGuideSteps>) => {
    for (const s of steps) {
      assert.ok(zh[s.textKey], `missing zh key ${s.textKey}`)
      assert.ok(en[s.textKey], `missing en key ${s.textKey}`)
      if (s.link) {
        assert.ok(s.link.url.startsWith('https://'))
        assert.ok(zh[s.link.labelKey], `missing zh link key ${s.link.labelKey}`)
        assert.ok(en[s.link.labelKey], `missing en link key ${s.link.labelKey}`)
      }
    }
  }

  for (const preset of ['gmail', 'qq', 'netease163', 'icloud', 'fastmail', 'custom'] as const) {
    checkSteps(providerGuideSteps('imap', { imapPresetId: preset }))
    const head = guideHeaderKey('imap', { imapPresetId: preset })
    assert.ok(head && zh[head] && en[head], `missing guide head for imap/${preset}`)
    const pwLabel = imapPasswordLabelKey(preset)
    assert.ok(zh[pwLabel] && en[pwLabel], `missing password label for imap/${preset}`)
  }
  checkSteps(providerGuideSteps('feishu_app', { feishuRegion: 'feishu' }))
  checkSteps(providerGuideSteps('feishu_app', { feishuRegion: 'lark' }))
  checkSteps(providerGuideSteps('telegram_bot'))
  checkSteps(providerGuideSteps('slack_socket'))
  checkSteps(providerGuideSteps('discord_bot'))
  checkSteps(providerGuideSteps('external_bridge'))

  for (const prov of ['feishu_app', 'telegram_bot', 'slack_socket', 'discord_bot', 'external_bridge'] as const) {
    const head = guideHeaderKey(prov)
    assert.ok(head && zh[head] && en[head], `missing guide head for ${prov}`)
  }
  const larkHead = guideHeaderKey('feishu_app', { feishuRegion: 'lark' })
  assert.ok(larkHead && zh[larkHead] && en[larkHead], 'missing guide head for lark')

  for (const prov of ['imap', 'feishu_app', 'slack_socket', 'discord_bot', 'telegram_bot'] as const) {
    const secKey = secretUpdateLabelKey(prov)
    assert.ok(zh[secKey] && en[secKey], `missing secretUpdateLabelKey for ${prov}`)
  }
  assert.equal(isLegacyOAuthProvider('gmail_oauth'), true)
  assert.equal(isLegacyOAuthProvider('outlook_oauth'), true)
  assert.equal(isLegacyOAuthProvider('feishu_oauth'), true)
  assert.equal(isLegacyOAuthProvider('slack_oauth'), true)
  assert.equal(isLegacyOAuthProvider('discord_oauth'), true)
  assert.equal(isLegacyOAuthProvider('imap'), false)
  assert.equal(isLegacyOAuthProvider('feishu_app'), false)
  assert.equal(oauthProviderForSource({ provider: 'feishu_oauth' }), 'feishu')
  assert.equal(oauthProviderForSource({ provider: 'feishu_oauth', connectorConfig: { region: 'lark' } }), 'lark')
  assert.equal(oauthProviderForSource({ provider: 'gmail_oauth' }), 'google')
  assert.equal(oauthProviderForSource({ provider: 'outlook_oauth' }), 'microsoft')
  assert.equal(oauthProviderForSource({ provider: 'slack_oauth' }), 'slack')
  assert.equal(oauthProviderForSource({ provider: 'discord_oauth' }), 'discord')
  assert.equal(oauthProviderForSource({ provider: 'feishu_app' }), null)
  assert.equal(oauthProviderForSource({ provider: 'imap' }), null)
  assert.ok(providerGuideSteps('feishu_app').some((s) => s.copyValues?.includes('im:message.group_msg')))
  assert.ok(providerGuideSteps('slack_socket').some((s) => s.copyValues?.includes('channels:history')))
  assert.ok(providerGuideSteps('telegram_bot').some((s) => s.copyValues?.includes('/setprivacy')))

  const kinds: SourceKind[] = ['email', 'outlook', 'feishu', 'slack', 'discord', 'telegram', 'wechat', 'meeting', 'webhook']
  for (const k of kinds) {
    const g = targetIdGuidance(k)
    assert.ok(g.placeholder.length > 0, `placeholder missing for ${k}`)
    assert.ok(zh[g.hintKey], `missing zh hint ${g.hintKey}`)
    assert.ok(en[g.hintKey], `missing en hint ${g.hintKey}`)
    assert.ok(zh[g.labelPlaceholderKey], `missing zh labelPh ${g.labelPlaceholderKey}`)
    assert.ok(en[g.labelPlaceholderKey], `missing en labelPh ${g.labelPlaceholderKey}`)
  }
  assert.equal(targetIdGuidance('email', 'gmail_oauth').placeholder, 'gmail:label:INBOX')

  const diagKeys = [
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'gmail', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'gmail', errorCode: 'E_CONNECTOR_UNAVAILABLE' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'qq', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'imap', imapPresetId: 'icloud', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'telegram_bot', errorCode: 'E_CONNECTOR_CONFIG' }),
    diagnoseConnectorError({ provider: 'discord_bot', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'slack_socket', errorCode: 'E_CONNECTOR_AUTH' }),
    diagnoseConnectorError({ provider: 'feishu_app', errorCode: 'E_CONNECTOR_CONFIG' }),
  ]
  for (const k of diagKeys) {
    assert.ok(k && zh[k] && en[k], `missing diag key ${k}`)
  }
})

test('custom source guidance builds copy-ready snippets, GitHub doc URLs, complete i18n keys, keeps skill unbundled in platform/skills, and chunks Markdown imports', () => {
  const zh = zhSources as Record<string, string>
  const en = enSources as Record<string, string>

  assert.equal(customSourcesDocUrl('zh'), 'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md')
  assert.equal(customSourcesDocUrl('en'), 'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md')

  const curlZh = buildQuickPushCurl({ hubUrl: 'https://hub.example.invalid/', token: 'aai_demo', lang: 'zh', sampleSubjectId: 'feed:ops' })
  assert.ok(curlZh.includes('https://hub.example.invalid/api/v1/ingest/push'))
  assert.ok(curlZh.includes('Authorization: Bearer aai_demo'))
  assert.ok(curlZh.includes('"targetId":"feed:ops"'))

  const pyEn = buildQuickPushPython({ hubUrl: 'https://hub.example.invalid', token: 'aai_demo', lang: 'en' })
  assert.ok(pyEn.includes('/api/v1/ingest/push'))
  assert.ok(pyEn.includes('Bearer aai_demo'))

  const nodeZh = buildQuickPushNode({ hubUrl: 'https://hub.example.invalid', token: 'aai_demo', lang: 'zh' })
  assert.ok(nodeZh.includes('/api/v1/ingest/push'))

  const cfg = JSON.parse(buildSourceConfigJson({ hubUrl: 'https://hub.example.invalid/', sourceId: 'src_1', token: 'aai_demo', kind: 'wechat' }))
  assert.equal(cfg.protocolVersion, '1')
  assert.equal(cfg.hubUrl, 'https://hub.example.invalid')
  assert.equal(cfg.format, 'chatlab')

  assert.ok(buildFolderBridgeCommand('./anywhereai-source.json', 'meeting').includes('bridges/folder-bridge.mjs'))
  assert.ok(buildFolderBridgeCommand('./anywhereai-source.json', 'meeting').includes('--kind meeting'))

  // Ensure every placementHint and custom guidance key exists in both zh and en
  for (const key of [
    'sources.placementHint.cloud',
    'sources.placementHint.local_device',
    'sources.placementHint.bridge',
    'sources.placementHint.manual',
    'sources.custom.calloutTitle',
    'sources.custom.calloutBody',
    'sources.custom.docsBtn',
    'sources.custom.askChiefBtn',
    'sources.custom.allowAll',
    'sources.custom.testPushBtn',
    'sources.custom.ep.push',
    'sources.custom.ex.meeting',
    'sources.custom.ex.im',
    'sources.custom.folderHint',
  ]) {
    assert.ok(zh[key], `missing zh key ${key}`)
    assert.ok(en[key], `missing en key ${key}`)
  }

  // Verify custom-source skill is stored as plain Markdown in shared platform/skills/ and NOT bundled into web JS!
  const here = dirname(fileURLToPath(import.meta.url))
  const sharedSkillMd = readFileSync(join(here, '../../skills/custom-source/SKILL.md'), 'utf8')
  assert.ok(sharedSkillMd.includes('name: custom-source'))
  assert.ok(sharedSkillMd.includes('bridges/folder-bridge.mjs'))
  assert.ok(sharedSkillMd.includes('/api/v1/ingest/push'))
  assert.equal(existsSync(join(here, '../src/skills/custom-source.md')), false, 'custom-source skill must not live inside web/src/skills/')
  const skillsTs = readFileSync(join(here, '../src/lib/skills.ts'), 'utf8')
  assert.ok(!skillsTs.includes('custom-source.md?raw'), 'custom-source skill must not be Vite-bundled into web JS')

  // Verify generic Markdown/meeting import helpers & mode="all" scoping
  const md = '# Weekly Review\n\n## Part 1\n' + 'A'.repeat(4000) + '\n\n## Part 2\n' + 'B'.repeat(4000)
  assert.equal(extractDocumentTitle(md, 'weekly.md'), 'Weekly Review')
  assert.ok(chunkTextForImport(md, 5000).length >= 2)
  const subj = subjectForTextDocument('meeting', 'Weekly Review', 'weekly.md')
  assert.equal(subj.kind, 'meeting')
  const payload = buildTextImportPayload({ raw: md, sourceKind: 'meeting', subject: subj, title: 'Weekly Review', batchId: 'b1' })
  assert.ok(payload.events.length >= 2)
  const scopedAll = scopeImport(payload, [], 'all')
  assert.equal(scopedAll.filtered, 0)
  assert.ok(scopedAll.input !== null)
})

test('sourceDisplay splits legacy middle-dot titles cleanly into title and subtitle without duplication', () => {
  assert.deepEqual(
    splitSourceDisplay(
      {
        kind: 'email',
        name: 'Gmail / 邮箱 · alice@example.com',
        accountLabel: 'alice@example.com',
        provider: 'gmail_oauth',
      },
      'Gmail / 邮箱',
      'zh',
    ),
    { title: 'Gmail', subtitle: 'alice@example.com' },
  )

  assert.deepEqual(
    splitSourceDisplay(
      {
        kind: 'feishu',
        name: '飞书 / Lark · Feishu User OAuth',
        accountLabel: null,
        provider: 'feishu_oauth',
      },
      '飞书 / Lark',
      'zh',
    ),
    { title: '飞书', subtitle: 'Feishu User OAuth' },
  )

  assert.deepEqual(
    splitSourceDisplay(
      {
        kind: 'wechat',
        name: '微信',
        accountLabel: null,
        provider: 'wechat_clawbot',
      },
      '微信',
      'zh',
    ),
    { title: '微信', subtitle: '' },
  )

  assert.equal(cleanKindTitle('feishu', '飞书 / Lark', 'zh'), '飞书')
  assert.equal(cleanKindTitle('email', 'Gmail / 邮箱', 'zh'), '邮箱')
})
