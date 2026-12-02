import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {apply,RPC_CHANNEL} from '../index.mjs';
import {git as safeGit} from '../local-command.mjs';
import {readWorktreeRevision} from '../worktree-revision.mjs';

const CHANGES='vcs/worktree-revision-changes', COMPARE='vcs/worktree-revision-compare';
async function fixture(t){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'vcs-worktree-revision-')));
 t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
 const git=(...args)=>{const result=spawnSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
 const write=(file,value)=>fs.writeFile(path.join(root,file),value);
 git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 git('config','core.autocrlf','false');git('config','core.hooksPath',path.join(root,'no-hooks'));
 const commit=subject=>{git('add','.');git('commit','--no-gpg-sign','-qm',subject);return git('rev-parse','HEAD');};
 let handle;const disposers=[];t.after(()=>{for(const dispose of disposers.reverse())dispose?.();});
 const ctx={sessions:{get:()=>({header:{cwd:root}})},sessionPersistence:{stat:async()=>null},
  effect:start=>disposers.push(start()),webServer:{register:()=>()=>{}},
  connection:{fetch:{register:()=>{}},register:(owner,channel,callback)=>{assert.equal(owner,ctx);assert.equal(channel,RPC_CHANNEL);handle=callback;}}};
 apply(ctx);assert.equal(typeof handle,'function');
 const scan=await handle('vcs/repositories',{sessionId:'fixture'});assert.equal(scan.ok,true,JSON.stringify(scan));
 const repositoryId=scan.value.repositories.find(row=>row.type==='git').id;
 const request=(route,args,signal)=>handle(route,{sessionId:'fixture',repositoryId,...args},signal);
 const read=async(route,args)=>{const result=await request(route,args);assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
 return {root,write,git,commit,request,read};
}
const selected=(list,file)=>({base:list.base,snapshot:list.snapshot,id:list.changes.find(row=>row.path===file)?.id});

test('raw checkout, not HEAD status or the index, decides worktree changes and text',async t=>{
 const {root,write,git,commit,read,request}=await fixture(t);
 await write('kept.txt','base\n');await write('removed.txt','removed\n');const base=commit('base');
 await write('kept.txt','head\n');await fs.rm(path.join(root,'removed.txt'));await write('added.txt','new');const head=commit('head');
 assert.equal(git('status','--porcelain'),'');
 let list=await read(CHANGES,{base});
 assert.deepEqual(list.changes.map(({path,status})=>[path,status]),[['added.txt','added'],['kept.txt','modified'],['removed.txt','deleted']]);
 assert.equal((await read(COMPARE,selected(list,'kept.txt'))).right.text,'head\n');
 assert.equal((await read(COMPARE,selected(list,'added.txt'))).left.absent,true);
 assert.equal((await read(COMPARE,selected(list,'removed.txt'))).right.absent,true);
 const old=selected(list,'kept.txt');
 await write('kept.txt','staged only\n');git('add','kept.txt');await write('kept.txt','base\n');
 await write('removed.txt','untracked replacement');await write('never-managed.txt','untracked');
 // Assume-unchanged makes ordinary Git diff use the index view even though the named file holds the baseline.
 git('update-index','--assume-unchanged','kept.txt');
 assert.match(git('diff','--no-ext-diff','--no-textconv',base,'--','kept.txt'),/staged only/);
 // Independently compare the actual file's filter-free blob ID with both objects.
 assert.equal(git('hash-object','--no-filters','kept.txt'),git('rev-parse',base+':kept.txt'));
 assert.notEqual(git('rev-parse',':kept.txt'),git('hash-object','--no-filters','kept.txt'));
 list=await read(CHANGES,{base});assert.deepEqual(list.changes.map(row=>row.path),['added.txt','removed.txt']);
 assert.equal((await request(COMPARE,old)).error.code,'vcs/selection-changed');
 await write('kept.txt','physical\r\n');list=await read(CHANGES,{base});
 const index=await fs.readFile(path.join(root,'.git','index'));
 const diff=await read(COMPARE,selected(list,'kept.txt'));assert.equal(diff.left.text,'base\n');assert.equal(diff.right.text,'physical\r\n');
 assert.equal(diff.preview.complete,true);
 assert.deepEqual(await fs.readFile(path.join(root,'.git','index')),index);assert.equal(git('rev-parse','HEAD'),head);
 const pair=await read('vcs/revision-changes',{base,target:head});
 const fixed=await read('vcs/revision-compare',{base,target:head,id:pair.changes.find(row=>row.path==='kept.txt').id});assert.equal(fixed.right.text,'head\n');
 assert.equal((await request(CHANGES,{base:'HEAD'})).error.code,'vcs/invalid-request');
 assert.equal((await request(CHANGES,{base,target:head})).error.code,'vcs/invalid-request');
 assert.equal((await request(COMPARE,{...selected(list,'kept.txt'),large:true})).error.code,'vcs/invalid-request');
});

test('switching same-OID refs, detached HEAD and mid-read edits invalidate prior selection',async t=>{
 const {root,write,git,commit,read,request}=await fixture(t);
 await write('file','base');const base=commit('base');await write('file','work');
 const selection=selected(await read(CHANGES,{base}),'file');
 git('branch','other',base);git('symbolic-ref','HEAD','refs/heads/other');
 assert.equal((await request(COMPARE,selection)).error.code,'vcs/selection-changed');
 // Test fixture detachment without checkout or modifying the working file.
 git('update-ref','--no-deref','HEAD',base);
 const detached=selected(await read(CHANGES,{base}),'file');assert.equal((await read(COMPARE,detached)).right.text,'work');
 const raced=async(root,args,max,options)=>{const value=await safeGit(root,args,max,options);if(args[0]==='cat-file'&&args[1]==='blob')await write('file','raced');return value;};
 await assert.rejects(readWorktreeRevision(root,detached,raced),{code:'vcs/selection-changed'});
 assert.equal((await request(COMPARE,detached)).error.code,'vcs/selection-changed');
 const aborted=new AbortController();aborted.abort();assert.equal((await request(CHANGES,{base},aborted.signal)).error.code,'vcs/cancelled');
});

test('sparse, unmerged, oversized and binary states do not masquerade as text',async t=>{
 const {root,write,git,commit,read}=await fixture(t);
 for(const file of ['sparse','conflicted','large','binary'])await write(file,'base');const base=commit('base');
 git('update-index','--skip-worktree','sparse');await fs.rm(path.join(root,'sparse'));
 const oid=git('rev-parse',base+':conflicted');git('update-index','--force-remove','conflicted');
 const result=spawnSync('git',['update-index','--index-info'],{cwd:root,input:`100644 ${oid} 1\tconflicted\n100644 ${oid} 2\tconflicted\n`,encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr);
 assert.match(git('ls-files','-t','--stage'),/^S 100644 .* 0\tsparse$/m);
 assert.match(git('ls-files','-t','--stage'),/^M 100644 .* 2\tconflicted$/m);
 await write('large',Buffer.alloc(2*1024*1024+1,65));await write('binary',Buffer.from([0,1,2]));
 const list=await read(CHANGES,{base});assert.deepEqual(list.exclusions,{'size-limit':1,sparse:1,conflicted:1});
 assert.deepEqual(list.changes.map(row=>row.path),['binary']);const diff=await read(COMPARE,selected(list,'binary'));
 assert.equal(diff.preview.complete,false);assert.equal(diff.preview.reason,'binary');
});

test('whole inventory cap fails explicitly without exposing a partial list',async t=>{
 const {root,write,commit}=await fixture(t);await write('file','base');const base=commit('base');
 const run=async(root,args,max,options)=>args[0]==='ls-tree'
  ?Buffer.from(Array.from({length:4001},(_,i)=>`100644 blob ${base}\tfile-${i}\0`).join('')):safeGit(root,args,max,options);
 await assert.rejects(readWorktreeRevision(root,{base},run),{code:'vcs/worktree-limit'});
});
