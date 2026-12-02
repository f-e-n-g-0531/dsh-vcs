import {strict as assert} from 'node:assert';
import {execFileSync} from 'node:child_process';
import {lstat,mkdtemp,realpath,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {git} from '../local-command.mjs';
import {searchContentPage} from '../src/content-search.mjs';
import {summarizeSamples} from './performance-baseline.mjs';

const fixtureEnv={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.toUpperCase().startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1',
  GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_AUTHOR_DATE:'1700000000 +0000',
  GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid',GIT_COMMITTER_DATE:'1700000000 +0000'};
const fixtureGit=(root,args,input)=>execFileSync('git',args,{cwd:root,input,env:fixtureEnv,
  encoding:'utf8',windowsHide:true,timeout:30000}).trim();
async function withSearchFixture(entries,measure) {
  const temp=await realpath(os.tmpdir());
  const root=await mkdtemp(path.join(temp,'dsh-vcs-search-perf-'));
  try {
    fixtureGit(root,['init','-q','--object-format=sha1']);
    const text='synthetic entry\n';
    const blob=fixtureGit(root,['hash-object','-w','--stdin'],text);
    // Reuse the same 1,000-file tree across directories. No checkout or real repository is used.
    const leaf=fixtureGit(root,['mktree'],Array.from({length:1000},(_,i)=>
      `100644 blob ${blob}\tf${String(i).padStart(6,'0')}.txt\n`).join(''));
    const directories=entries/1000;
    const tree=fixtureGit(root,['mktree'],Array.from({length:directories},(_,i)=>
      `040000 tree ${leaf}\td${String(i).padStart(3,'0')}\n`).join(''));
    const commit=fixtureGit(root,['commit-tree',tree,'-m','synthetic search fixture']);
    return await measure({root,commit,fixture:{directories,filesPerDirectory:1000,blobBytes:Buffer.byteLength(text)}});
  } finally {
    assert.equal(path.dirname(root),temp);
    assert.match(path.basename(root),/^dsh-vcs-search-perf-[A-Za-z0-9]+$/);
    assert.ok(!(await lstat(root)).isSymbolicLink());
    assert.equal(await realpath(root),root);
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
}

// Measures only the search core, without authorization or the RPC's aggregate deadline.
// Git counters include launched commands and successful stdout bytes, not stderr or object-store I/O.
const iterations = Number(process.argv[2] ?? 5);
assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 30);
assert.ok(process.argv.length<=4 && [undefined,'--skip-empty'].includes(process.argv[3]),
  'Usage: node scripts/content-search-baseline.mjs [iterations] [--skip-empty]');
const measureEmpty=process.argv[3]===undefined;
const results = [];
for (const entries of [10000,100000]) {
  await withSearchFixture(entries,async ({root,commit,fixture}) => {
    let counts;
    const run = async (dir,args,max,options) => {
      const key=args[0];
      const stats=counts[key]??={commands:0,bytes:0};
      stats.commands++;
      const out=await git(dir,args,max,options);
      stats.bytes+=out.length;
      return out;
    };
    const measure = async (query,limit,cursor) => {
      counts={};
      const start=performance.now();
      const page=await searchContentPage(run,root,{snapshot:commit,query,cursor,limit});
      return {page,sample:{durationMs:performance.now()-start,git:counts}};
    };
    const samples={first:[],continuation:[],empty:[]};
    for(let i=0;i<iterations;i++) {
      const first=await measure('synthetic',1);
      assert.equal(first.page.matches[0]?.path,'d000/f000000.txt');
      assert.ok(first.page.nextCursor);
      const continuation=await measure('synthetic',1,first.page.nextCursor);
      assert.equal(continuation.page.matches[0]?.path,'d000/f000001.txt');
      assert.ok(continuation.page.nextCursor);
      for(const [key,val] of Object.entries({first,continuation})) samples[key].push(val.sample);
      // Negative pages may launch 128 child processes on Windows; sample once per size.
      if(i===0&&measureEmpty) {
        const empty=await measure('not in fixture',1);
        assert.deepEqual(empty.page.matches,[]);
        assert.equal(empty.page.reason,'scan-budget');
        assert.ok(empty.page.nextCursor);
        samples.empty.push(empty.sample);
      }
    }
    const scenarios=Object.fromEntries(Object.entries(samples).filter(([,measurements])=>measurements.length).map(([scenario,measurements])=>[scenario,{
      durationMs:summarizeSamples(measurements.map(x=>x.durationMs)),
      gitCommands:summarizeSamples(measurements.map(x=>Object.values(x.git).reduce((sum,v)=>sum+v.commands,0))),
      gitStdoutBytes:summarizeSamples(measurements.map(x=>Object.values(x.git).reduce((sum,v)=>sum+v.bytes,0))),
      treeCommands:measurements.map(x=>x.git['ls-tree']?.commands??0),
      treeStdoutBytes:measurements.map(x=>x.git['ls-tree']?.bytes??0),
    }]));
    results.push({entries,commit,fixture,scenarios});
  });
}
console.log(JSON.stringify({node:process.version,git:execFileSync('git',['--version'],{encoding:'utf8'}).trim(),platform:process.platform,arch:process.arch,iterations,emptyIterations:measureEmpty?1:0,scope:'Search core only; Git stdout bytes; no RPC aggregate deadline',results}));
