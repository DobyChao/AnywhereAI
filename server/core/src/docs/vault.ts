/** Ordinary Markdown workspace around the validated commit pipeline. Own work.
 * Accepted content is mirrored atomically; unaccepted edits stay on disk with
 * structured diagnostics. Filesystem events never acquire human permissions. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { mkdir,readFile,writeFile,rename,unlink,rmdir,readdir,lstat,open,realpath,chmod } from 'node:fs/promises'
import { resolve,join,dirname,relative,isAbsolute,sep } from 'node:path'
import { createHash,randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isBuiltinMonitorBotName, isBuiltinReporterBotName, ProtocolError } from '@anywhereai/protocol'
import { isGuidePath,guideHash,merge3,isHtmlDocPath,projectConfigDocPath,projectDirOf,vaultDiskPathOf } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore } from '../store/sessions.ts'
import { commit,registerDocMirror,type DocDeps } from './commit.ts'
import { assetResolutionCandidates,DOC_ASSET_MAX_BYTES,isVaultAssetPath,registerAssetMirror,type AssetMirrorEvent,type DocAssetStore } from './assets.ts'
import { createFolder, isValidFolderPath, listFolders, registerFolderMirror } from './folders.ts'
import { AGENT_VISIBLE_DOC_SQL, getDoc } from './query.ts'
import { readRevisionBody } from './history.ts'
import { markGuideRead } from './guides.ts'
import { isSealedPath, type DocWriter } from './paths.ts'
import { DocPath,type CommitResult } from './types.ts'
import { startVaultWatcher,type VaultWatcherHandle } from './vault-watch.ts'

const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_OBSERVE_ATTEMPTS = 5
/** A disk body the pipeline rejected is not re-committed on every 250 ms scan; it is retried after this delay
 * (e.g. once a guide receipt lands), immediately when the file or its Core revision changes. */
const REJECTED_RETRY_MS = 30_000
const FS_CONCURRENCY = 16
/** Scan scheduling. With a recursive fs watcher, a debounced scan runs right after disk events and the fallback poll
 * only covers missed events (backing off while idle); without one the poll stays fast. Previously every 250 ms
 * walked the whole tree and lstat'ed every document even when nothing changed. */
