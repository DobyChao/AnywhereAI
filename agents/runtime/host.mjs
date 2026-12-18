// Headless DSH + DS-Bot. Own integration over pinned upstream APIs, no upstream patch.
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { totalmem } from 'node:os'
// Prevent libvips (sharp) multi-threaded worker pools and unbounded native caches from spiking RSS / OOMing small servers.
if (!process.env.VIPS_CONCURRENCY) process.env.VIPS_CONCURRENCY = '1'
if (!process.env.MALLOC_ARENA_MAX) process.env.MALLOC_ARENA_MAX = '2'
try {
  const sharpMod = await import('sharp')
  const sharpFn = sharpMod?.default ?? sharpMod
  if (typeof sharpFn?.cache === 'function') sharpFn.cache(false)
  if (typeof sharpFn?.concurrency === 'function') sharpFn.concurrency(1)
} catch { /* sharp optional */ }
import { initProfile, loadLayeredEnv, loadProfileDirectory, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import * as bridge from '@anywhereai/agents'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { pendingFromState, questionAnswer } from './requests.mjs'
import { ANYWHERE_MCP_TOOL, DEFAULT_BOT_ROLE, MONITOR_BOT_NAME, REPORTER_BOT_NAME, bareModel as bareModelOf, closePinnedWorkerSession, createMonitorWorkerSession, ensureBotTools as mountBotTools, ensureMonitorBot, ensureReporterBot, extractBotDuty, fetchBotOrg, fetchBotRegistry, fetchProjectBots, installBlockedSkillsFilter, installBotKickoffInterceptor, installBotRuntimeMessageFilter, installCompactionPromptSanitizer, isLegacyChiefInstructions, isMonitorBotBrief, isMonitorBotName, isProjectBot, isReporterBotBrief, isReporterBotName, makeCreateBot, normalizeBotNameKey, provisionCustomBotToken, provisionMonitorBotToken, provisionProjectBotToken, provisionReporterBotToken, reconcileBotFromRegistry, reconcileBotModelRef, reconcileSubordinateBotInstructions, rememberClosedBinding, resolveBotMetaFromRegistry, resolveOpenBot, resolveRuntimeModelCatalog, selectBot, selectMonitorWorkerBot, selectReporterWorkerBot, shouldUseReporterWorker } from './bot-host.mjs'
import { MONITOR_MCP_TOOL, enforceMonitorReadOnly } from './monitor-policy.mjs'
import { REPORTER_MCP_TOOL, enforceReporterPolicy } from './reporter-policy.mjs'
import { enforceProjectBotPolicy } from './project-bot-policy.mjs'
import { enforceChiefPolicy, enforceSubordinateBotPolicy, resolveBrowserPluginConfig } from './policy-core.mjs'
import { buildSubagentPromptRequest, mapSubagentDescendants, subagentHostError } from './subagent-mapping.mjs'
import {
  enrichImageInputCapabilityError,
  enrichImageInputToolResult,
  mergePreservedPatchModalities,
  providerConfig,
  serializeManagedPatchYaml,
  webSearchPatchEntries,
} from './provider.mjs'
import { discoverProviderModels } from './models.mjs'
import { installVaultObserver } from './vault-observer.mjs'
import { BOT_KICKOFF_SOURCE_KIND, BOT_UPDATE_SOURCE_KIND, buildBotKickoffPrompt, buildBotProfileUpdatePrompt, platformContract, projectBotContract, roleInstructions } from './platform-prompt.mjs'
import { resolveSharedSkillsDir, syncSharedSkills } from './builtin-skills.mjs'
import { mapDshCommandErrorCode, sendPromptWithAttachments } from './host-attachments.mjs'
import { askDshSideQuestion } from './host-side-ask.mjs'
import { createHostMcpSyncController } from './mcp-sync.mjs'
import { attachRipgrepSubprocessFallback, ensureRipgrepSupport } from './ripgrep-shim.mjs'
import {
  applyDshMode,
  dshPresetForPermissionMode,
  executeDshCommand,
  hasModeIntent,
  listDshCommands,
  listDshSkills,
  parseSlashInput,
  permissionModeForDshPreset,
  readDshCurrentPreset,
  readDshModeState,
  readPlanState,
  resolveConfigureTargetSessionId,
  resolveLiveAgent,
  resolvePresetService,
  setPlanState,
  targetPlanFromParams,
} from './host-commands.mjs'

const PROFILE = 'anywhere-chief'
const BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot']
// The packaged desktop nests this file inside @anywhereai/agents. Resolve
// plugins against the supervisor's complete pinned install manifest.
const ANCHOR = process.env.AA_DSH_INSTALL_ANCHOR || fileURLToPath(new URL('../package.json', import.meta.url))
// The real provider catalogue (models.mjs) decides what the bots may run on — every advertised model plus its effort levels.
const discovered=await discoverProviderModels(process.env)
const {provider,model,plugin:providerPlugin}=providerConfig(process.env,discovered.models)
let liveCatalogModels=discovered.models
const bareModel=(ref)=>bareModelOf(provider,ref)
const lookupContextWindow=(modelId)=>{
  const id=bareModel(modelId)??(typeof modelId==='string'&&modelId!==''?modelId:undefined)
  if(!id)return undefined
  const hit=liveCatalogModels.find(m=>String(m.id)===id)??discovered.models.find(m=>String(m.id)===id)
  return Number.isFinite(hit?.contextWindow)&&hit.contextWindow>0?Math.round(hit.contextWindow):undefined
}
const readSessionContextWindow=(agent,fallbackModel)=>{
  try{
    const cw=agent?.session?.requestContext?.()?.contextWindow
    if(Number.isFinite(cw)&&cw>0)return Math.round(cw)
  }catch{}
  return lookupContextWindow(fallbackModel)
}
const role=process.env.AA_DSH_ROLE==='agent'?'agent':'chief'
const vault=process.env.AA_VAULT || join(process.env.AA_HOME || process.env.DSH_HOME,'vault')
const ownSessionIds=[],bindings=new Map(),requests=new Map(),childParents=new Map(),vaultConfigured=new Set(),pendingObserve=new Map()
let runningApp, bootStage = 'profile'
const emit=message=>{if(process.connected)process.send(message)}
const requestObserve=(payload,timeoutMs=15000)=>{
  if(!process.connected)return Promise.resolve({ok:true,skipped:true})
  const requestId=randomUUID()
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{
      pendingObserve.delete(requestId)
      const hasWrites=Array.isArray(payload?.writes)&&payload.writes.length>0
      resolve(hasWrites
        ? {ok:false,timedOut:true,code:'E_VAULT_SYNC_TIMEOUT',paths:payload.writes.map(w=>w?.path).filter(Boolean),feedback:'[Anywhere 文档同步超时] 本次 Vault 文档写入同步超时，尚未确认生效，请先重新读取文档确认当前内容后再重试。'}
        : {ok:true,timedOut:true})
    },timeoutMs)
    timer.unref?.()
    pendingObserve.set(requestId,{resolve,timer})
    emit({type:'vault-observation',requestId,...payload})
  })
}
const instructions=roleInstructions(role,vault)

