import React,{useEffect,useState} from 'react';
import HistoryComparison from './HistoryComparison.jsx';
import HistoryViewer from './HistoryViewer.jsx';
import ComparisonFocus from './ComparisonFocus.jsx';
import {filterCommitFiles} from './history-filter.mjs';
export function useRevisionReferences({sessionId,repositoryId,rpc,onRediscover,onReferencesLoaded}){
 const [refs,setRefs]=useState([]),[loaded,setLoaded]=useState(false),[load,setLoad]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{
  if(!load)return;const controller=new AbortController();setBusy(true);setError('');
  rpc('vcs/references',{sessionId,repositoryId},controller.signal).then(value=>{if(!controller.signal.aborted){setRefs(value.references);setLoaded(true);onReferencesLoaded?.(value.references);}}).catch(e=>{if(controller.signal.aborted)return;setError(e.message);if(e.code==='vcs/rediscover-required')onRediscover();}).finally(()=>{if(!controller.signal.aborted)setBusy(false);});
  return()=>controller.abort();
 },[sessionId,repositoryId,load]);
 return {refs,loaded,busy,error,reload:()=>setLoad(n=>n+1)};
}

function RevisionFiles({sessionId,repositoryId,base,target,rpc,t,onRediscover}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[retry,setRetry]=useState(0),[selected,setSelected]=useState(null),[query,setQuery]=useState('');
 const [focused,setFocused]=useState(false);
 useEffect(()=>{
  const controller=new AbortController();setData(null);setError('');setSelected(null);setFocused(false);
  rpc('vcs/revision-changes',{sessionId,repositoryId,base,target},controller.signal).then(value=>{if(!controller.signal.aborted)setData(value);}).catch(e=>{if(controller.signal.aborted)return;setError(e.message);if(e.code==='vcs/rediscover-required')onRediscover();});
  return()=>controller.abort();
 },[sessionId,repositoryId,base,target,retry]);
 if(error)return <p role="alert">{error} <button onClick={()=>setRetry(n=>n+1)}>{t('retry')}</button></p>;
 if(!data)return <p role="status">{t('loading')}</p>;
 const files=filterCommitFiles(data.changes,query);
 return <div className="vcs-revision-files" data-comparison-focused={!!selected&&focused}><div className="vcs-revision-picker"><label>{t('commitFileSearch')} <input aria-label={t('commitFileSearch')} value={query} onChange={e=>{setQuery(e.target.value);setSelected(null);setFocused(false);}}/></label><span> {files.length} / {data.changes.length}</span>
 {!!data.changes.length&&!files.length&&<p role="status">{t('emptySearch')}</p>}
 {!data.changes.length&&<p>{t('revisionEmpty')}</p>}<ul>{files.map(file=><li key={file.id}><button aria-pressed={selected===file.id} onClick={()=>setSelected(file.id)}>{file.status} · {file.oldPath?file.oldPath+' → ':''}{file.path}</button></li>)}</ul></div>
 {selected&&<div className="vcs-commit-comparison"><ComparisonFocus t={t} focused={focused} onToggle={setFocused}/><HistoryComparison key={selected} sessionId={sessionId} repositoryId={repositoryId} base={base} target={target} id={selected} rpc={rpc} t={t} onRediscover={onRediscover}/></div>}</div>;
}
const worktreeToken=/^[a-f0-9]{64}$/;
function WorktreePreview({sessionId,repositoryId,base,snapshot,file,rpc,t,onRediscover,onStale}){
 const {id}=file;
 const [comparison,setComparison]=useState(null),[error,setError]=useState(''),[retry,setRetry]=useState(0);
 useEffect(()=>{
  const controller=new AbortController();setComparison(null);setError('');
  rpc('vcs/worktree-revision-compare',{sessionId,repositoryId,base,snapshot,id},controller.signal).then(value=>{
   if(controller.signal.aborted)return;
   if(value?.base!==base||value?.snapshot!==snapshot||value?.id!==id||value?.path!==file.path||value?.status!==file.status||!value.left||!value.right){onStale();return;}
   setComparison(value);
  }).catch(e=>{
   if(controller.signal.aborted)return;
   if(e.code==='vcs/selection-changed'){onStale();return;}
   setError(e.message);if(e.code==='vcs/rediscover-required')onRediscover();
  });
  return()=>controller.abort();
 },[sessionId,repositoryId,base,snapshot,id,retry]);
 if(error)return <p role="alert">{error} <button onClick={()=>setRetry(n=>n+1)}>{t('retry')}</button></p>;
 if(!comparison)return <p role="status">{t('loading')}</p>;
 const rightLabel=t('revisionWorktreeTarget');
 const view={...comparison,right:{...comparison.right,label:rightLabel}};
 const absent=side=>comparison[side].absent?' · '+t('revisionWorktreeAbsent'):'';
 // Monaco and the fallback are line-oriented; an OID change need not render a changed line.
 const sameLines=comparison.status==='modified'&&comparison.preview?.complete&&
  comparison.left.text.replace(/\r\n?/g,'\n')===comparison.right.text.replace(/\r\n?/g,'\n');
 return <section className="vcs-history-comparison"><header className="vcs-comparison-heading"><h4>{comparison.path}</h4>
  <p><code>{base}</code>{absent('left')} → {rightLabel}{absent('right')}</p>
  {comparison.notice&&<p role="status">{comparison.notice}</p>}
  {sameLines&&<p role="status">{t('revisionWorktreePresentation')}</p>}
 </header>{comparison.preview?.complete?<HistoryViewer comparison={view} identity={JSON.stringify([sessionId,repositoryId,base,snapshot,id])} t={t}/>
  :<p role="status">{t(comparison.binary?'binary':'revisionWorktreeUnsupported')}</p>}</section>;
}

