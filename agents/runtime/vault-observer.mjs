// Observe successful native filesystem tools; no model-facing document tools.
// DSH read presentation metadata is the evidence that the complete guide was
// actually returned. Other Markdown writes use normal file tools and fs scan.
import {readFile,realpath,lstat,chmod,writeFile,rename,unlink,mkdir} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {resolve,relative,isAbsolute,sep,dirname,join} from 'node:path'
import {canonicalPath} from './path-guard.mjs'
const isHtmlPath = p => /\.html?$/i.test(p)
const isImageAssetPath = p => /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i.test(p)
export function createVaultObserver({root,sessionOf,observe,notice}) {
 const calls=new Map(),windows=new Map();let lane=Promise.resolve()
 const relOf=async path=>{if(typeof path!=='string')return;const base=await realpath(root),p=resolve(path);const r=relative(base,await realpath(p));if(!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r)||!(r.endsWith('.md')||isHtmlPath(r)))return;if((await lstat(p)).isSymbolicLink())return;const posix=r.split(sep).join('/');return{file:p,path:posix.endsWith('AGENTS.md')||isHtmlPath(posix)?posix:posix.slice(0,-3)}}
 const handle=async(id,e)=>{
  const d=e.data??{},key=id+':'+String(d.callId??d.subCallId??d.message?.toolCallId)
  if(e.type==='tool/call'||e.type==='tool/ptc-dispatch-start'){let args=d.arguments??{};if(typeof args==='string'){try{args=JSON.parse(args)}catch{return}}calls.set(key,{name:d.name,args});return}
  if(e.type!=='tool/result'&&e.type!=='tool/ptc-dispatch')return
  const c=calls.get(key);calls.delete(key);if(!c||d.error||d.isError||d.message?.isError)return
  const sid=sessionOf(id);if(!sid)return
  if(c.name==='read'){
   const meta=d.meta??d.message?.meta??d.result?.meta
   const r=await relOf(meta?.path??c.args.filePath);if(!r||!r.path.endsWith('AGENTS.md')||!meta||!Array.isArray(meta.lines))return
   const body=await readFile(r.file,'utf8'),lines=body.split(/\r?\n/);if(lines.at(-1)==='')lines.pop()
   const k=id+':'+r.path,w=windows.get(k);const state=w?.body===body?w:{body,seen:new Set()};
   for(const l of meta.lines)if(Number.isInteger(l.number)&&l.text===lines[l.number-1])state.seen.add(l.number)
   windows.set(k,state)
   const required=lines.map((text,i)=>({number:i+1,text})).filter(l=>l.text.trim()!=='')
   if(required.some(l=>!state.seen.has(l.number)))return
   await observe({sessionId:sid,reads:[{path:r.path,body}],writes:[]});windows.delete(k)
  }else if(['write','edit','apply_patch'].includes(c.name)){
   const paths=c.name==='apply_patch'?[...String(c.args.input??'').matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map(m=>resolve(c.args.cwd??process.cwd(),m[1])):[c.args.filePath??c.args.path]
   for(const p of paths){const r=await relOf(p);if(r)await observe({sessionId:sid,reads:[],writes:[{path:r.path,body:await readFile(r.file,'utf8')}]})}
  }
 }
 return {event(id,e){lane=lane.then(()=>handle(id,e)).catch(()=>notice?.('E_VAULT_OBSERVE'));return lane},idle:()=>lane}
}