if (role === 'agent') {
  await import('./ordinary-host.mjs')
} else try {
  const dir=resolveProfileDir(PROFILE)
  initProfile(dir,BUNDLES)
  const profile=loadProfileDirectory('dsh',dir,ANCHOR)
  if(profile.skippedBundles.some(b=>BUNDLES.includes(b.packageName)))throw new Error('required DSH bundle was not loaded')
  const browserCfg=resolveBrowserPluginConfig(process.env)
  const playwrightWrapperUrl=new URL('./playwright-wrapper.mjs',import.meta.url).href
  const explicitBrowserExe=typeof process.env.AA_BROWSER_EXECUTABLE_PATH==='string'&&process.env.AA_BROWSER_EXECUTABLE_PATH.trim()!==''?process.env.AA_BROWSER_EXECUTABLE_PATH.trim():undefined
  const patch=join(dirname(profile.dir),'anywhere-chief.patch.yml')
  let existingPatchYaml=''
  try{if(existsSync(patch))existingPatchYaml=readFileSync(patch,'utf8')}catch{}
  const mergedPatch=mergePreservedPatchModalities(providerPlugin,existingPatchYaml,process.env)
  if(mergedPatch.preservedModels.length>0){
    console.error(JSON.stringify({level:'warn',code:'W_CHIEF_PATCH_MANUAL_MODALITIES_PRESERVED',models:mergedPatch.preservedModels,message:'Preserved manual input modality overrides from anywhere-chief.patch.yml; configure model image input in Settings > Agents & models for managed persistence.'}))
  }
  const defaultDshSandboxMode=process.env.DSH_PERMISSION_MODE || 'danger-full-access'
  const defaultDshApprovalPolicy=defaultDshSandboxMode==='danger-full-access'?'never':'ask'
  writeFileSync(patch,serializeManagedPatchYaml([
    {id:'ui-settings-models',name:'@deepseek-ai/dsh-client-ui-settings-models',config:{credentialOnboarding:false}},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:defaultDshSandboxMode,workspaceRoot:process.cwd(),additionalWritableRoots:[vault]}},
    {id:'approval',name:'@deepseek-ai/dsh-user-approval',config:{policy:defaultDshApprovalPolicy}},
    {id:'agent-default-model',name:'@deepseek-ai/dsh-agent-default-model',config:{provider,model}},
    {id:'tool-present',name:'@deepseek-ai/dsh-tool-present'},
    {id:'ui-sidebar-browser',disabled:false},
    {id:'bot',name:'ds-bot',config:{commandShield:false,memory:false,learning:false,...(browserCfg.plugin?{browserPlugin:browserCfg.plugin,browserHeadless:browserCfg.headless,playwrightUrl:playwrightWrapperUrl,...(explicitBrowserExe?{browserExecutablePath:explicitBrowserExe}:{})}:{})}},
    ...webSearchPatchEntries(process.env),
    mergedPatch.plugin,
  ],mergedPatch.manualState),{mode:0o600})
  bootStage='run-profile'
  syncSharedSkills({
    sharedSkillsDir: resolveSharedSkillsDir(process.env),
    dshHome: process.env.DSH_HOME || (process.env.AA_HOME ? join(process.env.AA_HOME, 'dsh') : undefined),
  })
  const ripgrepStatus=ensureRipgrepSupport({anchorPath:ANCHOR})
  const app=await runProfile({environment:loadLayeredEnv('dsh'),profile:PROFILE,resolvedProfile:{profile,installAnchor:ANCHOR},patchFiles:[patch],args:['--no-open','--port','0']})
  runningApp=app
  const {ctx}=app
  attachRipgrepSubprocessFallback(ctx,ripgrepStatus)
  ctx.on('tools/execute',async(_exec,next)=>{
    try{
      const result=await next()
      return enrichImageInputToolResult(result)
    }catch(error){
      throw enrichImageInputCapabilityError(error)
    }
  })
  installBlockedSkillsFilter(ctx)
  installCompactionPromptSanitizer(ctx)
  // NOTE: Do NOT register `anywhere-platform-contract` on root `ctx` — doing so would leak Chief's identity into
  // every subordinate Bot (custom Bots, Project Bots, Monitor, Reporter). Every Bot receives its own strictly-scoped
  // `anywhere-platform-contract` section on `agent.ctx` inside `pinBotTools()` / worker open.
  installVaultObserver(ctx,{root:vault,emit,requestObserve})
  bootStage='observer'
  const chiefHubUrl=process.env.ANYWHERE_HUB_URL
  const chiefAgentToken=process.env.ANYWHERE_AGENT_TOKEN
  const initialMonitorToken=process.env.ANYWHERE_BOT_TOKEN
  const initialReporterToken=process.env.ANYWHERE_REPORTER_TOKEN
  const hostExecutionMode=process.env.AA_HOST_ROLE==='local'?'local':'server'
  const unifiedInjectionEnabled=process.env.AA_UNIFIED_INJECTION!=='0'
  const fiber=ctx.plugin(bridge,{ownSessionIds,mountMcp:false,...(role==='agent'?{hubUrl:'',token:''}:{hubUrl:chiefHubUrl,token:chiefAgentToken,unifiedInjection:unifiedInjectionEnabled,executionMode:hostExecutionMode}),onSessionEvent:(id,event)=>{if(event.type==='subagent/catalog'&&event.data?.childId){childParents.set(event.data.childId,id);emit({type:'subagent-linked',id,childId:event.data.childId,info:{label:event.data.label}})}emit({type:'session-event',id,event})},onAssistantStream:(id,frame)=>emit({type:'assistant-stream',id,frame})})
  await fiber.await()
  // Scrub platform bot bearer tokens from process.env after bridge initialization so child shells
  // spawned by any Bot tool cannot read Chief/Monitor/Reporter credentials via `env` or `/proc/self/environ`.
  delete process.env.ANYWHERE_AGENT_TOKEN
  delete process.env.ANYWHERE_BOT_TOKEN
  delete process.env.ANYWHERE_REPORTER_TOKEN
  bootStage='cookie'
  const url=ctx.get('connection').authenticatedUrl(`http://127.0.0.1:${ctx.get('webServer').port}`)
  emit({type:'dsh-web',url})
  const res=await fetch(url,{redirect:'manual'})
  const cookie=res.headers.getSetCookie().map(c=>c.split(';')[0]).join('; '),origin=new URL(url).origin
  const api=async(endpoint,payload={})=>{
    const r=await fetch(origin+'/api/bot',{method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({endpoint,payload})})
    const out=await r.json();if(!r.ok||out.error)throw new Error('E_DSH_BOT_REQUEST '+String(JSON.stringify(out.error??out)).slice(0,1200));return out.value
  }
  bootStage='chief-state'
  let chief
  for(let i=0;i<60;i++){const state=await api('state',{locale:'zh'});chief=Object.values(state.bots??{}).find(b=>b.name==='Chief');if(chief)break;await new Promise(r=>setTimeout(r,500))}
  if(!chief)throw new Error('DSH Chief was not created')
  const chiefId=chief.sessionId??chief.id
  bootStage='chief-tools'
  // The platform MCP server is mounted on each Bot's own agent scope. One idempotent helper serves the
  // Chief and every Bot created later, so a runtime Bot receives exactly the Chief's platform tools.
  const mcpConfig={transport:'streamable-http',serverName:'anywhere',url:chiefHubUrl+'/api/v1/mcp',headers:{authorization:'Bearer '+chiefAgentToken},failOnStartupError:true,toolCallTimeoutMs:120000}
  // The monitor bot (信息源Bot) has its own agent token and therefore its own tool policy: mount it with that token so
  // the hub's tools/list only exposes source_* / candidate_write / window_skip / notify_anywhere, and lock its DSH
  // scope to native read-only file tools (read/glob/grep) + read-only sandbox + monitor platform contract.
  let monitorAgentId=process.env.ANYWHERE_BOT_AGENT_ID, monitorToken=initialMonitorToken
  let monitorMcpConfig=monitorToken?{...mcpConfig,headers:{authorization:'Bearer '+monitorToken}}:undefined
  const monitorInstructions=roleInstructions('monitor',vault)
  const isMonitorBot=bot=>bot!==undefined&&((monitorAgentId!==undefined&&monitorAgentId!==''&&(bot.id===monitorAgentId||bot.sessionId===monitorAgentId))||(bot.role===DEFAULT_BOT_ROLE&&isMonitorBotName(bot.name))||isMonitorBotBrief(bot.brief))

  // The reporter bot (简报Bot) runs periodic report worker sessions (daily/weekly/monthly) with read-only MCP query
  // tools + `report_deliver` and native Vault-only file writes (no bash/exec/browser/subagent).
  let reporterAgentId=process.env.ANYWHERE_REPORTER_AGENT_ID, reporterToken=initialReporterToken
  let reporterMcpConfig=reporterToken?{...mcpConfig,headers:{authorization:'Bearer '+reporterToken}}:undefined
  const reporterInstructions=roleInstructions('reporter',vault)
  const isReporterBot=bot=>bot!==undefined&&((reporterAgentId!==undefined&&reporterAgentId!==''&&(bot.id===reporterAgentId||bot.sessionId===reporterAgentId))||(bot.role===DEFAULT_BOT_ROLE&&isReporterBotName(bot.name))||isReporterBotBrief(bot.brief))

  // Track live built-in worker Bot identities (ids, sessionIds, names) so Chief and subordinate Bots can never
  // discover them via `list_bots` or message them via `message_bot`.
  const liveBuiltinWorkerRefs=new Set()
  const rememberBuiltinWorkerBot=bot=>{
    if(!bot||typeof bot!=='object')return
    for(const raw of [bot.id,bot.sessionId,bot.name]){
      if(typeof raw==='string'&&raw.trim()!=='')liveBuiltinWorkerRefs.add(raw.trim().toLowerCase())
    }
  }
  const isBuiltinWorkerTarget=ref=>{
    const clean=typeof ref==='string'?ref.trim().toLowerCase():''
    if(clean==='')return false
    if(typeof monitorAgentId==='string'&&monitorAgentId!==''&&clean===monitorAgentId.toLowerCase())return true
    if(typeof reporterAgentId==='string'&&reporterAgentId!==''&&clean===reporterAgentId.toLowerCase())return true
    return liveBuiltinWorkerRefs.has(clean)
  }
  const isManagedProjectBotTarget=ref=>{
    const clean=typeof ref==='string'?ref.trim().toLowerCase():''
    if(clean==='')return false
    for(const item of projectBotsByAgentId.values()){
      for(const cand of [item?.botAgentId,item?.botSessionId,item?.botName]){
        if(typeof cand==='string'&&cand.trim().toLowerCase()===clean)return true
      }
    }
    for(const bot of latestBotsById.values()){
      if(!isProjectBot(bot,projectBotsByAgentId))continue
      for(const cand of [bot.id,bot.sessionId,bot.name]){
        if(typeof cand==='string'&&cand.trim().toLowerCase()===clean)return true
      }
    }
    return false
  }

  // Live Bot Organization snapshot (`GET /api/v1/chief/bot-org`) + canonical server Bot Registry (`GET /api/v1/chief/bot-registry`):
  // server Bot Registry is the single source of truth; `bot-org` and local DS-Bot state act as dual-run fallback mirrors.
  let botOrgSnapshot=null
  const BOT_ORG_REGISTRY_TTL_MS=2_000
  let botOrgSyncedAt=0
  let botOrgSyncPromise=null
  let botRegistrySnapshot=null
  const BOT_REGISTRY_TTL_MS=2_000
  let botRegistrySyncedAt=0
  let botRegistrySyncPromise=null
  const syncBotOrgRegistry=async(force=false)=>{
    if(!force&&botOrgSyncedAt>0&&Date.now()-botOrgSyncedAt<BOT_ORG_REGISTRY_TTL_MS)return
    if(botOrgSyncPromise)return botOrgSyncPromise
    botOrgSyncPromise=(async()=>{
      try{
        const snap=await fetchBotOrg({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken})
        botOrgSyncedAt=Date.now()
        if(snap)botOrgSnapshot=snap
      }finally{botOrgSyncPromise=null}
    })()
    return botOrgSyncPromise
  }
  const syncBotRegistry=async(force=false)=>{
    if(!force&&botRegistrySyncedAt>0&&Date.now()-botRegistrySyncedAt<BOT_REGISTRY_TTL_MS)return
    if(botRegistrySyncPromise)return botRegistrySyncPromise
    botRegistrySyncPromise=(async()=>{
      try{
        const snap=await fetchBotRegistry({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken})
        botRegistrySyncedAt=Date.now()
        if(snap)botRegistrySnapshot=snap
      }finally{botRegistrySyncPromise=null}
    })()
    return botRegistrySyncPromise
  }
  const buildChiefPromptMeta=()=>{
    const chiefReg=Array.isArray(botRegistrySnapshot?.bots)?botRegistrySnapshot.bots.find(b=>b?.id==='chief'):undefined
    return {
      orgDocPath:botOrgSnapshot?.orgDocPath??'bots/org',
      memoryPath:chiefReg?.memoryPath??botOrgSnapshot?.chief?.memoryPath??'bots/chief/memory',
    }
  }
  const buildBotOrgPromptMeta=(bot,fallbackKind)=>resolveBotMetaFromRegistry({
    bot,
    fallbackKind,
    registrySnapshot:botRegistrySnapshot,
    orgSnapshot:botOrgSnapshot,
  })
  const findRegistryBot=(bot,isChiefBot=false)=>{
    const list=Array.isArray(botRegistrySnapshot?.bots)?botRegistrySnapshot.bots:[]
    if(isChiefBot)return list.find(b=>b?.id==='chief')
    const ids=new Set([bot?.id,bot?.sessionId].filter(v=>typeof v==='string'&&v!==''))
    if(ids.size===0)return undefined
    return list.find(b=>ids.has(b?.id)||ids.has(b?.hostAgentId)||ids.has(b?.primarySessionId))
  }
  const parseEnvToolList=raw=>typeof raw==='string'&&raw.trim()!==''?raw.split(',').map(s=>s.trim()).filter(Boolean):[]
  const envOmittedAdaptiveTools=parseEnvToolList(process.env.AA_OMITTED_ADAPTIVE_TOOLS)
  const envExcludedMcpTools=parseEnvToolList(process.env.AA_EXCLUDED_MCP_TOOLS)
  const adaptiveOptsCache=new Map()
  const NATIVE_CAP_KEYS=['nativeFs','nativeExec','nativeWeb','nativeBrowser','nativeSchedule','nativeReminder','nativeMonitor']
  const resolveAdaptiveToolOpts=(cacheKey,...sources)=>{
    let nativeCapabilities=null
    const omitted=[]
    const excluded=[]
    const addUnique=(arr,list)=>{
      if(!Array.isArray(list))return
      for(const item of list){
        if(typeof item==='string'){
          const clean=item.trim()
          if(clean!==''&&!arr.includes(clean))arr.push(clean)
        }
      }
    }
    for(const src of sources){
      if(!src||typeof src!=='object')continue
      const caps=src.nativeCapabilities??src.declaredCapabilities
      if(!nativeCapabilities&&caps&&typeof caps==='object'){
        const picked={}
        for(const k of NATIVE_CAP_KEYS){
          if(typeof caps[k]==='boolean')picked[k]=caps[k]
        }
        if(Object.keys(picked).length>0)nativeCapabilities=picked
      }
      addUnique(omitted,src.omittedAdaptiveTools)
      addUnique(omitted,src.toolSurface?.omittedAdaptiveTools)
      addUnique(omitted,src.permissionProfile?.omittedAdaptiveTools)
      addUnique(excluded,src.excludedMcpTools)
      addUnique(excluded,src.permissionProfile?.excludedMcpTools)
    }
    addUnique(omitted,envOmittedAdaptiveTools)
    addUnique(excluded,envExcludedMcpTools)
    const fp=JSON.stringify([nativeCapabilities,omitted,excluded])
    const prev=adaptiveOptsCache.get(cacheKey)
    if(prev&&prev.fp===fp)return prev.value
    const value={
      nativeCapabilities,
      omittedAdaptiveTools:omitted.length>0?Object.freeze(omitted):null,
      excludedMcpTools:excluded.length>0?Object.freeze(excluded):null,
    }
    adaptiveOptsCache.set(cacheKey,{fp,value})
    return value
  }
  const buildMonitorContractText=bot=>platformContract(vault,'monitor',buildBotOrgPromptMeta(bot,'monitor'))
  const buildReporterContractText=bot=>platformContract(vault,'reporter',buildBotOrgPromptMeta(bot,'reporter'))
  const customBotOrgFingerprint=meta=>meta?JSON.stringify([
    meta.reportsTo??'chief',
    ...(Array.isArray(meta.subordinates)?meta.subordinates.map(s=>s.id).sort():[]),
  ]):undefined

  // Managed Project Bots (项目管家): full native fs/exec/web/browser (`danger-full-access` by default under `project_code`,
  // `workspace-write` when opted into `vault_only`) + 21 project/device/schedule MCP tools whose defaults track live project config. Never fall back to Chief's mcpConfig.
  const projectBotsByAgentId=new Map()
  const projectMcpConfigs=new Map()
  const projectProvisionInFlight=new Map()
  // Independent per-bot MCP tokens for custom subordinate bots (`bot_kind='custom'`). Never share Chief's token.
  const customBotMcpConfigs=new Map()
  const customBotProvisionInFlight=new Map()
  const PROJECT_BOT_REGISTRY_TTL_MS=2_000
  let projectBotsSyncedAt=0
  let projectBotsSyncPromise=null
  const projectConfigFingerprint=meta=>meta?JSON.stringify([
    meta.projectId??'',meta.name??'',meta.description??'',meta.status??'',meta.deviceId??'',meta.rootPath??'',
    meta.docPath??null,meta.configDocPath??null,meta.defaultAgentId??null,meta.defaultAgentName??null,
    meta.defaultPermission??'full',meta.defaultModeId??null,meta.defaultModel??null,meta.defaultEffort??null,
    meta.routingHint??'',meta.autonomyMode??'auto_low_risk',meta.codeWritePolicy??meta.code_write_policy??'project_code',meta.updatedAt??0,
  ]):undefined
  const projectBotInstructions=roleInstructions('project-bot',vault)
  const syncProjectBotsRegistry=async(force=false)=>{
    if(!force&&projectBotsSyncedAt>0&&Date.now()-projectBotsSyncedAt<PROJECT_BOT_REGISTRY_TTL_MS)return
    if(projectBotsSyncPromise)return projectBotsSyncPromise
    projectBotsSyncPromise=(async()=>{
      try{
        const list=await fetchProjectBots({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken})
        projectBotsSyncedAt=Date.now()
        if(!Array.isArray(list))return
        const nextIds=new Set()
        for(const item of list){
          nextIds.add(item.botAgentId)
          projectBotsByAgentId.set(item.botAgentId,item)
          const cached=projectMcpConfigs.get(item.botAgentId)
          if(cached&&cached.projectId!==item.projectId)projectMcpConfigs.delete(item.botAgentId)
        }
        for(const id of [...projectBotsByAgentId.keys()])if(!nextIds.has(id)){projectBotsByAgentId.delete(id);projectMcpConfigs.delete(id)}
      }finally{projectBotsSyncPromise=null}
    })()
    return projectBotsSyncPromise
  }

  const isPolicyLockedBot=(bot,binding)=>{
    if(bot&&(isMonitorBot(bot)||isReporterBot(bot)||isProjectBot(bot,projectBotsByAgentId)))return true
    if(binding&&(isMonitorBot({id:binding.botId,sessionId:binding.sessionId})||isReporterBot({id:binding.botId,sessionId:binding.sessionId})||isProjectBot(binding,projectBotsByAgentId)))return true
    return false
  }

  const mcpSync=createHostMcpSyncController({
    ctx,
    api,
    chief,
    chiefId,
    getMonitorAgentId:()=>monitorAgentId,
    getReporterAgentId:()=>reporterAgentId,
    isMonitorBot,
    isReporterBot,
    projectBotsByAgentId,
    lazyWakeNonChief:true,
  })
  const isAgentLive=sid=>Boolean(typeof sid==='string'&&sid!==''&&ctx.get('agents')?.get?.(sid))
  const pinnedWorkerSessionIds=new Set()

  const setBotApprovalPolicy=(targetAgent,policy)=>{
    if(!targetAgent)return
    try{
      const approval=resolvePresetService(ctx,targetAgent,'approval')
      if(approval&&typeof approval.setPolicy==='function')approval.setPolicy(targetAgent,policy)
    }catch{}
  }

  const pinBotTools=async(bot,hintMeta)=>{
    const monitor=isMonitorBot(bot)
    if(monitor){
      // Lock the monitor bot to native read-only + monitor contract BEFORE MCP mount so it can never run writable
      // even if the hub is unreachable or its MCP token is absent; never fall back to the Chief's full MCP token.
      const monitorContractText=buildMonitorContractText(bot)
      const sid=typeof bot?.sessionId==='string'&&bot.sessionId!==''?bot.sessionId:bot?.id
      if(typeof sid==='string'&&sid!==''){
        const resolved=await ctx.get('sessionController').resolveAgent(sid).catch(()=>undefined)
        if(resolved?.agent)enforceMonitorReadOnly({agent:resolved.agent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,contractText:monitorContractText})
      }
      if(monitorMcpConfig===undefined&&typeof bot?.id==='string'&&bot.id!==''){
        const fetched=await provisionMonitorBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId:bot.id})
        if(fetched){monitorToken=fetched;monitorMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+monitorToken}}}
      }
      if(monitorMcpConfig===undefined)return {agent:undefined,toolNames:[]}
      const mounted=await mountBotTools({sessionController:ctx.get('sessionController'),mcpClient,bot,config:monitorMcpConfig,requiredTool:MONITOR_MCP_TOOL})
      enforceMonitorReadOnly({agent:mounted.agent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,contractText:monitorContractText})
      return mounted
    }
    const reporter=isReporterBot(bot)
    if(reporter){
      const reporterContractText=buildReporterContractText(bot)
      const sid=typeof bot?.sessionId==='string'&&bot.sessionId!==''?bot.sessionId:bot?.id
      if(typeof sid==='string'&&sid!==''){
        const resolved=await ctx.get('sessionController').resolveAgent(sid).catch(()=>undefined)
        if(resolved?.agent)enforceReporterPolicy({agent:resolved.agent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,botId:bot?.id??null,contractText:reporterContractText})
      }
      if(reporterMcpConfig===undefined&&typeof bot?.id==='string'&&bot.id!==''){
        const fetched=await provisionReporterBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId:bot.id})
        if(fetched){reporterToken=fetched;reporterMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+reporterToken}}}
      }
      if(reporterMcpConfig===undefined)return {agent:undefined,toolNames:[]}
      const mounted=await mountBotTools({sessionController:ctx.get('sessionController'),mcpClient,bot,config:reporterMcpConfig,requiredTool:REPORTER_MCP_TOOL})
      enforceReporterPolicy({agent:mounted.agent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,botId:bot?.id??null,contractText:reporterContractText})
      return mounted
    }
    if(isProjectBot(bot,projectBotsByAgentId)||Boolean(hintMeta?.projectId)){
      const isUserMcpTool=typeof bot?.id==='string'&&bot.id!==''?(name=>mcpSync.hasMountedTool(bot.id,name)):undefined
      const sid=typeof bot?.sessionId==='string'&&bot.sessionId!==''?bot.sessionId:bot?.id
      let resolvedAgent
      // Apply hintMeta's Project Bot policy synchronously BEFORE any Hub HTTP sync so an async DS-Bot kickoff turn
      // can never race ahead of `anywhere-platform-contract` and `bot-identity` stripping.
      if(hintMeta&&typeof hintMeta==='object'&&typeof hintMeta.projectId==='string'&&hintMeta.projectId!==''&&typeof sid==='string'&&sid!==''){
        const preOrgMeta=buildBotOrgPromptMeta(bot,'project-bot')
        const preReg=findRegistryBot(bot)
        const preStance=preReg?.executionStance??'delegate_only'
        const preMeta={...preOrgMeta,...hintMeta,botAgentId:bot?.id,botId:bot?.id??hintMeta.botAgentId,botName:bot?.name??hintMeta.botName,executionStance:preStance}
        const preAdaptive=resolveAdaptiveToolOpts(`pbot:${sid}`,preMeta,preReg)
        const preResolved=await ctx.get('sessionController').resolveAgent(sid).catch(()=>undefined)
        resolvedAgent=preResolved?.agent
        if(resolvedAgent)enforceProjectBotPolicy({agent:resolvedAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,docPath:preMeta.docPath??null,configDocPath:preMeta.configDocPath??null,rootPath:preMeta.rootPath??null,botId:preMeta.botId??null,codeWritePolicy:preMeta.codeWritePolicy??preMeta.code_write_policy,browserPlugin:browserCfg.plugin,executionStance:preStance,nativeCapabilities:preAdaptive.nativeCapabilities,omittedAdaptiveTools:preAdaptive.omittedAdaptiveTools,excludedMcpTools:preAdaptive.excludedMcpTools,contractText:projectBotContract(vault,preMeta),isUserMcpTool})
      }
      if(typeof bot?.id==='string'&&bot.id!=='')await syncProjectBotsRegistry(!projectBotsByAgentId.has(bot.id))
      const registryMeta=typeof bot?.id==='string'?projectBotsByAgentId.get(bot.id):undefined
      const baseMeta=registryMeta??(hintMeta&&typeof hintMeta==='object'&&typeof hintMeta.projectId==='string'&&hintMeta.projectId!==''?{...hintMeta,botAgentId:bot?.id,botName:bot?.name}:undefined)
      const orgMeta=buildBotOrgPromptMeta(bot,'project-bot')
      const pbotReg=findRegistryBot(bot)
      const pbotStance=pbotReg?.executionStance??'delegate_only'
      const meta=baseMeta?{...orgMeta,...baseMeta,botId:bot?.id??baseMeta.botAgentId,executionStance:pbotStance}:{...orgMeta,name:bot?.name,docPath:null,executionStance:pbotStance}
      const pbotAdaptive=resolveAdaptiveToolOpts(`pbot:${bot?.id??sid??'anon'}`,registryMeta,meta,pbotReg)
      const contractText=projectBotContract(vault,meta)
      if(typeof sid==='string'&&sid!==''){
        const resolved=resolvedAgent?{agent:resolvedAgent}:await ctx.get('sessionController').resolveAgent(sid).catch(()=>undefined)
        resolvedAgent=resolved?.agent
        if(resolvedAgent)enforceProjectBotPolicy({agent:resolvedAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,docPath:meta?.docPath??null,configDocPath:meta?.configDocPath??null,rootPath:meta?.rootPath??null,botId:meta?.botId??bot?.id??null,codeWritePolicy:meta?.codeWritePolicy??meta?.code_write_policy,browserPlugin:browserCfg.plugin,executionStance:pbotStance,nativeCapabilities:pbotAdaptive.nativeCapabilities,omittedAdaptiveTools:pbotAdaptive.omittedAdaptiveTools,excludedMcpTools:pbotAdaptive.excludedMcpTools,contractText,isUserMcpTool})
      }
      if(!registryMeta?.projectId||typeof bot?.id!=='string'||bot.id==='')return {agent:resolvedAgent,toolNames:[]}
      let projectCfg=projectMcpConfigs.get(bot.id)
      if(!projectCfg||projectCfg.projectId!==registryMeta.projectId){
        const provKey=`${bot.id}\u0000${registryMeta.projectId}`
        let provPromise=projectProvisionInFlight.get(provKey)
        if(!provPromise){
          provPromise=provisionProjectBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId:bot.id,projectId:registryMeta.projectId})
            .finally(()=>{if(projectProvisionInFlight.get(provKey)===provPromise)projectProvisionInFlight.delete(provKey)})
          projectProvisionInFlight.set(provKey,provPromise)
        }
        const fetched=await provPromise
        if(fetched){
          projectCfg={projectId:registryMeta.projectId,mcpConfig:{...mcpConfig,headers:{authorization:'Bearer '+fetched}}}
          projectMcpConfigs.set(bot.id,projectCfg)
        }
      }
      if(!projectCfg)return {agent:resolvedAgent,toolNames:[]}
      const mounted=await mountBotTools({sessionController:ctx.get('sessionController'),mcpClient,bot,config:projectCfg.mcpConfig,requiredTool:ANYWHERE_MCP_TOOL,fingerprint:projectConfigFingerprint(registryMeta)})
      enforceProjectBotPolicy({agent:mounted.agent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,docPath:registryMeta.docPath??null,configDocPath:registryMeta.configDocPath??null,rootPath:registryMeta.rootPath??null,botId:bot?.id??null,codeWritePolicy:registryMeta.codeWritePolicy??registryMeta.code_write_policy,browserPlugin:browserCfg.plugin,executionStance:pbotStance,nativeCapabilities:pbotAdaptive.nativeCapabilities,omittedAdaptiveTools:pbotAdaptive.omittedAdaptiveTools,excludedMcpTools:pbotAdaptive.excludedMcpTools,contractText,isUserMcpTool})
      void mcpSync.syncBot(bot,mounted.agent).catch(()=>emit({type:'status',code:'E_DSH_MCP_SYNC'}))
      return mounted
    }
    const isChiefBot=bot?.id===chief.id||bot?.name==='Chief'
    const subMeta=isChiefBot?undefined:buildBotOrgPromptMeta(bot,'custom')
    const scopedContractText=isChiefBot
      ? platformContract(vault,'chief',buildChiefPromptMeta())
      : platformContract(vault,'subordinate-bot',subMeta)
    const allowProjectDispatch=!isChiefBot&&Array.isArray(subMeta?.subordinates)&&subMeta.subordinates.some(s=>s?.kind==='project-bot')
    const mcpAgentKey=isChiefBot?'chief':(typeof bot?.id==='string'&&bot.id!==''?bot.id:undefined)
    const isUserMcpTool=mcpAgentKey?(name=>mcpSync.hasMountedTool(mcpAgentKey,name)):undefined
    const scopedRegBot=findRegistryBot(bot,isChiefBot)
    const chiefStance=isChiefBot?(scopedRegBot?.executionStance??'delegate_only'):undefined
    const scopedAdaptive=resolveAdaptiveToolOpts(isChiefBot?'chief':`sub:${bot?.id??bot?.sessionId??'anon'}`,subMeta,scopedRegBot)
    const applyScopedPolicy=(targetAgent)=>{
      if(!targetAgent)return
      if(isChiefBot){
        enforceChiefPolicy({agent:targetAgent,rootTools:ctx.get('tools'),vault,contractText:scopedContractText,isUserMcpTool,browserPlugin:browserCfg.plugin,executionStance:chiefStance,nativeCapabilities:scopedAdaptive.nativeCapabilities,omittedAdaptiveTools:scopedAdaptive.omittedAdaptiveTools,excludedMcpTools:scopedAdaptive.excludedMcpTools,isBuiltinWorkerTarget,isManagedProjectBotTarget})
      }else{
        enforceSubordinateBotPolicy({agent:targetAgent,rootTools:ctx.get('tools'),vault,botId:bot?.id??null,contractText:scopedContractText,isUserMcpTool,allowProjectDispatch,allowBrowser:false,browserPlugin:browserCfg.plugin,nativeCapabilities:scopedAdaptive.nativeCapabilities,omittedAdaptiveTools:scopedAdaptive.omittedAdaptiveTools,excludedMcpTools:scopedAdaptive.excludedMcpTools,isBuiltinWorkerTarget,isManagedProjectBotTarget})
      }
    }
    const sid=typeof bot?.sessionId==='string'&&bot.sessionId!==''?bot.sessionId:bot?.id
    let resolvedSubAgent
    if(typeof sid==='string'&&sid!==''){
      const resolved=await ctx.get('sessionController').resolveAgent(sid).catch(()=>undefined)
      resolvedSubAgent=resolved?.agent
      if(resolvedSubAgent)applyScopedPolicy(resolvedSubAgent)
    }
    let botMcpCfg=mcpConfig
    if(!isChiefBot){
      if(typeof bot?.id!=='string'||bot.id===''){
        return {agent:resolvedSubAgent,toolNames:[]}
      }
      let cachedCfg=customBotMcpConfigs.get(bot.id)
      if(!cachedCfg){
        let provPromise=customBotProvisionInFlight.get(bot.id)
        if(!provPromise){
          provPromise=provisionCustomBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId:bot.id})
            .finally(()=>{if(customBotProvisionInFlight.get(bot.id)===provPromise)customBotProvisionInFlight.delete(bot.id)})
          customBotProvisionInFlight.set(bot.id,provPromise)
        }
        const fetched=await provPromise
        if(fetched){
          cachedCfg={...mcpConfig,headers:{authorization:'Bearer '+fetched}}
          customBotMcpConfigs.set(bot.id,cachedCfg)
        }
      }
      // Fail closed: a custom subordinate bot NEVER falls back to Chief's token.
      if(!cachedCfg)return {agent:resolvedSubAgent,toolNames:[]}
      botMcpCfg=cachedCfg
    }
    const mounted=await mountBotTools({
      sessionController:ctx.get('sessionController'),
      mcpClient,
      bot,
      config:botMcpCfg,
      requiredTool:ANYWHERE_MCP_TOOL,
      ...(!isChiefBot?{fingerprint:customBotOrgFingerprint(subMeta)}:{}),
    })
    if(mounted?.agent)applyScopedPolicy(mounted.agent)
    void mcpSync.syncBot(bot,mounted.agent).catch(()=>emit({type:'status',code:'E_DSH_MCP_SYNC'}))
    return mounted
  }
  // Track in-flight & recently created Bot metadata so (1) `session/title` locks scoped policy + platform contract
  // synchronously BEFORE DS-Bot schedules its automatic kickoff turn, and (2) `installBotKickoffInterceptor` replaces
  // DS-Bot's built-in `[Bot team setup]` prompt with our platform-native, config-adapted, no-question prompt (and
  // suppresses startup kickoffs for internal background worker bots).
  const pendingCreateByName=new Map()
  const createdBotMetaById=new Map()
  const latestBotsById=new Map()
  const rememberLatestBots=bots=>{
    latestBotsById.clear()
    for(const bot of Object.values(bots??{})){
      if(!bot||typeof bot!=='object')continue
      if(typeof bot.id==='string'&&bot.id!=='')latestBotsById.set(bot.id,bot)
      if(typeof bot.sessionId==='string'&&bot.sessionId!=='')latestBotsById.set(bot.sessionId,bot)
    }
  }
  const rememberCreatedBotMeta=(ids,meta)=>{
    for(const id of ids){
      if(typeof id==='string'&&id!=='')createdBotMetaById.set(id,meta)
    }
    while(createdBotMetaById.size>256){
      const oldest=createdBotMetaById.keys().next().value
      if(oldest===undefined)break
      createdBotMetaById.delete(oldest)
    }
  }
  const onBeforeCreate=intent=>{
    const key=normalizeBotNameKey(intent?.name)
    if(key)pendingCreateByName.set(key,intent)
  }
  const onAfterCreate=(bot,intent)=>{
    const key=normalizeBotNameKey(intent?.name??bot?.name)
    if(key)pendingCreateByName.delete(key)
    if(bot&&typeof bot==='object')rememberCreatedBotMeta([bot.id,bot.sessionId],intent)
  }
  const onCreateFailed=intent=>{
    const key=normalizeBotNameKey(intent?.name)
    if(key)pendingCreateByName.delete(key)
  }
  ctx.on('session/event',(session,event)=>{
    if(event?.type!=='session/title')return
    const titleKey=normalizeBotNameKey(event.data?.title)
    if(!titleKey)return
    const intent=pendingCreateByName.get(titleKey)
    if(!intent)return
    pendingCreateByName.delete(titleKey)
    const sid=session?.id
    if(typeof sid!=='string'||sid==='')return
    rememberCreatedBotMeta([sid],intent)
    const liveAgent=ctx.get('agents')?.get?.(sid)
    if(!liveAgent)return
    if(intent.kind==='monitor'){
      enforceMonitorReadOnly({agent:liveAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,contractText:buildMonitorContractText({id:sid,name:intent.name})})
    }else if(intent.kind==='reporter'){
      enforceReporterPolicy({agent:liveAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,botId:sid,contractText:buildReporterContractText({id:sid,name:intent.name})})
    }else if(intent.kind==='project-bot'){
      const preOrgMeta=buildBotOrgPromptMeta({id:sid,name:intent.name,brief:intent.role},'project-bot')
      const preMeta={...preOrgMeta,...(intent.projectMeta??{}),botAgentId:sid,botId:sid,botName:intent.name}
      const preAdaptive=resolveAdaptiveToolOpts(`pbot:${sid}`,preMeta,findRegistryBot({id:sid,sessionId:sid}))
      const liveReg=findRegistryBot({id:sid})
      const liveStance=liveReg?.executionStance??'delegate_only'
      enforceProjectBotPolicy({agent:liveAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,docPath:preMeta.docPath??null,configDocPath:preMeta.configDocPath??null,rootPath:preMeta.rootPath??null,botId:sid,codeWritePolicy:preMeta.codeWritePolicy??preMeta.code_write_policy,browserPlugin:browserCfg.plugin,executionStance:liveStance,nativeCapabilities:preAdaptive.nativeCapabilities,omittedAdaptiveTools:preAdaptive.omittedAdaptiveTools,excludedMcpTools:preAdaptive.excludedMcpTools,contractText:projectBotContract(vault,{...preMeta,executionStance:liveStance})})
    }else{
      const subMeta={...buildBotOrgPromptMeta({id:sid,name:intent.name,brief:intent.role},'custom'),botId:sid,botName:intent.name,...(intent.role?{role:intent.role}:{})}
      const subAdaptive=resolveAdaptiveToolOpts(`sub:${sid}`,subMeta,findRegistryBot({id:sid,sessionId:sid}))
      enforceSubordinateBotPolicy({agent:liveAgent,rootTools:ctx.get('tools'),vault,botId:sid,contractText:platformContract(vault,'subordinate-bot',subMeta),allowProjectDispatch:false,allowBrowser:false,browserPlugin:browserCfg.plugin,nativeCapabilities:subAdaptive.nativeCapabilities,omittedAdaptiveTools:subAdaptive.omittedAdaptiveTools,excludedMcpTools:subAdaptive.excludedMcpTools,isBuiltinWorkerTarget,isManagedProjectBotTarget})
    }
  })
  const extractDutyFromInstructions=raw=>{
    if(typeof raw!=='string'||raw==='')return undefined
    const m=/^职责：(.+)$/m.exec(raw)
    return m?.[1]?.trim()||undefined
  }
  const findProjectMetaByRef=ref=>{
    if(typeof ref!=='string'||ref==='')return undefined
    const direct=projectBotsByAgentId.get(ref)
    if(direct)return direct
    for(const item of projectBotsByAgentId.values()){
      if(item?.botSessionId===ref)return item
    }
    return undefined
  }
  installBotKickoffInterceptor({
    ctx,
    createUserMessage,
    sourceKind:BOT_KICKOFF_SOURCE_KIND,
    resolveKickoff:async({agent,afterUser})=>{
      const sid=typeof agent?.session?.id==='string'&&agent.session.id!==''?agent.session.id:undefined
      const aid=typeof agent?.id==='string'&&agent.id!==''?agent.id:undefined
      const created=(sid?createdBotMetaById.get(sid):undefined)??(aid?createdBotMetaById.get(aid):undefined)
      if(created){
        if(created.kind==='monitor'||created.kind==='reporter')return buildBotKickoffPrompt(created.kind)
        if(created.kind==='project-bot'){
          const liveProj=findProjectMetaByRef(sid)??findProjectMetaByRef(aid)
          const merged={...(created.projectMeta??{}),...(liveProj??{}),...(created.name?{botName:created.name}:{})}
          return buildBotKickoffPrompt('project-bot',merged)
        }
        return buildBotKickoffPrompt('subordinate-bot',{botName:created.name,role:created.role,instructions:created.instructions})
      }
      if(chief&&(sid===chief.id||sid===chief.sessionId||aid===chief.id||aid===chief.sessionId)){
        return buildBotKickoffPrompt('chief',{},{afterUser})
      }
      let bot=(sid?latestBotsById.get(sid):undefined)??(aid?latestBotsById.get(aid):undefined)
      if(!bot){
        const snap=await api('state',{locale:'zh'}).catch(()=>undefined)
        if(snap?.bots){
          rememberLatestBots(snap.bots)
          bot=(sid?latestBotsById.get(sid):undefined)??(aid?latestBotsById.get(aid):undefined)
        }
      }
      const probe=bot??{id:sid??aid,sessionId:sid??aid}
      if(isMonitorBot(probe))return buildBotKickoffPrompt('monitor')
      if(isReporterBot(probe))return buildBotKickoffPrompt('reporter')
      let projMeta=findProjectMetaByRef(bot?.id)??findProjectMetaByRef(sid)??findProjectMetaByRef(aid)
      if(!projMeta&&isProjectBot(probe,projectBotsByAgentId)){
        await syncProjectBotsRegistry(true).catch(()=>undefined)
        projMeta=findProjectMetaByRef(bot?.id)??findProjectMetaByRef(sid)??findProjectMetaByRef(aid)
      }
      if(projMeta||isProjectBot(probe,projectBotsByAgentId)){
        return buildBotKickoffPrompt('project-bot',{...(projMeta??{}),...(bot?.name?{botName:bot.name}:{})})
      }
      const roleBrief=(typeof bot?.brief==='string'&&bot.brief.trim()!==''?bot.brief.trim():undefined)??extractDutyFromInstructions(bot?.instructions)
      return buildBotKickoffPrompt('subordinate-bot',{botName:bot?.name,role:roleBrief})
    },
  })
  // Track internal startup/upgrade `update-bot` instruction syncs so DS-Bot's automatic `role: 'update'` delivery
  // is silently suppressed for internal syncs & builtin workers while still firing a clean Chinese notice when a user
  // edits a Bot's role or instructions.
  const internalBotUpdateExpiry=new Map()
  const markInternalBotUpdate=botOrId=>{
    const now=Date.now()
    if(internalBotUpdateExpiry.size>64){
      for(const [k,exp] of internalBotUpdateExpiry){if(exp<now)internalBotUpdateExpiry.delete(k)}
    }
    const exp=now+30_000
    const ids=typeof botOrId==='string'?[botOrId]:[botOrId?.id,botOrId?.sessionId]
    for(const id of ids){if(typeof id==='string'&&id!=='')internalBotUpdateExpiry.set(id,exp)}
  }
  const consumeInternalBotUpdate=(...ids)=>{
    const now=Date.now()
    let hit=false
    for(const id of ids){
      if(typeof id!=='string'||id==='')continue
      const exp=internalBotUpdateExpiry.get(id)
      if(exp!==undefined){
        internalBotUpdateExpiry.delete(id)
        if(exp>=now)hit=true
      }
    }
    return hit
  }
  installBotRuntimeMessageFilter({
    ctx,
    createUserMessage,
    updateSourceKind:BOT_UPDATE_SOURCE_KIND,
    resolveUpdate:async({agent,rawText})=>{
      const sid=typeof agent?.session?.id==='string'&&agent.session.id!==''?agent.session.id:undefined
      const aid=typeof agent?.id==='string'&&agent.id!==''?agent.id:undefined
      const bot=(sid?latestBotsById.get(sid):undefined)??(aid?latestBotsById.get(aid):undefined)
      const isChiefTarget=Boolean(chief&&(sid===chief.id||sid===chief.sessionId||aid===chief.id||aid===chief.sessionId))
      const probe=bot??{id:sid??aid,sessionId:sid??aid}
      if(isMonitorBot(probe)||isReporterBot(probe))return {action:'suppress'}
      if(consumeInternalBotUpdate(sid,aid,bot?.id,bot?.sessionId))return {action:'suppress'}
      if(isChiefTarget)return buildBotProfileUpdatePrompt('chief',{rawText})
      if(isProjectBot(probe,projectBotsByAgentId))return buildBotProfileUpdatePrompt('project-bot',{rawText,botName:bot?.name})
      return buildBotProfileUpdatePrompt('subordinate-bot',{rawText,botName:bot?.name})
    },
  })
  await Promise.all([
    syncBotOrgRegistry(true).catch(()=>undefined),
    syncProjectBotsRegistry(true).catch(()=>undefined),
  ])
  const readRuntimeCatalog=async()=>{
    const catalog=await resolveRuntimeModelCatalog({llm:ctx.get('llm'),provider,discovered,fallbackModel:model})
    if(catalog.models.length>0)liveCatalogModels=catalog.models
    return catalog
  }
  const chiefTools=await pinBotTools(chief)
  bootStage='chief-update'
  await readRuntimeCatalog().catch(()=>undefined)
  const chiefMigratedModel=reconcileBotModelRef({currentModel:chief.model,provider,defaultModel:model,availableModels:liveCatalogModels})
  const chiefBootModel=chiefMigratedModel??chief.model??`${provider}/${model}`
  const chiefBootBareModel=bareModelOf(provider,chiefBootModel)??model
  if(chief.instructions!==instructions)markInternalBotUpdate(chief)
  await api('update-bot',{id:chief.id,model:chiefBootModel,instructions})
  chief.model=chiefBootModel
  chief.instructions=instructions
  if(role==='chief'&&process.env.AA_MONITOR_BOT!=='0'){
    bootStage='monitor-bot'
    const provisioned=await ensureMonitorBot({
      api,provider,defaultModel:chiefBootBareModel,monitorInstructions,workDir:process.cwd(),
      configuredBotId:monitorAgentId,configuredToken:monitorToken,
      hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,
      onBeforeCreate,onAfterCreate,onCreateFailed,
    }).catch(()=>{emit({type:'status',code:'E_DSH_MONITOR_PROVISION'});return undefined})
    if(provisioned){
      monitorAgentId=provisioned.monitorAgentId
      rememberBuiltinWorkerBot(provisioned.bot)
      if(provisioned.monitorToken&&monitorMcpConfig===undefined){
        monitorToken=provisioned.monitorToken
        monitorMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+monitorToken}}
      }
      if(isAgentLive(provisioned.bot?.sessionId??provisioned.bot?.id)){
        await pinBotTools(provisioned.bot).catch(()=>emit({type:'status',code:'E_DSH_MONITOR_POLICY'}))
      }
    }
  }
  if(role==='chief'&&process.env.AA_REPORTER_BOT!=='0'){
    bootStage='reporter-bot'
    const provisioned=await ensureReporterBot({
      api,provider,defaultModel:process.env.AA_REPORTER_MODEL||chiefBootBareModel,reporterInstructions,workDir:vault,
      configuredBotId:reporterAgentId,configuredToken:reporterToken,
      hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,
      onBeforeCreate,onAfterCreate,onCreateFailed,
    }).catch(()=>{emit({type:'status',code:'E_DSH_REPORTER_PROVISION'});return undefined})
    if(provisioned){
      reporterAgentId=provisioned.reporterAgentId
      rememberBuiltinWorkerBot(provisioned.bot)
      if(provisioned.reporterToken&&reporterMcpConfig===undefined){
        reporterToken=provisioned.reporterToken
        reporterMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+reporterToken}}
      }
      if(isAgentLive(provisioned.bot?.sessionId??provisioned.bot?.id)){
        await pinBotTools(provisioned.bot).catch(()=>emit({type:'status',code:'E_DSH_REPORTER_POLICY'}))
      }
    }
  }
  const toolNames=()=>chiefTools.toolNames
  let stopping=false
  const nativeFor=sid=>bindings.get(sid)?.sessionId??chiefId
  // Subagent channel ops: one bounded carrier per request (a stuck catalog read or continuation must not pin the IPC call
  // forever). `requestId` is the durable message identity and MUST be a UUID for the pinned DSH prompt.
  const SUBAGENT_TIMEOUT_MS=15000
  const bounded=()=>{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),SUBAGENT_TIMEOUT_MS);timer.unref?.();return{signal:controller.signal,done:()=>clearTimeout(timer)}}
  const isUuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  const syncLiveState=state=>{
    rememberLatestBots(state?.bots)
    for(const [platformSessionId,held] of bindings){if(held.pinned)continue;const bot=Object.values(state.bots??{}).find(b=>b.id===held.botId);if(bot?.sessionId&&bot.sessionId!==held.sessionId){held.sessionId=bot.sessionId;emit({type:'binding',platformSessionId,engineRef:held.sessionId,botId:held.botId})}}
    const fresh=new Map(pendingFromState(state).map(r=>[r.requestId,r]))
    for(const r of fresh.values())if(!requests.has(r.requestId))emit({type:'request-open',id:r.sessionId,request:r.body})
    for(const [id,r]of requests)if(!fresh.has(id))emit({type:'request-closed',id:r.sessionId,requestId:id})
    requests.clear();for(const [id,r]of fresh)requests.set(id,r)
    return state
  }
  // Fast single-flight state snapshot for pending-request hydration (`method === 'state'`) and pre-send
  // binding checks: only reads DS-Bot's local loopback state without Hub HTTP calls, bot-tool re-pinning,
  // or external MCP sync queue contention.
  let pendingStatePromise=null
  const readPendingState=()=>{
    if(pendingStatePromise)return pendingStatePromise
    pendingStatePromise=(async()=>{
      try{
        const state=await api('state',{locale:'zh'})
        return syncLiveState(state)
      }finally{
        pendingStatePromise=null
      }
    })()
    return pendingStatePromise
  }
  const lastAppliedRegistryPermission=new Map()
  const syncBotRegistryPermission=async(bot,regEntry,isChiefBot,liveAgentHint)=>{
    if(!bot)return
    const key=isChiefBot?'chief':bot.id
    const regPerm=regEntry?.permissionMode??'full'
    const rawRegModeId=typeof regEntry?.permissionModeId==='string'&&regEntry.permissionModeId.trim()!==''?regEntry.permissionModeId.trim():undefined
    const targetModeId=rawRegModeId??dshPresetForPermissionMode(regPerm)
    if(!targetModeId)return
    const sig=`${regPerm}:${targetModeId}`
    if(lastAppliedRegistryPermission.get(key)===sig)return
    // If registry hasn't returned an entry yet and this bot already received an explicit setting, don't clobber it.
    if(!regEntry&&lastAppliedRegistryPermission.has(key))return
    const sid=typeof bot.sessionId==='string'&&bot.sessionId!==''?bot.sessionId:bot.id
    const liveAgent=liveAgentHint??(sid?await resolveLiveAgent(ctx,sid).catch(()=>undefined):undefined)
    if(!liveAgent)return
    const curState=readDshModeState(ctx,liveAgent,{lockPermissions:false})
    const curModeId=curState?.modeId??readDshCurrentPreset(ctx,liveAgent)
    if(curModeId!==targetModeId){
      try{
        applyDshMode(ctx,liveAgent,{modeId:targetModeId,planMode:targetModeId==='plan'},{lockPermissions:false})
      }catch(err){
        console.error(JSON.stringify({level:'warn',code:'E_BOT_SYNC_PERMISSION_FAILED',botId:key,permissionMode:regPerm,permissionModeId:targetModeId,reason:err instanceof Error?err.message.slice(0,300):String(err).slice(0,300)}))
        return
      }
    }
    if(regEntry||!lastAppliedRegistryPermission.has(key))lastAppliedRegistryPermission.set(key,sig)
  }
  const deletedBotIds=new Set()
  const filterDeletedBots=bots=>{
    if(deletedBotIds.size===0||!bots)return bots
    if(Array.isArray(bots))return bots.filter(b=>!(b&&typeof b.id==='string'&&deletedBotIds.has(b.id)))
    if(typeof bots==='object'){
      const out={}
      for(const [k,b] of Object.entries(bots)){
        const id=typeof b?.id==='string'?b.id:k
        if(deletedBotIds.has(id))continue
        out[k]=b
      }
      return out
    }
    return bots
  }
  const lastAppliedBotPatchSig=new Map()
  const refresh=async()=>{
    await Promise.all([syncProjectBotsRegistry(false),syncBotOrgRegistry(false),syncBotRegistry(false)])
    const state=await api('state',{locale:'zh'})
    state.bots=filterDeletedBots(state.bots)
    const regBots=Array.isArray(botRegistrySnapshot?.bots)?botRegistrySnapshot.bots:[]
    const applyBotPatch=async(bot,botPatch)=>{
      if(Object.keys(botPatch).length===0){
        lastAppliedBotPatchSig.delete(bot.id)
        return
      }
      // Loop-breaker: if DS-Bot normalized or ignored a field on the previous pass (e.g. truncated name/role or
      // rejected color), never re-submit the exact same patch in a revision feedback storm.
      const patchSig=JSON.stringify(botPatch)
      if(lastAppliedBotPatchSig.get(bot.id)===patchSig)return
      lastAppliedBotPatchSig.set(bot.id,patchSig)
      const markIfPromptField=(p)=>{
        if(p.instructions!==undefined||p.role!==undefined||p.brief!==undefined||p.name!==undefined)markInternalBotUpdate(bot)
      }
      markIfPromptField(botPatch)
      try{
        await api('update-bot',{id:bot.id,...botPatch})
        Object.assign(bot,botPatch)
      }catch(error){
        const reason=error instanceof Error?error.message.slice(0,300):String(error).slice(0,300)
        if(botPatch.effort!==undefined){
          console.error(JSON.stringify({level:'warn',code:'E_BOT_SYNC_EFFORT_REFUSED',botId:bot.id,effort:botPatch.effort,reason}))
          const {effort:_dropped,...rest}=botPatch
          if(Object.keys(rest).length>0){
            try{
              markIfPromptField(rest)
              await api('update-bot',{id:bot.id,...rest})
              Object.assign(bot,rest)
            }catch(retryErr){
              console.error(JSON.stringify({level:'warn',code:'E_BOT_SYNC_UPDATE_FAILED',botId:bot.id,reason:retryErr instanceof Error?retryErr.message.slice(0,300):String(retryErr).slice(0,300)}))
            }
          }
          return
        }
        console.error(JSON.stringify({level:'warn',code:'E_BOT_SYNC_UPDATE_FAILED',botId:bot.id,reason}))
      }
    }
    for(const bot of Object.values(state.bots??{})){
      if(deletedBotIds.has(bot.id))continue
      const isChiefBot=bot.id===chief.id||bot.name==='Chief'
      const monitor=isMonitorBot(bot)
      const reporter=isReporterBot(bot)
      if(monitor||reporter)rememberBuiltinWorkerBot(bot)
      const projectBot=!isChiefBot&&!monitor&&!reporter&&isProjectBot(bot,projectBotsByAgentId)
      const customSubordinate=!isChiefBot&&!monitor&&!reporter&&!projectBot
      const regEntry=isChiefBot
        ? regBots.find(b=>b?.id==='chief')
        : (regBots.find(b=>b?.id===bot.id)
          ?? (monitor ? regBots.find(b=>b?.kind==='monitor') : undefined)
          ?? (reporter ? regBots.find(b=>b?.kind==='reporter') : undefined))
      const migratedModel=reconcileBotModelRef({currentModel:bot.model,provider,defaultModel:model,availableModels:liveCatalogModels})
      const botForReg=migratedModel!==undefined?{...bot,model:migratedModel}:bot
      if(customSubordinate){
        const botPatch={}
        if(migratedModel!==undefined)botPatch.model=migratedModel
        const subBase=roleInstructions('subordinate-bot',vault,buildBotOrgPromptMeta(bot,'custom'))
        if(!vaultConfigured.has(bot.id)||isLegacyChiefInstructions(bot.instructions)){
          const reconciled=reconcileSubordinateBotInstructions(bot.instructions,subBase,{role:extractBotDuty(bot)})
          if(reconciled.changed)botPatch.instructions=reconciled.instructions
          vaultConfigured.add(bot.id)
        }
        const regSync=reconcileBotFromRegistry({bot:botForReg,regEntry,provider,isChief:false,baseInstructions:subBase,availableModels:liveCatalogModels})
        if(regSync.changed)Object.assign(botPatch,regSync.patch)
        await applyBotPatch(bot,botPatch)
        if(isAgentLive(bot.sessionId??bot.id)){
          await pinBotTools(bot).catch(()=>emit({type:'status',code:'E_DSH_SUBORDINATE_BOT_TOOLS'}))
          await syncBotRegistryPermission(bot,regEntry,false)
        }
      }else{
        const botPatch={}
        if(migratedModel!==undefined)botPatch.model=migratedModel
        const targetInstructions=monitor?monitorInstructions:reporter?reporterInstructions:projectBot?roleInstructions('project-bot',vault,projectBotsByAgentId.get(bot.id)):instructions
        if(!vaultConfigured.has(bot.id)){
          if(!String(bot.instructions??'').includes(vault))botPatch.instructions=String(bot.instructions??'')+'\n'+targetInstructions
          vaultConfigured.add(bot.id)
        }
        // Built-in system workers (`monitor` / `reporter`) inherit Chief's model/effort (or their own registry override)
        // via `reconcileBotFromRegistry`, which strictly limits system-worker reconciliation to `model` and `effort`.
        const chiefLiveBareModel = bareModelOf(provider, chief?.model) ?? model
        const workerRegEntry = (monitor || reporter)
          ? (regEntry && regEntry.followChiefConfig !== true
              ? regEntry
              : {
                  kind: monitor ? 'monitor' : 'reporter',
                  model: (regEntry?.model && String(regEntry.model).trim()) ? regEntry.model : chiefLiveBareModel,
                  ...((regEntry?.effort && String(regEntry.effort).trim())
                    ? { effort: regEntry.effort }
                    : (chief?.effort ? { effort: chief.effort } : {})),
                })
          : regEntry
        const regSync=reconcileBotFromRegistry({bot:botForReg,regEntry:workerRegEntry,provider,isChief:isChiefBot,baseInstructions:targetInstructions,availableModels:liveCatalogModels})
        if(regSync.changed)Object.assign(botPatch,regSync.patch)
        await applyBotPatch(bot,botPatch)
        const live=isChiefBot||isAgentLive(bot.sessionId??bot.id)
        if(monitor){
          if(live)await pinBotTools(bot).catch(()=>emit({type:'status',code:'E_DSH_MONITOR_POLICY'}))
        }else if(reporter){
          if(live)await pinBotTools(bot).catch(()=>emit({type:'status',code:'E_DSH_REPORTER_POLICY'}))
        }else if(projectBot){
          if(live)await pinBotTools(bot).catch(()=>emit({type:'status',code:'E_DSH_PROJECT_BOT_POLICY'}))
        }else if(isChiefBot){
          // Ensure Chief keeps `mcp__anywhere__*` and its scoped Chief contract mounted after DS-Bot rotates to a fresh part.
          await pinBotTools(bot).catch(()=>emit({type:'status',code:'E_DSH_CHIEF_TOOLS'}))
          await syncBotRegistryPermission(bot,regEntry,true)
        }
      }
    }
    state.bots=filterDeletedBots(state.bots)
    void mcpSync.reconcileStateBots(state.bots).catch(()=>undefined)
    syncLiveState(state)
    emit({type:'runtime-state',state:{bots:state.bots,work:state.work,partsRunning:state.partsRunning}})
    return state
  }
  // Single-flight + dirty-bit refresh coalescing so SSE bursts and multi-session opens collapse into at most one follow-up pass.
  let refreshActive=null,refreshQueued=false
  const update=()=>{
    if(refreshActive){refreshQueued=true;return refreshActive}
    refreshActive=(async()=>{
      try{
        do{
          refreshQueued=false
          await refresh().catch(()=>emit({type:'status',code:'E_DSH_STATE_SYNC'}))
        }while(refreshQueued)
      }finally{
        refreshActive=null
      }
    })()
    return refreshActive
  }
  // DS-Bot persists the new Bot; the host mounts the platform tools on its agent scope and answers with
  // the identity the device node declares as a `server-bot` agent.
  const createBot=makeCreateBot({
    api,
    ensureBotTools:pinBotTools,
    refresh:update,
    provider,
    defaultModel:model,
    platformInstructions:instructions,
    buildSubordinateBotInstructions:input=>roleInstructions('subordinate-bot',vault,{botName:input?.name,role:input?.role}),
    projectBotInstructions,
    buildProjectBotInstructions:meta=>roleInstructions('project-bot',vault,meta),
    projectWorkDir:vault,
    workDir:process.cwd(),
    onBeforeCreate,
    onAfterCreate,
    onCreateFailed,
  })
  const feedAbort=new AbortController()
  const feed=async()=>{
    while(!feedAbort.signal.aborted){
      try{
        const r=await fetch(origin+'/api/bot/feed',{headers:{cookie},signal:feedAbort.signal})
        if(!r.ok||!r.body)throw new Error('E_DSH_FEED')
        const reader=r.body.getReader(),decoder=new TextDecoder();let buffer=''
        try{while(!feedAbort.signal.aborted){const v=await reader.read();if(v.done)break;buffer+=decoder.decode(v.value,{stream:true});let i;while((i=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,i);buffer=buffer.slice(i+2);if(/^event: (hello|revision|live|notice)\b/m.test(frame))void update()}if(buffer.length>1048576)throw new Error('E_DSH_FEED_SIZE')}}
        finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
      }catch{if(!feedAbort.signal.aborted)emit({type:'status',code:'E_DSH_FEED_RECONNECT'})}
      if(!feedAbort.signal.aborted)await new Promise(r=>setTimeout(r,500))
    }
  }
  // Lazy Bot hydration guard: because dormant non-Chief Bots are no longer eagerly hydrated in `refresh()` or passive
  // `open`, intercept `agent/created` (serial hook before first turn) so any Bot activated by DS-Bot (`message_bot`,
  // rooms, cron, or direct send) immediately receives its scoped policy, MCP tools, and registry permission preset.
  ctx.on('agent/created',async({agent})=>{
    const sid=typeof agent?.id==='string'&&agent.id!==''?agent.id:agent?.session?.id
    if(!sid||pinnedWorkerSessionIds.has(sid)||sid===chiefId||sid===chief?.id)return
    let bot=latestBotsById.get(sid)
    if(!bot){
      for(const b of latestBotsById.values()){
        if(b?.sessionId===sid||b?.id===sid){bot=b;break}
      }
    }
    if(!bot||deletedBotIds.has(bot.id))return
    const isChiefTarget=bot.id===chief?.id||bot.name==='Chief'
    await pinBotTools(bot).catch(()=>undefined)
    if(!isMonitorBot(bot)&&!isReporterBot(bot)&&!isProjectBot(bot,projectBotsByAgentId)){
      await syncBotRegistryPermission(bot,findRegistryBot(bot,isChiefTarget),isChiefTarget,agent).catch(()=>undefined)
    }
  })

  // Browser idle auto-close & global concurrency cap (full browser functionality preserved: profile & cookies stay on
  // disk via ds-bot's native close path and transparently re-open on the next browser_* tool call).
  const activeBrowsers=new Map()
  let browserSweepTimer=null
  const browserIdleMs=(()=>{
    const raw=process.env.AA_BROWSER_IDLE_MS
    if(raw!==undefined&&raw!==''){
      const n=Number.parseInt(raw,10)
      return Number.isFinite(n)&&n>0?Math.max(15_000,n):0
    }
    return 180_000
  })()
  const maxConcurrentBrowsers=(()=>{
    const raw=process.env.AA_MAX_BROWSERS
    if(raw!==undefined&&raw!==''){
      const n=Number.parseInt(raw,10)
      return Number.isFinite(n)&&n>0?n:0
    }
    if(process.platform==='linux'){
      let memMb=Math.floor(totalmem()/(1024*1024))
      for(const p of ['/sys/fs/cgroup/memory.max','/sys/fs/cgroup/memory/memory.limit_in_bytes']){
        try{const s=readFileSync(p,'utf8').trim();if(s&&s!=='max'){const lm=Math.floor(Number(s)/(1024*1024));if(Number.isFinite(lm)&&lm>=256&&lm<memMb)memMb=lm}}catch{}
      }
      return memMb<=3072?1:2
    }
    return 2
  })()
  const resolveBrowserBotId=exec=>{
    const sid=exec?.agent?.session?.header?.id??exec?.agent?.session?.id??exec?.agent?.id
    if(typeof sid!=='string'||sid==='')return undefined
    if(sid===chief?.id||sid===chief?.sessionId||sid===chiefId)return chief?.id
    const direct=latestBotsById.get(sid)
    if(direct?.id)return direct.id
    for(const held of bindings.values()){
      if(held?.sessionId===sid&&typeof held.botId==='string'&&held.botId!=='')return held.botId
    }
    return undefined
  }
  const closeIdleBotBrowser=async(botId)=>{
    const entry=activeBrowsers.get(botId)
    if(!entry||entry.inFlight>0||entry.closing)return false
    entry.closing=true
    try{
      const state=await api('state',{locale:'zh'}).catch(()=>undefined)
      // Never disturb a browser currently held by the user or waiting on a login/captcha handoff.
      if(state?.browserHolds&&state.browserHolds[botId])return false
      if(entry.inFlight>0)return false
      await api('browser-takeover',{botId}).catch(()=>undefined)
      await api('browser-give-back',{botId}).catch(()=>undefined)
      activeBrowsers.delete(botId)
      return true
    }finally{
      entry.closing=false
    }
  }
  const scheduleBrowserSweep=()=>{
    if(browserIdleMs<=0||browserSweepTimer||activeBrowsers.size===0)return
    browserSweepTimer=setInterval(()=>{
      if(stopping||activeBrowsers.size===0){
        clearInterval(browserSweepTimer);browserSweepTimer=null;return
      }
      const now=Date.now()
      for(const [bid,entry] of [...activeBrowsers]){
        if(entry.inFlight===0&&!entry.closing&&now-entry.lastUsedAt>=browserIdleMs){
          void closeIdleBotBrowser(bid)
        }
      }
    },Math.min(30_000,Math.max(5_000,Math.floor(browserIdleMs/3))))
    browserSweepTimer.unref?.()
  }
  if(browserCfg.plugin&&(browserIdleMs>0||maxConcurrentBrowsers>0)){
    ctx.on('tools/execute',async(exec,next)=>{
      if(typeof exec?.name!=='string'||!exec.name.startsWith('browser_'))return next()
      const bid=resolveBrowserBotId(exec)
      if(!bid)return next()
      let entry=activeBrowsers.get(bid)
      if(!entry){
        if(maxConcurrentBrowsers>0&&activeBrowsers.size>=maxConcurrentBrowsers){
          const candidates=[...activeBrowsers.entries()]
            .filter(([id,e])=>id!==bid&&e.inFlight===0&&!e.closing)
            .sort((a,b)=>a[1].lastUsedAt-b[1].lastUsedAt)
          for(const [victimId] of candidates){
            if(activeBrowsers.size<maxConcurrentBrowsers)break
            await closeIdleBotBrowser(victimId).catch(()=>undefined)
          }
        }
        entry={inFlight:0,lastUsedAt:Date.now(),closing:false}
        activeBrowsers.set(bid,entry)
      }
      entry.inFlight+=1
      entry.lastUsedAt=Date.now()
      try{
        return await next()
      }finally{
        entry.inFlight=Math.max(0,entry.inFlight-1)
        entry.lastUsedAt=Date.now()
        scheduleBrowserSweep()
      }
    })
  }

  ctx.on('subagent/start',info=>{const child=ctx.get('agents')?.get?.(info.id),parent=child?.session?.header?.parentSession;if(parent){childParents.set(info.id,parent);emit({type:'subagent-start',id:parent,childId:info.id,runId:info.runId,info})}})
  ctx.on('subagent/end',info=>{const parent=childParents.get(info.id);childParents.delete(info.id);if(parent)emit({type:'subagent-end',id:parent,childId:info.id,runId:info.runId,info})})
  process.on('message',async message=>{
    if(message?.type==='vault-observation-result'&&typeof message.requestId==='string'){
      const p=pendingObserve.get(message.requestId)
      if(p){clearTimeout(p.timer);pendingObserve.delete(message.requestId);p.resolve(message)}
      // A native Vault edit (e.g. Project Bot updating projects/<slug>/config.md or a Bot editing bots/org.md /
      // bots/<id>/profile.md) may have updated project config or bot org hierarchy: invalidate both registry caches
      // and refresh live Bot prompts & MCP tool defaults immediately.
      if(message.ok!==false&&Number(message.accepted??0)>0){projectBotsSyncedAt=0;botOrgSyncedAt=0;botRegistrySyncedAt=0;void update()}
      return
    }
    if(message?.type==='shutdown'){stopping=true;if(browserSweepTimer){clearInterval(browserSweepTimer);browserSweepTimer=null}feedAbort.abort();await mcpSync.close().catch(()=>undefined);await app.shutdown.shutdown(0);if(process.connected)process.disconnect();return}
    if(message?.type!=='request'||stopping)return
    try{
      let value;const p=message.params??{}
      // A stopped pinned worker session keeps a closed tombstone; every command on it must fail explicitly instead of
      // falling back to the Bot's permanent conversation (`stop` stays idempotent so a repeated stop is harmless).
      const heldBinding=typeof p.platformSessionId==='string'?bindings.get(p.platformSessionId):undefined
      if(heldBinding?.closed===true&&message.method!=='stop')throw Object.assign(new Error('E_SESSION_ARCHIVED'),{code:'E_SESSION_ARCHIVED'})
      if(message.method==='open'||message.method==='bind'){
        if(message.method==='open'&&p.worker===true){
          // Worker session: an EXTRA native session with its own isolated context, restricted tools, and pinned binding.
          // Routed by target bot: built-in 报告员 gets Vault-only write + report_deliver policy; 监控员 gets strict read-only.
          const workerState=await api('state',{locale:'zh'})
          const requestedBotId=p.botId??p.engineRef
          const targetReporter=selectReporterWorkerBot({bots:workerState?.bots,botId:requestedBotId,reporterAgentId})
          const useReporter=isReporterBot(targetReporter)&&shouldUseReporterWorker({requestedBotId,targetReporter,reporterAgentId})
          if(useReporter){
            const {sessionId:workerSessionId,agent:workerAgent}=await createMonitorWorkerSession({
              controller:ctx.get('sessionController'),
              sessionTitle:ctx.get('sessionTitle'),
              bot:targetReporter,
              title:p.title,
              cwd:p.cwd??vault,
              mcpClient,
              config:reporterMcpConfig,
              requiredTool:REPORTER_MCP_TOOL,
              mountTools:mountBotTools,
              workspaceRegistry:ctx.get('workspaceRegistry'),
              provisionToken:async agentId=>{
                const fetched=await provisionReporterBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId})
                if(fetched===undefined)return undefined
                reporterToken=fetched
                reporterMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+reporterToken}}
                return reporterMcpConfig
              },
            })
            enforceReporterPolicy({agent:workerAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,botId:targetReporter.id,contractText:buildReporterContractText(targetReporter)})
            const wantPlan=targetPlanFromParams(p)
            if(wantPlan!==undefined&&workerAgent)setPlanState(ctx,workerAgent,wantPlan)
            const planState=workerAgent?readPlanState(ctx,workerAgent):undefined
            const contextWindow=readSessionContextWindow(workerAgent,targetReporter.model??model)
            pinnedWorkerSessionIds.add(workerSessionId)
            bindings.set(p.platformSessionId,{sessionId:workerSessionId,botId:targetReporter.id,pinned:true})
            if(!ownSessionIds.includes(p.platformSessionId))ownSessionIds.push(p.platformSessionId)
            value={engineRef:workerSessionId,botId:targetReporter.id,...(planState!==undefined?{planMode:planState.active,modeId:planState.modeId}:{}),...(contextWindow!==undefined?{contextWindow}:{})}
            void update()
          }else{
            const workerBot=selectMonitorWorkerBot({bots:workerState?.bots,botId:requestedBotId,monitorAgentId})
            if(workerBot===undefined)throw Object.assign(new Error('E_DSH_MONITOR_BOT'),{code:'E_DSH_MONITOR_BOT'})
            const {sessionId:workerSessionId,agent:workerAgent}=await createMonitorWorkerSession({
              controller:ctx.get('sessionController'),
              sessionTitle:ctx.get('sessionTitle'),
              bot:workerBot,
              title:p.title,
              cwd:p.cwd,
              mcpClient,
              config:monitorMcpConfig,
              requiredTool:MONITOR_MCP_TOOL,
              mountTools:mountBotTools,
              workspaceRegistry:ctx.get('workspaceRegistry'),
              provisionToken:async agentId=>{
                const fetched=await provisionMonitorBotToken({hubUrl:chiefHubUrl,chiefToken:chiefAgentToken,agentId})
                if(fetched===undefined)return undefined
                monitorToken=fetched
                monitorMcpConfig={...mcpConfig,headers:{authorization:'Bearer '+monitorToken}}
                return monitorMcpConfig
              },
            })
            // Lock the NEW agent scope BEFORE its first turn: native read-only tools + read-only sandbox + monitor contract.
            enforceMonitorReadOnly({agent:workerAgent,rootTools:ctx.get('tools'),setSandboxMode,setApprovalPolicy:setBotApprovalPolicy,vault,contractText:buildMonitorContractText(workerBot)})
            const wantPlan=targetPlanFromParams(p)
            if(wantPlan!==undefined&&workerAgent)setPlanState(ctx,workerAgent,wantPlan)
            const planState=workerAgent?readPlanState(ctx,workerAgent):undefined
            const contextWindow=readSessionContextWindow(workerAgent,workerBot.model??model)
            pinnedWorkerSessionIds.add(workerSessionId)
            bindings.set(p.platformSessionId,{sessionId:workerSessionId,botId:workerBot.id,pinned:true})
            if(!ownSessionIds.includes(p.platformSessionId))ownSessionIds.push(p.platformSessionId)
            value={engineRef:workerSessionId,botId:workerBot.id,...(planState!==undefined?{planMode:planState.active,modeId:planState.modeId}:{}),...(contextWindow!==undefined?{contextWindow}:{})}
            void update()
          }
        }else{
        // A Bot named by the caller (botId, else engineRef matching id/sessionId/parts) binds to that
        // Bot; everything else keeps the existing Chief / device-Agent semantics.
        const unboundNew=bindings.size>0&&!bindings.has(p.platformSessionId)
        const explicit=p.botId!==undefined||p.engineRef!==undefined
        const bot=await resolveOpenBot({api,p,chief,role,needsState:role!=='chief'||unboundNew||explicit,provider,defaultModel:model,platformInstructions:roleInstructions('agent',vault)})
        const sessionId=bot.sessionId??bot.id
        bindings.set(p.platformSessionId,{sessionId,botId:bot.id,...(typeof bot.role==='string'?{botRole:bot.role}:{}),...(typeof bot.brief==='string'?{botBrief:bot.brief}:{}),...(typeof bot.name==='string'?{botName:bot.name}:{}),...(typeof bot.instructions==='string'&&bot.instructions.includes('职责：项目管家')?{isProjectBotHint:true}:{})})
        if(!ownSessionIds.includes(p.platformSessionId))ownSessionIds.push(p.platformSessionId)
        const isChiefOpen=bot.id===chief.id||bot.name==='Chief'
        const lockPermissions=isPolicyLockedBot(bot,bindings.get(p.platformSessionId))
        // Lazy hydration: passive `open`/`bind` of a dormant non-Chief Bot (e.g. startup eagerResume) binds its
        // routing without decompressing its entire `.zstd` history into RAM; `agent/created` and `send` pin tools
        // and policies synchronously before its first actual turn.
        if(!isChiefOpen&&!hasModeIntent(p)&&!isAgentLive(sessionId)){
          const contextWindow=lookupContextWindow(bot.model??p.model??model)
          value={engineRef:sessionId,botId:bot.id,...(contextWindow!==undefined?{contextWindow}:{})};botRegistrySyncedAt=0;void update()
        }else{
          // A Bot bound to a platform session must have the platform tools, even when the Bind happens in
          // a later host process (idempotent for the Chief and for a Bot created by `bot.create`).
          const mounted=await pinBotTools(bot)
          const agent=mounted?.agent??(await resolveLiveAgent(ctx,sessionId).catch(()=>undefined))
          const running=Boolean(
            (typeof agent?.isRunning==='function'?agent.isRunning():undefined)
            ??(typeof agent?.state==='function'?agent.state()==='running':undefined)
            ??agent?.running,
          )
          if(agent&&hasModeIntent(p)){
            const applied=applyDshMode(ctx,agent,p,{lockPermissions})
            const appliedPerm=applied?permissionModeForDshPreset(applied.modeId):undefined
            if(!lockPermissions&&appliedPerm)lastAppliedRegistryPermission.set(isChiefOpen?'chief':bot.id,appliedPerm)
          }else if(agent&&!lockPermissions){
            await syncBotRegistryPermission(bot,findRegistryBot(bot,isChiefOpen),isChiefOpen,agent)
          }
          const modeState=agent?readDshModeState(ctx,agent,{lockPermissions}):undefined
          const contextWindow=readSessionContextWindow(agent,bot.model??p.model??model)
          value={engineRef:sessionId,botId:bot.id,...(running?{running:true}:{}),...(modeState!==undefined?{planMode:modeState.active,modeId:modeState.modeId}:{}),...(contextWindow!==undefined?{contextWindow}:{})};botRegistrySyncedAt=0;void update()
        }
        }
      }else if(message.method==='models'){
        // Catalog for the UI: every model the provider advertises (with real live reasoning effort levels from
        // `ctx.get('llm')`), the current Bot's own model/effort, and whether an in-place switch is supported.
        const held=bindings.get(p.platformSessionId)
        const [state,runtimeCat]=await Promise.all([api('state',{locale:'zh'}),readRuntimeCatalog()])
        const bot=selectBot({bots:state.bots,chief,binding:held,botId:p.botId,engineRef:p.engineRef})
        value={models:runtimeCat.models.map(m=>({id:String(m.id),name:String(m.name??m.id),...(Number.isFinite(m.contextWindow)&&m.contextWindow>0?{contextWindow:Math.round(m.contextWindow)}:{}),...(Array.isArray(m.efforts)&&m.efforts.length?{efforts:m.efforts.map(e=>({id:String(e.id),name:String(e.name??e.id)}))}:{}),...(typeof m.defaultEffort==='string'?{defaultEffort:m.defaultEffort}:{})})),...(bot&&bareModel(bot.model)?{model:bareModel(bot.model)}:{}),...(bot&&typeof bot.effort==='string'?{effort:bot.effort}:{}),canSwitch:true,source:runtimeCat.source}
      }else if(message.method==='configure'){
        let selectedBot
        if(p.botId!==undefined||p.engineRef!==undefined){
          const state=await api('state',{locale:'zh'})
          selectedBot=selectBot({bots:state.bots,chief,binding:bindings.get(p.platformSessionId),botId:p.botId,engineRef:p.engineRef})
        }else if(p.platformSessionId){
          const held=bindings.get(p.platformSessionId)
          if(held?.botId)selectedBot={id:held.botId,sessionId:held.sessionId}
        }
        const botId=selectedBot?.id??chief?.id
        if(!botId)throw new Error('E_CHIEF_NO_BOT')
        const patch={...(p.model!==undefined?{model:p.model===null?`${provider}/${model}`:`${provider}/${p.model}`}:{}),...(p.effort!==undefined?{effort:p.effort}:{})}
        let nextVal={}
        if(Object.keys(patch).length>0){
          await api('update-bot',{id:botId,...patch})
          if(botId===chief?.id){
            if(patch.model!==undefined)chief.model=patch.model
            if(patch.effort!==undefined){
              if(patch.effort===null)delete chief.effort
              else chief.effort=patch.effort
            }
          }
          const held=bindings.get(p.platformSessionId)
          const cw=p.model!==undefined?lookupContextWindow(p.model===null?model:p.model):undefined
          if(held&&p.model)emit({type:'binding',platformSessionId:p.platformSessionId,engineRef:held.sessionId,botId:held.botId,...(cw!==undefined?{contextWindow:cw}:{})})
          nextVal={...(p.model?{model:p.model}:{}),...(p.effort!==undefined?{effort:p.effort}:{}),...(cw!==undefined?{contextWindow:cw}:{})}
          void update()
        }
        const permPreset=p.modeId===undefined&&p.planMode===undefined?dshPresetForPermissionMode(p.permissionMode):undefined
        if(hasModeIntent(p)||permPreset!==undefined){
          const targetSessionId=resolveConfigureTargetSessionId({bindings,platformSessionId:p.platformSessionId,selectedBot,chiefId})
          const agent=await resolveLiveAgent(ctx,targetSessionId)
          if(agent){
            const held=bindings.get(p.platformSessionId)
            const lockPermissions=isPolicyLockedBot(selectedBot??{id:botId,sessionId:targetSessionId},held)
            const applied=applyDshMode(ctx,agent,permPreset!==undefined?{...p,modeId:permPreset}:p,{lockPermissions})
            if(applied!==undefined){
              const appliedPerm=p.permissionMode??permissionModeForDshPreset(applied.modeId)
              if(!lockPermissions&&appliedPerm){
                lastAppliedRegistryPermission.set(botId===chief?.id?'chief':botId,appliedPerm)
              }
              nextVal={...nextVal,planMode:applied.planMode,modeId:applied.modeId,...(appliedPerm?{permissionMode:appliedPerm}:{}),...(applied.hotSwitched?{hotSwitched:true}:{})}
            }
          }
        }
        value=nextVal
      }else if(message.method==='bot.create')value=await createBot(p)
      else if(message.method==='bot.delete'){
        const agentId=String(p.agentId??'')
        if(agentId==='')throw Object.assign(new Error('E_VALIDATION'),{code:'E_VALIDATION'})
        const targetBot=latestBotsById.get(agentId)??{id:agentId,sessionId:agentId}
        if(isMonitorBot(targetBot))throw Object.assign(new Error('E_BOT_MONITOR'),{code:'E_CONFLICT'})
        if(isReporterBot(targetBot))throw Object.assign(new Error('E_BOT_REPORTER'),{code:'E_CONFLICT'})
        deletedBotIds.add(agentId)
        try{await api('delete-bot',{id:agentId})}
        catch(error){
          const reason=error instanceof Error?error.message:String(error)
          if(/Unknown Bot/i.test(reason))throw Object.assign(new Error('E_NOT_FOUND'),{code:'E_NOT_FOUND'})
          deletedBotIds.delete(agentId)
          if(/Main Bot cannot be deleted/i.test(reason))throw Object.assign(new Error('E_BOT_MAIN'),{code:'E_CONFLICT'})
          throw error
        }
        projectBotsByAgentId.delete(agentId)
        projectMcpConfigs.delete(agentId)
        customBotMcpConfigs.delete(agentId)
        createdBotMetaById.delete(agentId)
        latestBotsById.delete(agentId)
        vaultConfigured.delete(agentId)
        lastAppliedBotPatchSig.delete(agentId)
        lastAppliedRegistryPermission.delete(agentId)
        internalBotUpdateExpiry.delete(agentId)
        activeBrowsers.delete(agentId)
        await mcpSync.unmountBot(agentId).catch(()=>undefined)
        void update()
        value={deleted:true}
      }
      else if(message.method==='mcp.sync')value=await mcpSync.handleSync(p)
      else if(message.method==='mcp.status')value=mcpSync.getStatus()
      else if(message.method==='commands.list'){
        const sessionId=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId)?.sessionId:undefined
        const isBotChat=heldBinding?.pinned!==true
        const targetBotId=p.botId??heldBinding?.botId??p.engineRef
        if(targetBotId&&targetBotId!==chief?.id&&!projectBotsByAgentId.has(targetBotId)){
          await syncProjectBotsRegistry(false).catch(()=>undefined)
        }
        const lockPermissions=isPolicyLockedBot(targetBotId?{id:targetBotId,sessionId}:undefined,heldBinding)
        value=await listDshCommands({ctx,sessionId,cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),isBotChat,lockPermissions})
      }else if(message.method==='skills.list'){
        const sessionId=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId)?.sessionId:undefined
        value=await listDshSkills({ctx,sessionId,cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd()})
      }else if(message.method==='plan.get'){
        const sessionId=nativeFor(p.platformSessionId)
        const agent=await resolveLiveAgent(ctx,sessionId)
        const lockPermissions=isPolicyLockedBot(undefined,heldBinding)
        const modeState=agent?readDshModeState(ctx,agent,{lockPermissions}):undefined
        value=modeState?{active:modeState.active,...(modeState.loggedActive!==undefined?{loggedActive:modeState.loggedActive}:{}),...(modeState.pending!==undefined?{pending:modeState.pending}:{}),modeId:modeState.modeId}:{active:false,modeId:'default'}
      }else if(message.method==='plan.set'){
        const sessionId=nativeFor(p.platformSessionId)
        const agent=await resolveLiveAgent(ctx,sessionId)
        if(!agent)throw Object.assign(new Error('E_DSH_SESSION_NOT_FOUND'),{code:'E_DSH_SESSION_NOT_FOUND'})
        const appliedPlan=setPlanState(ctx,agent,Boolean(p.active))
        if(!appliedPlan)throw Object.assign(new Error('E_DSH_PLAN_UNAVAILABLE'),{code:'E_DSH_PLAN_UNAVAILABLE'})
        const lockPermissions=isPolicyLockedBot(undefined,heldBinding)
        const modeState=readDshModeState(ctx,agent,{lockPermissions})
        value={...appliedPlan,...(modeState?.modeId?{modeId:modeState.modeId}:{})}
      }else if(message.method==='commands.execute'){
        const sessionId=nativeFor(p.platformSessionId)
        const isBotChat=heldBinding?.pinned!==true
        const lockPermissions=isPolicyLockedBot(p.botId?{id:p.botId,sessionId}:undefined,heldBinding)
        const agent=await resolveLiveAgent(ctx,sessionId)
        value=await executeDshCommand({
          ctx,
          agent,
          sessionId,
          command:p.command,
          args:p.args,
          attachments:p.attachments,
          cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),
          isBotChat,
          lockPermissions,
          dispatchPrompt:async(line,atts)=>{
            if(Array.isArray(atts)&&atts.length>0){
              if(!heldBinding?.pinned)await readPendingState().catch(()=>{})
              const liveSid=nativeFor(p.platformSessionId)
              await sendPromptWithAttachments({ctx,controller:ctx.get('sessionController'),sessionId:liveSid,requestId:p.inputId||randomUUID(),text:line,attachments:atts})
            }else{
              await api('send',{sessionId:nativeFor(p.platformSessionId),text:line})
            }
          },
        })
      }
      else if(message.method==='send'){
        const sessionId=nativeFor(p.platformSessionId)
        if(heldBinding?.pinned!==true&&typeof heldBinding?.botId==='string'&&heldBinding.botId!==chief?.id&&!isMonitorBot({id:heldBinding.botId,sessionId})&&!isReporterBot({id:heldBinding.botId,sessionId})){
          let projBot=isProjectBot(heldBinding,projectBotsByAgentId)
          if(!projBot){
            await syncProjectBotsRegistry(false).catch(()=>undefined)
            projBot=isProjectBot(heldBinding,projectBotsByAgentId)
          }
          if(projBot){
            // Respect the 2s TTL cache when the Project Bot is already known (vault edits invalidate immediately)
            // instead of blocking every single turn/queued flush on a forced Hub HTTP round-trip.
            await Promise.all([syncProjectBotsRegistry(!projectBotsByAgentId.has(heldBinding.botId)).catch(()=>undefined),syncBotOrgRegistry(false).catch(()=>undefined)])
            const meta=projectBotsByAgentId.get(heldBinding.botId)
            await pinBotTools({id:heldBinding.botId,sessionId,name:meta?.botName??heldBinding.botName,role:heldBinding.botRole,brief:heldBinding.botBrief??'项目管家',instructions:heldBinding.isProjectBotHint?'职责：项目管家':undefined}).catch(()=>emit({type:'status',code:'E_DSH_PROJECT_BOT_POLICY'}))
          }else{
            await syncBotOrgRegistry(false).catch(()=>undefined)
            await pinBotTools({id:heldBinding.botId,sessionId,name:heldBinding.botName,role:heldBinding.botRole,brief:heldBinding.botBrief}).catch(()=>emit({type:'status',code:'E_DSH_SUBORDINATE_BOT_TOOLS'}))
          }
        }else if(heldBinding?.pinned!==true&&(!heldBinding?.botId||heldBinding.botId===chief?.id)){
          await pinBotTools({id:chief.id,sessionId,name:chief.name}).catch(()=>emit({type:'status',code:'E_DSH_CHIEF_TOOLS'}))
        }
        const isBotChat=heldBinding?.pinned!==true
        const isAutomationOrigin=Boolean(p.origin&&typeof p.origin==='object'&&p.origin.kind&&p.origin.kind!=='user')
        const automationSource=isAutomationOrigin&&typeof p.origin.source==='string'?p.origin.source:''
        const isWakeOrDailyAutomation=p.hidden===true||(isAutomationOrigin&&(automationSource==='daily_digest'||automationSource==='anywhere-daily-digest'||automationSource.startsWith('wake:')||automationSource.startsWith('report_handoff')))
        const parsed=isAutomationOrigin?null:parseSlashInput(p.text??'')
        let handledCmd
        if(parsed){
          if(isBotChat&&parsed.name==='goal'){
            handledCmd={handledAsCommand:true,ok:false,handled:true,command:'goal',error:'/goal is not available in Bot chats'}
          }else{
            const agent=await resolveLiveAgent(ctx,sessionId).catch(()=>undefined)
            const cmdService=agent?resolvePresetService(ctx,agent,'commands'):undefined
            if(agent&&cmdService?.find?.(agent,parsed.name)){
              const lockPermissions=isPolicyLockedBot(undefined,heldBinding)
              const cmdRes=await executeDshCommand({
                ctx,
                agent,
                sessionId,
                command:parsed.name,
                args:parsed.rawInput,
                attachments:p.attachments,
                cwd:typeof p.cwd==='string'&&p.cwd!==''?p.cwd:process.cwd(),
                isBotChat,
                lockPermissions,
              })
              handledCmd={handledAsCommand:true,...cmdRes}
            }
          }
        }
        if(handledCmd){
          value=handledCmd
        }else if(Array.isArray(p.attachments)&&p.attachments.length>0){
          if(!heldBinding?.pinned)await readPendingState().catch(()=>{})
          const liveSid=nativeFor(p.platformSessionId)
          value=await sendPromptWithAttachments({
            ctx,
            controller:ctx.get('sessionController'),
            sessionId:liveSid,
            requestId:p.inputId||randomUUID(),
            text:p.text??'',
            attachments:p.attachments,
          })
        }else if(isWakeOrDailyAutomation){
          if(!heldBinding?.pinned)await readPendingState().catch(()=>{})
          const liveSid=nativeFor(p.platformSessionId)
          const controller=ctx.get('sessionController')
          const resolved=controller?await controller.resolveAgent(liveSid).catch(()=>undefined):undefined
          const agent=resolved&&'agent' in resolved?resolved.agent:undefined
          if(agent&&typeof agent.followup==='function'){
            const llm=await import('@deepseek-ai/dsh-llm').catch(()=>undefined)
            const anywhereKind=p.hidden===true?'anywhere-daily-digest':'anywhere-event'
            const source={
              kind:'bot',
              role:'anywhere-wake',
              anywhereKind,
              ...(p.origin?{anywhereOrigin:p.origin}:{}),
              ...(typeof p.inputId==='string'&&p.inputId!==''?{anywhereInputId:p.inputId}:{}),
              form:'notice',
              summary:String(p.text??'').split('\n')[0]?.slice(0,120)||anywhereKind,
            }
            const msg=llm?.createUserMessage
              ? llm.createUserMessage({content:[{type:'text',text:p.text??''}],source})
              : {role:'user',content:[{type:'text',text:p.text??''}],source}
            agent.followup(msg)
            const sessionsSvc=ctx.get('sessions')
            if(typeof sessionsSvc?.flush==='function'&&agent.session){
              let flushTimer
              await Promise.race([
                sessionsSvc.flush(agent.session).catch(()=>undefined),
                new Promise(resolve=>{flushTimer=setTimeout(resolve,5000);flushTimer.unref?.()}),
              ]).finally(()=>{if(flushTimer)clearTimeout(flushTimer)})
            }
            value={sent:true,via:'followup'}
          }else{
            value=await api('send',{sessionId:liveSid,text:p.text})
          }
        }else{
          value=await api('send',{sessionId,text:p.text})
        }
      }
      else if(message.method==='vault-feedback'){
        const controller=ctx.get('sessionController')
        const resolved=controller?await controller.resolveAgent(nativeFor(p.platformSessionId)):undefined
        const agent=resolved&&'agent' in resolved?resolved.agent:undefined
        if(agent&&typeof agent.followup==='function'&&typeof p.text==='string'&&p.text.trim()!==''){
          const llm=await import('@deepseek-ai/dsh-llm').catch(()=>undefined)
          const msg=llm?.createUserMessage
            ? llm.createUserMessage({content:[{type:'text',text:p.text}],source:{kind:'anywhere-vault-feedback',form:'notice',summary:'Vault validation feedback'}})
            : {role:'user',content:[{type:'text',text:p.text}],source:{kind:'anywhere-vault-feedback',form:'notice',summary:'Vault validation feedback'}}
          agent.followup(msg)
          value={injected:true}
        }else value={injected:false}
      }
      else if(message.method==='answer'){
        const r=requests.get(p.requestId)
        if(!r||r.sessionId!==nativeFor(p.platformSessionId))value=false
        else{
          if(r.body.requestKind==='question'){
            value=p.input?.decision==='deny'&&!p.input?.answers
              ? await api('dismiss-question',{sessionId:r.sessionId})
              : await api('answer-question',{sessionId:r.sessionId,questionId:r.requestId,answer:questionAnswer(r,p.input)})
          }else{
            value=await api('approval-answer',{id:r.requestId,choice:p.input?.decision==='deny'?'reject':'allow'})
          }
          requests.delete(r.requestId)
        }
      }else if(message.method==='stop'){
        const held=bindings.get(p.platformSessionId)
        if(held?.pinned===true){
          // A pinned worker binding: archive THIS native session (stopping its window work) and keep a closed
          // tombstone. The monitor Bot's permanent conversation is never stopped.
          if(held.closed!==true){
            await closePinnedWorkerSession({held,workspaceRegistry:ctx.get('workspaceRegistry'),controller:ctx.get('sessionController'),agents:ctx.get('agents'),rootCtx:ctx})
            pinnedWorkerSessionIds.delete(held.sessionId)
            const ownIdx=ownSessionIds.indexOf(p.platformSessionId)
            if(ownIdx>=0)ownSessionIds.splice(ownIdx,1)
            rememberClosedBinding(bindings,p.platformSessionId,held)
          }
          value={archived:true,closed:true}
        }else{
          const stopRes=await api('stop-chat',{botId:held?.botId??chief.id})
          const liveSid=held?.sessionId??nativeFor(p.platformSessionId)
          const agent=liveSid?await resolveLiveAgent(ctx,liveSid).catch(()=>undefined):undefined
          const stillRunning=Boolean(
            (typeof agent?.isRunning==='function'?agent.isRunning():undefined)
            ??(typeof agent?.state==='function'?agent.state()==='running':undefined)
            ??agent?.running,
          )
          value={...(stopRes&&typeof stopRes==='object'&&!Array.isArray(stopRes)?stopRes:{}),running:stillRunning}
        }
      }
      else if(message.method==='ask.side'){
        const boundSid=typeof p.platformSessionId==='string'&&p.platformSessionId!==''?bindings.get(p.platformSessionId)?.sessionId:undefined
        const targetSid=boundSid||(typeof p.engineRef==='string'&&p.engineRef!==''?p.engineRef:undefined)
        value=await askDshSideQuestion({
          ctx,
          sessionId:targetSid,
          question:p.question,
          timeoutMs:p.timeoutMs,
          maxReplyChars:p.maxReplyChars,
        })
      }
      else if(message.method==='state')value=await readPendingState()
      // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ──────────────────────────────────────
      // The catalog is the pinned DSH subagent service's durable descendant walk. The service is optional in a profile:
      // when it is absent the read op answers `supported:false` instead of failing (the UI then degrades).
      else if(message.method==='subagents.list'){
        const subagents=ctx.get('subagents')
        if(!subagents||typeof subagents.listDescendants!=='function')value={supported:false,subagents:[]}
        else{
          const carrier=bounded()
          try{const rows=await subagents.listDescendants(nativeFor(p.platformSessionId),carrier.signal);value={supported:true,subagents:mapSubagentDescendants(rows)}}
          catch{throw Object.assign(new Error('the runtime cannot list subagents'),{code:'E_SUBAGENT_UNAVAILABLE'})}
          finally{carrier.done()}
        }
      }
      // Continue one `continuable` direct child through the live parent Agent. The host's own error code is mapped to the
      // platform's stable code (not-resumable / delivery-unavailable); anything else is E_INTERNAL.
      else if(message.method==='subagents.prompt'){
        const subagents=ctx.get('subagents')
        if(!subagents||typeof subagents.prompt!=='function')throw subagentHostError({code:'subagent/service-unavailable'})
        const requestId=isUuid(p.requestId)?p.requestId:randomUUID()
        const carrier=bounded()
        try{
          const receipt=await subagents.prompt(buildSubagentPromptRequest({parentSessionId:nativeFor(p.platformSessionId),childSessionId:p.childSessionId,text:p.text,delivery:p.delivery,requestId}),carrier.signal)
          value=receipt&&typeof receipt.messageId==='string'?{messageId:receipt.messageId}:{}
        }catch(error){throw subagentHostError(error)}
        finally{carrier.done()}
      }
      else throw new Error('unknown DSH command')
      emit({type:'response',id:message.id,value})
    }catch(error){
      // Structured, payload-free diagnostics: the journal keeps the full reason; platform-known codes carry their message/details.
      const errMsg=error instanceof Error?error.message.slice(0,300):String(error).slice(0,300)
      const errDetails=error!==null&&typeof error==='object'&&error.details!==null&&typeof error.details==='object'&&!Array.isArray(error.details)?error.details:undefined
      console.error(JSON.stringify({level:'error',code:'E_CHIEF_COMMAND_FAILED',method:message.method,name:error instanceof Error?error.name:'Error',reason:errMsg,...(errDetails?{details:errDetails}:{})}))
      // A runtime-level, platform-known code (E_CONFLICT for a duplicate Bot name, E_VALIDATION for DS-Bot refusal,
      // E_SESSION_NOT_FOUND / E_INPUT_REJECTED for mapped DSH RemoteErrors) travels to the hub as-is.
      const code = mapDshCommandErrorCode(error, 'E_CHIEF_COMMAND_FAILED')
      emit({type:'response',id:message.id,error:code,...(code!=='E_CHIEF_COMMAND_FAILED'&&errMsg&&errMsg!==code?{errorMessage:errMsg}:{}),...(code!=='E_CHIEF_COMMAND_FAILED'&&errDetails?{errorDetails:errDetails}:{})})
    }
  })
  bootStage='first-refresh'
  void feed();const initialState=await refresh()
  const shutdown=()=>{if(browserSweepTimer){clearInterval(browserSweepTimer);browserSweepTimer=null}feedAbort.abort();void mcpSync.close().catch(()=>undefined).finally(()=>void app.shutdown.shutdown(0))}
  process.once('disconnect',shutdown);process.once('SIGTERM',shutdown)
  // Bots beyond the Chief are advertised here as well as in every `runtime-state`, so a restarted device
  // node can declare them from the boot handshake (DS-Bot keeps them in its own state).
  emit({type:'ready',chiefId,model,provider,role,bots:Object.values(initialState?.bots??{}).map(b=>{const duty=extractBotDuty(b);return {id:b.id,name:b.name,role:b.role,...(duty!==undefined?{brief:duty}:{}),model:bareModel(b.model),effort:b.effort,sessionId:b.sessionId}}),mcpTools:toolNames().filter(n=>n.startsWith('mcp__anywhere__'))})
}catch(error){
  emit({type:'fatal',code:'E_CHIEF_BOOT',stage:bootStage})
  console.error(JSON.stringify({level:'error',code:'E_CHIEF_BOOT_DETAIL',stage:bootStage,message:error instanceof Error?error.message:String(error)}))
  await runningApp?.shutdown.shutdown(1);process.exitCode=1;if(process.connected)process.disconnect()
}
