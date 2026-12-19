import type { TFn } from '../../lib/i18n'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    if (mb % 1 === 0) return `${mb} MB`
    const roundedUp = Math.ceil(mb * 100) / 100
    return `${roundedUp} MB`
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024
    if (kb % 1 === 0) return `${kb} KB`
    const roundedUp = Math.ceil(kb * 100) / 100
    return `${roundedUp} KB`
  }
  return `${Math.round(bytes)} B`
}

/** True when an error indicates the connected hub does not expose the requested route (older server version). */
export function isUnsupportedRouteError(err: { code?: string; message?: string; details?: unknown } | null | undefined): boolean {
  if (!err || err.code !== 'E_NOT_FOUND') return false
  const d = err.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : undefined
  if (d?.reason === 'no_such_route') return true
  const msg = typeof err.message === 'string' ? err.message.trim() : ''
  return /^no such route$/i.test(msg)
}

function firstValidationDetail(d: Record<string, unknown> | undefined, rawMsg: string, code: string): string | undefined {
  if (Array.isArray(d?.issues) && d.issues.length > 0) {
    const first = d.issues[0] as Record<string, unknown> | undefined
    const pathParts = Array.isArray(first?.path) ? first.path.map(String).filter(Boolean) : []
    const issueMsg = typeof first?.message === 'string' ? first.message.trim() : ''
    if (pathParts.length > 0 && issueMsg) return `${pathParts.join('.')}: ${issueMsg}`
    if (issueMsg) return issueMsg
    if (pathParts.length > 0) return pathParts.join('.')
  }
  if (rawMsg && rawMsg !== code && !/^invalid request$/i.test(rawMsg)) {
    return rawMsg
  }
  return undefined
}

export type SessionConfigField = 'permissionMode' | 'model' | 'effort' | 'modeId' | 'planMode' | 'cwd'

const SESSION_CONFIG_FIELDS = new Set<SessionConfigField>(['permissionMode', 'model', 'effort', 'modeId', 'planMode', 'cwd'])

export function isSessionConfigField(v: unknown): v is SessionConfigField {
  return typeof v === 'string' && SESSION_CONFIG_FIELDS.has(v as SessionConfigField)
}

export function sessionConfigFieldLabel(t: TFn, field: SessionConfigField): string {
  return t(`live.err.turnActive.field.${field}`)
}