function WorktreeFiles({sessionId,repositoryId,base,rpc,t,onRediscover}){
 const [state,setState]=useState({}),[retry,setRetry]=useState(0),[selected,setSelected]=useState(null),[query,setQuery]=useState(''),[focused,setFocused]=useState(false);
 const reset=()=>{setSelected(null);setFocused(false);};
 const refresh=()=>{reset();setState({});setRetry(n=>n+1);};
 const stale=()=>{reset();setState({stale:true});};
 useEffect(()=>{
  const controller=new AbortController();
  rpc('vcs/worktree-revision-changes',{sessionId,repositoryId,base},controller.signal).then(data=>{
   if(controller.signal.aborted)return;
   if(data?.base!==base||!worktreeToken.test(data?.snapshot)||!Array.isArray(data?.changes)||data.changes.some(row=>!row||!worktreeToken.test(row.id)||typeof row.path!=='string'||!['added','deleted','modified'].includes(row.status))){stale();return;}
   setState({data});
  }).catch(e=>{
   if(controller.signal.aborted)return;
   if(e.code==='vcs/selection-changed')stale();
   else{setState({error:e.message});if(e.code==='vcs/rediscover-required')onRediscover();}
  });
  return()=>controller.abort();
 },[sessionId,repositoryId,base,retry]);
 const {data,error,stale:isStale}=state,loading=!data&&!error&&!isStale;
 const files=data?filterCommitFiles(data.changes,query):[];
 const excluded=Object.values(data?.exclusions??{}).reduce((sum,count)=>sum+count,0);
 const activeFile=data?.changes.find(row=>row.id===selected);
 return <div className="vcs-revision-files" data-comparison-focused={!!selected&&focused}>
  <div className="vcs-revision-picker">
   <button disabled={loading} onClick={refresh}>{t('revisionWorktreeRefresh')}</button>
   {isStale&&<p role="alert">{t('revisionWorktreeStale')}</p>}{error&&<p role="alert">{error}</p>}{loading&&<p role="status">{t('loading')}</p>}
   {data&&<><label>{t('commitFileSearch')} <input aria-label={t('commitFileSearch')} value={query} onChange={e=>{setQuery(e.target.value);reset();}}/></label><span> {files.length} / {data.changes.length}</span>
    {excluded>0&&<p role="status">{t('revisionWorktreeExcluded')}: {excluded}</p>}
    {!!data.changes.length&&!files.length&&<p role="status">{t('emptySearch')}</p>}
    {!data.changes.length&&<p>{t('revisionWorktreeEmpty')}</p>}
    <ul>{files.map(file=><li key={file.id}><button aria-pressed={selected===file.id} onClick={()=>setSelected(file.id)}>{file.status} · {file.path}</button></li>)}</ul></>}
  </div>
  {activeFile&&<div className="vcs-commit-comparison"><ComparisonFocus t={t} focused={focused} onToggle={setFocused}/><WorktreePreview key={selected} snapshot={data.snapshot} file={activeFile} onStale={stale} {...{sessionId,repositoryId,base,rpc,t,onRediscover}}/></div>}
 </div>;
}

