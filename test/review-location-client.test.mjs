import test from 'node:test';
import assert from 'node:assert/strict';
import {frontendHarness, button, findNode, nodeText} from './frontend-harness.mjs';
import {encodeReviewCoordinate} from '../src/review-location.mjs';

const A='a'.repeat(40), B='b'.repeat(40), C='c'.repeat(40), D='d'.repeat(40), change='f'.repeat(64);
const location={kind:'change',commit:A,parentIndex:1,path:'file.txt'};
const token=encodeReviewCoordinate(location);
const details={id:A,parentIndex:1,parents:[B,C],parent:C,changes:[{id:change,path:'file.txt',status:'modified'}]};
const fixture=(overrides={},environment={})=>{
 const calls=[];
 const props={sessionId:'s',repositoryId:'r',t:key=>key,onRediscover:()=>assert.fail('unexpected rediscovery'),rpc:async(e,p,signal)=>{
  calls.push({e,p,signal});
  if(overrides[e])return overrides[e](p,signal);
  if(e==='vcs/history')return {snapshot:D,commits:[{id:D,subject:'ordinary',parents:[]}],nextOffset:null};
  if(e==='vcs/commit')return p.commit===A?details:{id:D,subject:'ordinary',parents:[],parent:null,parentIndex:0,changes:[]};
  if(e==='vcs/commit-compare')return {path:'file.txt',left:{text:'before'},right:{text:'after'}};
  throw Error('unexpected endpoint '+e);
 }};
 const h=frontendHarness('src/HistoryPanel.jsx',props,environment);
 return {h,props,calls};
};
const form=h=>findNode(h,n=>n.type==='form'&&n.props['aria-label']==='reviewLocationPaste');
const changePaste=async(h,text)=>{findNode(h,n=>n.type==='input'&&n.props.autoComplete==='off').props.onChange({target:{value:text}});await h.flush();};
const submit=h=>form(h).props.onSubmit({preventDefault(){}});
const changes=calls=>calls.filter(call=>call.e!=='vcs/history');

test('clipboard copy and explicit paste use the exact second-parent path in a new scope',async()=>{
 const copied=[];const {h,props,calls}=fixture({}, {navigator:{clipboard:{writeText:async text=>{copied.push(text);}}}});
 try{
  await h.flush();
  await changePaste(h,token);assert.equal(changes(calls).length,0);
  await submit(h);await h.flush();
  assert.match(nodeText(h.tree),/reviewLocationOpened/);
  assert.equal(button(h,'modified · file.txt').props['aria-pressed'],true);
  assert.deepEqual(changes(calls).map(({e,p})=>[e,p.sessionId,p.repositoryId,p.commit,p.parentIndex,p.id]),[
   ['vcs/commit','s','r',A,1,undefined],['vcs/commit-compare','s','r',A,1,change],
  ]);
  await button(h,'reviewLocationCopy').props.onClick();await h.flush();assert.deepEqual(copied,[token]);
  h.update({...props,sessionId:'recipient',repositoryId:'other'});await h.flush();
  assert.equal(button(h,'reviewLocationCopy'),undefined);
  await changePaste(h,copied[0]);await submit(h);await h.flush();
  assert.equal(changes(calls).at(-1).p.sessionId,'recipient');
  assert.equal(changes(calls).at(-1).p.repositoryId,'other');
 }finally{h.dispose();}
});

test('line opens only the proven segment and failed replacement preserves current view',async()=>{
 const coordinate={kind:'line',commit:A,path:'file.txt',line:500};
 const {h,calls}=fixture({'vcs/tree-segment':p=>({...p,oid:B,encoding:'UTF-8',text:'target',startLine:p.line,endLine:p.line,startsMidLine:false,targetFound:p.line===500})}, {navigator:{clipboard:{writeText:async()=>{throw Error('clipboard denied');}}}});
 try{
  await h.flush();await changePaste(h,encodeReviewCoordinate(coordinate));await submit(h);await h.flush();
  await button(h,'reviewLocationCopy').props.onClick();await h.flush();
  assert.equal(findNode(h,n=>n.type==='input'&&n.props.readOnly).props.value,encodeReviewCoordinate(coordinate));
  assert.match(nodeText(h.tree),/reviewLocationCopyFailed/);
  await changePaste(h,encodeReviewCoordinate({...coordinate,line:501}));await submit(h);await h.flush();
  assert.match(nodeText(h.tree),/reviewLocationLineMissing/);
  assert.equal(findNode(h,n=>n.type==='input'&&n.props.readOnly).props.value,encodeReviewCoordinate(coordinate));
  assert.deepEqual(changes(calls).map(c=>[c.e,c.p.line]),[['vcs/tree-segment',500],['vcs/tree-segment',501]]);
 }finally{h.dispose();}
});

test('late pasted locations cannot replace a newer selection or move into another scope',async()=>{
 for(const action of ['selection','repository']){
  let finish;const {h,props,calls}=fixture({'vcs/commit':p=>p.commit===A?new Promise(resolve=>{finish=resolve;}):{id:D,parentIndex:0,parents:[],parent:null,changes:[]}});
  try{
   await h.flush();await changePaste(h,token);const pending=submit(h);await h.flush();
   await submit(h);assert.equal(changes(calls).length,1);
   if(action==='selection')button(h,'ordinary').props.onClick();else h.update({...props,repositoryId:'other'});
   await h.flush();assert.equal(changes(calls)[0].signal.aborted,true);
   finish(details);await pending;await h.flush();
   assert.doesNotMatch(nodeText(h.tree),/reviewLocationOpened/);
   assert.ok(changes(calls).every(call=>call.e!=='vcs/commit-compare'));
  }finally{h.dispose();}
 }
});