/** User-facing text for a hub error code: structured reason/message when available, else `live.err.<code>`, else generic. */
export function errText(t: TFn, code: string, details?: unknown, message?: string): string {
  const d = details && typeof details === 'object' ? (details as Record<string, unknown>) : undefined
  const reason = typeof d?.reason === 'string' ? d.reason : undefined
  const rawMsg = typeof message === 'string'
    ? message.trim()
    : (typeof d?.message === 'string' ? d.message.trim() : '')
  const isProject = d?.projectId !== undefined || d?.rootPath !== undefined || d?.deviceId !== undefined || d?.scope === 'project'
  const mime = typeof d?.mime === 'string' && d.mime
    ? d.mime
    : (typeof d?.mediaType === 'string' && d.mediaType ? d.mediaType : undefined)

  if (code === 'E_NOT_FOUND') {
    if (reason === 'no_such_route' || /^no such route$/i.test(rawMsg)) {
      return t('live.err.notFound.unsupportedRoute')
    }
    if (reason === 'attachment_not_found' || typeof d?.attachmentId === 'string' || /^attachment not found$/i.test(rawMsg)) {
      return t('live.err.notFound.attachment')
    }
    if (
      reason === 'file_not_found'
      || (typeof d?.path === 'string' && d?.deviceId === undefined && d?.projectId === undefined)
      || /^(?:remote )?(?:file|directory) does not exist$/i.test(rawMsg)
    ) {
      return t('live.err.file.notFound')
    }
    if (reason === 'device_not_found' || typeof d?.deviceId === 'string' || /^device not found$/i.test(rawMsg)) {
      return t('live.err.notFound.device')
    }
    if (reason === 'project_not_found' || typeof d?.projectId === 'string' || /^project not found$/i.test(rawMsg)) {
      return t('live.err.notFound.project')
    }
    if (reason === 'bot_not_found' || typeof d?.agentId === 'string' || /^unknown bot$/i.test(rawMsg)) {
      return t('live.err.notFound.bot')
    }
    if (rawMsg && rawMsg !== code && !/^(not found|http 404)$/i.test(rawMsg)) {
      return t('live.err.notFound.withDetail', { detail: rawMsg })
    }
  }
  if (code === 'E_NO_AGENT') {
    if (reason === 'no_bot_host' || /no online device can create bots/i.test(rawMsg)) {
      return t('live.err.project.noBotHost')
    }
    if (reason === 'agent_not_on_device' || (typeof d?.agentId === 'string' && (isProject || typeof d?.deviceId === 'string'))) {
      return t('live.err.project.agentNotOnDevice', { agent: String(d?.agentId ?? '') })
    }
  }
  if (code === 'E_VALIDATION') {
    if (reason === 'blocked_mime') return t('live.err.attachment.blockedMime', { mime: mime ?? 'unknown' })
    if (reason === 'unsupported_mime' || reason === 'mime_too_long') return t('live.err.attachment.unsupportedMime', { mime: mime ?? 'unknown' })
    if (reason === 'empty_body') return t('live.err.attachment.emptyBody')
    const dirPath = typeof d?.path === 'string' && d.path.trim() ? d.path.trim() : undefined
    if (
      reason === 'working_dir_not_found'
      || /^(?:remote )?(?:working )?directory does not exist(?:\s+or is not readable)?$/i.test(rawMsg)
    ) {
      return dirPath
        ? t('live.err.validation.workingDirNotFoundPath', { path: dirPath })
        : t('live.err.validation.workingDirNotFound')
    }
    if (
      reason === 'working_dir_not_directory'
      || /^(?:working directory is )?not a directory$/i.test(rawMsg)
      || /^a file with that name already exists$/i.test(rawMsg)
    ) {
      return dirPath
        ? t('live.err.validation.workingDirNotDirPath', { path: dirPath })
        : t('live.err.validation.workingDirNotDir')
    }
    if (
      reason === 'invalid_working_dir'
      || /^an absolute (?:working )?directory(?: path)? is required$/i.test(rawMsg)
      || /^a directory path must not contain '\.\.'$/i.test(rawMsg)
    ) {
      return t('live.err.validation.invalidWorkingDir')
    }
    if (reason === 'missing_cwd' || /^a write session needs a cwd$/i.test(rawMsg)) {
      return t('live.err.validation.missingCwd')
    }
    if (reason === 'invalid_project_name' || /^invalid project name$/i.test(rawMsg)) {
      return t('live.err.validation.invalidFolderName')
    }
    if (/^HTTP 4\d\d$/.test(rawMsg)) {
      return t('live.err.validation.http4xx', { status: rawMsg })
    }
    const detail = firstValidationDetail(d, rawMsg, code)
    if (detail) return t('live.err.validation.withDetail', { detail })
  }
  if (code === 'E_FORBIDDEN') {
    if (d?.code === 'not_cancellable') {
      return t('cx.queue.notCancellable')
    }
    if (reason === 'device_revoked' || /^device is revoked$/i.test(rawMsg)) {
      return t('live.err.file.deviceRevoked')
    }
    if (
      reason === 'sensitive_path'
      || reason === 'sensitive_home_path'
      || reason === 'sensitive_system_path'
      || reason === 'runtime_state_path'
      || reason === 'sealed_vault_path'
    ) {
      return t('live.err.file.sensitivePath')
    }
    if (reason === 'permission_denied' || /^(?:remote )?(?:file|directory )?permission denied$/i.test(rawMsg)) {
      return t('live.err.file.permissionDenied')
    }
    if (reason === 'device_scope_forbidden' || reason === 'token_forbidden') {
      return t('live.err.file.scopeForbidden')
    }
    if (reason === 'agent_other_device' || typeof d?.otherDeviceId === 'string') {
      return t('live.err.project.agentOtherDevice')
    }
    if (reason === 'forbidden_doc_path' || (isProject && typeof d?.docPath === 'string')) {
      return t('live.err.project.forbiddenDocPath', { path: String(d?.docPath ?? '') })
    }
  }
  if (code === 'E_CONFLICT') {
    if (reason === 'dsh_bot_binding_unavailable') return t('live.err.project.dshBotBindingUnavailable')
    if (reason === 'duplicate_project_root') return t('live.err.project.duplicateRoot')
    if (reason === 'bot_name_taken' || rawMsg === 'E_BOT_NAME_TAKEN') return t('live.err.project.botNameTaken')
    if (reason === 'template_doc_failed' || (isProject && typeof d?.docPath === 'string')) {
      return t('live.err.project.templateDocFailed', { path: String(d?.docPath ?? '') })
    }
    if (reason === 'project_archived' || /archived project/i.test(rawMsg)) return t('live.err.project.archived')
    if (reason === 'mcp_server_stale') return t('live.err.mcp.stale')
    if (reason === 'destination_changed') return t('live.err.mcp.destinationChanged')
    if (reason === 'saved_value_missing') return t('live.err.mcp.savedValueMissing')
    if (reason === 'reserved_slug') return t('live.err.mcp.reservedSlug')
    if (reason === 'duplicate_slug') {
      return t(isProject ? 'live.err.project.duplicateSlug' : 'live.err.mcp.duplicateSlug')
    }
    if (reason === 'duplicate_mcp_tool') {
      const toolName = typeof d?.publicName === 'string' ? d.publicName : typeof d?.tool === 'string' ? d.tool : ''
      return t('live.err.mcp.duplicateTool', { tool: toolName || 'mcp_tool' })
    }
    if (reason === 'fork_busy') return t('live.err.fork.busy')
    if (reason === 'fork_transcript_empty') return t('live.err.fork.empty')
    if (reason === 'session_archived' || /^(?:the )?session is archived$/i.test(rawMsg)) {
      return t('live.err.E_SESSION_ARCHIVED')
    }
    const rawField = isSessionConfigField(d?.field) ? d.field : undefined
    const isTurnActive = reason === 'turn_active'
      || /finish the active turn/i.test(rawMsg)
      || (reason === undefined && rawField !== undefined)
    if (isTurnActive) {
      const inferredField = rawField ?? (/changing permissions/i.test(rawMsg) ? 'permissionMode' : undefined)
      if (inferredField) {
        return t('live.err.turnActive.field', { field: sessionConfigFieldLabel(t, inferredField) })
      }
      return t('live.err.turnActive.generic')
    }
  }
  if (code === 'E_NO_ENGINE_REF') {
    if (reason === 'fork_no_engine_ref' || reason === 'fork_not_persisted') {
      return t('live.err.fork.notPersisted')
    }
  }
  if (code === 'E_FORK_UNSUPPORTED') {
    if (reason === 'historical_fork_unsupported') return t('live.err.fork.historicalUnsupported')
    if (reason === 'fork_point_unresolved') return t('live.err.fork.pointUnresolved')
  }
  if (code === 'E_PAYLOAD_TOO_LARGE' || reason === 'exceeds_max_bytes') {
    const maxBytes = typeof d?.maxBytes === 'number' && Number.isFinite(d.maxBytes) ? d.maxBytes : undefined
    const sizeBytes = typeof d?.sizeBytes === 'number' && Number.isFinite(d.sizeBytes) ? d.sizeBytes : undefined
    if (maxBytes !== undefined && sizeBytes !== undefined) {
      let sizeStr = formatBytes(sizeBytes)
      let maxStr = formatBytes(maxBytes)
      if (sizeBytes > maxBytes && sizeStr === maxStr) {
        sizeStr = `${sizeBytes} B`
        maxStr = `${maxBytes} B`
      }
      return t('live.err.attachment.tooLargeWithSize', { size: sizeStr, max: maxStr })
    }
    if (maxBytes !== undefined) {
      return t('live.err.attachment.tooLarge', { max: formatBytes(maxBytes) })
    }
  }
  const k = `live.err.${code}`
  const s = t(k)
  return s === k ? t('live.err.generic', { code }) : s
}

