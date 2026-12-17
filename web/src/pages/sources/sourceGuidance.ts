/**
 * Pure guidance, domain auto-detection, and default-monitoring helpers for information source setup and management.
 */
import type { ImapPreset, MonitorTarget, OAuthProviderId, SourceKind, SourceProvider } from '../../lib/api/sources'

export interface GuideStepLink {
  url: string
  labelKey: string
}

export interface GuideStepSpec {
  textKey: string
  link?: GuideStepLink
  /** Exact permission names, scopes, or bot commands the user can click to copy while following the step. */
  copyValues?: readonly string[]
}

export const CUSTOM_SOURCES_DOCS_ZH =
  'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.zh-CN.md'
export const CUSTOM_SOURCES_DOCS_EN =
  'https://github.com/Fanzy27/AnywhereAI/blob/main/docs/guide/custom-sources.md'

export function customSourcesDocUrl(lang: 'zh' | 'en'): string {
  return lang === 'zh' ? CUSTOM_SOURCES_DOCS_ZH : CUSTOM_SOURCES_DOCS_EN
}

export function buildSourceConfigJson(opts: {
  hubUrl: string
  sourceId: string
  token: string
  kind: SourceKind
}): string {
  return JSON.stringify(
    {
      protocolVersion: '1',
      hubUrl: opts.hubUrl.replace(/\/+$/, ''),
      sourceId: opts.sourceId,
      token: opts.token,
      format: opts.kind === 'wechat' ? 'chatlab' : 'normalized',
    },
    null,
    2,
  )
}

