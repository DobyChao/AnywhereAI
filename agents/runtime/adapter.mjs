// Own multi-session adapter over real DSH IPC. DraftEmitter supplied by the caller
// keeps this runtime usable from both Electron and the standalone device bundle.
import { boundText } from '@anywhereai/protocol'
import { DshProjector } from './projector.mjs'
import { pendingFromState } from './requests.mjs'
import { DEFAULT_DSH_MODES, cleanModeId, clipText, sanitizeAgentModes, sanitizeSlashCommands } from './host-commands.mjs'

export { buildSubagentPromptRequest, mapSubagentDescendant, mapSubagentDescendants, subagentErrorCode, subagentHostError } from './subagent-mapping.mjs'

const VALID_ATT_KINDS = new Set(['image', 'file', 'paste'])
const BUFFERABLE_UNROUTED_TYPES = new Set([
  'session-event',
  'assistant-stream',
  'request-open',
  'request-closed',
  'subagent-linked',
  'subagent-start',
  'subagent-end',
])

const unroutedMetaByStore = new WeakMap()

function estimateFrameBytes(message) {
  if (!message || typeof message !== 'object') return 64
  if (message.type === 'assistant-stream') {
    const t = message.frame?.chunk?.text
    return 128 + (typeof t === 'string' ? t.length * 2 : 64)
  }
  if (message.type === 'session-event') {
    try { return Math.max(128, JSON.stringify(message.event ?? '').length * 2) } catch { return 1024 }
  }
  return 256
}

function getUnroutedMeta(store) {
  let meta = unroutedMetaByStore.get(store)
  if (!meta) {
    meta = { totalBytes: 0, sessionBytes: new Map(), sessionAt: new Map(), itemBytes: new WeakMap() }
    unroutedMetaByStore.set(store, meta)
  }
  return meta
}

function deleteUnroutedSession(store, id) {
  store.delete(id)
  const meta = unroutedMetaByStore.get(store)
  if (!meta) return
  const prev = meta.sessionBytes.get(id) ?? 0
  if (prev > 0) meta.totalBytes = Math.max(0, meta.totalBytes - prev)
  meta.sessionBytes.delete(id)
  meta.sessionAt.delete(id)
}

/**
 * Bounded per-session early-frame buffer that preserves durable `session-event` / request / subagent frames
 * (`turn/start`, `assistant/message`, `turn/end`) by evicting ephemeral `assistant-stream` chunks first.
 * Enforces per-session frame cap, session count cap, optional TTL eviction, and total byte budget.
 */
export function bufferUnroutedMessage(
  store,
  id,
  message,
  { maxPerSession = 512, maxSessions = 64, maxTotalBytes = 4 * 1024 * 1024, ttlMs = 30_000, now = Date.now() } = {},
) {
  if (!id || !message || !BUFFERABLE_UNROUTED_TYPES.has(message.type)) return false
  const meta = getUnroutedMeta(store)
  // Expire stale unrouted sessions first so orphaned native IDs never pin memory across idle periods.
  if (ttlMs > 0 && store.size > 0) {
    const cutoff = now - ttlMs
    for (const [sid, ts] of meta.sessionAt) {
      if (sid !== id && ts < cutoff) deleteUnroutedSession(store, sid)
    }
  }
  const pending = store.get(id) ?? []
  const msgBytes = estimateFrameBytes(message)
  meta.itemBytes.set(message, msgBytes)
  pending.push(message)
  let sBytes = (meta.sessionBytes.get(id) ?? 0) + msgBytes
  meta.totalBytes += msgBytes

  if (pending.length > maxPerSession) {
    const streamIdx = pending.findIndex((m) => m?.type === 'assistant-stream')
    const removed = streamIdx >= 0 ? pending.splice(streamIdx, 1)[0] : pending.shift()
    const rb = meta.itemBytes.get(removed) ?? 0
    sBytes = Math.max(0, sBytes - rb)
    meta.totalBytes = Math.max(0, meta.totalBytes - rb)
  }
  // Refresh Map insertion order (LRU) so active sessions are evicted last.
  store.delete(id)
  store.set(id, pending)
  meta.sessionBytes.set(id, sBytes)
  meta.sessionAt.delete(id)
  meta.sessionAt.set(id, now)

  while (store.size > maxSessions) {
    const oldest = store.keys().next().value
    if (oldest === undefined || oldest === id) break
    deleteUnroutedSession(store, oldest)
  }
  if (maxTotalBytes > 0) {
    while (meta.totalBytes > maxTotalBytes && store.size > 1) {
      const oldest = store.keys().next().value
      if (oldest === undefined || oldest === id) break
      deleteUnroutedSession(store, oldest)
    }
    while (meta.totalBytes > maxTotalBytes && pending.length > 1) {
      const streamIdx = pending.findIndex((m) => m?.type === 'assistant-stream')
      const removed = streamIdx >= 0 ? pending.splice(streamIdx, 1)[0] : pending.shift()
      const rb = meta.itemBytes.get(removed) ?? 0
      sBytes = Math.max(0, sBytes - rb)
      meta.totalBytes = Math.max(0, meta.totalBytes - rb)
      meta.sessionBytes.set(id, sBytes)
    }
  }
  return true
}

// Coalesce concurrent `state` snapshot IPC calls across all DSH adapters sharing one HostChannel
// (Chief + every server-bot eager-resuming on boot).
const inFlightStateByChannel = new WeakMap()

function isChannelExitError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error ?? '')
  return code === 'E_CHIEF_HOST_EXIT' || message === 'E_CHIEF_HOST_EXIT'
}

function requestSharedState(channel) {
  const existing = inFlightStateByChannel.get(channel)
  if (existing) return existing
  const pending = Promise.resolve().then(() => channel.request('state'))
  inFlightStateByChannel.set(channel, pending)
  const cleanup = () => {
    if (inFlightStateByChannel.get(channel) === pending) inFlightStateByChannel.delete(channel)
  }
  pending.then(cleanup, cleanup)
  return pending
}

function stripAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined
  const out = []
  for (const a of attachments) {
    if (!a || typeof a !== 'object') continue
    const id = typeof a.id === 'string' && a.id !== '' ? a.id : undefined
    const name = typeof a.name === 'string' ? a.name : undefined
    if (!id || name === undefined) continue
    out.push({
      id,
      name,
      kind: VALID_ATT_KINDS.has(a.kind) ? a.kind : 'file',
      ...(typeof a.mediaType === 'string' && a.mediaType !== '' ? { mediaType: a.mediaType } : {}),
      ...(typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? { size: a.size } : {}),
      ...(typeof a.ref === 'string' && a.ref !== '' ? { ref: a.ref } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function serializeIpcAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined
  const out = []
  for (const a of attachments) {
    if (!a || typeof a !== 'object') continue
    const id = typeof a.id === 'string' && a.id !== '' ? a.id : undefined
    const name = typeof a.name === 'string' ? a.name : undefined
    if (!id || name === undefined) continue
    out.push({
      id,
      name,
      kind: VALID_ATT_KINDS.has(a.kind) ? a.kind : 'file',
      ...(typeof a.mediaType === 'string' && a.mediaType !== '' ? { mediaType: a.mediaType } : {}),
      ...(typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? { size: a.size } : {}),
      ...(typeof a.ref === 'string' && a.ref !== '' ? { ref: a.ref } : {}),
      ...(typeof a.localPath === 'string' && a.localPath !== '' ? { localPath: a.localPath } : {}),
      ...(typeof a.base64Image === 'string' && a.base64Image !== '' ? { base64Image: a.base64Image } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Unpack failed Core commit results into flat `(path, code, issues[])` entries.
 * Supports BOTH:
 *  - Core `CommitFail` shape: `{ ok: false, code, issues: Array<{ path: string, issues: CommitIssue[] }> }`
 *  - Legacy flat shape: `{ ok: false, path: string, code, issues?: CommitIssue[] }`
 */
function unpackFailedResults(results) {
  const failed = Array.isArray(results) ? results.filter((r) => r && !r.ok) : []
  const entries = []
  for (const r of failed) {
    const code = String(r.code ?? 'E_VALIDATION')
    const rawIssues = Array.isArray(r.issues) ? r.issues : []
    const isGrouped = rawIssues.length > 0 && rawIssues.every((x) => x && typeof x === 'object' && typeof x.path === 'string' && Array.isArray(x.issues))
    if (isGrouped) {
      for (const group of rawIssues) {
        entries.push({ path: group.path, code, issues: group.issues })
      }
    } else {
      const fallbackPath = typeof r.path === 'string' && r.path
        ? r.path
        : (Array.isArray(r.approvalPaths) && r.approvalPaths[0] ? String(r.approvalPaths[0]) : 'unknown')
      entries.push({ path: fallbackPath, code, issues: rawIssues })
    }
  }
  return entries
}

export function extractFailedVaultPaths(results) {
  return [...new Set(unpackFailedResults(results).map((e) => e.path).filter((p) => p && p !== 'unknown'))]
}

/**
 * Format Core's rejected vault commit results into an actionable, model-facing correction notice so the agent never
 * falsely believes a rejected write succeeded. Used both synchronously inside `tools/post-execute` (blocking the
 * failing tool call within the same turn) and as the fallback `anywhere-vault-feedback` injection.
 */
export function formatVaultValidationFeedback(results) {
  const entries = unpackFailedResults(results)
  if (entries.length === 0) return undefined
  const lines = ['[Anywhere 文档校验未通过（内部反馈，请立即修正，勿原样转发给用户）] 以下 Vault 文档写入未通过校验，尚未保存生效：']
  for (const entry of entries) {
    const { path, code, issues } = entry
    lines.push(`- 文档：${path}（原因：${code}）`)
    if (code === 'E_GUIDE_UNREAD') {
      const unread = [...new Set(issues.flatMap((i) => {
        const g = i?.params?.paths ?? i?.params?.guides ?? i?.params?.unread
        return typeof g === 'string' ? g.split(/[,\s]+/).filter(Boolean) : []
      }))]
      lines.push(unread.length > 0
        ? `  处理：请先用原生 read 完整读取以下未读指南（如被截断必须读到末尾）：${unread.join('、')}，然后重新写入该文档。`
        : '  处理：请先用原生 read 完整读取 Vault 根 AGENTS.md 和目标目录链上实际存在的 AGENTS.md（不存在则勿盲读，读到文件末尾），再重新写入该文档。')
    } else if (code === 'E_CORE_LOCKED' || code === 'E_APPROVAL_REQUIRED' || code === 'E_AGENT_ACCESS') {
      lines.push('  处理：该文档受保护或需要用户审批，请勿重复写入；向用户说明无法直接改写，并给出可复制的建议草稿或引导其在文档页修改。')
    } else if (code === 'E_STALE_BASE' || code === 'E_CONFLICT') {
      lines.push('  处理：文档已被外部更新，请先用原生 read 读取最新版本，合并后再写。')
    } else if (code === 'E_SHARD_PATH') {
      lines.push('  处理：日记/复盘路径必须按分片规范（journal/YYYY/MM/YYYY-MM-DD、journal/YYYY/YYYY-Www、journal/YYYY/YYYY-MM），请写入期望路径。')
    }
    for (const issue of issues.slice(0, 8)) {
      const loc = issue?.line ? `第 ${issue.line} 行` : '文档结构'
      const tag = issue?.message ?? issue?.code ?? '格式不符合规范'
      const exp = issue?.expected ? `｜期望：${issue.expected}` : ''
      const fix = issue?.fix ? `｜修复：${issue.fix}` : ''
      lines.push(`  · ${loc} [${tag}]${exp}${fix}`)
    }
  }
  lines.push('请按上述具体修复建议直接修改该文档，确认本次写入通过校验后再向用户回复最终结果；对用户只用自然语言汇报，不要暴露错误码或内部路径。')
  return lines.join('\n')
}

const TRANSIENT_VAULT_OBSERVE_CODES = new Set([
  'E_DEVICE_OFFLINE',
  'E_OUTCOME_UNKNOWN',
  'E_TIMEOUT',
  'E_NETWORK',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])
const DEFAULT_VAULT_WRITE_RETRY_DELAYS_MS = [300, 600, 1000, 1500, 2000, 2500, 2500]
const DEFAULT_VAULT_READ_RETRY_DELAYS_MS = [250, 500, 1000]

function vaultObserveErrorCode(error) {
  if (typeof error?.code === 'string' && error.code) return error.code
  if (typeof error?.cause?.code === 'string' && error.cause.code) return error.cause.code
  if (typeof error?.message === 'string' && error.message) return error.message.slice(0, 120)
  return 'E_NETWORK'
}

function isTransientVaultObserveError(error) {
  const code = typeof error?.code === 'string' ? error.code : typeof error?.cause?.code === 'string' ? error.cause.code : ''
  if (code && TRANSIENT_VAULT_OBSERVE_CODES.has(code)) return true
  const msg = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  return !code && (msg.includes('fetch failed') || msg.includes('not connected') || msg.includes('connection lost') || msg.includes('socket') || msg.includes('timed out'))
}

export function createDshAdapter({channel,DraftEmitter,model='deepseek-flash',role='chief',observeVault,catalog,fixedBotId,forkSupported=false,vaultObserveRetryDelaysMs}) {
  const sessions=new Map(),opening=new Map(),routes=new Map(),runs=new Set(),unrouted=new Map(),botTasks=new Map()
  const routeOwner = Symbol(fixedBotId ? `dsh-adapter:${fixedBotId}` : `dsh-adapter:${role}`)
  // Track native sessionIds known from runtime-state to belong to OTHER bots so a fixedBotId adapter
  // never copies sibling bots' frames into its `unrouted` buffer before they finish binding.
  const foreignBotSessionIds = new Set()
  const claimSessionRoute = (nativeId, routeEntry) => {
    routes.set(nativeId, routeEntry)
    channel.claimRoute?.(nativeId, routeOwner)
  }
  const releaseSessionRoute = (nativeId) => {
    routes.delete(nativeId)
    channel.releaseRoute?.(nativeId, routeOwner)
  }
  let disposed=false
  const observeVaultWithRetry=async(payload,hasWrites,session)=>{
    const delays=Array.isArray(vaultObserveRetryDelaysMs)
      ? vaultObserveRetryDelaysMs
      : hasWrites
        ? DEFAULT_VAULT_WRITE_RETRY_DELAYS_MS
        : DEFAULT_VAULT_READ_RETRY_DELAYS_MS
    let attempt=0
    while(true){
      try{
        return await observeVault(payload)
      }catch(error){
        if(disposed||session?.closed||!isTransientVaultObserveError(error)||attempt>=delays.length){
          throw error
        }
        const delayMs=delays[attempt++]
        await new Promise((resolve)=>{
          const t=setTimeout(resolve,delayMs)
          t.unref?.()
        })
        if(disposed||session?.closed)throw error
      }
    }
  }
  // A server Bot's adapter speaks for exactly one Bot: every command pins that Bot id so the host never
  // falls back to the platform session's current binding (a restarted host may not have it yet).
  const botParam=fixedBotId===undefined?{}:{botId:fixedBotId}
  // The provider configuration is the runtime fact a DSH host can serve; no invented model names.
  const catalogModels=Array.isArray(catalog?.models)&&catalog.models.length>0?catalog.models.map(m=>({id:String(m.id),name:String(m.name??m.id),...(Number.isFinite(m.contextWindow)&&m.contextWindow>0?{contextWindow:Math.round(m.contextWindow)}:{}),...(Array.isArray(m.efforts)&&m.efforts.length?{efforts:[...m.efforts]}:{}),...(typeof m.defaultEffort==='string'?{defaultEffort:m.defaultEffort}:{})})):[{id:model,name:model}]
  const catalogContextWindow=(modelId)=>{const id=typeof modelId==='string'&&modelId!==''?modelId:(applied.model||model);const hit=catalogModels.find(m=>m.id===id);return Number.isFinite(hit?.contextWindow)&&hit.contextWindow>0?hit.contextWindow:undefined}
  const applied={model, ...(catalog?.effort?{effort:String(catalog.effort)}:{})}
  // Ask the host for the REAL provider catalogue (models + effort levels). The static list stays as a fallback so a host
  // that cannot answer still reports an honest single-model catalogue instead of an empty one.
  const fallbackCatalog=()=>({models:catalogModels.map(m=>({...m})),...(applied.model?{model:applied.model}:{}),...(applied.effort?{effort:applied.effort}:{}),canSwitch:true,source:'runtime'})
  const readCatalog=async()=>{
    try{const r=await channel.request('models',{...botParam});if(r&&Array.isArray(r.models)&&r.models.length)return{models:r.models.map(m=>({...m})),...(typeof r.model==='string'?{model:r.model}:{}),...(typeof r.effort==='string'?{effort:r.effort}:{}),canSwitch:r.canSwitch!==false,source:r.source==='static'?'static':'runtime'}}catch{}
    return fallbackCatalog()
  }
  const routeMessage=message=>{
    if(message.type==='runtime-state'){
      const bots=Object.values(message.state?.bots??{})
      if (fixedBotId !== undefined) {
        foreignBotSessionIds.clear()
        for (const bot of bots) {
          if (!bot || bot.id === fixedBotId) continue
          if (typeof bot.sessionId === 'string' && bot.sessionId !== '' && !routes.has(bot.sessionId)) {
            foreignBotSessionIds.add(bot.sessionId)
            deleteUnroutedSession(unrouted, bot.sessionId)
          }
          if (typeof bot.id === 'string' && bot.id !== '' && !routes.has(bot.id)) {
            foreignBotSessionIds.add(bot.id)
          }
        }
      }
      for(const bot of bots){
        if(!bot?.sessionId||routes.has(bot.sessionId)||!bot.createdBy)continue
        const parent=bots.find(b=>b.id===bot.createdBy), parentRoute=routes.get(parent?.sessionId??bot.createdBy)
        if(!parentRoute)continue
        const owner=sessions.get(parentRoute.sessionId),path=[...parentRoute.path,bot.id]
        claimSessionRoute(bot.sessionId,{sessionId:owner.sessionId,path});owner.projectors.set(bot.sessionId,new DshProjector(e=>owner.emitter.emit(e,path)))
        botTasks.set(bot.sessionId,{id:bot.id,name:bot.name,parentPath:parentRoute.path})
        owner.emitter.emit({kind:'session_linked',parent:parent?.sessionId??bot.createdBy,child:bot.sessionId,via:'tool_call'})
        const pending=unrouted.get(bot.sessionId)??[]
        deleteUnroutedSession(unrouted,bot.sessionId)
        for(const item of pending)routeMessage(item)
      }
      return
    }

    if (message.type === 'binding') {
      const s = sessions.get(message.platformSessionId)
      if (s) {
        const prevRef = s.ref
        const sameRef = prevRef === message.engineRef && s.projectors.has(message.engineRef)
        const nextCw = Number.isFinite(message.contextWindow) && message.contextWindow > 0 ? Math.round(message.contextWindow) : s.lastContextWindow
        if (nextCw !== undefined) s.lastContextWindow = nextCw
        s.ref = message.engineRef
        claimSessionRoute(message.engineRef, { sessionId: s.sessionId, path: [] })
        if (!sameRef) {
          // A rotated part supersedes the previous root part; clear stale running/compacting state so
          // a historical part whose final closer never arrived can never pin `s.state()` to `'running'`.
          if (prevRef && prevRef !== message.engineRef) {
            const prevProj = s.projectors.get(prevRef)
            if (prevProj) prevProj.running = false
            // Keep at most the previous root projector in case late tail events arrive; prune older rotated parts.
            const rootKeys = [...s.projectors.keys()].filter((k) => routes.get(k)?.path?.length === 0 && k !== message.engineRef && k !== prevRef)
            for (const oldKey of rootKeys) {
              s.projectors.delete(oldKey)
              releaseSessionRoute(oldKey)
            }
          }
          s.projector = new DshProjector(s.emitFromProjector)
          if (s.lastProjectedPlanMode !== undefined) s.projector.syncPlanMode?.(s.lastProjectedPlanMode)
          if (s.lastContextWindow !== undefined) s.projector.syncContextWindow?.(s.lastContextWindow)
          s.projectors.set(message.engineRef, s.projector)
        } else if (nextCw !== undefined) {
          s.projector.syncContextWindow?.(nextCw)
        }
        // Drain any early session-event / assistant-stream frames buffered for the new part before `binding` arrived
        // so opening `turn/start`, `user/message`, and head `text_delta` frames are never silently discarded.
        const buffered = unrouted.get(message.engineRef)
        if (buffered && buffered.length > 0) {
          deleteUnroutedSession(unrouted, message.engineRef)
          for (const pending of buffered) routeMessage(pending)
        }
      }
      return
    }
    const route=routes.get(message.id),s=route? sessions.get(route.sessionId):undefined
    if(!s){
      if(message.type==='vault-observation'&&typeof message.requestId==='string'&&typeof message.__claimVaultObservation!=='function'){
        const hasWrites=Array.isArray(message.writes)&&message.writes.length>0
        channel.send?.({
          type:'vault-observation-result',
          requestId:message.requestId,
          ok:!hasWrites,
          ...(hasWrites?{
            code:'E_UNCLAIMED_OBSERVATION',
            paths:message.writes.map(w=>w?.path).filter(p=>typeof p==='string'),
            feedback:'[Anywhere 文档同步失败] 当前会话未完成归属绑定，Vault 写入已被拦截并回滚。',
          }:{}),
        })
      }
      // Do NOT copy sibling Bots' frames into this adapter's `unrouted` buffer once another adapter on the
      // shared HostChannel has claimed this native session id (or runtime-state identified it as a foreign Bot).
      if (channel.isRouteClaimedByOther?.(message.id, routeOwner) || foreignBotSessionIds.has(message.id)) {
        return
      }
      bufferUnroutedMessage(unrouted, message.id, message, { maxPerSession: 256, maxSessions: 32 })
      return
    }
    if(message.type==='vault-observation'){
      message.__claimVaultObservation?.()
      const replySync = (payload) => {
        if (typeof message.requestId === 'string') {
          channel.send?.({ type: 'vault-observation-result', requestId: message.requestId, ...payload })
        }
      }
      const hasWrites=Array.isArray(message.writes)&&message.writes.length>0
      if(!observeVault){
        replySync(hasWrites ? {
          ok:false,
          code:'E_VAULT_OBSERVER_MISSING',
          paths:message.writes.map(w=>w?.path).filter(p=>typeof p==='string'),
          feedback:'[Anywhere 文档同步失败] 缺少服务端文档校验通道，Vault 写入已被拦截并回滚。',
        } : {ok:true})
        return
      }
      void observeVaultWithRetry({sessionId:s.sessionId,reads:message.reads,writes:message.writes},hasWrites,s).then(result=>{
        const resultsList=Array.isArray(result?.results)?result.results:[]
        const failed=resultsList.filter(r=>r&&!r.ok)
        if(failed.length===0){
          s.vaultFeedbackCount=0
          const mergedPaths=[]
          const mergedBodies={}
          for(let i=0;i<resultsList.length;i++){
            const r=resultsList[i]
            if(!r||!r.ok||r.merged!==true)continue
            const path=r.revisions?.[0]?.path??r.unchanged?.[0]??message.writes?.[i]?.path
            if(typeof path==='string'&&path){
              mergedPaths.push(path)
              if(typeof r.mergedBody==='string')mergedBodies[path]=r.mergedBody
            }
          }
          replySync({
            ok:true,
            accepted:Number(result?.accepted??0),
            ...(mergedPaths.length>0?{mergedPaths,mergedBodies}:{}),
          })
          return
        }
        const feedback=formatVaultValidationFeedback(failed)
        const failedPaths=extractFailedVaultPaths(failed)
        const paths=failedPaths.join('、')
        if(typeof message.requestId==='string'){
          // Synchronous in-tool validation (`tools/post-execute`): return exact error to the active tool call so the
          // model fixes it inside the SAME turn without emitting a premature reply or a red retry banner.
          replySync({ok:false,code:String(failed[0]?.code??'E_DOC_INVALID'),paths:failedPaths,feedback})
          return
        }
        const canAutoFeedback=feedback&&(s.vaultFeedbackCount??0)<2
        if(canAutoFeedback){
          s.vaultFeedbackCount=(s.vaultFeedbackCount??0)+1
          void channel.request('vault-feedback',{platformSessionId:s.sessionId,text:feedback}).catch(()=>{})
        }
        s.emitter.emit({kind:'notice',tone:'error',code:'E_DSH_DOC_VALIDATION',...(paths?{text:paths}:{})})
      }).catch((error)=>{
        const detail=vaultObserveErrorCode(error)
        console.error('E_DSH_VAULT_SYNC',detail)
        if(hasWrites&&typeof message.requestId==='string'){
          // Synchronous in-tool observation (`tools/post-execute`): report the transport failure directly to the
          // active tool call so the model can handle it without spamming misleading sync banners in chat.
          replySync({
            ok:false,
            code:detail,
            paths:message.writes.map(w=>w?.path).filter(p=>typeof p==='string'&&p),
            feedback:`[Anywhere 文档库入库校验暂不可用] 本地磁盘文件已写入，但多次重试后仍未能连接服务端文档库完成校验入库（${detail}），请稍后复查文档内容或重试。`,
            syncError:detail,
          })
          return
        }
        if(!hasWrites){
          // Read-only receipt observation failure must not inject a red sync banner into user chat.
          replySync({ok:true,syncError:detail})
          return
        }
        s.emitter.emit({kind:'notice',tone:'error',code:'E_DSH_VAULT_SYNC',text:detail})
      })
      return
    }
    if(!s.observing&&bufferUnroutedMessage(unrouted,message.id,message,{maxPerSession:256,maxSessions:32}))return
    const projector=s.projectors.get(message.id)
    if(message.type==='session-event'){
      const bot=botTasks.get(message.id)
      if(bot&&message.event?.type==='turn/start'){bot.turn=message.event.data?.turn??message.event.seq;s.children.add(message.id);s.emitter.emit({kind:'task_started',taskId:bot.id+':'+String(bot.turn),taskType:'agent',childSessionId:message.id,description:bot.name,background:true},bot.parentPath)}
      projector?.event(message.event)
      if(bot&&message.event?.type==='turn/end'){s.children.delete(message.id);s.emitter.emit({kind:'task_ended',taskId:bot.id+':'+String(bot.turn),status:message.event.data?.reason?.kind==='completed'?'completed':'failed'},bot.parentPath)}
    }

    if(message.type==='assistant-stream')projector?.stream(message.frame)
    if(message.type==='request-open'&&message.request&&!s.pending.has(message.request.requestId)){s.pending.set(message.request.requestId,{...message.request,nativeSessionId:message.id});s.emitter.emit(message.request,route.path)}
    if(message.type==='request-closed'&&s.pending.has(message.requestId)&&!s.answering?.has(message.requestId)){s.pending.delete(message.requestId);s.emitter.emit({kind:'app_request_cancelled',requestId:message.requestId},route.path)}
    if(message.type==='subagent-linked'||message.type==='subagent-start'){
      const path=[...route.path,message.childId];const first=!routes.has(message.childId);claimSessionRoute(message.childId,{sessionId:s.sessionId,path})
      if(!s.projectors.has(message.childId))s.projectors.set(message.childId,new DshProjector(e=>s.emitter.emit(e,path)))
      if(first)s.emitter.emit({kind:'session_linked',parent:message.id,child:message.childId,via:'tool_call'})
      if(message.type==='subagent-start'){s.children.add(message.childId);const run=message.runId||message.childId;if(!runs.has(run)){runs.add(run);s.emitter.emit({kind:'task_started',taskId:message.runId||message.childId,taskType:'agent',childSessionId:message.childId,description:message.info?.label||'DSH subagent'},route.path)}}
      const buffered=unrouted.get(message.childId)??[];deleteUnroutedSession(unrouted,message.childId);for(const pending of buffered)routeMessage(pending)
    }
    if(message.type==='subagent-end'){
      runs.delete(message.runId||message.childId);s.children.delete(message.childId)
      const childProj=s.projectors.get(message.childId)
      if(childProj){childProj.running=false;childProj.tools?.clear?.();childProj.toolMeta?.clear?.();childProj.pendingCommands?.clear?.()}
      s.emitter.emit({kind:'task_ended',taskId:message.runId||message.childId,status:message.info?.stopReason==='completed'?'completed':message.info?.stopReason==='interrupted'?'stopped':'failed',summary:(message.info?.lastAssistantMessage??[]).filter(b=>b.type==='text').map(b=>b.text).join('')},route.path)
      // Bound historical subagent projectors so long-running Chief sessions don't retain hundreds of finished child projectors.
      if(s.projectors.size>16){
        for(const [pid,proj] of s.projectors){
          if(pid===s.ref||proj.running||s.children.has(pid)||routes.get(pid)?.path?.length===0)continue
          s.projectors.delete(pid)
          releaseSessionRoute(pid)
          if(s.projectors.size<=16)break
        }
      }
    }
  }
  const off=channel.onMessage(routeMessage)
  return {
    kind:'dsh',
    async detect(){await channel.ready;return{found:true,version:'0.2.2-rc.1',signedIn:'yes'}},
    async listModels(){return (await readCatalog()).models},
    async catalog(){return readCatalog()},
    defaultModel(){return applied.model||model},
    capabilities(){return{steer:false,queue:{supported:true,durable:false,...(role==='chief'?{unifiedWakes:true}:{})},withdraw:true,discover:false,fork:forkSupported?'native':'none',ask:['snapshot','digest'],resume:true,commands:true,skills:true,planMode:true,compact:true,imagePrompts:true}},
    async askSide(opts){
      if(opts?.mode!=='snapshot'){
        throw Object.assign(new Error(`DSH side-ask uses native snapshot mode, not '${String(opts?.mode??'')}'`),{code:'E_FORK_UNSUPPORTED'})
      }
      await channel.ready
      try{
        const askBudgetMs=Number.isFinite(opts.timeoutMs)&&opts.timeoutMs>0?Math.floor(opts.timeoutMs):45_000
        const r=await channel.request('ask.side',{
          ...(typeof opts.sessionId==='string'&&opts.sessionId!==''?{platformSessionId:opts.sessionId}:{}),
          ...(typeof opts.engineRef==='string'&&opts.engineRef!==''?{engineRef:opts.engineRef}:{}),
          question:opts.question,
          timeoutMs:opts.timeoutMs,
          maxReplyChars:opts.maxReplyChars,
          ...botParam,
        },{timeoutMs:Math.max(60_000,askBudgetMs+5_000)})
        if(!r||typeof r.text!=='string'||r.text.trim()===''){
          throw Object.assign(new Error('DSH side question returned no answer'),{code:'E_AGENT_UNAVAILABLE'})
        }
        return {
          text:r.text.slice(0,opts.maxReplyChars??8_000),
          ...(typeof r.includesInflight==='boolean'?{includesInflight:r.includesInflight}:{}),
        }
      }catch(error){
        if(error?.code==='E_CHIEF_TIMEOUT'||error?.code==='E_ASK_TIMEOUT'||error?.code==='TIMEOUT'){
          throw Object.assign(new Error('DSH side question timed out'),{code:'TIMEOUT'})
        }
        throw error
      }
    },
    async listCommands(opts={}){
      await channel.ready
      const r=await channel.request('commands.list',{
        ...(typeof opts?.sessionId==='string'&&opts.sessionId!==''?{platformSessionId:opts.sessionId}:{}),
        ...(typeof opts?.cwd==='string'&&opts.cwd!==''?{cwd:opts.cwd}:{}),
        ...botParam,
      })
      const commands=sanitizeSlashCommands(r?.commands)
      const modes=sanitizeAgentModes(r?.modes)??DEFAULT_DSH_MODES
      const modeId=cleanModeId(r?.modeId)
      return {
        commands,
        modes,
        ...(typeof r?.planMode==='boolean'?{planMode:r.planMode}:{}),
        ...(modeId!==undefined?{modeId}:{}),
        source:'runtime',
      }
    },
    async open(opts){
      await channel.ready
      const inflight = opening.get(opts.sessionId)
      if (inflight) return await inflight
      if (sessions.has(opts.sessionId)) return sessions.get(opts.sessionId)
      const emitter=new DraftEmitter(opts.sessionId)
      const s={sessionId:opts.sessionId,emitter,projectors:new Map(),pending:new Map(),children:new Set(),answering:new Set(),ref:opts.engineRef,closed:false,observing:false,lastProjectedPlanMode:undefined,lastProjectedModeId:undefined,lastNonPlanModeId:undefined,executingCommandCount:0,promptPending:false,promptPendingTimer:null}
      const clearPromptPending=()=>{
        s.promptPending=false
        if(s.promptPendingTimer){clearTimeout(s.promptPendingTimer);s.promptPendingTimer=null}
      }
      const markPromptPending=()=>{
        clearPromptPending()
        s.promptPending=true
        s.promptPendingTimer=setTimeout(()=>{s.promptPending=false;s.promptPendingTimer=null},15_000)
        s.promptPendingTimer.unref?.()
      }
      s.clearPromptPending=clearPromptPending
      const emitModeChange=(planMode,rawModeId,reason)=>{
        const nextModeId=cleanModeId(rawModeId)??(typeof planMode==='boolean'?(planMode?'plan':(s.lastNonPlanModeId??'default')):undefined)
        const planChanged=typeof planMode==='boolean'&&planMode!==s.lastProjectedPlanMode
        const modeChanged=nextModeId!==undefined&&nextModeId!==s.lastProjectedModeId
        if(!planChanged&&!modeChanged)return
        if(typeof planMode==='boolean'){
          s.lastProjectedPlanMode=planMode
          s.projector.syncPlanMode?.(planMode)
        }
        if(nextModeId!==undefined){
          s.lastProjectedModeId=nextModeId
          if(nextModeId!=='plan')s.lastNonPlanModeId=nextModeId
        }
        s.emitter.emit({
          kind:'mode_changed',
          ...(typeof planMode==='boolean'?{planMode}:{}),
          ...(nextModeId!==undefined?{modeId:nextModeId}:{}),
          ...(typeof reason==='string'&&reason.trim()!==''?{reason:clipText(reason.trim(),2_000)}:{}),
        })
      }
      s.emitModeChange=emitModeChange
      const emitFromProjector=e=>{
        if(e?.kind==='turn_started'||e?.kind==='turn_ended'){
          clearPromptPending()
        }
        if(e?.kind==='mode_changed'&&typeof e.planMode==='boolean'){
          if(e.planMode===s.lastProjectedPlanMode)return
          s.lastProjectedPlanMode=e.planMode
          const resolvedModeId=e.planMode?'plan':(s.lastNonPlanModeId??cleanModeId(e.modeId)??'default')
          s.lastProjectedModeId=resolvedModeId
          if(resolvedModeId!=='plan')s.lastNonPlanModeId=resolvedModeId
          s.emitter.emit({...e,modeId:resolvedModeId})
          return
        }
        if(e?.kind==='command_result'&&s.executingCommandCount>0){
          return
        }
        emitter.emit(e)
      }
      s.emitFromProjector=emitFromProjector
      const projector=new DshProjector(emitFromProjector);s.projector=projector
      // Prevent a newly started native user/message from duplicating the input
      // already acknowledged by the IPC send call. Automation remains visible.
      const runOpen=(async()=>{
        sessions.set(s.sessionId,s)
        let held
        try {
          held=await channel.request('open',{
            platformSessionId:s.sessionId,
            cwd:opts.cwd,
            engineRef:opts.engineRef,
            mode:opts.mode,
            role,
            title:opts.title,
            ...(opts.model?{model:opts.model}:{}),
            ...(opts.effort?{effort:opts.effort}:{}),
            ...(opts.worker===true?{worker:true}:{}),
            ...(opts.planMode!==undefined?{planMode:opts.planMode}:{}),
            ...(opts.modeId!==undefined?{modeId:opts.modeId}:{}),
            ...botParam,
          })
        } catch(error) { sessions.delete(s.sessionId);throw error }
        if(opts.model)applied.model=opts.model
        if(opts.effort)applied.effort=opts.effort
        const initCw=Number.isFinite(held?.contextWindow)&&held.contextWindow>0?Math.round(held.contextWindow):catalogContextWindow(opts.model)
        if(initCw!==undefined){s.lastContextWindow=initCw;projector.syncContextWindow?.(initCw)}
        if(held?.running===true)projector.running=true
        s.ref=held.engineRef;claimSessionRoute(s.ref,{sessionId:s.sessionId,path:[]});s.projectors.set(s.ref,projector)
        Object.assign(s,{
        engineRef:()=>s.ref,whenEngineRef:async()=>s.ref,
        state:()=>s.closed?'closed':(s.promptPending||s.pending.size>0||[...s.projectors.values()].some(p=>p.running))?'running':'idle',
        canSteer:()=>false,activeTasks:()=>s.children.size,pendingRequests:()=>s.pending.size,
        onEvent:cb=>emitter.onEvent(cb),
        async listCommands(){
          const r=await channel.request('commands.list',{
            platformSessionId:s.sessionId,
            ...(opts.cwd?{cwd:opts.cwd}:{}),
            ...botParam,
          })
          const commands=sanitizeSlashCommands(r?.commands)
          const modes=sanitizeAgentModes(r?.modes)??DEFAULT_DSH_MODES
          const modeId=cleanModeId(r?.modeId)
          return {
            sessionId:clipText(String(s.sessionId),200),
            commands,
            modes,
            ...(typeof r?.planMode==='boolean'?{planMode:r.planMode}:{}),
            ...(modeId!==undefined?{modeId}:{}),
          }
        },
        async executeCommand(input={}){
          if(input?.signal?.aborted)throw new Error('E_ABORTED')
          const ipcAtts=serializeIpcAttachments(input?.attachments)
          s.executingCommandCount+=1
          let r
          try{
            r=await channel.request('commands.execute',{
              platformSessionId:s.sessionId,
              command:input?.command,
              ...(input?.args!==undefined?{args:input.args}:{}),
              ...(ipcAtts?{attachments:ipcAtts}:{}),
              ...botParam,
            })
          }finally{
            s.executingCommandCount=Math.max(0,s.executingCommandCount-1)
          }
          const res=r&&typeof r==='object'?r:{ok:false,handled:false,error:'Empty command response'}
          const cmdId=typeof res.commandId==='string'&&res.commandId!==''?res.commandId:undefined
          if(cmdId&&!s.projector.hasCommandResult?.(cmdId)){
            s.projector.suppressCommandResult?.(cmdId)
          }
          const modeId=cleanModeId(res.modeId)
          if(typeof res.planMode==='boolean'||modeId!==undefined){
            emitModeChange(typeof res.planMode==='boolean'?res.planMode:undefined,modeId,res.reason)
          }
          const output=typeof res.output==='string'?boundText(res.output,1_000_000,{mode:'head-tail'}).text:undefined
          const error=typeof res.error==='string'?clipText(res.error,2_000):undefined
          return {
            ok:res.ok!==false,
            ...(typeof res.handled==='boolean'?{handled:res.handled}:{}),
            ...(output!==undefined?{output}:{}),
            ...(error!==undefined?{error}:{}),
            ...(typeof res.planMode==='boolean'?{planMode:res.planMode}:{}),
            ...(modeId!==undefined?{modeId}:{}),
            ...(res.stateDelta&&typeof res.stateDelta==='object'&&!Array.isArray(res.stateDelta)?{stateDelta:res.stateDelta}:{}),
          }
        },
        async prompt(inputId,text,origin,attachments,promptOpts){
          s.vaultFeedbackCount=0
          const isHidden=promptOpts?.hidden===true
          const wireAtts=stripAttachments(attachments)
          if(!isHidden)s.projector.expectInput(inputId,text,origin,wireAtts)
          const ipcAtts=serializeIpcAttachments(attachments)
          markPromptPending()
          let res
          try{
            res=await channel.request('send',{
              platformSessionId:s.sessionId,
              inputId,
              text,
              ...(origin?{origin}:{}),
              ...(isHidden?{hidden:true}:{}),
              ...(ipcAtts?{attachments:ipcAtts}:{}),
            })
          }catch(err){
            clearPromptPending()
            if(!isHidden)s.projector.clearExpectedInput?.(inputId)
            throw err
          }
          if(res&&typeof res==='object'&&res.handledAsCommand===true){
            if(!res.routedAsPrompt)clearPromptPending()
            if(!isHidden)s.projector.clearExpectedInput?.(inputId)
            const modeId=cleanModeId(res.modeId)
            if(typeof res.planMode==='boolean'||modeId!==undefined){
              emitModeChange(typeof res.planMode==='boolean'?res.planMode:undefined,modeId,res.reason)
            }
            const cmdId=typeof res.commandId==='string'?res.commandId:undefined
            if(!res.routedAsPrompt&&!s.projector.hasCommandResult?.(cmdId)){
              const cmdName=clipText(String(res.command??'').replace(/^\/+/,'').trim(),200)
              if(cmdName){
                const args=typeof res.args==='string'&&res.args.trim()!==''?clipText(res.args.trim(),100_000):undefined
                const output=res.ok!==false&&typeof res.output==='string'?boundText(res.output,1_000_000,{mode:'head-tail'}).text:undefined
                const error=res.ok===false?clipText(typeof res.error==='string'&&res.error.trim()!==''?res.error.trim():'Command failed',2_000):undefined
                emitter.emit({
                  kind:'command_result',
                  command:cmdName,
                  ...(args!==undefined?{args}:{}),
                  ok:res.ok!==false,
                  ...(output!==undefined?{output}:{}),
                  ...(error!==undefined?{error}:{}),
                  ...(typeof res.planMode==='boolean'?{planMode:res.planMode}:{}),
                  ...(modeId!==undefined?{modeId}:{}),
                })
              }
            }
            return
          }
          emitter.emit({kind:'model',model:applied.model||model})
          if(applied.effort)emitter.emit({kind:'effort',effort:applied.effort})
        },
        ...(forkSupported ? {
          fork: async (boundary, opts) => {
            const r = await channel.request('fork', {
              platformSessionId: s.sessionId,
              boundary,
              ...(typeof opts?.upToAt === 'number' ? { upToAt: opts.upToAt } : {}),
              ...(typeof opts?.upToTurn === 'number' ? { upToTurn: opts.upToTurn } : {}),
              ...(typeof opts?.totalCompletedTurns === 'number' ? { totalCompletedTurns: opts.totalCompletedTurns } : {}),
              ...(typeof opts?.historicalCut === 'boolean' ? { historicalCut: opts.historicalCut } : {}),
            })
            if (!r || typeof r.forkRef !== 'string' || r.forkRef === '') throw Object.assign(new Error('the runtime returned no fork reference'), { code: 'E_FORK_UNSUPPORTED' })
            return { forkRef: r.forkRef }
          },
        } : {}),
        async cancel(){
          clearPromptPending()
          const r=await channel.request('stop',{platformSessionId:s.sessionId})
          if(r&&typeof r==='object'&&r.running===false){
            for(const p of s.projectors.values())p.running=false
          }
          return r
        },
        async answer(requestId,input){if(!s.pending.has(requestId)||s.answering.has(requestId))return false;s.answering.add(requestId);try{const result=await channel.request('answer',{platformSessionId:s.sessionId,requestId,input});if(result!==false)s.pending.delete(requestId);return result!==false}finally{s.answering.delete(requestId)}},
        // Subagent catalog / continuation: the HOST owns the DSH service; this adapter only forwards the two channel ops
        // (the node treats a missing method as an unsupported engine, so both are optional there).
        async listSubagents(){const r=await channel.request('subagents.list',{platformSessionId:s.sessionId});return{supported:r?.supported!==false,subagents:Array.isArray(r?.subagents)?r.subagents:[]}},
        async promptSubagent(input){const r=await channel.request('subagents.prompt',{platformSessionId:s.sessionId,childSessionId:input.childId,text:input.text,delivery:input.delivery,...(typeof input.requestId==='string'?{requestId:input.requestId}:{})});return r&&typeof r==='object'?r:{}},
        async close(){s.closed=true;clearPromptPending();try{await channel.request('stop',{platformSessionId:s.sessionId})}finally{sessions.delete(s.sessionId);s.projectors.clear();s.pending.clear();s.children.clear();for(const [id,r]of routes)if(r.sessionId===s.sessionId){releaseSessionRoute(id);botTasks.delete(id);deleteUnroutedSession(unrouted,id)}}},
      })
      // Opens that predated binding are replayed after listener registration by
      // one explicit native snapshot, without inventing a pending request.
      s.snapshot=async()=>{
        const state=await requestSharedState(channel)
        if(s.closed)return
        for(const r of pendingFromState(state))if(routes.get(r.sessionId)?.sessionId===s.sessionId)routeMessage({type:'request-open',id:r.sessionId,request:r.body})
      }
      const syncPendingSnapshot=async()=>{
        try{
          await s.snapshot()
        }catch(firstError){
          if(s.closed||channel.dead===true||isChannelExitError(firstError))return
          await new Promise(resolve=>{const timer=setTimeout(resolve,200);timer.unref?.()})
          if(s.closed||channel.dead===true)return
          try{
            await s.snapshot()
          }catch(error){
            if(s.closed||channel.dead===true||isChannelExitError(error))return
            const causeCode=error&&typeof error==='object'&&typeof error.code==='string'?error.code:undefined
            const reason=error instanceof Error?error.message.slice(0,300):String(error).slice(0,300)
            console.error(JSON.stringify({level:'warn',code:'E_DSH_PENDING_SYNC',sessionId:s.sessionId,...(causeCode?{causeCode}:{}),reason}))
            emitter.emit({kind:'notice',tone:'error',code:'E_DSH_PENDING_SYNC'})
          }
        }
      }
      const onEvent=s.onEvent;s.onEvent=cb=>{
        const off=onEvent(cb)
        if(!s.observing){
          s.observing=true
          for(const [id,r]of routes)if(r.sessionId===s.sessionId){const buffered=unrouted.get(id)??[];deleteUnroutedSession(unrouted,id);for(const message of buffered)routeMessage(message)}
          const initModeId=cleanModeId(held?.modeId)
          if((typeof held?.planMode==='boolean'||initModeId!==undefined)&&(opts.planMode!==undefined||opts.modeId!==undefined||held?.planMode===true||(initModeId!==undefined&&initModeId!=='default'))){
            emitModeChange(typeof held?.planMode==='boolean'?held.planMode:undefined,initModeId)
          }
        }
        void syncPendingSnapshot()
        return off
      }
      return s
      })()
      opening.set(s.sessionId, runOpen)
      try { return await runOpen } finally { if (opening.get(s.sessionId) === runOpen) opening.delete(s.sessionId) }
    },
    async configure(opts){
      // Switch the Bot's model / thinking level / plan mode in place: DS-Bot stores it as a Bot setting and the next part uses it.
      await channel.ready
      const r=await channel.request('configure',{
        platformSessionId:opts.sessionId,
        ...(opts.model!==undefined?{model:opts.model}:{}),
        ...(opts.effort!==undefined?{effort:opts.effort}:{}),
        ...(opts.planMode!==undefined?{planMode:opts.planMode}:{}),
        ...(opts.modeId!==undefined?{modeId:opts.modeId}:{}),
        ...(opts.permissionMode!==undefined?{permissionMode:opts.permissionMode}:{}),
        ...botParam,
      })
      if(opts.model)applied.model=opts.model
      if(opts.effort!==undefined)applied.effort=opts.effort??undefined
      const s=sessions.get(opts.sessionId)
      if(s){
        const nextCw=Number.isFinite(r?.contextWindow)&&r.contextWindow>0?Math.round(r.contextWindow):(opts.model?catalogContextWindow(opts.model):undefined)
        if(nextCw!==undefined){s.lastContextWindow=nextCw;s.projector?.syncContextWindow?.(nextCw)}
        if(typeof r?.planMode==='boolean'||cleanModeId(r?.modeId)!==undefined){
          s.emitModeChange?.(typeof r?.planMode==='boolean'?r.planMode:undefined,r?.modeId,r?.reason)
        }
      }
      return r??{}
    },
    /** Detach this adapter from the shared HostChannel without terminating the host process (used on Bot delete). */
    detach(){
      disposed=true
      off()
      channel.releaseOwner?.(routeOwner)
      for(const s of sessions.values()){s.closed=true;s.clearPromptPending?.();s.projectors.clear();s.pending.clear();s.children.clear()}
      sessions.clear();opening.clear();routes.clear();runs.clear();unrouted.clear();botTasks.clear();foreignBotSessionIds.clear()
      unroutedMetaByStore.delete(unrouted)
    },
    async dispose(){this.detach();await channel.dispose()},
    routeMessage,
    setVaultObserver(callback){observeVault=callback},
  }
}
