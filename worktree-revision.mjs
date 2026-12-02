import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {git} from './local-command.mjs';
import {currentOperationBudget,withOperationBudget} from './src/operation-budget.mjs';
import {withComparisonPreview} from './src/preview-capabilities.mjs';
import {MAX_TEXT,decode} from './text-content.mjs';

const MAX_PATHS=4000, MAX_WORKTREE_BYTES=64*1024*1024;
const regular=mode=>mode==='100644'||mode==='100755';
const oidFor=(oid,length)=>oid.length===length&&/^[a-f0-9]+$/.test(oid);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const changed=()=>Object.assign(Error('Worktree comparison snapshot changed; refresh the comparison.'),{code:'vcs/selection-changed'});
const capacity=()=>Object.assign(Error('Worktree comparison exceeds its scan limit (4,000 paths or 64 MiB of raw worktree data). No partial list is shown.'),{code:'vcs/worktree-limit'});
const missing=error=>error.code==='ENOENT'||error.code==='ENOTDIR';
const fingerprint=s=>[s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

function parseListing(buffer,length,index=false){
 const text=utf8.decode(buffer);
 if(text&&!text.endsWith('\0'))throw Error('Incomplete Git path inventory.');
 const rows=new Map();
 for(const row of text.split('\0').slice(0,-1)){
  const tab=row.indexOf('\t'), name=row.slice(tab+1);
  const match=(index?/^([A-Z?]) (\d{6}) ([a-f0-9]+) ([0-3])$/:/^(\d{6}) (blob|commit) ([a-f0-9]+)$/).exec(row.slice(0,tab));
  if(tab<0||!name||!match||!oidFor(match[3],length))throw Error('Invalid Git path inventory.');
  const item=index?{mode:match[2],omit:match[1]==='S'?'sparse':match[4]!=='0'?'conflicted':null}:{mode:match[1],oid:match[3]};
  if(rows.has(name)){
   if(!index||item.omit!=='conflicted'||rows.get(name).omit!=='conflicted')throw Error('Ambiguous Git path inventory.');
  }else rows.set(name,item);
  if(rows.size>MAX_PATHS)throw capacity();
 }
 return rows;
}

function safeParts(name){
 if(name.length>4096||name.includes('\\'))return null;
 const parts=name.split('/');
 if(parts.some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.git'))return null;
 if(process.platform==='win32'&&parts.some(part=>/[<>:"|?*\u0000-\u001f]|[. ]$/.test(part)||/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(part)||/^(?:git|\.git)~[0-9]/i.test(part)))return null;
 return parts;
}

/** Resolve only managed names. Do not follow links, enter subordinate repositories, or read special files. */
async function inspectPath(root,name,parts,check){
 let target=root;
 for(let i=0;i<parts.length;i++){
  check();target=path.join(target,parts[i]);
  let stat;try{stat=await fs.lstat(target,{bigint:true});}catch(error){if(missing(error))return {kind:'absent'};throw error;}
  if(stat.isSymbolicLink())return {kind:'unsupported-type'};
  if(i===parts.length-1){
   // A directory replacing a tracked file is not that file; descendants are evaluated separately.
   if(stat.isDirectory())return {kind:'absent'};
   if(!stat.isFile())return {kind:'unsupported-type'};
   let real;try{real=await fs.realpath(target);}catch(error){if(missing(error))throw changed();throw error;}
   const relative=path.relative(root,real).split(path.sep).join('/');
   if(relative!==name){
    if(process.platform==='win32'&&relative.toLowerCase()===name.toLowerCase())return {kind:'absent'};
    return {kind:'unsupported-path'};
   }
   return {kind:'file',target,stamp:fingerprint(stat),size:stat.size};
  }
  if(!stat.isDirectory())return {kind:'absent'};
  try{await fs.lstat(path.join(target,'.git'));return {kind:'unsupported-path'};}
  catch(error){if(!missing(error))throw error;}
 }
 throw Error('Invalid worktree path.');
}

async function readRaw(root,name,parts,observed,check){
 const verify=async()=>{const named=await inspectPath(root,name,parts,check);if(named.kind!=='file'||named.stamp!==observed.stamp)throw changed();};
 await verify();
 let handle;
 try{handle=await fs.open(observed.target,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));}
 catch(error){if(missing(error)||error.code==='ELOOP')throw changed();throw error;}
 try{
  const opened=await handle.stat({bigint:true});
  if(!opened.isFile()||fingerprint(opened)!==observed.stamp)throw changed();
  const data=Buffer.alloc(Number(observed.size)+1);let offset=0;
  while(offset<data.length){check();const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
  if(offset!==Number(observed.size)||fingerprint(await handle.stat({bigint:true}))!==observed.stamp)throw changed();
  await verify();check();return data.subarray(0,offset);
 }finally{await handle.close();}
}

/** Fixed commit -> mutable checkout. Index entries identify tracked names and scope, never bytes. */
export async function readWorktreeRevision(root,{base,snapshot,id,signal},run=git){
 return withOperationBudget({signal},async()=>{
  const check=()=>currentOperationBudget().throwIfExpired();
  const command=(...args)=>run(root,args,MAX_TEXT,{signal:currentOperationBudget().signal});
  const format=(await command('rev-parse','--show-object-format')).toString('ascii').trim();
  const length=format==='sha1'?40:format==='sha256'?64:0;
  if(!length||!oidFor(base,length))throw Error('The base must be a full commit OID in this repository’s object format.');
  const resolved=(await command('rev-parse','--verify','--end-of-options',base+'^{commit}')).toString('ascii').trim();
  if(resolved!==base||(await command('cat-file','-t',base)).toString('ascii').trim()!=='commit')throw Error('Base must be an exact local commit object.');
  const readScope=async()=>{
   const ref=(await command('rev-parse','--symbolic-full-name','HEAD')).toString('utf8').trim();
   const head=(await command('rev-parse','--verify','HEAD')).toString('ascii').trim();
   if(!ref||!oidFor(head,length))throw Error('Worktree comparison requires a current HEAD commit.');
   const index=await command('ls-files','-t','--stage','-z');
   return {ref,head,index};
  };
  const tree=async oid=>parseListing(await command('ls-tree','--full-tree','-r','-z',oid),length);
  const scope=await readScope(), baseline=await tree(base), current=scope.head===base?baseline:await tree(scope.head);
  const index=parseListing(scope.index,length,true);
  const names=[...new Set([...baseline.keys(),...current.keys(),...index.keys()])].sort();
  if(names.length>MAX_PATHS)throw capacity();
  const exclusions={}, omitted=[], entries=[], observations=[];let bytes=0;
  const omit=(name,reason)=>{exclusions[reason]=(exclusions[reason]??0)+1;omitted.push([name,reason]);};
  for(const name of names){
   check();const from=baseline.get(name), committed=current.get(name), staged=index.get(name), parts=safeParts(name);
   if(!parts){omit(name,'unsupported-path');continue;}
   if(staged?.omit){omit(name,staged.omit);continue;}
   if([from,committed,staged].some(item=>item&&!regular(item.mode))){omit(name,'unsupported-type');continue;}
   // If no longer managed in this checkout, its historical name is absent by scope, even if an untracked file now uses it.
   let observed={kind:'absent'}, rawOid=null;
   if(committed||staged){
    observed=await inspectPath(root,name,parts,check);observations.push([name,parts,observed]);
    if(observed.kind==='file'){
     if(observed.size>BigInt(MAX_TEXT)){omit(name,'size-limit');continue;}
     bytes+=Number(observed.size);if(bytes>MAX_WORKTREE_BYTES)throw capacity();
     const data=await readRaw(root,name,parts,observed,check);
     // Object-ID framing is identical to git hash-object --no-filters (no Index bytes or Git filters).
     rawOid=createHash(format).update('blob '+data.length+'\0').update(data).digest('hex');
    }else if(observed.kind!=='absent'){omit(name,observed.kind);continue;}
   }
   if((from?.oid??null)!==rawOid){
    const status=!from?'added':rawOid===null?'deleted':'modified';
    entries.push({path:name,status,from,rawOid,observed});
   }
  }
  const version=digest(['worktree-revision-v1',root,base,scope.ref,scope.head,createHash('sha256').update(scope.index).digest('hex'),
   entries.map(row=>[row.path,row.status,row.rawOid]),omitted]);
  const list=entries.map(({path,status})=>({id:digest([version,path,status]),path,status}));
  let result;
  if(id!==undefined){
   if(snapshot!==version)throw changed();
   const selected=entries[list.findIndex(item=>item.id===id)];
   if(!selected)throw changed();
   const empty={text:'',absent:true};
   let left=empty,right=empty;
   if(selected.from){
    try{left=decode(await command('cat-file','blob',selected.from.oid));}
    catch(error){if(error.code!=='TOO_LARGE')throw error;left={text:'',previewReason:'size-limit',notice:'Base file exceeds the 2 MiB preview limit.'};}
   }
   if(selected.rawOid!==null){
    const data=await readRaw(root,selected.path,safeParts(selected.path),selected.observed,check);
    if(createHash(format).update('blob '+data.length+'\0').update(data).digest('hex')!==selected.rawOid)throw changed();
    right=decode(data);
   }
   result=withComparisonPreview({id,base,snapshot:version,path:selected.path,status:selected.status,left:{...left,label:base},
    right:{...right,label:'Working tree'},binary:!!(left.binary||right.binary),notice:[left.notice,right.notice].filter(Boolean).join(' ')});
  }else result={base,snapshot:version,changes:list,exclusions};
  const after=await readScope();
  if(after.ref!==scope.ref||after.head!==scope.head||!after.index.equals(scope.index))throw changed();
  // Detect rename, edits and type changes during the scan/preview, including initially absent paths.
  for(const [name,parts,before] of observations){
   const now=await inspectPath(root,name,parts,check);
   if(now.kind!==before.kind||now.stamp!==before.stamp)throw changed();
  }
  return result;
 });
}
