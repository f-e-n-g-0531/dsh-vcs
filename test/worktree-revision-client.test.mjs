import test from 'node:test';
import assert from 'node:assert/strict';
import {frontendHarness,button,input,nodeText} from './frontend-harness.mjs';

const a='a'.repeat(40),b='b'.repeat(40),snapshot='c'.repeat(64),id='d'.repeat(64);
const file={id,path:'test.txt',status:'modified'};
const list={base:a,snapshot,changes:[file],exclusions:{sparse:1}};
const diff={...file,base:a,snapshot,left:{text:'old'},right:{text:'work'},preview:{complete:true}};
const changes='vcs/worktree-revision-changes',compare='vcs/worktree-revision-compare';
function panel(overrides={}){
 const calls=[];
 const props={sessionId:'s',repositoryId:'r',commits:[{id:a,subject:'A'},{id:b,subject:'B'}],t:key=>key,onRediscover:()=>assert.fail('unexpected rediscovery'),rpc:async(endpoint,payload,signal)=>{
  calls.push({endpoint,payload,signal});
  if(overrides[endpoint])return overrides[endpoint](payload,signal);
  if(endpoint===changes)return {...list,base:payload.base};
  if(endpoint===compare)return diff;
  if(endpoint==='vcs/revision-changes')return {changes:[]};
  throw Error('Unexpected '+endpoint);
 }};
 const h=frontendHarness('src/RevisionPanel.jsx',props);
 return {h,props,calls};
}
const select=async(h,key,value)=>{input(h,key).props.onChange({target:{value}});await h.flush();};
const show=async h=>{await h.flush();await select(h,'revisionBase',a);await select(h,'revisionTarget','worktree');};

test('worktree UI aborts previous selection when switching to normal A/B',async()=>{
 let finish;const {h,calls}=panel({[compare]:()=>new Promise(resolve=>{finish=resolve;})});
 try{
  await show(h);assert.equal(button(h,'revisionSwap'),undefined);assert.match(nodeText(h.tree),/revisionWorktreeExcluded/);
  button(h,'modified · test.txt').props.onClick();await h.flush();
  const pending=calls.find(call=>call.endpoint===compare);assert.deepEqual([pending.payload.base,pending.payload.snapshot,pending.payload.id],[a,snapshot,id]);
  await select(h,'revisionTarget',b);assert.equal(pending.signal.aborted,true);
  finish(diff);await h.flush();assert.doesNotMatch(nodeText(h.tree),/test\.txt/);
  assert.deepEqual(calls.map(call=>call.endpoint),[changes,compare,'vcs/revision-changes']);
  assert.ok(button(h,'revisionSwap'));
 }finally{h.dispose();}
});

test('worktree UI clears stale or mismatched comparisons and requires explicit refresh',async()=>{
 for(const mismatch of ['error','response']){
  const {h,calls}=panel({[compare]:()=>{if(mismatch==='error')throw Object.assign(Error('stale'),{code:'vcs/selection-changed'});return {...diff,base:b};}});
  try{
   await show(h);button(h,'modified · test.txt').props.onClick();await h.flush();
   assert.match(nodeText(h.tree),/revisionWorktreeStale/);assert.equal(button(h,'modified · test.txt'),undefined);
   assert.equal(calls.filter(call=>call.endpoint===changes).length,1);
   button(h,'revisionWorktreeRefresh').props.onClick();await h.flush();
   assert.equal(calls.filter(call=>call.endpoint===changes).length,2);assert.ok(button(h,'modified · test.txt'));
  }finally{h.dispose();}
 }
});

test('worktree UI explains a decoded line-ending-only byte difference',async()=>{
 const {h}=panel({[compare]:()=>({...diff,left:{text:'line\n'},right:{text:'line\r\n'}})});
 try{await show(h);button(h,'modified · test.txt').props.onClick();await h.flush();assert.match(nodeText(h.tree),/revisionWorktreePresentation/);}
 finally{h.dispose();}
});

test('worktree UI rejects a mismatched list and ignores a response from the previous repository',async()=>{
 let finish,count=0;const {h,props,calls}=panel({[changes]:()=>++count===1?new Promise(resolve=>{finish=resolve;}):{...list,base:b}});
 try{
  await show(h);h.update({...props,repositoryId:'replacement'});await h.flush();assert.equal(calls[0].signal.aborted,true);
  finish(list);await h.flush();assert.equal(button(h,'modified · test.txt'),undefined);
  await show(h);assert.match(nodeText(h.tree),/revisionWorktreeStale/);assert.equal(button(h,'modified · test.txt'),undefined);
 }finally{h.dispose();}
});