const shellSingleQuote = (raw: string): string => `'${raw.replace(/'/g, "'\\''")}'`
const shellDoubleQuoteBody = (raw: string): string => raw.replace(/([\\"$`])/g, '\\$1')

export function buildQuickPushCurl(opts: {
  hubUrl: string
  token: string
  lang: 'zh' | 'en'
  sampleSubjectId?: string
}): string {
  const base = opts.hubUrl.replace(/\/+$/, '')
  const body =
    opts.lang === 'zh'
      ? {
          text: '测试消息：周五 15:00 前确认本周发布清单。',
          actor: '张三',
          conversation: '核心项目群',
          ...(opts.sampleSubjectId ? { targetId: opts.sampleSubjectId } : {}),
        }
      : {
          text: 'Test message: confirm the release checklist before Friday 15:00.',
          actor: 'Alex',
          conversation: 'Core Team',
          ...(opts.sampleSubjectId ? { targetId: opts.sampleSubjectId } : {}),
        }
  return [
    `curl -X POST "${shellDoubleQuoteBody(base)}/api/v1/ingest/push" \\`,
    `  -H "Authorization: Bearer ${shellDoubleQuoteBody(opts.token)}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d ${shellSingleQuote(JSON.stringify(body))}`,
  ].join('\n')
}

export function buildQuickPushPython(opts: {
  hubUrl: string
  token: string
  lang: 'zh' | 'en'
  sampleSubjectId?: string
}): string {
  const base = opts.hubUrl.replace(/\/+$/, '')
  const sampleText =
    opts.lang === 'zh'
      ? '请在本周五前把 Q4 复盘材料发我邮箱。'
      : 'Please send the Q4 review slides before Friday.'
  const sampleActor = opts.lang === 'zh' ? '李四' : 'Sam'
  const sampleConv = opts.lang === 'zh' ? '项目协作群' : 'Project Group'
  const targetLine = opts.sampleSubjectId
    ? [`        "targetId": ${JSON.stringify(opts.sampleSubjectId)},`]
    : []
  return [
    'import requests',
    '',
    'res = requests.post(',
    `    ${JSON.stringify(`${base}/api/v1/ingest/push`)},`,
    `    headers={"Authorization": ${JSON.stringify(`Bearer ${opts.token}`)}},`,
    '    json={',
    `        "text": ${JSON.stringify(sampleText)},`,
    `        "actor": ${JSON.stringify(sampleActor)},`,
    `        "conversation": ${JSON.stringify(sampleConv)},`,
    ...targetLine,
    '        # "externalId": "msg-001",  # optional: stable ID for deduplication',
    '    },',
    '    timeout=15,',
    ')',
    'print(res.status_code, res.json())',
  ].join('\n')
}

export function buildQuickPushNode(opts: {
  hubUrl: string
  token: string
  lang: 'zh' | 'en'
  sampleSubjectId?: string
}): string {
  const base = opts.hubUrl.replace(/\/+$/, '')
  const sampleText =
    opts.lang === 'zh'
      ? '请在本周五前把 Q4 复盘材料发我邮箱。'
      : 'Please send the Q4 review slides before Friday.'
  const sampleActor = opts.lang === 'zh' ? '李四' : 'Sam'
  const sampleConv = opts.lang === 'zh' ? '项目协作群' : 'Project Group'
  const targetLine = opts.sampleSubjectId
    ? [`    targetId: ${JSON.stringify(opts.sampleSubjectId)},`]
    : []
  return [
    `const res = await fetch(${JSON.stringify(`${base}/api/v1/ingest/push`)}, {`,
    '  method: "POST",',
    '  headers: {',
    `    Authorization: ${JSON.stringify(`Bearer ${opts.token}`)},`,
    '    "Content-Type": "application/json",',
    '  },',
    '  body: JSON.stringify({',
    `    text: ${JSON.stringify(sampleText)},`,
    `    actor: ${JSON.stringify(sampleActor)},`,
    `    conversation: ${JSON.stringify(sampleConv)},`,
    ...targetLine,
    '  }),',
    '})',
    'console.log(await res.json())',
  ].join('\n')
}

export function buildFolderBridgeCommand(
  configPath = './anywhereai-source.json',
  kind: SourceKind = 'meeting',
): string {
  const eventKind = kind === 'meeting' ? 'meeting' : 'note'
  const subjectKind = kind === 'meeting' ? 'meeting' : 'feed'
  const sampleDir = kind === 'meeting' ? '~/Documents/Meetings' : '~/Documents/Notes'
  return `AA_SOURCE_CONFIG_FILE=${configPath} node bridges/folder-bridge.mjs --path ${sampleDir} --kind ${eventKind} --subject-kind ${subjectKind} --state ~/.anywhereai-folder.json`
}

const LEGACY_OAUTH_PROVIDERS = new Set<string>([
  'gmail_oauth',
  'outlook_oauth',
  'feishu_oauth',
  'slack_oauth',
  'discord_oauth',
])

export function isLegacyOAuthProvider(provider?: string): boolean {
  return Boolean(provider && LEGACY_OAUTH_PROVIDERS.has(provider))
}

export function oauthProviderForSource(source: {
  provider?: string
  connectorConfig?: Record<string, unknown>
}): OAuthProviderId | null {
  switch (source.provider) {
    case 'gmail_oauth':
      return 'google'
    case 'outlook_oauth':
      return 'microsoft'
    case 'slack_oauth':
      return 'slack'
    case 'discord_oauth':
      return 'discord'
    case 'feishu_oauth':
      return source.connectorConfig?.region === 'lark' || source.connectorConfig?.oauthProvider === 'lark'
        ? 'lark'
        : 'feishu'
    default:
      return null
  }
}

const ALL_MODE_PROVIDERS = new Set<string>([
  'wechat_clawbot',
  'telegram_bot',
  'imap',
  'gmail_oauth',
  'outlook_oauth',
  'external_bridge',
])

export function supportsAllMode(kind: SourceKind, provider?: string): boolean {
  if (provider) return ALL_MODE_PROVIDERS.has(provider)
  return kind === 'email' || kind === 'outlook' || kind === 'telegram' || kind === 'webhook'
}

/** Scope enforcement: in `selected` mode (or when `all` is unsupported), at least one target must be enabled. */
export function canSaveMonitoringScope(opts: {
  mode: 'all' | 'selected'
  canAllowAll: boolean
  targets: readonly MonitorTarget[]
}): boolean {
  const effectiveMode = opts.canAllowAll ? opts.mode : 'selected'
  if (effectiveMode === 'all') return true
  return opts.targets.some((t) => t.enabled)
}

/** Scope enforcement: cannot resume/enable a paused source in `selected` mode without at least one enabled target. */
export function canResumeSourceScope(monitoring?: {
  mode?: 'all' | 'selected'
  targets?: readonly MonitorTarget[]
}): boolean {
  const mode = monitoring?.mode ?? 'selected'
  if (mode === 'all') return true
  return (monitoring?.targets ?? []).some((t) => t.enabled)
}

export function isBridgeSource(kind: SourceKind, provider?: string, placement?: string): boolean {
  return provider === 'external_bridge' || placement === 'bridge' || kind === 'webhook'
}

export function isMailSource(kind: SourceKind, provider?: string): boolean {
  return (
    kind === 'email' ||
    kind === 'outlook' ||
    provider === 'imap' ||
    provider === 'gmail_oauth' ||
    provider === 'outlook_oauth'
  )
}

export function isInboxSubject(s: { id: string; label: string }): boolean {
  return (
    s.id === 'gmail:label:INBOX' ||
    s.id.toUpperCase() === 'EMAIL:FOLDER:INBOX' ||
    s.label.toUpperCase() === 'INBOX'
  )
}

const EMAIL_DOMAIN_TO_PRESET: Record<string, ImapPreset['id']> = {
  'gmail.com': 'gmail',
  'googlemail.com': 'gmail',
  'qq.com': 'qq',
  'vip.qq.com': 'qq',
  'foxmail.com': 'qq',
  '163.com': 'netease163',
  'vip.163.com': 'netease163',
  'icloud.com': 'icloud',
  'me.com': 'icloud',
  'mac.com': 'icloud',
  'fastmail.com': 'fastmail',
  'fastmail.fm': 'fastmail',
  'messagingengine.com': 'fastmail',
}

const MICROSOFT_DOMAINS = new Set([
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'outlook.cn',
])

export function detectImapPresetFromEmail(rawEmail: string): {
  presetId?: ImapPreset['id']
  outlookNotice?: boolean
} {
  const email = rawEmail.trim().toLowerCase()
  const at = email.lastIndexOf('@')
  if (at < 0) return {}
  const domain = email.slice(at + 1).trim()
  if (!domain) return {}
  if (MICROSOFT_DOMAINS.has(domain)) return { outlookNotice: true }
  const presetId = EMAIL_DOMAIN_TO_PRESET[domain]
  return presetId ? { presetId } : {}
}

export function imapPasswordLabelKey(presetId: ImapPreset['id']): string {
  switch (presetId) {
    case 'gmail': return 'sources.imap.password.gmail'
    case 'qq': return 'sources.imap.password.qq'
    case 'netease163': return 'sources.imap.password.netease163'
    case 'icloud': return 'sources.imap.password.icloud'
    case 'fastmail': return 'sources.imap.password.fastmail'
    default: return 'sources.imap.password'
  }
}

export function secretUpdateLabelKey(provider?: string): string {
  switch (provider) {
    case 'imap': return 'sources.updateSecret.imap'
    case 'feishu_app': return 'sources.updateSecret.feishu_app'
    case 'slack_socket': return 'sources.updateSecret.slack_socket'
    case 'discord_bot': return 'sources.updateSecret.discord_bot'
    case 'telegram_bot': return 'sources.updateSecret.telegram_bot'
    default: return 'sources.updateSecret'
  }
}

export function guideHeaderKey(
  provider: SourceProvider,
  opts?: { imapPresetId?: ImapPreset['id']; feishuRegion?: 'feishu' | 'lark' },
): string | null {
  switch (provider) {
    case 'imap':
      return `sources.guideHead.imap.${opts?.imapPresetId ?? 'gmail'}`
    case 'feishu_app':
      return opts?.feishuRegion === 'lark'
        ? 'sources.guideHead.lark_app'
        : 'sources.guideHead.feishu_app'
    case 'slack_socket':
      return 'sources.guideHead.slack_socket'
    case 'discord_bot':
      return 'sources.guideHead.discord_bot'
    case 'telegram_bot':
      return 'sources.guideHead.telegram_bot'
    case 'external_bridge':
      return 'sources.guideHead.external_bridge'
    default:
      return null
  }
}

export function imapPresetSteps(id: ImapPreset['id']): GuideStepSpec[] {
  switch (id) {
    case 'gmail':
      return [
        {
          textKey: 'sources.simple.imap.gmail.1',
          link: {
            url: 'https://myaccount.google.com/signinoptions/two-step-verification',
            labelKey: 'sources.simple.imap.gmail.link2sv',
          },
        },
        {
          textKey: 'sources.simple.imap.gmail.2',
          link: {
            url: 'https://myaccount.google.com/apppasswords',
            labelKey: 'sources.simple.imap.gmail.linkAppPass',
          },
        },
        { textKey: 'sources.simple.imap.gmail.3' },
      ]
    case 'qq':
      return [
        {
          textKey: 'sources.simple.imap.qq.1',
          link: { url: 'https://mail.qq.com', labelKey: 'sources.simple.imap.qq.linkWeb' },
        },
        { textKey: 'sources.simple.imap.qq.2' },
      ]
    case 'netease163':
      return [
        {
          textKey: 'sources.simple.imap.netease163.1',
          link: { url: 'https://mail.163.com', labelKey: 'sources.simple.imap.netease163.linkWeb' },
        },
        { textKey: 'sources.simple.imap.netease163.2' },
      ]
    case 'icloud':
      return [
        {
          textKey: 'sources.simple.imap.icloud.1',
          link: { url: 'https://account.apple.com', labelKey: 'sources.simple.imap.icloud.linkPortal' },
        },
        { textKey: 'sources.simple.imap.icloud.2' },
      ]
    case 'fastmail':
      return [
        {
          textKey: 'sources.simple.imap.fastmail.1',
          link: {
            url: 'https://app.fastmail.com/settings/security',
            labelKey: 'sources.simple.imap.fastmail.linkSecurity',
          },
        },
        { textKey: 'sources.simple.imap.fastmail.2' },
      ]
    case 'custom':
      return [
        { textKey: 'sources.simple.imap.custom.1' },
        { textKey: 'sources.simple.imap.custom.2' },
      ]
  }
}

export function providerGuideSteps(
  provider: SourceProvider,
  opts?: { imapPresetId?: ImapPreset['id']; feishuRegion?: 'feishu' | 'lark'; lang?: 'zh' | 'en' },
): GuideStepSpec[] {
  switch (provider) {
    case 'imap':
      return imapPresetSteps(opts?.imapPresetId ?? 'gmail')
    case 'feishu_app':
      return [
        {
          textKey: 'sources.simple.feishuApp.s1',
          link: {
            url: opts?.feishuRegion === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app',
            labelKey: opts?.feishuRegion === 'lark'
              ? 'sources.simple.feishuApp.linkLark'
              : 'sources.simple.feishuApp.linkFeishu',
          },
        },
        {
          textKey: 'sources.simple.feishuApp.s2',
          copyValues: ['im:chat:readonly', 'im:message.group_msg', 'im.message.receive_v1'],
        },
        { textKey: 'sources.simple.feishuApp.s3' },
      ]
    case 'telegram_bot':
      return [
        {
          textKey: 'sources.simple.tg.s1',
          link: { url: 'https://t.me/BotFather', labelKey: 'sources.simple.tg.linkBotFather' },
          copyValues: ['/newbot'],
        },
        {
          textKey: 'sources.simple.tg.s2',
          copyValues: ['/setprivacy'],
        },
        { textKey: 'sources.simple.tg.s3' },
      ]
    case 'slack_socket':
      return [
        {
          textKey: 'sources.simple.slackToken.s1',
          link: { url: 'https://api.slack.com/apps', labelKey: 'sources.simple.slackToken.linkApps' },
          copyValues: [
            'channels:read',
            'channels:history',
            'groups:read',
            'groups:history',
            'im:read',
            'im:history',
            'mpim:read',
            'mpim:history',
            'users:read',
          ],
        },
        { textKey: 'sources.simple.slackToken.s2' },
        {
          textKey: 'sources.simple.slackToken.s3',
          copyValues: ['connections:write'],
        },
      ]
    case 'discord_bot':
      return [
        {
          textKey: 'sources.simple.discordBot.s1',
          link: {
            url: 'https://discord.com/developers/applications',
            labelKey: 'sources.simple.discordBot.linkPortal',
          },
          copyValues: ['Message Content Intent'],
        },
        { textKey: 'sources.simple.discordBot.s2' },
        { textKey: 'sources.simple.discordBot.s3' },
      ]
    case 'external_bridge':
      return [
        { textKey: 'sources.simple.bridge.s1' },
        { textKey: 'sources.simple.bridge.s2' },
        {
          textKey: 'sources.simple.bridge.s3',
          link: {
            url: customSourcesDocUrl(opts?.lang ?? 'zh'),
            labelKey: 'sources.custom.docsLinkShort',
          },
        },
      ]
    default:
      return []
  }
}

export interface TargetIdGuidance {
  placeholder: string
  hintKey: string
  labelPlaceholderKey: string
}

export function targetIdGuidance(kind: SourceKind, provider?: string): TargetIdGuidance {
  if (kind === 'email') {
    if (provider === 'gmail_oauth') {
      return {
        placeholder: 'gmail:label:INBOX',
        hintKey: 'sources.targetIdHint.gmail_oauth',
        labelPlaceholderKey: 'sources.targetLabelPh.email',
      }
    }
    return {
      placeholder: 'INBOX',
      hintKey: 'sources.targetIdHint.imap',
      labelPlaceholderKey: 'sources.targetLabelPh.email',
    }
  }
  switch (kind) {
    case 'outlook':
      return {
        placeholder: 'outlook:folder:Inbox',
        hintKey: 'sources.targetIdHint.outlook',
        labelPlaceholderKey: 'sources.targetLabelPh.email',
      }
    case 'feishu':
      return {
        placeholder: 'feishu:chat:oc_...',
        hintKey: 'sources.targetIdHint.feishu',
        labelPlaceholderKey: 'sources.targetLabelPh.chat',
      }
    case 'slack':
      return {
        placeholder: 'slack:channel:C01234567',
        hintKey: 'sources.targetIdHint.slack',
        labelPlaceholderKey: 'sources.targetLabelPh.channel',
      }
    case 'discord':
      return {
        placeholder: 'discord:channel:123456789012345678',
        hintKey: 'sources.targetIdHint.discord',
        labelPlaceholderKey: 'sources.targetLabelPh.channel',
      }
    case 'telegram':
      return {
        placeholder: 'telegram:group:-1001234567890',
        hintKey: 'sources.targetIdHint.telegram',
        labelPlaceholderKey: 'sources.targetLabelPh.chat',
      }
    case 'wechat':
      return {
        placeholder: 'wechat:group:...',
        hintKey: 'sources.targetIdHint.wechat',
        labelPlaceholderKey: 'sources.targetLabelPh.chat',
      }
    case 'meeting':
      return {
        placeholder: 'meeting:weekly-sync',
        hintKey: 'sources.targetIdHint.meeting',
        labelPlaceholderKey: 'sources.targetLabelPh.meeting',
      }
    default:
      return {
        placeholder: 'feed:default',
        hintKey: 'sources.targetIdHint.webhook',
        labelPlaceholderKey: 'sources.targetLabelPh.feed',
      }
  }
}

export function diagnoseConnectorError(opts: {
  provider: SourceProvider
  imapPresetId?: ImapPreset['id']
  errorCode?: string
  detail?: string
}): string | null {
  const code = opts.errorCode || ''
  const detail = (opts.detail || '').toLowerCase()
  if (opts.provider === 'imap') {
    if (code === 'E_CONNECTOR_AUTH') {
      if (opts.imapPresetId === 'gmail') return 'sources.testHint.gmailAuth'
      if (opts.imapPresetId === 'qq') return 'sources.testHint.qqAuth'
      if (opts.imapPresetId === 'netease163') return 'sources.testHint.neteaseAuth'
      if (opts.imapPresetId === 'icloud') return 'sources.testHint.icloudAuth'
      return 'sources.testHint.imapAuth'
    }
    if (opts.imapPresetId === 'gmail' || detail.includes('timeout') || detail.includes('connect')) {
      return opts.imapPresetId === 'gmail' ? 'sources.testHint.gmailNet' : 'sources.testHint.imapNet'
    }
  }
  if (opts.provider === 'feishu_app') {
    return 'sources.testHint.feishuApp'
  }
  if (opts.provider === 'telegram_bot' && (code === 'E_CONNECTOR_CONFIG' || detail.includes('webhook'))) {
    return 'sources.testHint.tgWebhook'
  }
  if (opts.provider === 'discord_bot') {
    return 'sources.testHint.discordBot'
  }
  if (opts.provider === 'slack_socket') {
    return 'sources.testHint.slackToken'
  }
  return null
}
