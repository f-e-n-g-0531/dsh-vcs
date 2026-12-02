import React,{useState,useEffect,useMemo,useRef} from 'react';
import {indexHistoryReferences} from './history-refs.mjs';
import CommitDetails,{CopyReviewLocation} from './CommitDetails.jsx';
import HistoryViewer from './HistoryViewer.jsx';
import HistoryGraph from './HistoryGraph.jsx';
import {useRevisionReferences} from './RevisionPanel.jsx';
import {filterLoadedCommits} from './history-filter.mjs';
import {mergeHistoryWindow} from './history-window.mjs';
import {reviewLocation,patchReviewLocation,pushReviewLocation,resolveReviewCoordinate,MAX_REVIEW_COORDINATE_LENGTH} from './review-location.mjs';
export default function HistoryPanel(props){
 return <ScopedHistoryPanel key={JSON.stringify([props.sessionId,props.repositoryId])} {...props}/>;
}
const ignoreRediscovery=()=>{};
function PinnedLine({value,t,onClose}){
 const {coordinate,segment,reading}=value;
 const {commit,path,line}=coordinate;
 const comparison=useMemo(()=>({path,left:{label:commit,text:segment.text},right:{label:commit,text:segment.text}}),[commit,path,segment]);
 return <section aria-label={t('reviewLocationLine')} style={{minHeight:0,overflow:'auto',padding:12}}>
  <button type="button" onClick={onClose}>{t('treeClose')}</button>
  <CopyReviewLocation coordinate={coordinate} t={t}/>
  {reading.partial&&<p role="status">{t('segmentPartialLine')}</p>}
  <HistoryViewer single line={line} startLine={reading.startLine} comparison={comparison} emptyLine={reading.emptyLine}
   identity={JSON.stringify([commit,path,line])} t={t}/>
 </section>;
}
function ScopedHistoryPanel({sessionId,repositoryId,rpc,t,onRediscover,showSearch=false}){
 const [selection,setSelection]=useState({...reviewLocation(),revision:0}),[query,setQuery]=useState('');
 const [navStack,setNavStack]=useState([]);
 const [paste,setPaste]=useState(''),[pasteStatus,setPasteStatus]=useState(''),[opened,setOpened]=useState(null);
 const opening=useRef(null),openHeading=useRef(null);
 const cancelOpen=()=>{opening.current?.abort();opening.current=null;setPasteStatus('');};
 useEffect(()=>()=>opening.current?.abort(),[]);
 useEffect(()=>{if(opened)openHeading.current?.focus();},[opened]);
 const openLocation=async event=>{
  event.preventDefault();
  if(opening.current)return;
  const controller=new AbortController();
  opening.current=controller;setPasteStatus('reviewLocationOpening');
  try {
   const value=await resolveReviewCoordinate(paste,{rpc,sessionId,repositoryId,signal:controller.signal});
   if(controller.signal.aborted)return;
   if(value.error){setPasteStatus(value.error);return;}
   const {commit,path,parentIndex,line}=value.coordinate;
   setNavStack([]);
   setSelection(old=>({...reviewLocation({id:commit,path,parentIndex,line}),revision:old.revision+1,pinned:true}));
   setOpened(value);setPasteStatus('reviewLocationOpened');
  } catch {
   if(!controller.signal.aborted)setPasteStatus('reviewLocationUnavailable');
  } finally {
   if(opening.current===controller)opening.current=null;
  }
 };
 const [references,setReferences]=useState(null),[historyTip,setHistoryTip]=useState(''),[historyRef,setHistoryRef]=useState('');
 const refsControl=useRevisionReferences({sessionId,repositoryId,rpc,onRediscover,onReferencesLoaded:setReferences});
 const navigateReference=value=>{const ref=(references||[]).find(row=>JSON.stringify([row.name,row.commit])===value);const tip=ref?.commit||'';setHistoryRef(value);setHistoryTip(tip);setSearch(old=>old?{...old,snapshot:tip||null}:null);setOffset(0);setQuery('');setSelected(null);setPage({commits:[],snapshot:null,nextOffset:null});};
 const [draft,setDraft]=useState({message:'',author:'',path:'',since:'',until:''}),[search,setSearch]=useState(null);
 const submitSearch=value=>{setSearch({values:value,snapshot:page.snapshot});setOffset(0);setQuery('');setSelected(null);setPage(old=>({...old,commits:[],nextOffset:null}));};
 const goBack=()=>{if(!offset)return;setPage(old=>({commits:[],snapshot:old.snapshot,nextOffset:null}));setSelected(null);setQuery('');setOffset(Math.max(0,offset-50));};
 const referenceIndex=useMemo(()=>indexHistoryReferences(references||[]),[references]);
 const selected=selection.id;
 const navigateCommit=(id,path=null,options={})=>{ cancelOpen();setOpened(null); if(selection.id)setNavStack(stack=>pushReviewLocation(stack,patchReviewLocation(selection,options.returnLocation||{}))); setSelection(old=>({...reviewLocation({id,path,...options}),revision:old.revision+1})); };
 const navigationBack=()=>{ if(!navStack.length)return;cancelOpen();setOpened(null); const prev=navStack[navStack.length-1]; setNavStack(stack=>stack.slice(0,-1)); setSelection(old=>({...reviewLocation(prev),revision:old.revision+1})); };
 const setSelected=(id,path=null)=>{cancelOpen();setOpened(null);setNavStack([]);setSelection(old=>({...reviewLocation({id,path}),revision:old.revision+1}));};
 const updateLocation=patch=>{
  if('path' in patch||'parentIndex' in patch||'line' in patch)cancelOpen();
  setSelection(old=>({...patchReviewLocation(old,patch),revision:old.revision,pinned:old.pinned}));
 };
 const [page,setPage]=useState({commits:[],snapshot:null,nextOffset:null}),[offset,setOffset]=useState(0),[retry,setRetry]=useState(0),[busy,setBusy]=useState(true),[error,setError]=useState('');
 // Scope changes remount locally; parent still remounts for refresh. Pagination pins first snapshot.
 // Reference identity also advances the request generation: two names may share one OID.
 useEffect(()=>{
  const controller=new AbortController();setBusy(true);setError('');
  rpc('vcs/history',{sessionId,repositoryId,offset,limit:50,...(search?{search:search.values}:{}),...((search?.snapshot||historyTip||page.snapshot)?{snapshot:search?.snapshot||historyTip||page.snapshot}:{})},controller.signal).then(value=>{
   if(!controller.signal.aborted){const merged=mergeHistoryWindow(page,value,offset);setPage(merged);const evicted=new Set(page.commits.filter(row=>!merged.commits.some(next=>next.id===row.id)).map(row=>row.id));setSelection(old=>!old.pinned&&evicted.has(old.id)?{...reviewLocation(),revision:old.revision+1}:old);}
  }).catch(e=>{if(controller.signal.aborted)return;setError(e.message);if(e.code==='vcs/rediscover-required')onRediscover();}).finally(()=>{if(!controller.signal.aborted)setBusy(false);});
  return()=>controller.abort();
 },[sessionId,repositoryId,offset,retry,search,historyTip,historyRef]);
 const commits=filterLoadedCommits(page.commits,query);
 const pasteFailed=pasteStatus&&pasteStatus!=='reviewLocationOpening'&&pasteStatus!=='reviewLocationOpened';
 const matchingLocation=opened&&(opened.coordinate.kind==='line'||(opened.coordinate.parentIndex===selection.parentIndex&&(opened.coordinate.path??null)===selection.path));
 return <section className="vcs-history vcs-history-browser" aria-label={t('history')} aria-busy={busy}>
 <div className="vcs-history-list"><p>{t('historyListOnly')}</p>{references!==null&&<p>{t('historyRefsScope')}</p>}
 <details className="vcs-history-location"><summary>{t('reviewLocationPaste')}</summary>
 <p id="vcs-review-location-scope">{t('reviewLocationScope')}</p>
 <form aria-label={t('reviewLocationPaste')} onSubmit={openLocation}>
 <label>{t('reviewLocationInput')} <input type="text" aria-invalid={!!pasteFailed} aria-describedby={pasteStatus?"vcs-review-location-scope vcs-review-location-status":"vcs-review-location-scope"} autoComplete="off" spellCheck={false} value={paste} maxLength={MAX_REVIEW_COORDINATE_LENGTH}
  onChange={e=>{cancelOpen();setPaste(e.target.value);}}/></label>
 <button type="submit" disabled={!paste.trim()||pasteStatus==='reviewLocationOpening'}>{t('reviewLocationOpen')}</button>
 </form>
 {pasteStatus&&<p id="vcs-review-location-status" role={pasteFailed?'alert':'status'}>{t(pasteStatus)}</p>}
 </details>
 <button disabled={refsControl.busy} onClick={refsControl.reload}>{t('revisionLoadRefs')}</button>
 {refsControl.busy&&<p role="status">{t('loading')}</p>}{refsControl.error&&<p role="alert">{refsControl.error}</p>}
 <label>{t('historyBranch')} <select aria-label={t('historyBranch')} value={historyRef} disabled={busy} onChange={e=>navigateReference(e.target.value)}><option value="">HEAD</option>{historyRef&&!(references||[]).some(ref=>JSON.stringify([ref.name,ref.commit])===historyRef)&&<option value={historyRef}>{JSON.parse(historyRef)[0]} · {historyTip.slice(0,10)} · {t('historyPinned')}</option>}{(references||[]).map(ref=>{const value=JSON.stringify([ref.name,ref.commit]);return <option key={value} value={value}>{ref.name} · {ref.commit.slice(0,10)}</option>;})}</select></label>{showSearch&&<details className="vcs-help"><summary>{t('historySearchHelp')}</summary><p>{t('historyBranchScope')}{historyTip&&<> · <code>{historyTip}</code></>}</p></details>}
 {showSearch&&<form className="vcs-history-search" aria-label={t('historyServerSearch')} onSubmit={e=>{e.preventDefault();submitSearch({...draft});}}><fieldset disabled={busy}><legend>{t('historyServerSearch')}</legend><details className="vcs-help"><summary>{t('historySearchHelp')}</summary><p>{t('historyServerScope')}</p></details>{['message','author','path','since','until'].map(field=><label key={field}>{t('historyServer_'+field)} <input maxLength={field==='since'||field==='until'?40:1024} placeholder={field==='since'||field==='until'?'YYYY-MM-DD[THH:MM[:SS][±HH:MM]]':undefined} aria-label={t('historyServer_'+field)} value={draft[field]} onChange={e=>setDraft(old=>({...old,[field]:e.target.value}))}/></label>)}<button type="submit">{t('historyServerApply')}</button><button type="button" onClick={()=>{setDraft({message:'',author:'',path:'',since:'',until:''});submitSearch({});}}>{t('historyServerClear')}</button></fieldset></form>}
 {search&&<p role="status">{t('historyServerActive')}: {JSON.stringify(search.values)} · <code>{search.snapshot||page.snapshot}</code></p>}
 {showSearch&&<><label>{t('historySearch')} <input aria-label={t('historySearch')} value={query} onChange={e=>{setQuery(e.target.value);setSelected(null);}}/></label><span> {commits.length} / {page.commits.length}</span></>}
 {!!page.commits.length&&<><p role="status">{t('historyWindow')}: {Math.max(0,(page.windowEnd??page.commits.length)-page.commits.length)}–{page.windowEnd??page.commits.length}</p>{showSearch&&<details className="vcs-help"><summary>{t('historySearchHelp')}</summary><p>{t('historyWindowScope')}</p></details>}</>}
 {!!page.commits.length&&!commits.length&&<p role="status">{t('historyNoMatch')}</p>}
 <ol className="vcs-commit-list">{commits.map(commit=><li key={commit.id}><button className="vcs-commit-row" aria-pressed={selected===commit.id} onClick={()=>setSelected(commit.id)}><span className="vcs-commit-subject">{commit.subject}</span></button><div className="vcs-commit-meta"><code title={commit.id}>{commit.id.slice(0,10)}</code> · {commit.author} · <time dateTime={commit.date}>{commit.date}</time></div>{referenceIndex.has(commit.id)&&<div aria-label={t('historyRefsLabel')} style={{overflowWrap:'anywhere'}}>{referenceIndex.get(commit.id).names.map(name=><span key={name}><code>{name}</code>{' '}</span>)}{referenceIndex.get(commit.id).hidden>0&&<span>{t('historyRefsMore')}: {referenceIndex.get(commit.id).hidden}</span>}</div>}</li>)}</ol>
 {busy&&<p role="status">{t('loading')}</p>}
 {error&&<p role="alert">{error} <button onClick={()=>setRetry(x=>x+1)}>{t('retry')}</button></p>}
 {!busy&&!error&&!page.commits.length&&<p>{t('historyEmpty')}</p>}
 {page.truncated&&<p role="status">{t('historyLimit')}</p>}
 {!!offset&&<button disabled={busy} onClick={goBack}>{t('historyBack')}</button>}
 {!error&&page.nextOffset!==null&&<button disabled={busy} onClick={()=>{cancelOpen();setOffset(page.nextOffset);}}>{t('historyMore')}</button>}
 {!!page.commits.length&&<HistoryGraph commits={page.commits} selected={selected} onSelect={setSelected} t={t}/>}
 </div><div className="vcs-history-details">
 {navStack.length>0&&<p className="vcs-history-back"><button onClick={navigationBack} aria-label={t('historyNavigationBack')}>{t('historyNavigationBack')} · {navStack[navStack.length-1].id.slice(0,10)}</button></p>}
 {matchingLocation&&<h3 ref={openHeading} tabIndex={-1} style={{overflowWrap:'anywhere'}}>
  {t(opened.coordinate.kind==='line'?'reviewLocationLine':opened.coordinate.kind==='change'?'reviewLocationChange':'reviewLocationCommit')} · <code title={opened.coordinate.commit}>{opened.coordinate.commit.slice(0,10)}</code>
  {opened.coordinate.path&&<> · {opened.coordinate.path}</>}{opened.coordinate.line&&<> · {t('blameOriginLine')}: {opened.coordinate.line}</>}
  {opened.details?.parent&&<> · {t('commitParent')}: {opened.coordinate.parentIndex+1} · <code>{opened.details.parent.slice(0,10)}</code></>}
 </h3>}
 {opened?.coordinate.kind==='line'?<PinnedLine key={selection.revision} value={opened} t={t} onClose={()=>setSelected(null)}/>
  :selected&&<CommitDetails key={JSON.stringify([selected,selection.revision])} compactSummary initialPath={selection.path} initialLocation={selection} verifiedLocation={opened} onLocationChange={updateLocation} sessionId={sessionId} repositoryId={repositoryId} commit={selected} onSelectCommit={navigateCommit} rpc={rpc} t={t} onRediscover={opened?ignoreRediscovery:onRediscover}/>}
 </div></section>;
}