const WATCH_DEBOUNCE_MS = 80
const POLL_WATCHED = { minMs: 2_000, maxMs: 10_000 }
const POLL_UNWATCHED = { minMs: 500, maxMs: 2_000 }
const ASSET_MISS_TTL_MS = 5_000
const statStamp=(st:{ino:bigint;size:bigint;mtimeNs:bigint;ctimeNs:bigint}):string=>`${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
/** Guard against coarse-granularity filesystems (1ms/1s mtime) for racily clean rapid edits. */
const isStampTrustworthy=(st:{mtimeNs:bigint},nowMs:number):boolean=>{
  if(st.mtimeNs%1_000_000n!==0n)return true
  return nowMs-Number(st.mtimeNs/1_000_000n)>=1_500
}
async function runPool<T>(items:readonly T[],concurrency:number,fn:(item:T)=>Promise<void>):Promise<void>{
  if(items.length===0)return
  if(items.length===1||concurrency<=1){for(const item of items)await fn(item);return}
  let idx=0
  const workers=Math.min(concurrency,items.length)
  await Promise.all(Array.from({length:workers},async()=>{
    while(true){
      const cur=idx++
      if(cur>=items.length)return
      await fn(items[cur]!)
    }
  }))
}
interface Accepted {revision:number;hash:string;session:string;stamp?:string}
interface Claim {sessionId:string;bodyHash:string}
interface Issue {path:string;code:string;issues?:unknown;message?:string}
export type ObserveCommitResult = CommitResult & { merged?: boolean; mergedBody?: string }
export const VaultObservation=z.object({
  sessionId:z.string().min(1).max(200),
  reads:z.array(z.object({path:DocPath,body:z.string().max(1000000)})).max(100).default([]),
  writes:z.array(z.object({
    path:DocPath,
    body:z.string().max(1000000),
    base_revision:z.number().int().min(0).optional(),
    base_body_hash:z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    base_body:z.string().max(1000000).optional(),
  })).max(100).default([]),
})

export class MarkdownVault {
  root:string
  private accepted=new Map<string,Accepted>()
  private claims=new Map<string,Claim>()
  private rejectedBodies=new Map<string,{hash:string;sessionId:string;at:number}>()
  private issues=new Map<string,Issue>()
  private stateDirty=false
  private knownDbFolders=new Set<string>()
  private foldersLoaded=false
  private timer:ReturnType<typeof setTimeout>|undefined
  private watcher:VaultWatcherHandle|undefined
  /** Bumped on every relevant fs event; lets negative caches know the tree may have changed. */
  private fsEventGen=0
  /** Bumped on every state mutation; a scan that leaves it unchanged found nothing. */
  private mutations=0
  private idleScans=0
  private assetMisses=new Map<string,{gen:number;at:number}>()
  private job:Promise<void>=Promise.resolve()
  private scanQueued=false
  private inScan=false
  private inObserve=false
  private opContext=new AsyncLocalStorage<boolean>()
  private pendingSyncAll=false
  private pendingSyncPaths=new Set<string>()
  private off:()=>void=()=>{}
  private offFolders:()=>void=()=>{}
  private offAssets:()=>void=()=>{}
  private assetStamps=new Map<string,string>()
  private closing=false
  private db:Db;private log:Log;private store:SessionStore;private tokenize:((s:string)=>string)|undefined;private assetStore:DocAssetStore|undefined
  /** P2-2: notified after a native/observer write is accepted (path + revision), never for DB→disk mirroring. */
  onCommitted:((path:string,revision:number)=>void)|undefined
  /** Awaited after native/observer/disk-scan writes commit, before returning observation results. */
  onAfterObserve:((paths:string[])=>Promise<void>|void)|undefined
  constructor(db:Db,root:string,log:Log,store:SessionStore,tokenize?: (s:string)=>string,assetStore?:DocAssetStore) {this.root=resolve(root);this.db=db;this.log=log;this.store=store;this.tokenize=tokenize;this.assetStore=assetStore}
  private setAccepted(path:string,next:Accepted):void{
    const prev=this.accepted.get(path)
    if(prev&&prev.revision===next.revision&&prev.hash===next.hash&&prev.session===next.session&&prev.stamp===next.stamp)return
    this.accepted.set(path,next)
    this.stateDirty=true;this.mutations++
  }
  private deleteAccepted(path:string):void{
    if(this.accepted.delete(path))this.stateDirty=true;this.mutations++
  }
  private setIssue(path:string,next:Issue):void{
    const prev=this.issues.get(path)
    if(prev&&prev.code===next.code&&prev.message===next.message&&(prev.issues===next.issues||JSON.stringify(prev.issues)===JSON.stringify(next.issues)))return
    this.issues.set(path,next)
    this.stateDirty=true;this.mutations++
  }
  private deleteIssue(path:string):void{
    if(this.issues.delete(path))this.stateDirty=true;this.mutations++
  }
  async start():Promise<void>{
    if(this.root===dirname(this.root))throw new Error('AA_VAULT must not be a filesystem root')
    await mkdir(this.root,{recursive:true,mode:0o700})
    if((await lstat(this.root)).isSymbolicLink())throw new Error('AA_VAULT must not be a symlink')
    this.root=await realpath(this.root)
    const stateExisted=await this.loadState()
    await this.syncFromDb()
    await this.syncAssetsFromDb()
    const folders=await listFolders(this.db)
    this.knownDbFolders=new Set(folders)
    this.foldersLoaded=true
    await this.mirrorFolders(folders)
    this.off=registerDocMirror(this.db,paths=>this.syncFromDb(paths))
    this.offFolders=registerFolderMirror(this.db,(nextFolders,removed)=>this.mirrorFolders(nextFolders,removed))
    this.offAssets=registerAssetMirror(this.db,ev=>this.mirrorAsset(ev))
    await this.scan()
    if(!stateExisted)await this.persist(true)
    else await this.atomic(join(this.root,'.anywhereai-vault-errors.json'),JSON.stringify([...this.issues.values()],null,2),new Set<string>([this.root]),true)
    await this.startWatcher()
    this.schedulePoll()
  }
  private async startWatcher():Promise<void>{
    const handle=await startVaultWatcher(this.root,{
      onChange:()=>{
        if(this.closing)return
        this.fsEventGen++
        this.idleScans=0
        this.armScan(WATCH_DEBOUNCE_MS)
      },
      onFallback:(e)=>{
        const wasActive=this.watcher!==undefined
        this.watcher=undefined
        this.log.warn({code:'E_VAULT_WATCH',error:e instanceof Error?e.name:'Error'},wasActive?'Markdown workspace watcher failed; falling back to polling':'filesystem watcher unavailable; polling the Markdown workspace')
        if(wasActive){
          this.idleScans=0
          this.armScan(0)
        }
      },
    })
    if(this.closing){
      handle?.close()
      return
    }
    this.watcher=handle
  }
  private pollDelay():number{
    const p=this.watcher?POLL_WATCHED:POLL_UNWATCHED
    return Math.min(p.maxMs,p.minMs*2**Math.min(this.idleScans,6))
  }
  private schedulePoll():void{this.armScan(this.pollDelay())}
  /** (Re)arm the single scan timer; an earlier deadline wins over a later one. */
  private timerDue=0
  private armScan(delayMs:number):void{
    if(this.closing)return
    const due=Date.now()+delayMs
    if(this.timer&&this.timerDue<=due)return
    if(this.timer)clearTimeout(this.timer)
    this.timerDue=due
    this.timer=setTimeout(()=>{this.timer=undefined;this.runScheduledScan()},delayMs)
    this.timer.unref()
  }
  private runScheduledScan():void{
    if(this.closing)return
    if(this.scanQueued){this.armScan(WATCH_DEBOUNCE_MS);return}
    this.scanQueued=true
    const before=this.mutations
    void this.scan()
      .catch(e=>this.log.warn({code:'E_VAULT_SCAN',error:e instanceof Error?e.name:'Error'},'Markdown workspace scan failed'))
      .finally(()=>{
        this.scanQueued=false
        if(this.mutations===before)this.idleScans++;else this.idleScans=0
        this.schedulePoll()
      })
  }
  private file(path:string):string {if(!DocPath.safeParse(path).success)throw new ProtocolError('E_VALIDATION','invalid vault path');return join(this.root,vaultDiskPathOf(path))}
  private assetFile(path:string):string {if(!DocPath.safeParse(path).success)throw new ProtocolError('E_VALIDATION','invalid vault asset path');return join(this.root,path)}
  private async safeParents(file:string,checkedDirs?:Set<string>,rootVerified=false):Promise<void>{
    const rel=relative(this.root,file);if(rel.startsWith('..'+sep)||rel==='..'||isAbsolute(rel))throw new ProtocolError('E_VALIDATION','vault path escapes root')
    const parentDir=dirname(file)
    if(!checkedDirs||!checkedDirs.has(parentDir)){
      let p=this.root
      for(const part of relative(this.root,parentDir).split(sep).filter(Boolean)){
        p=join(p,part)
        if(checkedDirs?.has(p))continue
        try{
          const s=await lstat(p)
          if(s.isSymbolicLink()||!s.isDirectory())throw new Error('E_VAULT_SYMLINK')
        }catch(e){
          if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e
          try{
            await mkdir(p,{mode:0o770})
            await chmod(p,0o2770).catch(()=>chmod(p,0o770))
          }catch(mkErr){
            if((mkErr as NodeJS.ErrnoException).code!=='EEXIST')throw mkErr
            const s2=await lstat(p)
            if(s2.isSymbolicLink()||!s2.isDirectory())throw new Error('E_VAULT_SYMLINK')
          }
        }
        checkedDirs?.add(p)
      }
      checkedDirs?.add(parentDir)
    }
    if(!rootVerified&&await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
    try{if((await lstat(file)).isSymbolicLink())throw new Error('E_VAULT_SYMLINK')}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  }
  private async readWithStamp(file:string,checkedDirs?:Set<string>,rootVerified=false):Promise<{text:string;stamp:string}>{
    await this.safeParents(file,checkedDirs,rootVerified)
    const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{
      const st=await f.stat({bigint:true})
      if(!st.isFile()||st.size>1_000_000n)throw new Error('E_VAULT_FILE_SIZE')
      const text=UTF8_FATAL.decode(await f.readFile())
      return {text,stamp:statStamp(st)}
    }finally{await f.close()}
  }
  private async read(file:string,checkedDirs?:Set<string>,rootVerified=false):Promise<string>{
    return (await this.readWithStamp(file,checkedDirs,rootVerified)).text
  }
  private async readBytes(file:string):Promise<{data:Buffer;stamp:string}>{await this.safeParents(file);const f=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await f.stat();if(!st.isFile()||st.size<=0||st.size>DOC_ASSET_MAX_BYTES)throw new Error('E_VAULT_FILE_SIZE');const data=await f.readFile();return {data,stamp:`${st.mtimeMs}:${st.size}`}}finally{await f.close()}}
  private async atomic(file:string,text:string,checkedDirs?:Set<string>,rootVerified=false):Promise<string>{
    await this.safeParents(file,checkedDirs,rootVerified)
    const tmp=join(dirname(file),'.aa-'+randomUUID())
    try{
      await writeFile(tmp,text,{mode:0o660,flag:'wx'})
      await chmod(tmp,0o660)
      await rename(tmp,file)
      const st=await lstat(file,{bigint:true})
      return statStamp(st)
    }finally{await unlink(tmp).catch(()=>{})}
  }
  private async atomicBytes(file:string,data:Buffer):Promise<string>{await this.safeParents(file);const tmp=join(dirname(file),'.aa-'+randomUUID());try{await writeFile(tmp,data,{mode:0o660,flag:'wx'});await chmod(tmp,0o660);await rename(tmp,file);const st=await lstat(file);return `${st.mtimeMs}:${st.size}`}finally{await unlink(tmp).catch(()=>{})}}
  private async syncAssetsFromDb():Promise<void>{
    if(!this.assetStore||this.closing)return
    let rows
    try{rows=await this.assetStore.listAllRows({excludeSealed:true})}catch{return}
    for(const r of rows){
      if(isSealedPath(r.path)||r.agent_access==='none')continue
      if(!this.assetStore.blobExists(r.sha256))continue
      const file=this.assetFile(r.path)
      try{
        const st=await lstat(file)
        if(st.isSymbolicLink()||!st.isFile())continue
        // Preserve existing disk file (next scan will reconcile if hash differs)
        continue
      }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')continue}
      try{
        const data=await readFile(this.assetStore.blobPath(r.sha256))
        const stamp=await this.atomicBytes(file,data)
        this.assetStamps.set(r.path,stamp)
      }catch(e){this.log.warn({code:'E_VAULT_ASSET_MIRROR',path:r.path,error:e instanceof Error?e.message:String(e)},'failed to mirror DB asset to vault disk')}
    }
  }
  private mirrorAsset(ev:AssetMirrorEvent):Promise<void>{
    if(this.closing)return Promise.resolve()
    const run=async()=>{
      if(this.closing)return
      const file=this.assetFile(ev.path)
      if(ev.kind==='put'&&!isSealedPath(ev.path)){
        const data=ev.data ?? (this.assetStore ? await readFile(this.assetStore.blobPath(ev.sha256)) : undefined)
        if(!data)return
        const stamp=await this.atomicBytes(file,data)
        this.assetStamps.set(ev.path,stamp)
      }else{
        await unlink(file).catch(()=>{})
        this.assetStamps.delete(ev.path)
      }
    }
    if((this.inScan||this.inObserve)&&this.opContext.getStore()===true)return run()
    const next=this.job.then(run)
    this.job=next.catch(()=>{})
    return next
  }
  async tryIngestAsset(rawTarget:string,fromDoc?:string):Promise<string|null>{
    if(!this.assetStore||this.closing)return null
    for(const cand of assetResolutionCandidates(rawTarget,fromDoc)){
      if(!isVaultAssetPath(cand))continue
      const segs=cand.split('/')
      if(segs[0]?.toLowerCase()==='system'||isSealedPath(cand))continue
      const file=this.assetFile(cand)
      try{
        const {data,stamp}=await this.readBytes(file)
        await this.assetStore.save({path:cand,data,session:'vault-files',allowSealed:false,mirror:false})
        this.assetStamps.set(cand,stamp)
        return cand
      }catch{/* missing or unreadable */}
    }
    // For Obsidian short-name links without '/', run one fresh scan so newly placed files are indexed.
    // A miss is remembered until the tree changes (fs event) or, without a watcher, for a few seconds, so a page with
    // a broken embed does not force a full tree walk on every request.
    if(!rawTarget.includes('/')){
      const missKey=`${fromDoc??''}\u0000${rawTarget}`
      const miss=this.assetMisses.get(missKey)
      const recentMiss=miss!==undefined&&miss.gen===this.fsEventGen&&(this.watcher!==undefined||Date.now()-miss.at<ASSET_MISS_TTL_MS)
      if(!recentMiss)await this.scan().catch(()=>{})
      const hit=await this.assetStore.resolve(rawTarget,{fromDoc})
      if(hit){this.assetMisses.delete(missKey);return hit.path}
      if(!recentMiss){
        this.assetMisses.delete(missKey)
        if(this.assetMisses.size>=512)this.assetMisses.delete(this.assetMisses.keys().next().value!)
        this.assetMisses.set(missKey,{gen:this.fsEventGen,at:Date.now()})
      }
    }
    return null
  }
  private async loadState():Promise<boolean>{
    try{
      const v=JSON.parse(await this.read(join(this.root,'.anywhereai-vault-state.json'))) as Record<string,Accepted>
      for(const [p,a]of Object.entries(v)){
        if(DocPath.safeParse(p).success&&Number.isInteger(a.revision)&&typeof a.hash==='string'){
          this.accepted.set(p,{revision:a.revision,hash:a.hash,session:a.session,...(typeof a.stamp==='string'?{stamp:a.stamp}:{})})
        }
      }
      return true
    }catch(e){
      if((e as NodeJS.ErrnoException).code!=='ENOENT')this.log.warn({code:'E_VAULT_STATE'},'workspace state will be rebuilt')
      return false
    }
  }
  private async persist(force=false):Promise<void>{
    if(!force&&!this.stateDirty)return
    const checkedDirs=new Set<string>([this.root])
    await this.atomic(join(this.root,'.anywhereai-vault-state.json'),JSON.stringify(Object.fromEntries(this.accepted),null,2),checkedDirs,true)
    await this.atomic(join(this.root,'.anywhereai-vault-errors.json'),JSON.stringify([...this.issues.values()],null,2),checkedDirs,true)
    this.stateDirty=false
  }
  syncFromDb(paths?:string[]):Promise<void>{
    if(this.closing)return Promise.resolve()
    // Only defer re-entrant syncs originating inside the currently running scanOnce()/observeOnce()
    // (which would deadlock on this.job). External callers (HTTP commit/revert, Monitor auto_append)
    // must always chain onto this.job so they never resolve before disk mirroring & accepted state update.
    if((this.inScan||this.inObserve)&&this.opContext.getStore()===true){
      if(paths===undefined)this.pendingSyncAll=true
      else for(const p of paths)this.pendingSyncPaths.add(p)
      return Promise.resolve()
    }
    const next=this.job.then(()=>this.syncFromDbOnce(paths))
    this.job=next.catch(()=>{})
    return next
  }
  private async lookupRevisionBody(path:string,revision:number):Promise<string|undefined>{
    if(revision<=0)return undefined
    // A revision that cannot be rebuilt (verified against its hash) is treated as missing: the caller then skips the merge.
    try{return (await readRevisionBody(this.db,path,revision))?.body}catch(e){this.log.warn({path,revision,err:String(e)},'vault.revision_unreadable');return undefined}
  }
  private async lookupRevisionByHash(path:string,bodyHash:string):Promise<{revision:number;body:string}|undefined>{
    const row=(await this.db.query<{revision:number}>('SELECT revision FROM document_revisions WHERE path = $1 AND body_hash = $2 ORDER BY revision DESC LIMIT 1',[path,bodyHash.toLowerCase()])).rows[0]
    if(!row)return undefined
    let full:{body:string}|undefined
    try{full=await readRevisionBody(this.db,path,Number(row.revision))}catch(e){this.log.warn({path,revision:row.revision,err:String(e)},'vault.revision_unreadable');return undefined}
    return full?{revision:row.revision,body:full.body}:undefined
  }
  /** Reconciles disk file after a merged commit; returns the file stamp if disk now equals committedBody, else undefined. */
  private async reconcileDiskAfterMergedCommit(file:string,originalWriteBody:string,committedBody:string):Promise<string|undefined>{
    let diskNow:string|undefined
    let diskStamp:string|undefined
    try{const r=await this.readWithStamp(file);diskNow=r.text;diskStamp=r.stamp}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return undefined}
    if(diskNow===committedBody)return diskStamp
    let target=committedBody
    if(diskNow!==undefined&&diskNow!==originalWriteBody){
      const combined=merge3(originalWriteBody,diskNow,committedBody,{mergePureInsertions:true})
      if(combined===null)return undefined
      target=combined
    }
    try{
      const newStamp=await this.atomic(file,target)
      return target===committedBody?newStamp:undefined
    }catch(e){
      this.log.warn({code:'E_VAULT_MERGE_DISK',error:e instanceof Error?e.message:String(e)},'merged vault commit could not rewrite disk file directly')
      return undefined
    }
  }
  async readMirrored(path:string):Promise<{body:string|null;issue?:Issue}>{
    await this.job
    const file=this.file(path)
    let body:string|null=null
    try{body=await this.read(file)}catch(e){
      if((e as NodeJS.ErrnoException).code!=='ENOENT'){
        const issue=this.issues.get(path)??{path,code:'E_VAULT_PATH',message:'unable to read mirrored vault file'}
        return {body:null,issue}
      }
    }
    const issue=this.issues.get(path)
    return issue?{body,issue}:{body}
  }
  private async purgeHiddenFilesOnDisk(paths:string[],checkedDirs:Set<string>):Promise<void>{
    for(const p of paths){
      try{
        const f=this.file(p)
        await unlink(f).catch(()=>{})
      }catch{/* ignore unsafe path */}
      this.deleteAccepted(p)
      this.deleteIssue(p)
      this.rejectedBodies.delete(p)
    }
    // Remove any leftover empty `sealed` subtrees so sealed/ never exists on bot-readable disk.
    const pruneSealed=async(dir:string):Promise<void>=>{
      let ents
      try{ents=await readdir(dir,{withFileTypes:true})}catch{return}
      for(const ent of ents){
        const full=join(dir,ent.name)
        if(ent.isSymbolicLink())continue
        if(ent.isDirectory()){
          await pruneSealed(full)
          await rmdir(full).catch(()=>{})
        }else if(ent.isFile()){
          await unlink(full).catch(()=>{})
        }
      }
      await rmdir(dir).catch(()=>{})
    }
    try{
      const topEnts=await readdir(this.root,{withFileTypes:true})
      for(const ent of topEnts){
        if(ent.isSymbolicLink())continue
        const low=ent.name.toLowerCase()
        if(ent.isDirectory()&&low==='sealed'){
          await pruneSealed(join(this.root,ent.name))
        }else if(ent.isFile()&&(low==='sealed.md'||low==='sealed.html'||low==='sealed.htm')){
          await unlink(join(this.root,ent.name)).catch(()=>{})
        }
      }
    }catch{/* ignore */}
    void checkedDirs
  }
  private async resolveWriterForSession(s:{id:string;device_id:string|null;agent_id:string;project_id?:string|null;bot_id?:string|null}):Promise<DocWriter>{
    const agentId=s.bot_id||s.agent_id
    const botRow=(await this.db.query<{id:string;kind:string;project_id:string|null}>(
      `SELECT id, kind, project_id FROM bots WHERE id = $1 AND status <> 'deleted' LIMIT 1`,
      [agentId],
    ).catch(()=>({rows:[] as Array<{id:string;kind:string;project_id:string|null}>}))).rows[0]
    if(botRow){
      if(botRow.kind==='chief')return {role:'chief',agentId:botRow.id}
      if(botRow.kind==='monitor')return {role:'monitor',agentId:botRow.id}
      if(botRow.kind==='reporter')return {role:'reporter',agentId:botRow.id}
      if(botRow.kind==='custom'||botRow.kind==='external')return {role:'custom_bot',agentId:botRow.id}
      if(botRow.kind==='project'&&botRow.project_id){
        const bproj=(await this.db.query<{id:string;slug:string;doc_path:string|null}>(
          `SELECT id, slug, doc_path FROM projects WHERE id = $1 AND status <> 'archived' LIMIT 1`,
          [botRow.project_id],
        )).rows[0]
        if(bproj){
          return {
            role:'project_bot',
            agentId:botRow.id,
            ...(bproj.doc_path?{projectDocPath:bproj.doc_path,projectDocDir:projectDirOf(bproj.doc_path)}:{projectDocDir:`projects/${bproj.slug}`}),
            projectConfigDocPath:projectConfigDocPath(bproj.doc_path,bproj.slug),
          }
        }
      }
    }
    const proj=(await this.db.query<{id:string;slug:string;doc_path:string|null}>(
      `SELECT id, slug, doc_path FROM projects WHERE bot_agent_id = $1 AND status <> 'archived' LIMIT 1`,
      [agentId],
    )).rows[0]
    if(proj){
      return {
        role:'project_bot',
        agentId,
        ...(proj.doc_path?{projectDocPath:proj.doc_path,projectDocDir:projectDirOf(proj.doc_path)}:{projectDocDir:`projects/${proj.slug}`}),
        projectConfigDocPath:projectConfigDocPath(proj.doc_path,proj.slug),
      }
    }
    const tok=(await this.db.query<{bot_kind:string|null}>(
      `SELECT bot_kind FROM device_tokens WHERE agent_scope = true AND agent_id = $1 AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`,
      [agentId],
    )).rows[0]
    if(tok?.bot_kind==='monitor')return {role:'monitor',agentId}
    if(tok?.bot_kind==='reporter')return {role:'reporter',agentId}
    if(tok?.bot_kind==='custom'||tok?.bot_kind==='external')return {role:'custom_bot',agentId}
    if(agentId==='chief')return {role:'chief',agentId}
    if(agentId==='ag_monitor')return {role:'monitor',agentId}
    if(agentId==='ag_reporter')return {role:'reporter',agentId}
    const dev=(await this.db.query<{node_hello:{agents?:Array<{id:string;kind?:string;name?:string}>}|null}>(
      `SELECT node_hello FROM devices WHERE id = $1 LIMIT 1`,
      [s.device_id],
    )).rows[0]
    const decl=dev?.node_hello?.agents?.find(a=>a.id===agentId)
    if(decl?.kind==='super')return {role:'chief',agentId}
    if(decl?.kind==='server-bot'){
      if(isBuiltinMonitorBotName(decl.name))return {role:'monitor',agentId}
      if(isBuiltinReporterBotName(decl.name))return {role:'reporter',agentId}
      return {role:'custom_bot',agentId}
    }
    const pol=(await this.db.query<{tool:string}>(
      `SELECT tool FROM agent_tool_policies WHERE agent_id = $1 AND allowed = true AND tool IN ('report_deliver','candidate_write') LIMIT 1`,
      [agentId],
    )).rows[0]
    if(pol?.tool==='report_deliver')return {role:'reporter',agentId}
    if(pol?.tool==='candidate_write')return {role:'monitor',agentId}
    return {role:'device_agent',agentId}
  }
  private async syncFromDbOnce(paths?:string[]):Promise<void>{
    if(this.closing)return
    if(await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
    const checkedDirs=new Set<string>([this.root])
    const nowMs=Date.now()
    // Zero plaintext persistence: NEVER mirror sealed/ or agent_access='none' documents onto bot-readable AA_VAULT disk.
    const docs=(await this.db.query<{path:string;revision:number;body:string;body_hash:string;session:string}>(
      `SELECT path,revision,body,body_hash,session FROM documents WHERE ${AGENT_VISIBLE_DOC_SQL}${paths?' AND path=ANY($1::text[])':''}`,
      paths?[paths]:[],
    )).rows
    const hiddenRows=(await this.db.query<{path:string}>(
      `SELECT path FROM documents WHERE NOT (${AGENT_VISIBLE_DOC_SQL})${paths?' AND path=ANY($1::text[])':''}`,
      paths?[paths]:[],
    )).rows
    const hiddenSet=new Set(hiddenRows.map(r=>r.path))
    if(paths)for(const p of paths)this.rejectedBodies.delete(p);else this.rejectedBodies.clear()
    const found=new Set(docs.map(d=>d.path))
    await runPool(docs,FS_CONCURRENCY,async(d)=>{
      const file=this.file(d.path),old=this.accepted.get(d.path)
      // Fast warm-start path: if DB matches accepted state and on-disk file has identical trustworthy stat stamp, skip reading the file.
      if(old&&old.stamp&&old.revision===d.revision&&old.hash===d.body_hash&&!this.issues.has(d.path)){
        try{
          await this.safeParents(file,checkedDirs,true)
          const st=await lstat(file,{bigint:true})
          if(!st.isSymbolicLink()&&st.isFile()&&statStamp(st)===old.stamp&&isStampTrustworthy(st,nowMs)){
            if(old.session!==d.session)this.setAccepted(d.path,{...old,session:d.session})
            return
          }
        }catch{/* fall through to normal read/mirror */}
      }
      let body:string|undefined
      let fileStamp:string|undefined
      try{
        const r=await this.readWithStamp(file,checkedDirs,true)
        body=r.text
        fileStamp=r.stamp
      }catch(e){
        if((e as NodeJS.ErrnoException).code!=='ENOENT'){
          this.setIssue(d.path,{path:d.path,code:'E_VAULT_PATH',message:'symlink or unsupported file'})
          return
        }
      }
      if(body!==undefined&&body!==d.body&&(!old||hash(body)!==old.hash)){
        // If DB has NOT moved past `old`, this is simply a newer unaccepted local edit waiting for scan()/observe(),
        // NOT a stale-base conflict. Preserve disk untouched without raising a false E_STALE_BASE.
        if(old&&old.revision===d.revision&&old.hash===d.body_hash){
          if(old.stamp!==undefined)this.setAccepted(d.path,{revision:old.revision,hash:old.hash,session:old.session})
          return
        }
        // Local disk has unaccepted edits while DB advanced. Attempt a non-destructive 3-way merge against the last accepted DB
        // revision so DB-side writes (e.g. project_todo_add) are mirrored to disk while preserving local edits.
        // Never commit local edits to DB here — filesystem events never acquire human permissions.
        let mergedDisk:string|null=null
        if(old&&old.revision>0&&old.revision<d.revision){
          const baseBody=await this.lookupRevisionBody(d.path,old.revision)
          if(baseBody!==undefined&&hash(baseBody)===old.hash){
            mergedDisk=merge3(baseBody,body,d.body,{mergePureInsertions:true})
          }
        }
        if(mergedDisk!==null){
          let mergedStamp=fileStamp
          if(mergedDisk!==body)mergedStamp=await this.atomic(file,mergedDisk,checkedDirs,true)
          // Advance accepted to DB's revision/hash (not mergedDisk's hash) so any preserved local edit remains
          // pending for observe()/scan() validation and never silently acquires human permissions.
          const syncedStamp=mergedDisk===d.body?mergedStamp:undefined
          this.setAccepted(d.path,{revision:d.revision,hash:d.body_hash,session:d.session,...(syncedStamp?{stamp:syncedStamp}:{})})
          if(mergedDisk===d.body||this.issues.get(d.path)?.code==='E_STALE_BASE')this.deleteIssue(d.path)
          return
        }
        this.setIssue(d.path,{path:d.path,code:'E_STALE_BASE',message:'unaccepted local edit preserved; read current HTTP revision and resolve'})
        return
      }
      if(body!==d.body)fileStamp=await this.atomic(file,d.body,checkedDirs,true)
      this.setAccepted(d.path,{revision:d.revision,hash:d.body_hash,session:d.session,...(fileStamp?{stamp:fileStamp}:{})})
      this.deleteIssue(d.path)
    })
    const removedCandidates=(paths??[...this.accepted.keys()]).filter(path=>!found.has(path)&&(this.accepted.has(path)||hiddenSet.has(path)||isSealedPath(path)))
    await runPool(removedCandidates,FS_CONCURRENCY,async(path)=>{
      const old=this.accepted.get(path)
      const isHidden=hiddenSet.has(path)||isSealedPath(path)
      if(isHidden){
        // Unconditionally unlink newly sealed or agent_access='none' docs (zero plaintext residue on disk).
        await unlink(this.file(path)).catch(()=>{})
        this.deleteAccepted(path)
        this.deleteIssue(path)
        this.rejectedBodies.delete(path)
        return
      }
      if(!old)return
      let body:string|undefined
      try{body=await this.read(this.file(path),checkedDirs,true)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return}
      if(body!==undefined&&hash(body)!==old.hash){this.setIssue(path,{path,code:'E_STALE_BASE',message:'unaccepted edit preserved after remote deletion'});return}
      await unlink(this.file(path)).catch(()=>{})
      this.deleteAccepted(path)
      this.deleteIssue(path)
    })
    if(!paths||hiddenRows.length>0){
      await this.purgeHiddenFilesOnDisk([...hiddenSet],checkedDirs)
    }
    await this.persist()
  }
  observe(deviceId:string,input:unknown):Promise<{accepted:number;results:ObserveCommitResult[]}>{
    const next=this.job.then(()=>this.observeOnce(deviceId,input))
    this.job=next.then(()=>undefined,()=>undefined)
    return next
  }
  private observeOnce(deviceId:string,input:unknown):Promise<{accepted:number;results:ObserveCommitResult[]}>{
    return this.opContext.run(true,async()=>{
    const parsed=VaultObservation.safeParse(input)
    if(!parsed.success)throw new ProtocolError('E_VALIDATION','invalid vault observation')
    const p=parsed.data,s=await this.store.require(p.sessionId)
    if(s.device_id!==deviceId){this.log.warn({code:'E_VAULT_DEVICE_MISMATCH',sessionId:s.id,sessionDevice:s.device_id,linkDevice:deviceId},'vault observation rejected');throw new ProtocolError('E_FORBIDDEN','vault observation belongs to another device')}
    const writer=await this.resolveWriterForSession(s)
    this.inObserve=true
    const results:ObserveCommitResult[]=[]
    try{
      for(const r of p.reads){
        if(isSealedPath(r.path))continue
        if(isGuidePath(r.path)){
          const d=await getDoc(this.db,r.path)
          if(d?.agent_access==='none')continue
          if(d&&guideHash(r.body)!==guideHash(d.body))throw new ProtocolError('E_CONFLICT','read guide is not current')
          await markGuideRead(s.id,'agent:'+deviceId,r.path,this.db,undefined,{excludeSealed:true})
          this.rejectedBodies.clear()
        }else if(this.issues.get(r.path)?.code==='E_STALE_BASE'){
          const d=await getDoc(this.db,r.path)
          if(d&&d.agent_access!=='none'&&hash(r.body)===hash(d.body)){
            this.setAccepted(r.path,{revision:d.revision,hash:hash(d.body),session:d.session})
            this.deleteIssue(r.path)
          }
        }
      }
      for(const w of p.writes){
        const pendingFile=this.file(w.path);try{await this.safeParents(pendingFile);await chmod(pendingFile,0o660)}catch(e){const code=(e as NodeJS.ErrnoException).code
        // The native writer is a different OS user (e.g. anywhereai-chief) than core (anywhereai). chmod on a file owned by
        // the writer returns EPERM/EACCES even though core can read it (group 660). Do not reject a real native edit for that:
        // the observer has already granted group read and core validates the supplied body. Only unsafe paths are fatal.
        if(code!=='ENOENT'&&code!=='EPERM'&&code!=='EACCES'){this.setIssue(w.path,{path:w.path,code:'E_VAULT_PATH'});this.log.warn({code:'E_VAULT_PATH_REJECT',path:w.path,errCode:code,message:(e as Error).message},'vault path rejected');throw new ProtocolError('E_FORBIDDEN','native document path is not a safe Vault file')}}
        this.claims.set(w.path,{sessionId:s.id,bodyHash:hash(w.body)})
        const explicitBaseHash=(w.base_body_hash??(w.base_body!==undefined?hash(w.base_body):undefined))?.toLowerCase()
        let finalResult:ObserveCommitResult|undefined
        let committedBody=w.body
        let didMerge=false
        let currentAtCommit:Awaited<ReturnType<typeof getDoc>>=null

        for(let attempt=0;attempt<MAX_OBSERVE_ATTEMPTS;attempt++){
          const current=await getDoc(this.db,w.path)
          currentAtCommit=current
          const accepted=this.accepted.get(w.path)
          let bodyToCommit=w.body
          let baseRevToCommit:number
          let mergedThisAttempt=false
          let canRetryConflict=false

          if(w.base_revision!==undefined){
            // Caller explicitly pinned base_revision: honor verbatim without silent rebase.
            baseRevToCommit=w.base_revision
          }else if(!current){
            baseRevToCommit=0
          }else if(w.body===current.body){
            baseRevToCommit=current.revision
          }else if(explicitBaseHash!==undefined){
            if(explicitBaseHash===current.body_hash.toLowerCase()){
              baseRevToCommit=current.revision
              canRetryConflict=true
            }else{
              // Caller's base differs from DB current: resolve base revision and 3-way merge instead of overwriting!
              const revHit=await this.lookupRevisionByHash(w.path,explicitBaseHash)
              let baseBody=revHit?.body??w.base_body
              let staleBaseRev=revHit?Number(revHit.revision):undefined
              if(baseBody===undefined&&accepted&&accepted.hash.toLowerCase()===explicitBaseHash){
                baseBody=await this.lookupRevisionBody(w.path,accepted.revision)
                staleBaseRev=accepted.revision
              }
              const merged=baseBody!==undefined?merge3(baseBody,w.body,current.body,{mergePureInsertions:true}):null
              if(merged!==null){
                bodyToCommit=merged
                baseRevToCommit=current.revision
                mergedThisAttempt=merged!==w.body
                canRetryConflict=true
              }else{
                // Genuine overlapping conflict or unresolvable stale base: refuse to overwrite current DB revision.
                baseRevToCommit=staleBaseRev!==undefined&&staleBaseRev!==current.revision
                  ?staleBaseRev
                  :Math.max(0,current.revision-1)
              }
            }
          }else if(accepted&&accepted.revision>0&&accepted.revision<current.revision){
            // Legacy caller without base_body_hash while accepted lags behind DB: try 3-way merge against accepted rev.
            const baseBody=await this.lookupRevisionBody(w.path,accepted.revision)
            const merged=baseBody!==undefined?merge3(baseBody,w.body,current.body,{mergePureInsertions:true}):null
            if(merged!==null){
              bodyToCommit=merged
              baseRevToCommit=current.revision
              mergedThisAttempt=merged!==w.body
              canRetryConflict=true
            }else{
              baseRevToCommit=accepted.revision
            }
          }else{
            baseRevToCommit=accepted?.revision??0
          }

          // Observer-detected native file edits stay OUT of the conversation timeline: the revision is recorded in the docs
          // history only (owner rule 2026-11-23). Explicit doc tools/commits still emit their own receipts.
          const result=await commit(
            {session:'agent:'+deviceId,sessionId:s.id,source:'agent',lang:current?.lang??'zh',writes:[{path:w.path,body:bodyToCommit,base_revision:baseRevToCommit}]},
            {db:this.db,log:this.log,tokenize:this.tokenize},
            {writer},
          )
          if(result.ok){
            committedBody=bodyToCommit
            didMerge=mergedThisAttempt
            finalResult=mergedThisAttempt?{...result,merged:true,mergedBody:bodyToCommit}:result
            break
          }
          if(result.code==='E_CONFLICT'&&canRetryConflict&&attempt+1<MAX_OBSERVE_ATTEMPTS){
            continue
          }
          finalResult=result
          break
        }

        const result=finalResult!
        results.push(result)
        if(result.ok){
          const rev=result.revisions.find(rr=>rr.path===w.path)?.revision??currentAtCommit?.revision??0
          let diskStamp:string|undefined
          if(didMerge){
            diskStamp=await this.reconcileDiskAfterMergedCommit(pendingFile,w.body,committedBody)
          }else{
            try{
              const r=await this.readWithStamp(pendingFile)
              if(r.text===committedBody)diskStamp=r.stamp
            }catch{/* disk may have moved or be inaccessible */}
          }
          this.setAccepted(w.path,{revision:rev,hash:hash(committedBody),session:'agent:'+deviceId,...(diskStamp?{stamp:diskStamp}:{})})
          this.deleteIssue(w.path)
          this.claims.delete(w.path)
        }else{
          this.claims.delete(w.path)
          this.log.warn({code:'E_VAULT_COMMIT_FAIL',path:w.path,commitCode:result.code,issues:result.issues},'vault observation commit failed')
          this.setIssue(w.path,{path:w.path,code:result.code,issues:result.issues})
        }
      }
      await this.persist()
    }finally{
      this.inObserve=false
      while((this.pendingSyncAll||this.pendingSyncPaths.size>0)&&!this.closing){
        const all=this.pendingSyncAll
        const batch=all?undefined:[...this.pendingSyncPaths]
        this.pendingSyncAll=false
        this.pendingSyncPaths.clear()
        await this.syncFromDbOnce(batch)
      }
    }
    const committedPaths:string[]=[]
    for(const r of results)if(r.ok)for(const rr of r.revisions){this.onCommitted?.(rr.path,rr.revision);committedPaths.push(rr.path)}
    if(committedPaths.length>0&&this.onAfterObserve){
      try{await this.onAfterObserve(committedPaths)}catch(e){this.log.warn({err:e instanceof Error?e.message:String(e)},'vault onAfterObserve hook failed')}
    }
    return{accepted:results.filter(r=>r.ok).length,results}
    })
  }
  scan():Promise<void>{const next=this.job.then(()=>this.scanOnce());this.job=next.catch(()=>{});return next}
  private scanOnce():Promise<void>{
    if(this.closing)return Promise.resolve()
    return this.opContext.run(true,async()=>{
      this.inScan=true
      try{
        if(await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
        const scanNow=Date.now()
        const checkedDirs=new Set<string>([this.root])
        const presentDocs=new Set<string>()
        const changedFiles=new Map<string,{body:string;stamp:string}>()
        const diskDirs=new Set<string>()
        const diskAssets=new Map<string,string>()
        const assetParents=new Set<string>()
        const seenSymlinks=new Set<string>()
        const readFailed=new Set<string>()

        const walk=async(dir:string):Promise<void>=>{
          let entries
          try{entries=await readdir(dir,{withFileTypes:true})}catch(e){
            const code=(e as NodeJS.ErrnoException).code
            if(dir!==this.root&&(code==='ENOENT'||code==='EACCES'||code==='EPERM'||code==='ENOTDIR'))return
            throw e
          }
          const subdirs:string[]=[]
          const docTasks:{path:string;file:string}[]=[]
          for(const ent of entries){
            if(ent.name.startsWith('.')||ent.name.startsWith('~$'))continue
            const file=join(dir,ent.name)
            if(ent.isSymbolicLink()){
              const relSym=relative(this.root,file).split(sep).join('/')
              seenSymlinks.add(relSym)
              this.setIssue(relSym,{path:relSym,code:'E_VAULT_SYMLINK'})
              continue
            }
            if(ent.isDirectory()){
              const relDir=relative(this.root,file).split(sep).join('/')
              if(isSealedPath(relDir))continue
              checkedDirs.add(file)
              if(isValidFolderPath(relDir,{allowSealed:false}))diskDirs.add(relDir)
              subdirs.push(file)
            }else if(ent.isFile()&&(ent.name.endsWith('.md')||isHtmlDocPath(ent.name))){
              const rel=relative(this.root,file).split(sep).join('/')
              const path=ent.name==='AGENTS.md'||ent.name==='_module.md'||isHtmlDocPath(ent.name)?rel:rel.slice(0,-3)
              if(!DocPath.safeParse(path).success||isSealedPath(path))continue
              presentDocs.add(path)
              docTasks.push({path,file})
            }else if(ent.isFile()&&this.assetStore&&isVaultAssetPath(ent.name)){
              const rel=relative(this.root,file).split(sep).join('/')
              if(!DocPath.safeParse(rel).success||rel.toLowerCase().startsWith('system/')||isSealedPath(rel))continue
              diskAssets.set(rel,file)
              const parts=rel.split('/')
              for(let i=1;i<parts.length;i++)assetParents.add(parts.slice(0,i).join('/'))
            }
          }
          await runPool(docTasks,FS_CONCURRENCY,async({path,file})=>{
            const acc=this.accepted.get(path)
            if(acc?.stamp&&!this.issues.has(path)){
              try{
                const st=await lstat(file,{bigint:true})
                if(st.isSymbolicLink()||!st.isFile()){
                  readFailed.add(path)
                  this.setIssue(path,{path,code:'E_VAULT_PATH'})
                  return
                }
                if(statStamp(st)===acc.stamp&&isStampTrustworthy(st,scanNow)){
                  return
                }
              }catch{
                readFailed.add(path)
                this.setIssue(path,{path,code:'E_VAULT_PATH'})
                return
              }
            }
            try{
              const {text,stamp}=await this.readWithStamp(file,checkedDirs,true)
              if(acc&&acc.hash===hash(text)){
                if(acc.stamp!==stamp)this.setAccepted(path,{...acc,stamp})
                this.deleteIssue(path)
                return
              }
              changedFiles.set(path,{body:text,stamp})
            }catch{
              readFailed.add(path)
              this.setIssue(path,{path,code:'E_VAULT_PATH'})
            }
          })
          await runPool(subdirs,FS_CONCURRENCY,async(sub)=>walk(sub))
        }

        await walk(this.root)
        this.watcher?.reconcileDirs(checkedDirs)

        if(this.assetStore&&diskAssets.size>0){
          for(const [rel,file]of diskAssets){
            try{
              const st=await lstat(file)
              if(st.isSymbolicLink()||!st.isFile()||st.size<=0||st.size>DOC_ASSET_MAX_BYTES)continue
              const stamp=`${st.mtimeMs}:${st.size}`
              if(this.assetStamps.get(rel)===stamp)continue
              const {data,stamp:readStamp}=await this.readBytes(file)
              await this.assetStore.save({path:rel,data,session:'vault-files',allowSealed:false,mirror:false})
              this.assetStamps.set(rel,readStamp)
            }catch(e){
              this.log.warn({code:'E_VAULT_ASSET_SCAN',path:rel,error:e instanceof Error?e.message:String(e)},'failed to ingest vault image asset')
            }
          }
        }

        if(diskDirs.size>0){
          const fileParents=new Set<string>()
          for(const p of presentDocs){
            const parts=p.split('/')
            for(let i=1;i<parts.length;i++)fileParents.add(parts.slice(0,i).join('/'))
          }
          const unknownEmptyDirs=[...diskDirs].filter(d=>!fileParents.has(d)&&!assetParents.has(d)&&(!this.foldersLoaded||!this.knownDbFolders.has(d)))
          if(unknownEmptyDirs.length>0){
            const known=new Set(await listFolders(this.db))
            this.knownDbFolders=known
            this.foldersLoaded=true
            for(const d of unknownEmptyDirs){
              if(!known.has(d)){
                const created=await createFolder(this.db,d).catch(()=>null)
                if(created?.ok)this.knownDbFolders=new Set(created.folders)
              }
            }
          }
        }

        const scannedCommitted:string[]=[]
        for(const [path,{body,stamp:readStamp}]of changedFiles){
          const a=this.accepted.get(path)
          const bodyHash=hash(body)
          if(a?.hash===bodyHash){
            if(a.stamp!==readStamp)this.setAccepted(path,{...a,stamp:readStamp})
            this.deleteIssue(path)
            continue
          }
          const claim=this.claims.get(path)
          const sessionId=claim?.bodyHash===bodyHash?claim.sessionId:'vault-files'
          const rejected=this.rejectedBodies.get(path)
          if(rejected&&rejected.hash===bodyHash&&rejected.sessionId===sessionId&&Date.now()-rejected.at<REJECTED_RETRY_MS)continue
          let finalResult:CommitResult|undefined
          let committedBody=body
          let didMerge=false
          let currentAtCommit:Awaited<ReturnType<typeof getDoc>>=null

          for(let attempt=0;attempt<MAX_OBSERVE_ATTEMPTS;attempt++){
            const current=await getDoc(this.db,path)
            currentAtCommit=current
            let bodyToCommit=body
            let baseRev=a?.revision??0
            let merged=false
            let canRetryConflict=false

            if(current&&body===current.body){
              baseRev=current.revision
            }else if(a&&current&&a.revision>0&&a.revision<current.revision){
              const baseBody=await this.lookupRevisionBody(path,a.revision)
              const m=baseBody!==undefined?merge3(baseBody,body,current.body,{mergePureInsertions:true}):null
              if(m!==null){
                bodyToCommit=m
                baseRev=current.revision
                merged=m!==body
                canRetryConflict=true
              }
            }else if(a&&current&&a.revision===current.revision){
              canRetryConflict=true
            }

            // A repeated rejected body stays visible and is retried after guide receipt
            // or file modification; the accepted baseline never advances on failure.
            // Unattributed disk edits run with `device_agent` scope (never Chief/Human, never bots/org or project config).
            const result=await commit({session:'vault-files',sessionId,source:'agent',lang:current?.lang??'zh',writes:[{path,body:bodyToCommit,base_revision:baseRev}]},{db:this.db,log:this.log,tokenize:this.tokenize},{writer:{role:'device_agent'}})
            if(result.ok){
              committedBody=bodyToCommit
              didMerge=merged
              finalResult=result
              break
            }
            if(result.code==='E_CONFLICT'&&canRetryConflict&&a&&a.revision>0&&attempt+1<MAX_OBSERVE_ATTEMPTS){
              const latest=await getDoc(this.db,path)
              if(latest&&latest.revision>baseRev)continue
            }
            finalResult=result
            break
          }

          const result=finalResult!
          if(result.ok){
            const committedRev=result.revisions.find(rr=>rr.path===path)?.revision??currentAtCommit?.revision??0
            let finalStamp:string|undefined=readStamp
            if(didMerge){
              finalStamp=await this.reconcileDiskAfterMergedCommit(this.file(path),body,committedBody)
            }else{
              // If disk changed again while commit() was in flight, omit stamp so the next scan picks up the newer local edit.
              try{
                const curSt=await lstat(this.file(path),{bigint:true})
                if(statStamp(curSt)!==readStamp)finalStamp=undefined
              }catch{finalStamp=undefined}
            }
            if(committedRev>0){
              this.setAccepted(path,{revision:committedRev,hash:hash(committedBody),session:result.revisions.length>0?'vault-files':(currentAtCommit?.session??'vault-files'),...(finalStamp?{stamp:finalStamp}:{})})
            }
            this.deleteIssue(path)
            this.rejectedBodies.delete(path)
            if(result.revisions.length>0){
              this.onCommitted?.(path,committedRev)
              scannedCommitted.push(path)
            }
          }else{
            this.setIssue(path,{path,code:result.code,issues:result.issues})
            this.rejectedBodies.set(path,{hash:bodyHash,sessionId,at:Date.now()})
          }
        }

        for(const path of this.accepted.keys()){
          if(!presentDocs.has(path)&&!readFailed.has(path)){
            this.setIssue(path,{path,code:'E_AGENT_DELETE',message:'local deletion preserved; delete through an authenticated client'})
          }
        }
        for(const issuePath of [...this.issues.keys()]){
          if(!presentDocs.has(issuePath)&&!this.accepted.has(issuePath)&&!seenSymlinks.has(issuePath)&&!readFailed.has(issuePath)){
            this.deleteIssue(issuePath)
          }
        }
        await this.persist()
        if(scannedCommitted.length>0&&this.onAfterObserve){
          try{await this.onAfterObserve(scannedCommitted)}catch(e){this.log.warn({err:e instanceof Error?e.message:String(e)},'vault scan onAfterObserve hook failed')}
        }
      }finally{
        this.inScan=false
        while((this.pendingSyncAll||this.pendingSyncPaths.size>0)&&!this.closing){
          const all=this.pendingSyncAll
          const batch=all?undefined:[...this.pendingSyncPaths]
          this.pendingSyncAll=false
          this.pendingSyncPaths.clear()
          await this.syncFromDbOnce(batch)
        }
      }
    })
  }
  private mirrorFolders(folders:string[],removed?:string[]):Promise<void>{
    if(this.closing)return Promise.resolve()
    const run=async()=>{
      if(this.closing)return
      this.knownDbFolders=new Set(folders)
      this.foldersLoaded=true
      const checkedDirs=new Set<string>([this.root])
      if(await realpath(this.root)!==this.root)throw new Error('E_VAULT_SYMLINK')
      for(const f of folders){if(!isValidFolderPath(f,{allowSealed:false}))continue;try{await this.safeParents(join(this.root,f,'x'),checkedDirs,true)}catch{/* ignore unsafe */}}
      if(removed){
        for(const f of [...removed].sort((a,b)=>b.length-a.length)){
          if(!DocPath.safeParse(f).success)continue
          const dir=join(this.root,f)
          const rel=relative(this.root,dir)
          if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))continue
          try{
            let cur=this.root
            let valid=true
            for(const part of rel.split(sep).filter(Boolean)){
              cur=join(cur,part)
              const st=await lstat(cur)
              if(st.isSymbolicLink()||!st.isDirectory()){valid=false;break}
            }
            if(!valid)continue
            await rmdir(dir)
          }catch{/* non-empty, unsafe symlink, or already removed */}
        }
      }
    }
    if((this.inScan||this.inObserve)&&this.opContext.getStore()===true)return run()
    const next=this.job.then(run)
    this.job=next.catch(()=>{})
    return next
  }
  async stop():Promise<void>{this.closing=true;if(this.timer){clearTimeout(this.timer);this.timer=undefined}if(this.watcher){try{this.watcher.close()}catch{/* closed */}this.watcher=undefined}this.off();this.offFolders();this.offAssets();await this.job}
  diagnostics():Issue[]{return [...this.issues.values()]}
}