const SENSITIVE_PATH_REASONS = new Set([
  'sensitive_path',
  'sensitive_home_path',
  'sensitive_system_path',
  'runtime_state_path',
  'sealed_vault_path',
])

/**
 * Single-cause, user-facing error message for device/session file previews & directory reads.
 * Explicitly separates device offline, device unpaired/removed, permission/path denial, and file not found
 * so unrelated causes are never merged into one sentence.
 */
export function fileReadErrorText(t: TFn, code: string, details?: unknown, message?: string): string {
  const d = details && typeof details === 'object' ? (details as Record<string, unknown>) : undefined
  const reason = typeof d?.reason === 'string' ? d.reason : undefined
  const rawMsg = typeof message === 'string' ? message.trim() : ''

  if (code === 'E_FILE_UNREADABLE') {
    return t('insp.files.unreadable')
  }
  if (code === 'E_DEVICE_OFFLINE') {
    return t('live.err.file.deviceOffline')
  }
  if (code === 'E_NOT_FOUND') {
    if (reason === 'device_not_found' || typeof d?.deviceId === 'string' || /^device not found$/i.test(rawMsg) || /^session has no paired device$/i.test(rawMsg)) {
      return t('live.err.file.deviceNotPaired')
    }
    if (reason === 'attachment_not_found' || typeof d?.attachmentId === 'string') {
      return t('live.err.notFound.attachment')
    }
    if (reason === 'file_not_found' || typeof d?.path === 'string' || /^(?:remote )?(?:file|directory) does not exist$/i.test(rawMsg)) {
      return t('live.err.file.notFound')
    }
    return t('live.err.file.notFound')
  }
  if (code === 'E_FORBIDDEN') {
    if (reason === 'device_revoked' || /^device is revoked$/i.test(rawMsg)) {
      return t('live.err.file.deviceRevoked')
    }
    if (reason && SENSITIVE_PATH_REASONS.has(reason)) {
      return t('live.err.file.sensitivePath')
    }
    if (reason === 'permission_denied' || /^(?:remote )?(?:file|directory )?permission denied$/i.test(rawMsg)) {
      return t('live.err.file.permissionDenied')
    }
    return t('live.err.file.scopeForbidden')
  }
  return errText(t, code, details, message)
}
