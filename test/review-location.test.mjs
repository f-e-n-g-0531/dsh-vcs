import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewLocation,patchReviewLocation,pushReviewLocation,encodeReviewCoordinate,parseReviewCoordinate,resolveReviewCoordinate,MAX_REVIEW_COORDINATE_LENGTH} from '../src/review-location.mjs';
test('review coordinates preserve exact path parent line and viewer choices without secrets',()=>{
 const value=reviewLocation({id:'a'.repeat(40),parentIndex:1,path:' 中文 %2F /file.txt',line:42,fileQuery:'file',focused:true,viewer:{wrap:true,sideBySide:false},token:'secret',text:'body',root:'/private'});
 assert.equal(reviewLocation({parentIndex:100,path:'x'.repeat(32768)}).parentIndex,100);assert.equal(reviewLocation({path:'x'.repeat(32768)}).path.length,32768);
 assert.equal(value.parentIndex,1);assert.equal(value.line,42);assert.equal(value.path,' 中文 %2F /file.txt');
 assert.deepEqual(value.viewer,{sideBySide:false,wrap:true,ignoreWhitespace:false,enabled:true});
 assert.equal('token' in value,false);assert.equal('text' in value,false);assert.equal('root' in value,false);
 const patched=patchReviewLocation(value,{viewer:{enabled:false}});
 assert.equal(patched.viewer.wrap,true);assert.equal(patched.viewer.enabled,false);assert.equal(value.viewer.enabled,true);
});
test('side previews keep separate bounded return coordinates',()=>{
 const base=reviewLocation({id:'a'.repeat(40),path:'main.txt',parentIndex:1,source:'tree',tree:{directory:'nested',path:'nested/other.txt',offset:100,query:'other',viewer:{wrap:true}},origin:{commit:'b'.repeat(40),path:'old.txt',line:44}});
 assert.equal(base.path,'main.txt');assert.equal(base.tree.path,'nested/other.txt');assert.equal(base.tree.viewer.wrap,true);assert.equal(base.origin.line,44);
 const stack=pushReviewLocation([],base);assert.equal(stack[0].source,'tree');assert.equal(stack[0].parentIndex,1);
});
test('navigation stack remains bounded and sanitizes invalid coordinates',()=>{
 let stack=[];for(let i=0;i<150;i++)stack=pushReviewLocation(stack,{id:String(i)});
 assert.equal(stack.length,100);assert.equal(stack[0].id,'50');
 const value=reviewLocation({parentIndex:-1,line:0,fileQuery:'x'.repeat(2048),path:'x'.repeat(32769)});
 assert.equal(value.parentIndex,0);assert.equal(value.line,null);assert.equal(value.path,null);assert.equal(value.fileQuery.length,1024);
});

const commit='a'.repeat(40), first='b'.repeat(40), second='c'.repeat(40), id='d'.repeat(64);
const path='Dir/ 中文/%2F "x".txt';
const token=fields=>'dsh-vcs:review:'+JSON.stringify(fields);
const change={kind:'change',commit,parentIndex:1,path};
const exactLine={kind:'line',commit,path,line:98765};
const details={id:commit,parentIndex:1,parents:[first,second],parent:second,changes:[{id,path,oldPath:'before.txt'}]};
const exactSegment={commit,path,text:'match\nnext',oid:id,encoding:'UTF-8',startLine:98765,endLine:98766,startsMidLine:false,targetFound:true};