const WORKTREE='worktree';
const fullOid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export default function RevisionPanel(props){
 return <ScopedRevisionPanel key={JSON.stringify([props.sessionId,props.repositoryId])} {...props}/>;
}
function ScopedRevisionPanel({commits=[],loadRecent=false,sessionId,repositoryId,rpc,t,onRediscover,onReferencesLoaded}){
 const [base,setBase]=useState(''),[target,setTarget]=useState(''),[manual,setManual]=useState(''),[invalidOid,setInvalidOid]=useState(false);
 const {refs,loaded,busy,error,reload}=useRevisionReferences({sessionId,repositoryId,rpc,onRediscover,onReferencesLoaded});
 const [recent,setRecent]=useState([]),[recentError,setRecentError]=useState(''),[retry,setRetry]=useState(0);
 useEffect(()=>{
  if(!loadRecent)return;
  const controller=new AbortController();setRecentError('');
  rpc('vcs/history',{sessionId,repositoryId,offset:0,limit:50},controller.signal).then(value=>{
   if(!controller.signal.aborted)setRecent(value.commits);
  }).catch(e=>{
   if(controller.signal.aborted)return;
   setRecentError(e.message);if(e.code==='vcs/rediscover-required')onRediscover();
  });
  return()=>controller.abort();
 },[loadRecent,sessionId,repositoryId,retry]);
 const available=loadRecent?recent:commits;
 const worktree=target===WORKTREE;
 const applyOid=e=>{e.preventDefault();const value=manual.trim().toLowerCase();setInvalidOid(!fullOid.test(value));if(fullOid.test(value)){setBase(value);setManual('');}};
 return <section className="vcs-revision-panel" aria-label={t('revisionTitle')}><div className="vcs-revision-controls"><h3>{t('revisionTitle')}</h3><p>{t('revisionScope')}</p>
 <button disabled={busy} onClick={reload}>{t('revisionLoadRefs')}</button><p>{t('revisionRefsScope')}</p>
 {loaded&&!busy&&!error&&<p role="status">{refs.length?`${t('revisionRefsCount')}: ${refs.length}`:t('revisionRefsEmpty')}</p>}
 {busy&&<p role="status">{t('loading')}</p>}{error&&<p role="alert">{error}</p>}{recentError&&<p role="alert">{recentError} <button onClick={()=>setRetry(n=>n+1)}>{t('retry')}</button></p>}
 {[[base,setBase,'revisionBase'],[target,setTarget,'revisionTarget']].map(([value,setValue,label])=><label key={label}>{t(label)} <select aria-label={t(label)} value={value} onChange={e=>{setValue(e.target.value);setInvalidOid(false);}}><option value="">—</option>
  {label==='revisionTarget'&&<option value={WORKTREE}>{t('revisionWorktreeTarget')}</option>}
  {!!available.length&&<optgroup label={t('revisionLoadedCommits')}>{available.map(c=><option key={c.id} value={c.id}>{c.id.slice(0,10)} · {c.subject}</option>)}</optgroup>}
  {!!refs.length&&<optgroup label={t('revisionLocalRefs')}>{refs.map(ref=><option key={ref.name} value={ref.commit}>{ref.name} · {ref.commit.slice(0,10)}</option>)}</optgroup>}
  {value&&value!==WORKTREE&&!available.some(c=>c.id===value)&&!refs.some(r=>r.commit===value)&&<option value={value}>{value}</option>}</select></label>)}
 {!worktree&&<button disabled={!base||!target} onClick={()=>{setBase(target);setTarget(base);}}>{t('revisionSwap')}</button>}
 {worktree&&<><form onSubmit={applyOid}><label>{t('revisionWorktreeBaseOid')} <input value={manual} maxLength={66} aria-invalid={invalidOid} placeholder="40 / 64" spellCheck={false} onChange={e=>{setManual(e.target.value);setInvalidOid(false);}}/></label>
  <button type="submit" disabled={!manual.trim()}>{t('revisionWorktreeUseOid')}</button>{invalidOid&&<p role="alert">{t('revisionWorktreeInvalidOid')}</p>}</form><p>{t('revisionWorktreeScope')}</p></>}
 <p style={{overflowWrap:'anywhere'}}><code>{base||'—'}</code> → {worktree?t('revisionWorktreeTarget'):<code>{target||'—'}</code>}</p></div>
 {base&&worktree&&<WorktreeFiles key={base} {...{sessionId,repositoryId,base,rpc,t,onRediscover}}/>}
 {base&&target&&!worktree&&<RevisionFiles key={JSON.stringify([sessionId,repositoryId,base,target])} {...{sessionId,repositoryId,base,target,rpc,t,onRediscover}}/>}
 </section>;
}