// Live canonical-result observer used by host.mjs; durable-event observer above
// remains available to supervisors that consume Session event presentation meta.
export function vaultDocPath(root,file){const r=relative(root,resolve(file));if(r==='..'||r.startsWith('..'+sep)||resolve(file)===root)return;const path=r.split(sep).join('/');if(path.endsWith('/AGENTS.md')||path==='AGENTS.md'||isHtmlPath(path))return path;return path.endsWith('.md')?path.slice(0,-3):undefined}
function vaultAssetRelPath(root,file){const r=relative(root,resolve(file));if(!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r))return;const path=r.split(sep).join('/');return isImageAssetPath(path)?path:undefined}
const shellWritePaths=(command,cwd)=>{
 if(typeof command!=='string')return []
 const cd=command.match(/(?:^|[;&|]\s*)cd\s+([^\s;&|]+)/)
 const base=cd?resolve(cwd,cd[1]):cwd
 const out=[]
 for(const m of command.matchAll(/(?:^|[^>])>>?\s*(["']?)([^\s"';&|]+)\1/g))out.push(resolve(base,m[2]))
 for(const m of command.matchAll(/(?:^|[;&|]\s*)tee\s+(?:-a\s+)?(["']?)([^\s"';&|]+)\1/g))out.push(resolve(base,m[2]))
 for(const m of command.matchAll(/(?:^|[;&|]\s*)(?:cp|mv|install)\s+(?:-[a-zA-Z]+\s+)*(?:["'][^"']+["']|[^\s;&|]+)\s+(["']?)([^\s"';&|]+)\1/g))out.push(resolve(base,m[2]))
 return [...new Set(out)]
}
const sha256=s=>createHash('sha256').update(s).digest('hex')
const READ_TOOLS=new Set(['read','read_file','view_file'])
const WHOLE_WRITE_TOOLS=new Set(['write','write_file'])
const PATCH_WRITE_TOOLS=new Set(['edit','apply_patch','edit_file','multi_edit','replace_file_content','str_replace_editor'])
const OBSERVED_TOOLS=new Set([...READ_TOOLS,...WHOLE_WRITE_TOOLS,...PATCH_WRITE_TOOLS])
const isViewOnlyEditor=exec=>exec?.name==='str_replace_editor'&&(exec?.arguments?.command??exec?.args?.command)==='view'
const extractArgPaths=exec=>{
 const args=exec?.arguments??exec?.args??exec?.input
 if(!args||typeof args!=='object')return []
 const cwd=typeof args.cwd==='string'&&args.cwd?args.cwd:process.cwd()
 if(exec?.name==='apply_patch'){
  const src=typeof args.input==='string'?args.input:(typeof args.patch==='string'?args.patch:'')
  return [...src.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move to:\s*(.+)$/gm)]
    .map(m=>resolve(cwd,(m[1]??m[2]??'').trim()))
 }
 const out=[]
 for(const k of ['file_path','filePath','path','target_file','TargetFile','filename']){
  if(typeof args[k]==='string'&&args[k].trim())out.push(resolve(cwd,args[k]))
 }
 if(Array.isArray(args.edits)){
  for(const e of args.edits){
   if(!e||typeof e!=='object')continue
   for(const k of ['file_path','filePath','path','target_file','TargetFile','filename']){
    if(typeof e[k]==='string'&&e[k].trim())out.push(resolve(cwd,e[k]))
   }
  }
 }
 return [...new Set(out)]
}
const atomicWriteVaultFile=async(file,text)=>{
 await mkdir(dirname(file),{recursive:true,mode:0o770}).catch(()=>{})
 const tmp=join(dirname(file),'.aa-'+randomUUID())
 try{await writeFile(tmp,text,{mode:0o660,flag:'wx'});await chmod(tmp,0o660).catch(()=>{});await rename(tmp,file)}
 finally{await unlink(tmp).catch(()=>{})}
}
const MAX_NOTICE_SUMMARY_CHARS=120
const boundNoticeSummary=summary=>{
 const text=typeof summary==='string'&&summary.trim()?summary.trim():'Vault notice'
 return text.length<=MAX_NOTICE_SUMMARY_CHARS?text:`${text.slice(0,MAX_NOTICE_SUMMARY_CHARS-1)}…`
}
/**
 * Build a DSH v4-compliant `UserMessage` for `tools/post-execute` `additionalContexts`.
 * DSH's `agent-loop` splices each entry directly into `agent/inbox/spliced` (`next-step`),
 * which requires message objects with `id`, `role: 'user'`, `content`, and a producer-owned `source.kind`
 * (never bare strings, which crash `next-step` and break durable v4 session resume).
 */
export function createVaultContextMessage(text,summary='Vault notice'){
 return Object.freeze({
  id:randomUUID(),
  role:'user',
  content:Object.freeze([Object.freeze({type:'text',text:String(text)})]),
  source:Object.freeze({
   kind:'anywhere-vault-feedback',
   form:'notice',
   summary:boundNoticeSummary(summary),
  }),
 })
}
const MAX_LAST_SEEN_ENTRIES=64
const MAX_LAST_SEEN_TOTAL_CHARS=4*1024*1024
const MAX_PRE_SNAPSHOTS=64
const MAX_PRE_SNAPSHOT_TOTAL_CHARS=4*1024*1024
const MAX_GUIDE_READS=128
export function installVaultObserver(ctx,{root,emit,requestObserve}){
 const reads=new Map(),lastSeen=new Map(),preSnapshots=new Map(),work=new Set(),handledCalls=new Set()
 let lastSeenChars=0,preSnapshotChars=0
 const callKeyOf=exec=>typeof exec?.callId==='string'&&exec.callId?`${exec.agent?.id??''}\0${exec.callId}`:undefined
 const markHandled=key=>{if(!key)return;handledCalls.add(key);if(handledCalls.size>512){const first=handledCalls.values().next().value;if(first!==undefined)handledCalls.delete(first)}}
 const snapCharSize=snap=>{let total=0;for(const v of snap.values()){if(typeof v?.body==='string')total+=v.body.length}return total}
 const setLastSeen=(agentId,path,body)=>{
  if(typeof agentId!=='string'||!agentId||typeof path!=='string'||!path||typeof body!=='string')return
  const key=agentId+'\0'+path
  const prev=lastSeen.get(key)
  if(prev){lastSeenChars-=prev.body.length;lastSeen.delete(key)}
  lastSeen.set(key,{body,hash:sha256(body)})
  lastSeenChars+=body.length
  while(lastSeen.size>MAX_LAST_SEEN_ENTRIES||(lastSeenChars>MAX_LAST_SEEN_TOTAL_CHARS&&lastSeen.size>1)){
   const first=lastSeen.keys().next().value
   if(first===undefined)break
   const evicted=lastSeen.get(first)
   if(evicted)lastSeenChars-=evicted.body.length
   lastSeen.delete(first)
  }
 }
 const setPreSnapshot=(key,snap)=>{
  if(!key||!snap||snap.size===0)return
  const prev=preSnapshots.get(key)
  if(prev){preSnapshotChars-=snapCharSize(prev);preSnapshots.delete(key)}
  const added=snapCharSize(snap)
  preSnapshots.set(key,snap)
  preSnapshotChars+=added
  while(preSnapshots.size>MAX_PRE_SNAPSHOTS||(preSnapshotChars>MAX_PRE_SNAPSHOT_TOTAL_CHARS&&preSnapshots.size>1)){
   const first=preSnapshots.keys().next().value
   if(first===undefined)break
   const evicted=preSnapshots.get(first)
   if(evicted)preSnapshotChars-=snapCharSize(evicted)
   preSnapshots.delete(first)
  }
 }
 const takePreSnapshot=key=>{
  if(!key)return undefined
  const snap=preSnapshots.get(key)
  if(snap){preSnapshotChars-=snapCharSize(snap);preSnapshots.delete(key)}
  return snap
 }
 const setGuideRead=(key,held)=>{
  reads.delete(key)
  reads.set(key,held)
  while(reads.size>MAX_GUIDE_READS){
   const first=reads.keys().next().value
   if(first===undefined)break
   reads.delete(first)
  }
 }

 // Capture pre-edit disk state (both existing files and non-existent creation targets inside Vault)
 // so rejected or unattributed Vault mutations can be rolled back cleanly on disk.
 ctx.on('tools/pre-execute',async(exec,next)=>{
  try{
   const name=exec?.name
   if(typeof exec?.agent?.id==='string'&&(WHOLE_WRITE_TOOLS.has(name)||(PATCH_WRITE_TOOLS.has(name)&&!isViewOnlyEditor(exec)))){
    const key=callKeyOf(exec)
    if(key){
     const canonicalRoot=await realpath(root).catch(()=>undefined)
     if(canonicalRoot){
      const snap=new Map()
      for(const candidate of extractArgPaths(exec)){
       try{
        const canonicalFile=canonicalPath(candidate)
        const docPath=vaultDocPath(canonicalRoot,canonicalFile)
        if(!docPath)continue
        try{
         const st=await lstat(canonicalFile)
         if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
         const body=await readFile(canonicalFile,'utf8')
         snap.set(canonicalFile,{existed:true,docPath,body,hash:sha256(body)})
        }catch(err){
         if(err&&err.code==='ENOENT'){
          snap.set(canonicalFile,{existed:false,docPath})
         }
        }
       }catch{/* outside vault */}
      }
      if(snap.size>0)setPreSnapshot(key,snap)
     }
    }
   }
  }catch{/* never block pre-execute */}
  return next()
 })

 const rollbackVaultFile=async(file,prevBody,existed)=>{
  try{
   if(existed===true&&typeof prevBody==='string'){
    await atomicWriteVaultFile(file,prevBody)
   }else if(existed===false){
    await unlink(file).catch(()=>{})
   }
  }catch{/* best-effort rollback */}
 }

 const inspectTool=async(exec,result,preSnapMap)=>{
  if(typeof exec.agent?.id!=='string'||(result?.isError&&exec.name!=='apply_patch'))return null
  const isRead=READ_TOOLS.has(exec.name)||isViewOnlyEditor(exec)
  const isWholeWrite=WHOLE_WRITE_TOOLS.has(exec.name)
  const isPatchWrite=!isRead&&PATCH_WRITE_TOOLS.has(exec.name)
  if(!isRead&&!isWholeWrite&&!isPatchWrite)return null
  const value=result?.value
  const targets=exec.name==='apply_patch'
    ?(value?.operations??[]).flatMap(op=>(op.changes??[]).map(c=>({
       file:c.path,
       before:typeof c.before==='string'?c.before:undefined,
       after:c.after===null?null:(typeof c.after==='string'?c.after:undefined),
     })))
    :(()=>{
       const primary=typeof value?.path==='string'?[value.path]:extractArgPaths(exec)
       return primary.map(file=>({
         file,
         before:typeof value?.before==='string'?value.before:undefined,
         after:typeof value?.after==='string'?value.after:undefined,
       }))
     })()
  const readHits=[],writeHits=[],deleteHits=[],truncatedHints=[],seenCanonical=new Set()
  for(const target of targets){
    const file=target?.file
    if(typeof file!=='string')continue
    let canonicalRoot
    try{canonicalRoot=await realpath(root)}catch{continue}
    const canonicalFile=target.after===null?canonicalPath(file):(await realpath(file).catch(()=>canonicalPath(file)))
    if(seenCanonical.has(canonicalFile))continue
    seenCanonical.add(canonicalFile)
    const path=vaultDocPath(canonicalRoot,canonicalFile)
    if(!path){
      if(!isRead&&target.after!==null&&vaultAssetRelPath(canonicalRoot,canonicalFile)){
        let directory=canonicalRoot
        for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
        await chmod(canonicalFile,0o660).catch(()=>{})
      }
      continue
    }
    if(target.after===null){
      const preSnap=preSnapMap?.get(canonicalFile)
      const prevBody=typeof target.before==='string'?target.before:(preSnap?.existed?preSnap.body:undefined)
      deleteHits.push({path,file:canonicalFile,prevBody})
      continue
    }
    let st
    try{st=await lstat(file)}catch{continue}
    if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
    if(isRead){
      const body=await readFile(file,'utf8')
      // Record last-seen snapshot for EVERY Vault doc read so a later whole-file `write` carries its true base.
      setLastSeen(exec.agent.id,path,body)
      if(!path.endsWith('AGENTS.md')||!Array.isArray(value?.lines))continue
      const key=exec.agent.id+'\0'+path,held=reads.get(key)??{body,seen:new Set()}
      if(held.body!==body){held.body=body;held.seen.clear()}
      const expected=body.split(/\r?\n/);if(expected.at(-1)==='')expected.pop()
      for(const line of value.lines)if(Number.isInteger(line.number)&&expected[line.number-1]===line.text)held.seen.add(line.number)
      setGuideRead(key,held)
      // A guide is considered read when every NON-EMPTY line was returned. Some providers omit blank lines from `lines`
      // (while keeping the real line numbers), so requiring blank lines to match would make large guides impossible to
      // complete; a truncated window still misses later non-empty lines and stays unread.
      const required=expected.map((text,i)=>({number:i+1,text})).filter(line=>line.text.trim()!=='')
      const missing=required.filter(line=>!held.seen.has(line.number))
      if(missing.length>0){
        const firstMissing=missing[0].number
        truncatedHints.push(createVaultContextMessage(
          `[Anywhere 提示] 你读取的指南 ${path} 尚未读完（共 ${expected.length} 行，尚缺第 ${firstMissing} 行起共 ${missing.length} 个非空行）。写入该目录文档前请用 read(offset=${firstMissing}) 读完剩余内容，否则会被 E_GUIDE_UNREAD 拒绝。`,
          `Vault guide unread: ${path}`,
        ))
        continue
      }
      readHits.push({path,body})
    }else{
      // Native tools create 0600 files under the Chief's umask. The owning
      // runtime grants the shared Vault group access before Core reads them.
      let directory=canonicalRoot
      for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
      await chmod(canonicalFile,0o660).catch(()=>{})
      const body=typeof target.after==='string'?target.after:await readFile(file,'utf8')
      const seen=lastSeen.get(exec.agent.id+'\0'+path)
      const beforeSnap=typeof target.before==='string'?{body:target.before,hash:sha256(target.before)}:undefined
      const rawPre=preSnapMap?.get(canonicalFile)
      const preSnap=rawPre?.existed&&typeof rawPre.body==='string'?{body:rawPre.body,hash:rawPre.hash}:undefined
      // Whole-file `write` is composed from what the agent last saw in this session (avoiding clobbering concurrent DB
      // writes that landed on disk after `read`); targeted `edit`/`apply_patch` diffs apply onto the file's `before`.
      const base=isWholeWrite?(seen??beforeSnap??preSnap):(beforeSnap??preSnap??seen)
      writeHits.push({
        path,
        file:canonicalFile,
        body,
        existed:rawPre?rawPre.existed:(beforeSnap!==undefined),
        rollbackBody:rawPre?.existed?rawPre.body:beforeSnap?.body,
        ...(base?{base_body:base.body,base_body_hash:base.hash}:{}),
      })
    }
  }
  return {readHits,writeHits,deleteHits,truncatedHints}
 }

 const stripWriteMeta=writes=>writes.map(({file:_file,existed:_existed,rollbackBody:_rollbackBody,...rest})=>rest)

 const recordShell=async(exec,result)=>{
  if(typeof exec.agent?.id!=='string'||result?.isError)return
  const shellArgs=exec.arguments??exec.args
  if(typeof shellArgs?.command!=='string')return
  const shellPaths=shellWritePaths(shellArgs.command, shellArgs.cwd??process.cwd())
  for(const file of shellPaths){
   try{const canonicalRoot=await realpath(root),canonicalFile=await realpath(file),path=vaultDocPath(canonicalRoot,canonicalFile)
     if(!path){
       if(vaultAssetRelPath(canonicalRoot,canonicalFile)){
         const st=await lstat(file);if(!st.isSymbolicLink()&&st.isFile()){
           let directory=canonicalRoot
           for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
           await chmod(canonicalFile,0o660).catch(()=>{})
         }
       }
       continue
     }
     const st=await lstat(file);if(st.isSymbolicLink()||!st.isFile()||st.size>1000000)continue
     let directory=canonicalRoot
     for(const part of relative(canonicalRoot,dirname(canonicalFile)).split(sep).filter(Boolean)){directory=join(directory,part);await chmod(directory,0o2770).catch(()=>{})}
     await chmod(canonicalFile,0o660).catch(()=>{})
     const body=await readFile(file,'utf8')
     const seen=lastSeen.get(exec.agent.id+'\0'+path)
     emit({type:'vault-observation',id:exec.agent.id,reads:[],writes:[{path,body,...(seen?{base_body:seen.body,base_body_hash:seen.hash}:{})}]})
     setLastSeen(exec.agent.id,path,body)
   }catch{/* not an existing vault file */}
  }
 }

 // Synchronous waterfall hook: commits guide receipts before `read` returns, warns immediately if an AGENTS.md read
 // was truncated, and validates native Vault writes synchronously inside the same tool call so validation errors
 // never cause a premature assistant reply or a second turn.
 ctx.on('tools/post-execute',async(exec,result,next)=>{
  const name=exec?.name
  if(!OBSERVED_TOOLS.has(name))return next()
  const key=callKeyOf(exec)
  const preSnapMap=takePreSnapshot(key)
  let inspected
  try{inspected=await inspectTool(exec,result,preSnapMap)}catch{
    if(preSnapMap&&preSnapMap.size>0){
      for(const [file,snap] of preSnapMap.entries()){
        await rollbackVaultFile(file,snap.body,snap.existed)
      }
      markHandled(key)
      return {kind:'block',feedback:[{type:'text',text:'[Anywhere 文档校验失败] 无法完成 Vault 写入检查，已回滚本地修改。'}],info:{name:'VaultValidationError',code:'E_VAULT_OBSERVE',paths:[...preSnapMap.values()].map(s=>s.docPath)}}
    }
    return next()
  }
  if(!inspected)return next()
  if(inspected.readHits.length>0||inspected.writeHits.length>0||inspected.deleteHits.length>0||inspected.truncatedHints.length>0)markHandled(key)

  if(inspected.deleteHits.length>0){
    for(const hit of inspected.deleteHits){
      if(typeof hit.prevBody==='string')await rollbackVaultFile(hit.file,hit.prevBody,true)
    }
    for(const hit of inspected.writeHits){
      await rollbackVaultFile(hit.file,hit.rollbackBody,hit.existed)
    }
    const delPaths=inspected.deleteHits.map(d=>d.path)
    return {kind:'block',feedback:[{type:'text',text:`[Anywhere 文档校验未通过] Agent 禁止删除 Vault 文档（${delPaths.join('、')}），已恢复原文件。`}],info:{name:'VaultValidationError',code:'E_AGENT_DELETE',paths:delPaths}}
  }

  const extraContexts=[...inspected.truncatedHints]
  if(inspected.readHits.length>0){
    const payload={id:exec.agent.id,reads:inspected.readHits,writes:[]}
    if(typeof requestObserve==='function')await requestObserve(payload,5000).catch(()=>{})
    else emit({type:'vault-observation',...payload})
  }
  if(inspected.writeHits.length>0){
    const payload={id:exec.agent.id,reads:[],writes:stripWriteMeta(inspected.writeHits)}
    if(typeof requestObserve==='function'){
      const obs=await requestObserve(payload,15000).catch(()=>({
        ok:false,
        code:'E_VAULT_SYNC',
        paths:inspected.writeHits.map(w=>w.path),
        feedback:'[Anywhere 文档同步失败] 本次 Vault 文档写入未能确认同步到文档库，已回滚本地磁盘修改，请重试。',
      }))
      if(!obs||obs.ok===false||obs.unclaimed===true){
        const failedSet=Array.isArray(obs?.paths)&&obs.paths.length>0?new Set(obs.paths):null
        for(const hit of inspected.writeHits){
          if(!failedSet||failedSet.has(hit.path)){
            await rollbackVaultFile(hit.file,hit.rollbackBody,hit.existed)
          }
        }
        const text=typeof obs?.feedback==='string'&&obs.feedback?obs.feedback:'[Anywhere 文档校验未通过] 本次 Vault 文档写入未生效，已回滚磁盘修改，请先重新读取最新版本并重试。'
        return {kind:'block',feedback:[{type:'text',text}],info:{name:'VaultValidationError',code:obs?.code||'E_DOC_INVALID',paths:obs?.paths||inspected.writeHits.map(w=>w.path)}}
      }
      for(const hit of inspected.writeHits){
        const mergedBody=obs?.mergedBodies&&typeof obs.mergedBodies[hit.path]==='string'?obs.mergedBodies[hit.path]:undefined
        if(mergedBody!==undefined){
          const currentDisk=await readFile(hit.file,'utf8').catch(()=>undefined)
          if(currentDisk!==mergedBody)await atomicWriteVaultFile(hit.file,mergedBody).catch(()=>{})
          setLastSeen(exec.agent.id,hit.path,mergedBody)
        }else{
          setLastSeen(exec.agent.id,hit.path,hit.body)
        }
      }
      if(Array.isArray(obs?.mergedPaths)&&obs.mergedPaths.length>0){
        extraContexts.push(createVaultContextMessage(
          `[Anywhere 提示] 文档 ${obs.mergedPaths.join('、')} 存在并发更新，已自动三方合并并保留双方修改，当前磁盘文件已同步为最新合并版本。`,
          `Vault concurrent merge: ${obs.mergedPaths.join(', ')}`,
        ))
      }
    }else{
      emit({type:'vault-observation',...payload})
      for(const hit of inspected.writeHits)setLastSeen(exec.agent.id,hit.path,hit.body)
    }
  }
  const decision=await next()
  if(extraContexts.length>0){
    const base=decision&&typeof decision==='object'?decision:{kind:'accept'}
    return {...base,additionalContexts:[...(Array.isArray(base.additionalContexts)?base.additionalContexts:[]),...extraContexts]}
  }
  return decision
 })

 // Fallback for shell redirections and environments where only `tools/result` is emitted.
 const recordFallback=async(exec,result)=>{
  const key=callKeyOf(exec)
  const preSnapMap=takePreSnapshot(key)
  if(key&&handledCalls.has(key)){handledCalls.delete(key);return}
  const shellArgs=exec.arguments??exec.args
  if(typeof shellArgs?.command==='string'){await recordShell(exec,result);return}
  const inspected=await inspectTool(exec,result,preSnapMap)
  if(!inspected)return
  for(const r of inspected.readHits)emit({type:'vault-observation',id:exec.agent.id,reads:[r],writes:[]})
  for(const w of stripWriteMeta(inspected.writeHits))emit({type:'vault-observation',id:exec.agent.id,reads:[],writes:[w]})
  for(const hit of inspected.writeHits)setLastSeen(exec.agent.id,hit.path,hit.body)
 }
 ctx.on('tools/result',(exec,result)=>{const job=recordFallback(exec,result).catch(()=>emit({type:'status',code:'E_DSH_VAULT_OBSERVE'}));work.add(job);void job.finally(()=>work.delete(job))})
 return{idle:()=>Promise.allSettled([...work])}
}