test('share coordinates roundtrip exact OID, path, parent or line without sensitive fields',()=>{
 for(const coordinate of [{kind:'commit',commit,parentIndex:0},change,exactLine,{...exactLine,commit:id,line:16777217}]){
  const text=encodeReviewCoordinate({...coordinate,root:'private-root',sessionId:'private-session',repositoryId:'private-repository',token:'private-token',message:'private-message',text:'private-body'});
  assert.doesNotMatch(text,/private-/);
  assert.deepEqual(parseReviewCoordinate(' \n'+text+'\n'),coordinate);
 }
});
test('malformed, out-of-range and unsafe coordinates never reach an RPC',async()=>{
 const invalid=[null,'HEAD','https://example.invalid/',token([2,'commit',commit,0]),token([1,'commit',commit,0,'extra']),token([1,'commit',commit]),token([1,'commit','HEAD',0]),token([1,'commit',commit+'\n',0]),token([1,'commit',commit.toUpperCase(),0]),token([1,'commit',commit,101]),token([1,'commit',commit,-1]),token([1,'commit',commit,'0']),token([1,'commit',commit,0.5]),token([1,'commit',commit,null]),'dsh-vcs:review:[1,"commit","'+commit+'",-0]',token([1,'line',commit,path,0]),token([1,'line',commit,path,16777218]),token([1,'line',commit,path,'4']),token([1,'line',commit,path,4,1]),token([1,'change',commit,1,{path}]),'x'.repeat(MAX_REVIEW_COORDINATE_LENGTH+1)];
 for(const badPath of ['', '/abs', 'C:/abs', 'C:relative', '\\share\\name', '../secret', './file', 'a/../b', 'a//b', 'a/', 'a\0b', '\ud800'])invalid.push(token([1,'change',commit,1,badPath]));
 for(const text of invalid){
  assert.equal(parseReviewCoordinate(text),null);
  assert.deepEqual(await resolveReviewCoordinate(text,{sessionId:'s',repositoryId:'r',rpc(){assert.fail('unexpected RPC');}}),{error:'reviewLocationInvalid'});
 }
});
test('change resolution uses the recipient scope and never replaces the parent or path',async()=>{
 const calls=[];
 const resolve=(value,coordinate=change)=>resolveReviewCoordinate(encodeReviewCoordinate(coordinate),{sessionId:'recipient',repositoryId:'their-repo',rpc:(endpoint,payload)=>{calls.push([endpoint,payload]);return value;}});
 assert.equal((await resolve(details)).changeId,id);
 assert.deepEqual(calls.splice(0),[['vcs/commit',{sessionId:'recipient',repositoryId:'their-repo',commit,parentIndex:1}]]);
 for(const value of [{...details,parentIndex:0,parent:first},{...details,parents:[first],parent:null},{...details,id:first},{...details,parent:first}])assert.deepEqual(await resolve(value),{error:'reviewLocationUnavailable'});
 for(const requested of ['before.txt',path.toLowerCase(),'missing.txt'])assert.deepEqual(await resolve(details,{...change,path:requested}),{error:'reviewLocationPathMissing'});
 assert.deepEqual(await resolve({...details,changes:[...details.changes,...details.changes]}),{error:'reviewLocationPathMissing'});
 assert.ok(calls.every(([endpoint,payload])=>endpoint==='vcs/commit'&&payload.parentIndex===1));
});
test('line resolution never substitutes file preview, local segment numbers, or EOF',async()=>{
 const calls=[];
 const resolve=value=>resolveReviewCoordinate(encodeReviewCoordinate(exactLine),{sessionId:'recipient',repositoryId:'their-repo',rpc:(endpoint,payload)=>{calls.push([endpoint,payload]);return value;}});
 assert.equal((await resolve(exactSegment)).reading.target,98765);
 for(const value of [{...exactSegment,commit:first},{...exactSegment,path:'other'},{...exactSegment,startLine:1},{...exactSegment,targetFound:false},{...exactSegment,startsMidLine:true},{...exactSegment,text:''}])assert.deepEqual(await resolve(value),{error:'reviewLocationLineMissing'});
 assert.ok(calls.every(([e,p])=>e==='vcs/tree-segment'&&p.line===98765&&p.path===path&&!('offset' in p)&&!('parentIndex' in p)));
 const eof={...exactSegment,text:'',offset:100,endOffset:100,totalBytes:100,endLine:98765,endsMidLine:false};
 assert.equal((await resolve(eof)).reading.emptyLine,true);
});
test('expired authorization and cancellation do not trigger discovery or retries',async()=>{
 const expired=await resolveReviewCoordinate(encodeReviewCoordinate(change),{sessionId:'s',repositoryId:'r',rpc(){throw Object.assign(Error('private detail'),{code:'vcs/rediscover-required'});}});
 assert.deepEqual(expired,{error:'reviewLocationSelectAgain'});
 const controller=new AbortController();
 await assert.rejects(resolveReviewCoordinate(encodeReviewCoordinate(change),{sessionId:'s',repositoryId:'r',signal:controller.signal,rpc(){controller.abort();return details;}}),{name:'AbortError'});
});
