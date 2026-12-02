import {parseConflictStages} from './conflict-stages.mjs';
export {prepareCommitPreview,applyCommitPreview,prepareAmendPreview,applyAmendPreview} from './commit-preview.mjs';
export {readLatestCommit} from './latest-commit.mjs';
export {prepareBranchCreate,applyBranchCreate} from './branch-create-preview.mjs';
export {prepareTagCreate,applyTagCreate} from './tag-create-preview.mjs';
export {prepareLightweightTagCreate,applyLightweightTagCreate} from './lightweight-tag-preview.mjs';
export {prepareBranchDelete} from './branch-delete-preview.mjs';
export {prepareSelectedIndexUnstage,applyIndexUnstage,prepareSelectedIndexStage,applyIndexStage,preparePartialIndexStage,selectPartialIndexStage,preparePartialIndexUnstage,selectPartialIndexUnstage,applyPartialIndexUnstage,prepareLineIndexStage,selectLineIndexStage,applyLineIndexStage,prepareLineIndexUnstage,selectLineIndexUnstage,applyLineIndexUnstage} from './index-change.mjs';
import {parseCommitSignature} from './src/commit-signature.mjs';
import {parseSvnIdentity} from './src/svn-identity.mjs';
import {prepareRaster} from './image-preview.mjs';
import {git, svn, TIMEOUT} from './local-command.mjs';
import {parseHistory,parseFollowHistory,HISTORY_FORMAT,historyPage,historySearchArgs,parseBlame,parseReferences,REFS_FORMAT,validateDateBound,isObjectId,isChangeId} from './git-history.mjs';
import * as fs from 'node:fs/promises';
import {constants as fileFlags} from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

import {decode, MAX_TEXT, MAX_LARGE_TEXT, decodeLargeText} from './text-content.mjs';
import {inside, confined} from './repository-path.mjs';
import {readWorkspaceLargeText} from './workspace-large-text.mjs';
import {createHistoricalAccess,validateHistoricalPath} from './src/historical-access.mjs';
import {withComparisonPreview} from './src/preview-capabilities.mjs';
import {searchContentPage} from './src/content-search.mjs';
import {withOperationBudget} from './src/operation-budget.mjs';
import {settledReads} from './src/settled-reads.mjs';
import {parseReflog, REFLOG_FORMAT, REFLOG_MAX_OUTPUT} from './src/reflog.mjs';
import {readWorktreeRevision} from './worktree-revision.mjs';

const historicalAccess = createHistoricalAccess({run:git});
/** Host invalidates object bytes on grant replacement, expiry and plugin disposal. */
export const clearHistoricalCache = root => historicalAccess.clear(root);
export const historicalCacheStats = () => historicalAccess.stats();

// Shared read-only adapter bounds. Values are part of the public contract:
// history pagination, per-result entry caps and segmented-preview byte budgets.
const MAX_HISTORY_OFFSET = 10000;
const MAX_HISTORY_PAGE = 100;
const MAX_RESULT_ENTRIES = 10000;
const RENAME_CONFIRMATION_LIMIT = 32;
const METADATA_BATCH_SIZE = 64;
const METADATA_BATCH_BYTES = 24000;

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false, parseAttributeValue: false, trimValues: false, processEntities: true, isArray: name => ['entry', 'target', 'property'].includes(name) });


function parseXML(buffer) {
  const text = buffer.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw new Error('Invalid VCS XML');
  return xml.parse(text);
}


/** Detect the nearest enclosing Git or SVN working copy; never initializes one. */
export async function detectRepository(cwd) {
  let current;
  try { current = await fs.realpath(cwd); if (!(await fs.stat(current)).isDirectory()) current = path.dirname(current); } catch { return null; }
  for (;;) {
    for (const type of ['git', 'svn']) {
      try { await fs.lstat(path.join(current, '.' + type)); } catch { continue; }
      try {
        if (type === 'git') {
          const root = await fs.realpath((await git(current, ['rev-parse', '--show-toplevel'])).toString('utf8').trim());
          let branch; try { branch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).toString('utf8').trim(); } catch { branch = (await git(root, ['rev-parse', '--short', 'HEAD'])).toString('utf8').trim(); }
          return { root, type, branch };
        }
        const info = parseXML(await svn(current, ['info', '--xml', '--', '.'])).info.entry[0];
        return { root: await fs.realpath(info['wc-info']['wcroot-abspath']), type };
      } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    }
    const parent = path.dirname(current); if (parent === current) return null; current = parent;
  }
}

const DISCOVERY_SKIP = new Set(['.git', '.svn', 'node_modules', 'bower_components', 'vendor', '.pnpm', '.yarn', '.npm', '.cache', '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', '.nuget']);

async function repositoryAt(directory, type, options = () => undefined, includeBranch = true) {
  if (type === 'svn') {
    const info = parseXML(await svn(directory, ['info', '--xml', '--', '.'], undefined, options())).info.entry[0];
    return { root: await fs.realpath(info['wc-info']['wcroot-abspath']), type };
  }
  const root = await fs.realpath((await git(directory, ['rev-parse', '--show-toplevel'], undefined, options())).toString('utf8').trim());
  if (!includeBranch) return {root, type};
  let branch;
  try { branch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], undefined, options())).toString('utf8').trim(); }
  catch (e) {
    if (e.code !== 'VCS_COMMAND') throw e;
    branch = (await git(root, ['rev-parse', '--short', 'HEAD'], undefined, options())).toString('utf8').trim();
  }
  return { root, type, branch };
}

/**
 * Discover enclosing Git AND SVN working copies independently, then nested copies.
 * Depth zero scans only the selected directory. Directory limits apply to the
 * downward walk (not the short enclosing-ancestor walk). relativePath is relative
 * to the original cwd, including '..' for enclosing copies and '.' for cwd itself.
 * Cancellation/deadlines return partial results with truncated=true and warnings.
 * Invalid options/targets reject. Targeted scans never follow symlinks/junctions.
 */
export async function discoverRepositories(cwd, { signal, maxDepth = 6, maxDirectories = 2000, maxRepositories = 100, timeoutMs = 10000, subdirectory, shallow = false } = {}) {
  for (const [name, value] of Object.entries({ maxDepth, maxDirectories, maxRepositories, timeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid discovery option: ' + name);
  }
  const deadline = performance.now() + timeoutMs;
  const result = { repositories: [], truncated: false, warnings: [] };
  const warn = message => { result.truncated = true; if (!result.warnings.includes(message)) result.warnings.push(message); };
  const check = () => {
    if (signal?.aborted) throw Object.assign(new Error('Discovery cancelled'), { code: 'ABORT_ERR' });
    if (performance.now() >= deadline) throw Object.assign(new Error('Discovery timed out'), { code: 'TIMEOUT' });
  };
  const options = () => { check(); return { signal, timeoutMs: Math.max(1, Math.min(TIMEOUT, Math.ceil(deadline - performance.now()))) }; };
  if (subdirectory !== undefined && (typeof subdirectory !== 'string' || !subdirectory || subdirectory.includes('\0') || path.isAbsolute(subdirectory) || path.win32.isAbsolute(subdirectory) || /^[a-z]:/i.test(subdirectory) || subdirectory.split(/[\\/]/).some(p => p === '..' || p.includes(':')))) throw new Error('Invalid discovery subdirectory');
  // Validate the explicit target even when the request has already been cancelled.
  const base = await fs.realpath(cwd);
  if (!(await fs.stat(base)).isDirectory()) throw new Error('Discovery cwd must be a directory');
  let start = base;
  if (subdirectory !== undefined) {
    for (const part of subdirectory.split(/[\\/]/).filter(p => p && p !== '.')) {
      start = path.join(start, part);
      const stat = await fs.lstat(start);
      if (stat.isSymbolicLink()) throw new Error('Discovery subdirectory must not traverse a symlink or junction');
      if (!stat.isDirectory()) throw new Error('Discovery subdirectory must be a directory');
    }
    start = await fs.realpath(start);
    if (!inside(base, start)) throw new Error('Discovery subdirectory escapes cwd');
  }
  const unavailable = new Set(), seen = new Set(), inspected = new Map();
  let halted = false, directories = 0;
  const failure = (type, directory, e) => {
    if (['ABORT_ERR', 'TIMEOUT'].includes(e.code)) throw e;
    if (e.code === 'ENOENT' && e.syscall?.startsWith('spawn')) {
      unavailable.add(type); warn(type + ' executable is unavailable; repository discovery is incomplete.');
    } else warn('Cannot inspect ' + type + ' repository at ' + directory + ': ' + e.message);
  };
  const inspect = async (directory, type) => {
    check();
    const key = type + '\0' + directory;
    if (inspected.has(key)) return inspected.get(key);
    if (unavailable.has(type)) return false;
    let marker;
    try { marker = await fs.lstat(path.join(directory, '.' + type)); }
    catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') failure(type, directory, e); return false; }
    if (marker.isSymbolicLink() || !(marker.isDirectory() || (type === 'git' && marker.isFile()))) return false;
    try {
      const repo = await repositoryAt(directory, type, options);
      check();
      // Git metadata may name a different work tree. It is not a repository here.
      if (path.relative(directory, repo.root) !== '') { warn('Repository root differs from marker directory: ' + directory); return false; }
      const canonical = process.platform === 'win32' ? repo.root.toLowerCase() : repo.root;
      const identity = type + '\0' + canonical;
      if (!seen.has(identity)) {
        if (result.repositories.length >= maxRepositories) { warn('Repository limit reached (' + maxRepositories + ').'); halted = true; return true; }
        seen.add(identity);
        result.repositories.push({ id: createHash('sha256').update(identity).digest('hex'), ...repo, relativePath: path.relative(base, repo.root).split(path.sep).join('/') || '.' });
      }
      inspected.set(key, true);
      return true;
    } catch (e) { failure(type, directory, e); inspected.set(key, false); return false; }
  };
  // Streaming DFS bounds memory even for directories containing millions of files.
  const walk = async (directory, depth) => {
    check();
    if (halted) return;
    if (directories >= maxDirectories) { warn('Directory limit reached (' + maxDirectories + ').'); halted = true; return; }
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    const real = await fs.realpath(directory);
    if (!inside(start, real)) { warn('Directory escaped scan root: ' + directory); return; }
    directories++;
    for (const type of ['git', 'svn']) { await inspect(directory, type); if (halted) return; }
    if (shallow && depth >= 1) return; // Do not even enumerate grandchildren.
    const handle = await fs.opendir(directory);
    for await (const entry of handle) {
      check();
      if (halted) break;
      if (DISCOVERY_SKIP.has(entry.name.toLowerCase()) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if ((await fs.lstat(child)).isSymbolicLink()) continue;
      if (depth >= maxDepth) { warn('Depth limit reached (' + maxDepth + ').'); continue; }
      try { await walk(child, depth + 1); }
      catch (e) { if (['ABORT_ERR', 'TIMEOUT'].includes(e.code)) throw e; warn('Cannot scan directory ' + child + ': ' + e.message); }
    }
  };
  try {
    check();
    // Probe tools even for empty folders: absent tools must not look like a clean scan.
    for (const type of ['git', 'svn']) {
      try { await (type === 'git' ? git : svn)(start, ['--version'], undefined, options()); }
      catch (e) { failure(type, start, e); unavailable.add(type); }
    }
    const found = new Set(unavailable);
    for (let current = start; found.size < 2 && !halted; current = path.dirname(current)) {
      check();
      for (const type of ['git', 'svn']) {
        if (!found.has(type) && await inspect(current, type)) found.add(type);
        if (halted) break;
      }
      if (path.dirname(current) === current) break;
    }
    if (!halted) await walk(start, 0);
    check();
  } catch (e) { warn(['ABORT_ERR', 'TIMEOUT'].includes(e.code) ? e.message : 'Discovery incomplete: ' + e.message); }
  return result;
}

async function checkedRepo(repo, signal, budget, includeBranch = true) {
  signal?.throwIfAborted();
  if (!repo || !['git', 'svn'].includes(repo.type) || typeof repo.root !== 'string') throw new Error('Invalid repository');
  const found = await repositoryAt(repo.root, repo.type, budget || (() => ({signal})), includeBranch);
  signal?.throwIfAborted();
  if (!found || found.type !== repo.type || path.resolve(found.root) !== path.resolve(repo.root)) throw new Error('Repository root changed or is invalid');
  return found;
}
function assertGit(repo, message) {
  if (repo.type !== 'git') throw new Error(message);
  return repo;
}
async function checkedGitRepo(repo, signal, message, budget, includeBranch = true) {
  return assertGit(await checkedRepo(repo, signal, budget, includeBranch), message);
}
// Probe --since-as-filter support so older Git cannot run a silently unfiltered query.
async function assertSinceAsFilterSupport(repo, signal, label) {
  signal?.throwIfAborted();
  try { await git(repo.root,['log','--since-as-filter=1970-01-01','-1','--format=%H'],MAX_TEXT,{signal}); }
  catch (e) {
    if (e.code === 'VCS_COMMAND') throw new Error('Date-range ' + label + ' requires Git 2.37 or newer (--since-as-filter).');
    throw e;
  }
}
// Resolve HEAD^{commit}; only an unborn symbolic HEAD is absent, never corruption.
async function resolveHeadCommit(run) {
  try { return (await run(['rev-parse','--verify','HEAD^{commit}'])).toString('utf8').trim(); }
  catch (e) {
    if (e.code !== 'VCS_COMMAND') throw e;
    // Distinguish an unborn symbolic HEAD from corruption or other command failures.
    const ref=(await run(['symbolic-ref','-q','HEAD'])).toString('utf8').trim();
    try { await run(['show-ref','--verify','--quiet',ref]); }
    catch (missing) { if (missing.code === 'VCS_COMMAND' && missing.exitCode === 1) return null; throw missing; }
    throw e;
  }
}
export async function getSvnIdentity(repo,{signal}={}){
 signal?.throwIfAborted();
 if(repo?.type!=='svn'||typeof repo.root!=='string')throw Error('SVN working copy required');
 const result=parseSvnIdentity((await svn(repo.root,['info','--xml','--', '.'],MAX_TEXT,{signal})).toString('utf8'));
 if(path.resolve(await fs.realpath(result.wcRoot))!==path.resolve(repo.root))throw Error('SVN working copy root changed');signal?.throwIfAborted();return result;
}
export async function listHistory(repo, {snapshot,offset=0,limit=50,search,signal} = {}) {
  const query=historySearchArgs(search);
  if(!Number.isInteger(offset)||offset<0||offset>MAX_HISTORY_OFFSET||!Number.isInteger(limit)||limit<1||limit>MAX_HISTORY_PAGE) throw new Error('Invalid history pagination');
  if(snapshot!==undefined && (typeof snapshot!=='string'||!isObjectId(snapshot))) throw new Error('Invalid history snapshot');
  if(signal?.aborted) throw Object.assign(new Error('History cancelled'),{code:'ABORT_ERR'});
  repo=await checkedGitRepo(repo,signal,'History currently supports Git only');
  if(query.args.some(a=>a.startsWith('--since-as-filter='))) await assertSinceAsFilterSupport(repo,signal,'history search');
  if(!snapshot){
    snapshot=await resolveHeadCommit(args=>git(repo.root,args,MAX_TEXT,{signal}));
    if(snapshot===null)return {snapshot:null,commits:[],nextOffset:null};
  }
  const text=await git(repo.root,['--literal-pathspecs','log','-z','--no-show-signature','--encoding=UTF-8','--topo-order','--max-count='+String(limit+1),'--skip='+String(offset),'--format='+HISTORY_FORMAT,...query.args,snapshot,'--',...query.paths],MAX_TEXT,{signal});
  const rows=parseHistory(text.toString('utf8'),limit+1);
  return historyPage(rows,snapshot,offset,limit);
}
export async function listReferences(repo,{signal}={}){
 signal?.throwIfAborted();repo=await checkedGitRepo(repo,signal,'References support Git only');
 const raw=await git(repo.root,['for-each-ref','--sort=refname','--count=1001','--format='+REFS_FORMAT,'refs/heads/','refs/tags/','refs/remotes/'],MAX_TEXT,{signal});
 return {references:parseReferences(raw.toString('utf8'))};
}

/** One read-only HEAD reflog snapshot; selectors are display metadata, never inputs. */
export async function listReflog(repo,{signal}={}) {
 return withOperationBudget({signal},async()=>{
  signal?.throwIfAborted();
  repo=await checkedGitRepo(repo,signal,'Reflog supports Git only',undefined,false);
  const run=args=>git(repo.root,args,REFLOG_MAX_OUTPUT,{signal});
  // Prove an unborn HEAD before reading: never reinterpret a show failure as empty.
  // Existing HEAD without a log produces successful empty output below.
  if(await resolveHeadCommit(run)===null) {
   try { await run(['reflog','exists','HEAD']); }
   catch(missing) {
    if(missing.code==='VCS_COMMAND'&&missing.exitCode===1)return {entries:[],truncated:false};
    throw missing;
   }
  }
  const raw=await run(['reflog','show','-z','--no-show-signature','--encoding=UTF-8','--date=iso-strict','--max-count=201','--format='+REFLOG_FORMAT,'HEAD','--']);
  signal?.throwIfAborted();
  return parseReflog(raw);
 });
}

const STASH_FORMAT='%H%x00%gs%x00%gd';
export async function listStashes(repo,{signal}={}){
 signal?.throwIfAborted();repo=await checkedGitRepo(repo,signal,'Stash supports Git only');
 const text=(await git(repo.root,['stash','list','--format='+STASH_FORMAT],MAX_TEXT,{signal})).toString('utf8');
 if(!text.trim())return {stashes:[]};
 const stashes=[];
 for(const line of text.split('\n')){
  if(!line)continue;
  const fields=line.split('\0');
  if(fields.length!==3)throw new Error('Invalid stash entry');
  const [id,message,ref]=fields;
  if(!isObjectId(id))throw new Error('Invalid stash entry');
  stashes.push({id,message:message||ref,ref});
  if(stashes.length>1000)throw new Error('Stash exceeds entry limit');
 }
 return {stashes};
}

export async function searchRepositoryContent(repo,{commit,query,cursor,limit=100,signal}={}) {
 return withOperationBudget({signal},async()=>{
 signal?.throwIfAborted();
 if(typeof query!=='string'||!query||query.length>1024||/[\0\r\n]/.test(query))throw new Error('Invalid content search query');
 if(cursor!==undefined&&!commit)throw Error('Content search continuation requires a fixed commit');
 repo=await checkedGitRepo(repo,signal,'Content search supports Git only');
 let snapshot=commit;
 if(!snapshot) snapshot=await resolveHeadCommit(args=>git(repo.root,args,MAX_TEXT,{signal}));
 if(!isObjectId(snapshot))throw new Error('Invalid content search commit');
 if((await git(repo.root,['cat-file','-t',snapshot],MAX_TEXT,{signal})).toString('utf8').trim()!=='commit')throw Error('Content search requires a commit object');
 return searchContentPage(git,repo.root,{snapshot,query,cursor,limit,signal});
 });
}

export async function getCommitDetails(repo,options={}) {
  return commitDetails(repo,options,true);
}
async function commitDetails(repo,{commit,parentIndex=0,signal}={},includeMessage=false) {
  if(typeof commit!=='string'||!isObjectId(commit))throw new Error('Invalid commit id');
  if(!Number.isInteger(parentIndex)||parentIndex<0)throw new Error('Invalid parent index');
  signal?.throwIfAborted();
  repo=await checkedGitRepo(repo,signal,'Commit details support Git only',undefined,false);
  const raw=await git(repo.root,['log','-z','--no-show-signature','--encoding=UTF-8','--max-count=1','--format='+HISTORY_FORMAT,commit,'--'],MAX_TEXT,{signal});
  const metadata=parseHistory(raw.toString('utf8'),1)[0];
  if(!metadata||metadata.id!==commit)throw new Error('Commit object required');
  if(parentIndex>=Math.max(1,metadata.parents.length))throw new Error('Invalid parent index');
  const parent=metadata.parents[parentIndex]??null;
  const args=['diff-tree','--no-commit-id','--name-status','-z','-r','--no-ext-diff','--no-textconv','--find-renames',...(parent?[parent,commit]:['--root',commit]),'--'];
  const changes=parseCommitChanges((await git(repo.root,args,MAX_TEXT,{signal})).toString('utf8'),commit+':'+(parent||'root'));
  if(!includeMessage)return {...metadata,parent,parentIndex,changes};
  let message='',messageTruncated=false;
  try{message=(await git(repo.root,['log','--no-show-signature','--encoding=UTF-8','--max-count=1','--format=%B',commit,'--'],MAX_TEXT,{signal})).toString('utf8');}
  catch(error){if(error.code!=='TOO_LARGE')throw error;messageTruncated=true;}
  signal?.throwIfAborted();
  let committer=null,committerDate=null;
  try{
    const identity=(await git(repo.root,['log','--no-show-signature','--encoding=UTF-8','--max-count=1','--format=%cn%x00%cI',commit,'--'],MAX_TEXT,{signal})).toString('utf8');
    const cut=identity.indexOf('\0');
    committer=cut===-1?identity.trim()||null:identity.slice(0,cut)||null;committerDate=cut===-1?null:identity.slice(cut+1);
  }catch(error){if(error.code!=='TOO_LARGE')throw error;}
  let signature=null;
  try{signature=parseCommitSignature((await git(repo.root,['cat-file','commit',commit],MAX_TEXT,{signal})).toString('utf8'));}
  catch(error){if(error.code!=='TOO_LARGE')throw error;}
  return {...metadata,message,messageTruncated,committer,committerDate,signature,parent,parentIndex,changes};
}
function parseCommitChanges(text,scope){
  const fields=text.split(String.fromCharCode(0));
  if(fields.pop()!=='')throw new Error('Truncated commit changes');
  const changes=[];
  for(let i=0;i<fields.length;){
    const code=fields[i++];
    if(!/^(?:[AMDT]|[RC][0-9]{1,3})$/.test(code))throw new Error('Invalid commit change status');
    const first=fields[i++],renamed=/^[RC]/.test(code),file=renamed?fields[i++]:first;
    if(!first||!file)throw new Error('Truncated commit path');
    const entry={path:file,...(renamed?{oldPath:first}:{}),status:statuses[code[0]]||'modified'};
    changes.push({...entry,id:identity(entry,scope)});
    if(changes.length>MAX_RESULT_ENTRIES)throw new Error('Commit exceeds file count limit');
  }
  return changes;
}
export async function getHistoricalSegment(repo, {commit,path:file,offset,line,signal} = {}) {
 return withOperationBudget({signal},async()=>{
 const expectedEpoch = historicalAccess.captureEpoch();
 // Capture before any await: revoked in-flight validation cannot refill object bytes.
 // Segment identity depends on the canonical root and pinned commit, not current HEAD metadata.
 repo = await checkedGitRepo(repo, signal, 'Historical segments support Git only', undefined, false);
 return historicalAccess.segment(repo.root, {commit,path:file,offset,line,signal,expectedEpoch});
 });
}

export async function getHistoricalFile(repo,{commit,path:file,signal}={}) {
 if(typeof file !== 'string' || !file || file.includes('\0')) throw Error('Invalid historical path');
 try {validateHistoricalPath(file);} catch {throw Error('Path is not part of selected commit');}
 repo = await checkedGitRepo(repo, signal, 'Historical file supports Git only', undefined, false);
 const entry = await historicalAccess.lookup(repo.root, {commit,path:file,signal});
 if (entry.type !== 'blob' || !['100644','100755'].includes(entry.mode)) throw Error('Historical file preview requires a regular file');
 const result = await content(() => git(repo.root, ['cat-file','blob',entry.oid], MAX_TEXT, {signal}));
 signal?.throwIfAborted();
 return {commit,path:file,oid:entry.oid,...result};
}

export async function getHistoricalTreePage(repo, options = {}) {
 repo = await checkedGitRepo(repo, options.signal, 'Historical tree supports Git only', undefined, false);
 return historicalAccess.treePage(repo.root, options);
}

export async function getHistoricalTree(repo,{commit,signal}={}) {
 if(typeof commit!=='string'||!isObjectId(commit))throw new Error('Invalid commit id');
 repo=await checkedGitRepo(repo,signal,'Historical tree supports Git only',undefined,false);
 const type=(await git(repo.root,['cat-file','-t',commit],MAX_TEXT,{signal})).toString('utf8').trim();if(type!=='commit')throw new Error('Commit object required');
 const text=(await git(repo.root,['ls-tree','-r','-t','-z','--full-tree',commit],MAX_TEXT,{signal})).toString('utf8');
 const fields=text.split(String.fromCharCode(0));if(fields.pop()!=='')throw new Error('Truncated historical tree');
 if(fields.length>MAX_RESULT_ENTRIES)throw new Error('Historical tree exceeds entry limit');
 const entries=fields.map(record=>{
  const tab=record.indexOf('\t'),head=record.slice(0,tab),file=record.slice(tab+1);
  const match=/^(040000|100644|100755|120000|160000) (tree|blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(head);
  if(tab<0||!file||!match)throw new Error('Invalid historical tree entry');
  const [,mode,type,oid]=match;
  if(type!==(mode==='040000'?'tree':mode==='160000'?'commit':'blob'))throw new Error('Invalid historical tree type');
  return {path:file,mode,type,oid};
 });
 return {commit,entries};
}
export async function getCommitImage(repo,{commit,parentIndex=0,id,side='right',signal}={}){
 if(!['left','right'].includes(side))throw new Error('Invalid image side');
 if(typeof id!=='string'||!isChangeId(id))throw new Error('Invalid historical change id');
 const details=await commitDetails(repo,{commit,parentIndex,signal}),entry=details.changes.find(e=>e.id===id);
 if(!entry)throw new Error('Change is not part of selected commit');
 const revision=side==='left'?details.parent:commit,file=side==='left'?(entry.oldPath||entry.path):entry.path;
 if(!revision||(side==='left'&&entry.status==='added')||(side==='right'&&entry.status==='deleted'))return {commit:revision,path:file,absent:true};
 return historicalImage(repo,revision,file,signal);
}
async function historicalImage(repo,revision,file,signal){
 const listing=(await git(repo.root,['--literal-pathspecs','ls-tree','-z',revision,'--',file],MAX_TEXT,{signal})).toString('utf8');
 const record=listing.split(String.fromCharCode(0)).find(row=>row.slice(row.indexOf('\t')+1)===file);
 if(!record)throw new Error('Historical path missing');
 const [mode,type,oid]=record.slice(0,record.indexOf('\t')).split(' ');
 if(type!=='blob'||!['100644','100755'].includes(mode))throw new Error('Image preview requires a regular file');
 const raw=await git(repo.root,['cat-file','blob',oid],MAX_TEXT,{signal});
 const {data,...metadata}=await prepareRaster(raw,{signal});
 return {commit:revision,path:file,oid,...metadata,base64:data.toString('base64')};
}
async function workspacePng(buffer,signal){const {data,...metadata}=await prepareRaster(buffer,{signal});return {...metadata,base64:data.toString('base64')};}
// Workspace image reads use immutable HEAD/index blobs and a checked regular-file handle.
export async function getWorkspaceImage(repo,{mode='all',id,side='right',signal}={}){
 if(typeof id!=='string'||!isChangeId(id)||!['left','right'].includes(side))throw Error('Invalid workspace image selection');
 repo=await checkedGitRepo(repo,signal,'Workspace PNG supports Git only');modeFor(repo,mode);
 const entry=(await changes(repo,mode)).find(row=>row.id===id);if(!entry)throw Error('Change no longer exists; refresh repository status.');
 if(entry.status==='conflicted')throw Error('Conflicted images are not supported');
 const head=async()=>{try{return (await git(repo.root,['rev-parse','--verify','HEAD'],MAX_TEXT,{signal})).toString('utf8').trim();}catch(e){if(e.code==='VCS_COMMAND')return null;throw e;}};
 const revision=await head();const index=await git(repo.root,['--literal-pathspecs','ls-files','--stage','-z','--',entry.path],MAX_TEXT,{signal});
 const file=side==='left'&&mode!=='unstaged'?(entry.oldPath||entry.path):entry.path;
 let result,verifyWorking;
 const absent=()=>({path:file,commit:null,absent:true});
 const readIndex=async()=>{
  const rows=index.toString('utf8').split('\0').filter(Boolean);if(!rows.length)return absent();
  if(rows.length!==1)throw Error('Unmerged index image');const match=/^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t/.exec(rows[0]);if(!match)throw Error('Image preview requires a regular file');
  const buffer=await git(repo.root,['cat-file','blob',match[2]],MAX_TEXT,{signal});return {path:file,commit:'Index',...await workspacePng(buffer,signal)};
 };
 if(side==='left'){
  if(entry.indexStatus==='?'||(mode==='unstaged'&&entry.indexStatus==='D')||(mode!=='unstaged'&&(!revision||['A','C'].includes(entry.indexStatus))))result=absent();
  else result=mode==='unstaged'?await readIndex():await historicalImage(repo,revision,file,signal);
 }else if(mode==='staged')result=entry.indexStatus==='D'?absent():await readIndex();
 else{
  const target=await confined(repo.root,file);let component=repo.root;for(const part of path.relative(repo.root,target).split(path.sep)){component=path.join(component,part);try{if((await fs.lstat(component)).isSymbolicLink())throw Error('Workspace image links are not supported');}catch(e){if(e.code!=='ENOENT')throw e;}}let before;try{before=await fs.lstat(target);}catch(e){if(e.code!=='ENOENT')throw e;}
  if(!before)result=absent();else{
   if(!before.isFile()||before.isSymbolicLink())throw Error('Image preview requires a regular file');if(before.size>MAX_TEXT)throw Error('Image exceeds 2 MiB limit');
   const handle=await fs.open(target,fileFlags.O_RDONLY|(fileFlags.O_NOFOLLOW||0));try{
    const fingerprint=s=>JSON.stringify([s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs]);const opened=await handle.stat();if(!opened.isFile()||fingerprint(opened)!==fingerprint(before))throw Error('Working image changed during read');
    const buffer=Buffer.alloc(before.size+1);let bytesRead=0;
    while(bytesRead<buffer.length){signal?.throwIfAborted();const result=await handle.read(buffer,bytesRead,buffer.length-bytesRead,bytesRead);if(!result.bytesRead)break;bytesRead+=result.bytesRead;}
    signal?.throwIfAborted();const after=await handle.stat(),named=await fs.lstat(target);await confined(repo.root,file);
    if(named.isSymbolicLink()||fingerprint(after)!==fingerprint(before)||fingerprint(named)!==fingerprint(before)||bytesRead!==before.size)throw Error('Working image changed during read');
    result={path:file,commit:'Working tree',...await workspacePng(buffer.subarray(0,bytesRead),signal)};
    verifyWorking=async()=>{await confined(repo.root,file);const validated=await fs.lstat(target);if(validated.isSymbolicLink()||fingerprint(validated)!==fingerprint(before))throw Error('Working image changed during validation');};await verifyWorking();
   }finally{await handle.close();}
  }
 }
 signal?.throwIfAborted();const afterIndex=await git(repo.root,['--literal-pathspecs','ls-files','--stage','-z','--',entry.path],MAX_TEXT,{signal});
 if(!index.equals(afterIndex)||revision!==await head()||!(await changes(repo,mode)).some(row=>row.id===id))throw Error('Workspace image selection changed; refresh repository status.');
 await verifyWorking?.();signal?.throwIfAborted();return result;
}
export async function getRevisionImage(repo,{base,target,id,side='right',signal}={}){
 if(!['left','right'].includes(side))throw Error('Invalid image side');
 if(typeof id!=='string'||!isChangeId(id))throw Error('Invalid revision change id');
 const details=await getRevisionChanges(repo,{base,target,signal}),entry=details.changes.find(row=>row.id===id);
 if(!entry)throw Error('Change is not part of selected revision pair');
 const revision=side==='left'?base:target,file=side==='left'?(entry.oldPath||entry.path):entry.path;
 if((side==='left'&&entry.status==='added')||(side==='right'&&entry.status==='deleted'))return {commit:revision,path:file,absent:true};
 repo=await checkedRepo(repo,signal);return historicalImage(repo,revision,file,signal);
}
export async function getFileBlame(repo,{commit,parentIndex=0,id,startLine=1,lineLimit=500,signal}={}){
 if(!Number.isInteger(startLine)||startLine<1||startLine>100001||!Number.isInteger(lineLimit)||lineLimit<1||lineLimit>500)throw Error('Invalid blame line window');
 if(typeof id!=='string'||!isChangeId(id))throw new Error('Invalid historical change id');
 const details=await commitDetails(repo,{commit,parentIndex,signal});
 const entry=details.changes.find(row=>row.id===id);if(!entry)throw new Error('Change is not part of selected commit');
 const result={commit,path:entry.path,lines:[],truncated:false,startLine,nextLine:null};
 if(entry.status==='deleted')return {...result,notice:'File is deleted at this commit; blame unavailable.'};
 const blob=await historicalBlob(repo.root,commit,entry.path,signal);
 if(blob.notice||blob.binary||blob.encoding!=='UTF-8')return {...result,notice:blob.notice||'Blame supports UTF-8 regular text only.'};
 if(!blob.text)return result;
 const count=blob.text.split('\n').length-(blob.text.endsWith('\n')?1:0);
 if(startLine>count)return {...result,totalLines:count};
 const endLine=Math.min(count,startLine+lineLimit-1),limit=endLine-startLine+1;
 let ignored;
 try{ignored=(await git(repo.root,['config','--null','--get-all','blame.ignoreRevsFile'],MAX_TEXT,{signal})).toString('utf8');}catch(e){if(e.code!=='VCS_COMMAND'||e.exitCode!==1)throw e;}
 if(ignored?.split(String.fromCharCode(0)).some(value=>value.length>0))return {...result,notice:'Blame unavailable while blame.ignoreRevsFile is configured; external revision files are not read.'};
 const output=await git(repo.root,['--literal-pathspecs','blame','--ignore-revs-file=','--line-porcelain','--no-textconv','--encoding=UTF-8','-L',startLine+','+endLine,commit,'--',entry.path],MAX_TEXT,{signal});
 return {...result,lines:parseBlame(output.toString('utf8'),limit),totalLines:count,nextLine:endLine<count&&endLine<100001?endLine+1:null,truncated:endLine<count};
}
export async function listFileHistory(repo,{commit,parentIndex=0,id,offset=0,limit=50,follow=false,since,until,signal}={}){
  if(!Number.isInteger(offset)||offset<0||offset>MAX_HISTORY_OFFSET||!Number.isInteger(limit)||limit<1||limit>MAX_HISTORY_PAGE)throw new Error('Invalid history pagination');
  if(typeof id!=='string'||!isChangeId(id))throw new Error('Invalid historical change id');
  if(typeof follow!=='boolean')throw Error('Invalid rename follow mode');
  const sinceArg=since===undefined?null:validateDateBound(since),untilArg=until===undefined?null:validateDateBound(until);
  if((sinceArg||untilArg)&&follow)throw Error('Date-range file history is not combined with rename following.');
  const details=await commitDetails(repo,{commit,parentIndex,signal});
  const entry=details.changes.find(row=>row.id===id);
  if(!entry)throw new Error('Change is not part of selected commit');
  if(follow)return followHistoricalPath(repo,{commit,file:entry.path,offset,limit,signal});
  if(sinceArg)await assertSinceAsFilterSupport(repo,signal,'file history');
  const dateArgs=[...(sinceArg?['--since-as-filter='+sinceArg]:[]),...(untilArg?['--until='+untilArg]:[])];
  const text=await git(repo.root,['--literal-pathspecs','log','-z','--no-show-signature','--encoding=UTF-8','--topo-order','--max-count='+String(limit+1),'--skip='+String(offset),'--format='+HISTORY_FORMAT,...dateArgs,commit,'--',entry.path],MAX_TEXT,{signal});
  return {...historyPage(parseHistory(text.toString('utf8'),limit+1),commit,offset,limit),path:entry.path,followsRenames:false};
}

// Shared bounded rename-follow implementation for an explicit historical path.
async function followHistoricalPath(repo,{commit,file,offset,limit,signal}){
 const count=offset+limit+1,deadline=Date.now()+TIMEOUT;
 const followOptions=()=>{signal?.throwIfAborted();const timeoutMs=deadline-Date.now();if(timeoutMs<=0)throw Object.assign(Error('Rename tracing timed out'),{code:'TIMEOUT'});return {signal,timeoutMs};};
 const output=await git(repo.root,['--literal-pathspecs','log','-z','--follow','--first-parent','--diff-merges=first-parent','--find-renames=50%','-l100','--name-status','--no-ext-diff','--no-textconv','--no-show-signature','--encoding=UTF-8','--max-count='+count,'--format='+HISTORY_FORMAT,commit,'--',file],MAX_TEXT,followOptions());
 const chain=parseFollowHistory(output.toString('utf8'),file,count,{similarity:true});
 let checks=0;
 for(let index=0;index<chain.length;index++){
  const row=chain[index];if(!row.oldPath)continue;
  let boundary;
  if(++checks>RENAME_CONFIRMATION_LIMIT)boundary='rename-check-limit';
  else {
   // Confirm the whole transition, not Git's selected-path heuristic alone.
   // A single deletion and addition excludes competing deleted sources.
   const raw=await git(repo.root,['diff-tree','--no-commit-id','--name-status','-z','-r','--no-renames','--no-ext-diff','--no-textconv',row.parents[0],row.id,'--'],MAX_TEXT,followOptions());
   const changes=parseCommitChanges(raw.toString('utf8'),row.id);
   const removed=changes.filter(change=>change.status==='deleted'),added=changes.filter(change=>change.status==='added');
   if(removed.length!==1||added.length!==1||removed[0].path!==row.oldPath||added[0].path!==row.path)boundary='ambiguous-rename';
  }
  if(boundary){chain[index]={...row,boundary};chain.length=index+1;break;}
 }
 return {...historyPage(chain.slice(offset),commit,offset,limit),path:file,followsRenames:true,followPolicy:'unique-similarity-first-parent'};
}

// Explicit historical path history; the path must exist in the selected commit.
export async function listPathHistory(repo,{commit,path:file,offset=0,limit=50,follow=false,since,until,signal}={}){
 if(typeof commit!=='string'||!isObjectId(commit))throw Error('Invalid commit id');
 if(typeof file!=='string'||!file||file.length>32768||file.includes('\0')||file.startsWith('/')||file.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('Invalid historical path');
 if(typeof follow!=='boolean')throw Error('Invalid rename follow mode');
 const sinceArg=since===undefined?null:validateDateBound(since),untilArg=until===undefined?null:validateDateBound(until);
 if((sinceArg||untilArg)&&follow)throw Error('Date-range path history is not combined with rename following.');
 if(!Number.isInteger(offset)||offset<0||offset>MAX_HISTORY_OFFSET||!Number.isInteger(limit)||limit<1||limit>MAX_HISTORY_PAGE)throw Error('Invalid history pagination');
 repo=await checkedGitRepo(repo,signal,'Historical path history supports Git only');
 const listing=(await git(repo.root,['ls-tree','-z',commit,'--',file],MAX_TEXT,{signal})).toString('utf8');
 const record=listing.split('\0').filter(Boolean).find(row=>row.slice(row.indexOf('\t')+1)===file);
 if(!record)throw Error('Path does not exist in the selected commit');
 const mode=record.slice(0,record.indexOf('\t')).split(' ')[0];
 if(follow&&!['100644','100755','120000'].includes(mode))throw Error('Rename following requires a committed regular file or link');
 if(sinceArg)await assertSinceAsFilterSupport(repo,signal,'path history');
 const dateArgs=[...(sinceArg?['--since-as-filter='+sinceArg]:[]),...(untilArg?['--until='+untilArg]:[])];
 return follow?followHistoricalPath(repo,{commit,file,offset,limit,signal}):{...historyPage(parseHistory((await git(repo.root,['--literal-pathspecs','log','-z','--no-show-signature','--encoding=UTF-8','--topo-order','--max-count='+String(limit+1),'--skip='+String(offset),'--format='+HISTORY_FORMAT,...dateArgs,commit,'--',file],MAX_TEXT,{signal})).toString('utf8'),limit+1),commit,offset,limit),path:file,followsRenames:false};
}

export async function getRevisionChanges(repo,{base,target,signal}={}){
  for(const oid of [base,target])if(typeof oid!=='string'||!isObjectId(oid))throw new Error('Invalid revision commit id');
  signal?.throwIfAborted();repo=await checkedGitRepo(repo,signal,'Revision comparison supports Git only',undefined,false);
  for(const oid of new Set([base,target])){
    const type=(await git(repo.root,['cat-file','-t',oid],MAX_TEXT,{signal})).toString('utf8').trim();
    if(type!=='commit')throw new Error('Commit object required');
  }
  const args=['diff-tree','--no-commit-id','--name-status','-z','-r','--no-ext-diff','--no-textconv','--find-renames',base,target,'--'];
  const scope=JSON.stringify(['revision',repo.root,base,target]);
  const changes=parseCommitChanges((await git(repo.root,args,MAX_TEXT,{signal})).toString('utf8'),scope);
  return {base,target,changes};
}
export async function getWorktreeRevisionChanges(repo,{base,signal}={}){
  if(typeof base!=='string'||!isObjectId(base))throw Error('Invalid worktree comparison base commit id');
  repo=await checkedGitRepo(repo,signal,'Worktree revision comparison supports Git only',undefined,false);
  return readWorktreeRevision(repo.root,{base,signal});
}

export async function getWorktreeRevisionComparison(repo,{base,snapshot,id,signal}={}){
  if(typeof base!=='string'||!isObjectId(base))throw Error('Invalid worktree comparison base commit id');
  if(typeof snapshot!=='string'||!isChangeId(snapshot)||typeof id!=='string'||!isChangeId(id))throw Error('Invalid worktree comparison selection');
  repo=await checkedGitRepo(repo,signal,'Worktree revision comparison supports Git only',undefined,false);
  return readWorktreeRevision(repo.root,{base,snapshot,id,signal});
}

function modeFor(repo, mode) {
  if (!['all', 'staged', 'unstaged'].includes(mode)) throw new Error('Invalid comparison mode');
  if (repo.type === 'svn' && mode !== 'all') throw new Error('SVN supports only all mode');
}
function identity(entry, mode) { return createHash('sha256').update(JSON.stringify([mode, entry.path, entry.oldPath, entry.status, entry.indexStatus, entry.worktreeStatus, entry.propertyStatus, entry.submodule?.recorded, entry.submodule?.checkout])).digest('hex'); }
// Read-only gitlink metadata: recorded index pointer plus local checkout presence.
// Never runs Git inside the submodule, never follows its gitdir and never fetches.
async function annotateSubmodules(repo, entries, options) {
  if (!entries.length) return;
  const pointers = new Map();
  const deadline=Date.now()+(options?.timeoutMs??TIMEOUT);
  const check=()=>{options?.signal?.throwIfAborted();if(Date.now()>=deadline)throw Object.assign(Error('Index metadata timed out'),{code:'TIMEOUT'});};
  // Porcelain ?? rows have no stage-0 entry. Never send them through batched index lookups.
  const files=entries.filter(entry=>entry.status!=='conflicted'&&entry.indexStatus!=='?').map(entry=>entry.path);
  for(let from=0;from<files.length;){
    check();const batch=[];let bytes=0;
    while(from<files.length&&batch.length<METADATA_BATCH_SIZE){const file=files[from],size=Buffer.byteLength(file,'utf8')+1;if(size>METADATA_BATCH_BYTES)throw Error('Selected path exceeds metadata budget');if(bytes+size>METADATA_BATCH_BYTES)break;batch.push(file);bytes+=size;from++;}
    const listing=(await git(repo.root,['ls-files','--stage','-z','--',...batch],MAX_TEXT,{...options,timeoutMs:deadline-Date.now()})).toString('utf8');
    for(const record of listing.split('\0')){const tab=record.indexOf('\t');if(tab<0)continue;const [mode,oid,stage]=record.slice(0,tab).split(' '),file=record.slice(tab+1);if(stage==='0'&&mode==='160000'&&batch.includes(file)&&isObjectId(oid))pointers.set(file,oid);}
  }
  if (!pointers.size) return;
  const initialized = [];
  for (const entry of entries) {
    check();
    const recorded = pointers.get(entry.path); if (!recorded || entry.status === 'conflicted') continue;
    let checkout = 'uninitialized';
    try {
      const target = await confined(repo.root, entry.path);
      check();const info = await fs.lstat(target);check();
      if (info.isDirectory()) { try { const marker = await fs.lstat(path.join(target, '.git')); checkout = marker.isFile() || marker.isDirectory() ? 'initialized' : 'unreadable'; } catch (inner) { if (inner.code !== 'ENOENT') checkout = 'unreadable'; } }
      else checkout = 'uninitialized';
    } catch (e) { check();checkout = e.code === 'ENOENT' ? 'absent' : 'unreadable'; }
    check();
    entry.submodule = { recorded, checkout };
    if (checkout === 'initialized') initialized.push(entry);
  }
  // Bounded, read-only submodule worktree state from the parent's own `git status`
  // (never runs Git inside the submodule): --porcelain=v2 exposes `S` fields for new
  // commits, modified content and untracked content in an initialized checkout.
  for (let from = 0; from < initialized.length; from += METADATA_BATCH_SIZE) {
    check();const batch = initialized.slice(from, from + METADATA_BATCH_SIZE);
    const out = (await git(repo.root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none', '--', ...batch.map(entry => entry.path)], MAX_TEXT, {...options, timeoutMs: deadline - Date.now()})).toString('utf8');
    const records=out.split(String.fromCharCode(0));
    for(let i=0;i<records.length;i++){
      const record=records[i];if(!record)continue;
      // Porcelain v2 has fixed space-separated headers followed by a raw path.
      // Type 2 also carries an original path in the next NUL record.
      const renamed=record.startsWith('2 '),ordinary=record.startsWith('1 ');
      if(!ordinary&&!renamed)continue;
      const count=renamed?9:8;let end=-1;const fields=[];
      for(let n=0;n<count;n++){const start=end+1;end=record.indexOf(' ',start);if(end<0)throw Error('Invalid submodule status header');fields.push(record.slice(start,end));}
      const file=record.slice(end+1);if(renamed){if(!records[++i])throw Error('Missing submodule rename source');}
      const match=batch.find(entry=>entry.path===file);if(!match)continue;
      const sub=fields[2];if(!/^S[.C][.M][.U]$/.test(sub))continue;
      match.submodule={...match.submodule,pointerMoved:sub[1]==='C',dirty:sub[2]==='M',untracked:sub[3]==='U'};
    }
  }
}
const statuses = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflicted', T: 'typechanged', '?': 'untracked' };
async function changes(repo, mode, options, selectedPath) {
  let entries;
  if (repo.type === 'git') {
    const fields = (await git(repo.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],undefined,options)).toString('utf8').split('\0');
    entries = [];
    for (let i = 0; i < fields.length && fields[i]; i++) {
      const raw = fields[i], x = raw[0], y = raw[1], file = raw.slice(3);
      const oldPath = /[RC]/.test(x + y) ? fields[++i] : undefined;
      const conflict = x === 'U' || y === 'U' || ['AA', 'DD'].includes(x + y);
      if (mode === 'staged' && (x === ' ' || x === '?')) continue;
      if (mode === 'unstaged' && (y === ' ' || y === '!')) continue;
      const code = mode === 'staged' ? x : mode === 'unstaged' ? y : (y !== ' ' && y !== '?' ? y : x);
      entries.push({ path: file, ...(oldPath ? { oldPath } : {}), status: conflict ? 'conflicted' : statuses[code] || 'modified', indexStatus: x, worktreeStatus: y });
    }
    await annotateSubmodules(repo, entries, options);
  } else {
    const targets = selectedPath === undefined ? ['--', '.'] : ['--depth', 'empty', '--', selectedPath + '@'];
    const document = parseXML(await svn(repo.root, ['status', '--xml', '--ignore-externals', ...targets], undefined, options));
    entries = [];
    for (const target of document.status?.target || []) for (const item of target.entry || []) {
      const state = item['wc-status'];
      if (['ignored', 'external', 'none'].includes(state.item) && !['modified', 'conflicted'].includes(state.props)) continue;
      if (state.item === 'normal' && !['modified', 'conflicted'].includes(state.props) && state['tree-conflicted'] !== 'true') continue;
      const file = (path.isAbsolute(item.path) ? path.relative(repo.root, item.path) : item.path).split(path.sep).join('/');
      entries.push({ path: file, status: state['tree-conflicted'] === 'true' || state.props === 'conflicted' ? 'conflicted' : state.item === 'normal' ? 'modified' : state.item, propertyStatus: state.props, treeConflict: state['tree-conflicted'] === 'true' });
    }
  }
  return entries.filter(entry => selectedPath === undefined || entry.path === selectedPath).map(entry => ({ ...entry, id: identity(entry, mode) }));
}
/** Changes have opaque IDs, status words, and repo-relative paths. */
export async function listChanges(repo, mode = 'all', {signal} = {}) { repo = await checkedRepo(repo,signal); modeFor(repo, mode); const result=await changes(repo, mode,{signal});signal?.throwIfAborted();return result; }
// Keep the public adapter decoding export compatible with existing consumers.
export {decode} from './text-content.mjs';
async function content(fn) { try { return decode(await fn()); } catch (e) { if (e.code === 'TOO_LARGE') return { text: '', previewReason:'size-limit', notice: 'File exceeds the 2 MiB preview limit.' }; throw e; } }
async function working(root, relative, svnLink = false, signal) {
  signal?.throwIfAborted();
  const target = await confined(root, relative);
  let stat; try { stat = await fs.lstat(target); } catch (e) { if (e.code === 'ENOENT') return { text: '' }; throw e; }
  if (stat.isSymbolicLink()) return { text:(svnLink ? 'link ' : '') + await fs.readlink(target), largeEligible:false };
  if (!stat.isFile()) return { text:'', previewReason:'unsupported-type', largeEligible:false, notice:'Directory or special file; no file-content preview.' };
  if (stat.size > MAX_TEXT) return { text:'', previewReason:'size-limit', largeEligible:stat.size<=MAX_LARGE_TEXT, notice:'File exceeds the 2 MiB preview limit.' };
  const fingerprint=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');
  const before=await fs.lstat(target,{bigint:true});
  if(!before.isFile()||before.size>BigInt(MAX_TEXT))throw selectionChanged('Working file changed before read; refresh status');
  const handle = await fs.open(target,fileFlags.O_RDONLY|(fileFlags.O_NOFOLLOW||0));
  try {
    const opened=await handle.stat({bigint:true});if(!opened.isFile()||fingerprint(opened)!==fingerprint(before))throw selectionChanged('Working file changed during open');
    const buffer=Buffer.alloc(Number(before.size)+1);let offset=0;
    while(offset<buffer.length){signal?.throwIfAborted();const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    signal?.throwIfAborted();await confined(root,relative);
    const after=await handle.stat({bigint:true}),named=await fs.lstat(target,{bigint:true});
    if(offset!==Number(before.size)||!named.isFile()||named.isSymbolicLink()||fingerprint(after)!==fingerprint(before)||fingerprint(named)!==fingerprint(before))throw selectionChanged('Working file changed during read; refresh status');
    return decode(buffer.subarray(0,offset));
  } finally { await handle.close(); }
}
const selectionChanged = message => Object.assign(Error(message || 'Workspace selection changed; refresh repository status'), {code:'vcs/selection-changed'});

async function gitBlob(root, revision, file, options, indexSnapshot) {
 let record;
 if(revision){
  const raw=(await git(root,['ls-tree','-z',revision,'--',file],MAX_TEXT,options)).toString('utf8');
  const row=raw.split('\0').find(row=>row.includes('\t')&&row.slice(row.indexOf('\t')+1)===file);
  if(!row)return {text:''};const [mode,type,oid]=row.slice(0,row.indexOf('\t')).split(' ');record={mode,type,oid};
 }else{
  const raw=(indexSnapshot ?? await git(root,['ls-files','--stage','-z','--',file],MAX_TEXT,options)).toString('utf8');
  for(const row of raw.split('\0')){const tab=row.indexOf('\t');if(tab<0||row.slice(tab+1)!==file)continue;const [mode,oid,stage]=row.slice(0,tab).split(' ');if(stage==='0')record={mode,oid,type:mode==='160000'?'commit':'blob'};}
  if(!record)return {text:'',notice:'No stage-0 Index entry; conflict stages are not inferred.'};
 }
 if(!isObjectId(record.oid))throw Error('Invalid selected object');
 if(record.mode==='160000')return {text:'Submodule '+record.oid,largeEligible:false,notice:'Recorded gitlink pointer; nested checkout commit and contents are not loaded by this preview.'};
 if(record.type!=='blob'||!['100644','100755','120000'].includes(record.mode))return {text:'',previewReason:'unsupported-type',largeEligible:false,notice:'Unsupported selected object; contents not loaded.'};
 const body=await content(()=>git(root,['cat-file','blob',record.oid],MAX_TEXT,options));
 if(body.previewReason==='size-limit'){const size=(await git(root,['cat-file','-s',record.oid],MAX_TEXT,options)).toString('utf8').trim();body.largeEligible=/^\d+$/.test(size)&&Number(size)<=MAX_LARGE_TEXT;}
 if(record.mode==='120000')body.largeEligible=false;
 if(record.mode==='120000')body.notice=[body.notice,'Symbolic link target text; not followed.'].filter(Boolean).join(' ');
 return body;
}
async function historicalBlob(root,revision,file,signal,large=false,budget){
  const listing=(await git(root,['ls-tree','-z',revision,'--',file],MAX_TEXT,budget?budget():{signal})).toString('utf8');
  const records=listing.split(String.fromCharCode(0)).filter(Boolean);
  const record=records.find(row=>row.slice(row.indexOf('	')+1)===file);
  if(!record)throw new Error('Historical path missing');
  const [mode,type,oid]=record.slice(0,record.indexOf('	')).split(' ');
  if(large&&(!['100644','100755'].includes(mode)||type!=='blob'))throw new Error('Large comparison requires a committed regular file.');
  if(mode==='160000')return {text:oid,largeEligible:false,notice:'Submodule commit reference; repository contents are not loaded.'};
  if(type!=='blob'||!['100644','100755','120000'].includes(mode))return {text:'',previewReason:'unsupported-type',largeEligible:false,notice:'Unsupported historical object type.'};
  if (large) {
    const rawSize = (await git(root, ['cat-file', '-s', oid], MAX_TEXT, budget?budget():{signal})).toString('utf8').trim();
    if (!/^\d+$/.test(rawSize)) throw new Error('Invalid historical object size.');
    const size = Number(rawSize);
    if (size > MAX_LARGE_TEXT) throw new Error('Large comparison exceeds 8 MiB per side.');
    const buffer = await git(root, ['cat-file', 'blob', oid], MAX_LARGE_TEXT, budget?budget():{signal});
    if (buffer.length !== size) throw new Error('Historical object size changed.');
    return decodeLargeText(buffer, signal);
  }

  const result=await content(()=>git(root,['cat-file','blob',oid],MAX_TEXT,budget?budget():{signal}));
  if(result.previewReason==='size-limit'){const size=(await git(root,['cat-file','-s',oid],MAX_TEXT,budget?budget():{signal})).toString('utf8').trim();result.largeEligible=/^\d+$/.test(size)&&Number(size)<=MAX_LARGE_TEXT;}
  if(mode==='120000')result.largeEligible=false;
  if(mode==='120000')result.notice=[result.notice,'Symbolic link target text; not followed.'].filter(Boolean).join(' ');
  return result;
}
export async function getCommitComparison(repo,{commit,parentIndex=0,id,signal,large=false}={}){
  if(typeof large!=='boolean')throw new Error('Invalid large comparison mode');
  if(typeof id!=='string'||!isChangeId(id))throw new Error('Invalid historical change id');
  const details=await commitDetails(repo,{commit,parentIndex,signal});
  const entry=details.changes.find(row=>row.id===id);
  if(!entry)throw new Error('Historical change is not part of selected commit and parent');
  const [left,right]=await settledReads([
    ()=>details.parent&&entry.status!=='added'?historicalBlob(repo.root,details.parent,entry.oldPath||entry.path,signal,large):{text:''},
    ()=>entry.status!=='deleted'?historicalBlob(repo.root,commit,entry.path,signal,large):{text:''},
  ]);
  return withComparisonPreview({...entry,large,left:{...left,label:details.parent||'Empty tree'},right:{...right,label:commit},binary:!!(left.binary||right.binary),notice:[left.notice,right.notice].filter(Boolean).join(' ')},{allowLarge:true});
}
export async function getRevisionComparison(repo,{base,target,id,signal,large=false}={}){
  if(typeof large!=='boolean')throw new Error('Invalid large comparison mode');
  if(typeof id!=='string'||!isChangeId(id))throw new Error('Invalid revision change id');
  const details=await getRevisionChanges(repo,{base,target,signal});
  const entry=details.changes.find(row=>row.id===id);
  if(!entry)throw new Error('Change is not part of selected revision pair');
  const [left,right]=await settledReads([
    ()=>entry.status!=='added'?historicalBlob(repo.root,base,entry.oldPath||entry.path,signal,large):{text:''},
    ()=>entry.status!=='deleted'?historicalBlob(repo.root,target,entry.path,signal,large):{text:''},
  ]);
  return withComparisonPreview({...entry,base,target,large,left:{...left,label:base},right:{...right,label:target},binary:!!(left.binary||right.binary),notice:[left.notice,right.notice].filter(Boolean).join(' ')},{allowLarge:true});
}
async function properties(root, file, base, signal) {
  signal?.throwIfAborted();
  const result = parseXML(await svn(root, ['proplist', '--xml', '--verbose', ...(base ? ['--revision', 'BASE'] : []), '--', file + '@'], undefined, {signal}));
  signal?.throwIfAborted();
  const props = Object.create(null);
  for (const target of result.properties?.target || []) for (const prop of target.property || []) props[prop.name] = prop.encoding === 'base64' ? '[base64] ' + (prop['#text'] || '') : String(prop['#text'] ?? '');
  return props;
}
async function getWorkspaceLargeComparison(repo,{mode,id,signal}){
 const deadline=Date.now()+TIMEOUT;
 const options=()=>{signal?.throwIfAborted();const timeoutMs=deadline-Date.now();if(timeoutMs<=0)throw Object.assign(Error('Workspace comparison timed out'),{code:'TIMEOUT'});return {signal,timeoutMs};};
 repo=await checkedRepo(repo,signal,options);modeFor(repo,mode);assertGit(repo,'Large workspace comparison supports Git only');
 const run=args=>git(repo.root,args,MAX_TEXT,options());
 const status=()=>changes(repo,mode,options());
 const entry=(await status()).find(row=>row.id===id);if(!entry)throw selectionChanged('Change no longer exists; refresh repository status');
 if(entry.status==='conflicted')throw Error('Large conflicted comparisons are not supported');
 const head=()=>resolveHeadCommit(run);
 const revision=await head(),indexArgs=['ls-files','--stage','-z','--',entry.path],index=await run(indexArgs);
 const readIndex=async()=>{
  const rows=index.toString('utf8').split('\0').filter(Boolean);if(rows.length!==1)throw Error('Large comparison requires one stage0 Index entry');
  const match=/^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t/.exec(rows[0]);if(!match||rows[0].slice(match[0].length)!==entry.path)throw Error('Large comparison requires a regular Index file');
  const size=(await run(['cat-file','-s',match[2]])).toString('utf8').trim();if(!/^\d+$/.test(size)||Number(size)>MAX_LARGE_TEXT)throw Error('Large comparison exceeds 8 MiB per side');
  const bytes=await git(repo.root,['cat-file','blob',match[2]],MAX_LARGE_TEXT,options());if(bytes.length!==Number(size))throw Error('Index object size mismatch');return decodeLargeText(bytes,signal);
 };
 let left={text:''},right={text:''},verify;
 const untracked=entry.indexStatus==='?',added=['A','C'].includes(entry.indexStatus);
 if(!untracked&&(mode==='unstaged'?entry.indexStatus!=='D':revision&&!added))left=mode==='unstaged'?await readIndex():await historicalBlob(repo.root,revision,entry.oldPath||entry.path,signal,true,options);
 if(mode==='staged'){if(entry.indexStatus!=='D')right=await readIndex();}
 else if(entry.worktreeStatus!=='D'){
  try{const result=await readWorkspaceLargeText(repo.root,entry.path,signal,options);right=result.value;verify=result.verify;}
  catch(error){if(error.code!=='ENOENT'||entry.indexStatus!=='D')throw error;verify=async()=>{const target=await confined(repo.root,entry.path);try{await fs.lstat(target);throw selectionChanged('Working file appeared; refresh repository status');}catch(missing){if(missing.code!=='ENOENT')throw missing;}};await verify();}
 }
 options();if(revision!==await head()||!index.equals(await run(indexArgs))||!(await status()).some(row=>row.id===id))throw selectionChanged('Workspace selection changed; refresh repository status');
 await verify?.();options();
 return withComparisonPreview({...entry,large:true,left:{...left,label:mode==='unstaged'?'Index':'HEAD'},right:{...right,label:mode==='staged'?'Index':'Working tree'}});
}

/** Explicit Index stage snapshot; never reads the selected working file or submodule. */
export async function getConflictStages(repo,{mode='all',id,signal}={}){
 const deadline=Date.now()+TIMEOUT,budget=()=>{signal?.throwIfAborted();const timeoutMs=deadline-Date.now();if(timeoutMs<=0)throw Object.assign(Error('Conflict stage read timed out'),{code:'TIMEOUT'});return {signal,timeoutMs};};
 if(typeof id!=='string'||!isChangeId(id))throw Error('Invalid conflict change id');
 repo=await checkedRepo(repo,signal,budget);modeFor(repo,mode);assertGit(repo,'Conflict stages support Git only');
 const entry=(await changes(repo,mode,budget())).find(row=>row.id===id);if(!entry||entry.status!=='conflicted')throw selectionChanged('Selected conflict no longer exists; refresh status.');
 await confined(repo.root,entry.path);
 const list=()=>git(repo.root,['ls-files','--unmerged','-z','--',entry.path],MAX_TEXT,budget());
 const before=await list(),metadata=parseConflictStages(before,entry.path);if(!metadata.length)throw selectionChanged('Conflict stages no longer exist; refresh status.');
 const stages=[];
 for(const stage of [1,2,3]){
  const record=metadata.find(row=>row.stage===stage);if(!record){stages.push({stage,present:false,text:''});continue;}
  let body;if(record.kind==='gitlink')body={text:record.oid,notice:'Submodule commit reference; repository contents are not loaded.'};
  else{body=await content(()=>git(repo.root,['cat-file','blob',record.oid],MAX_TEXT,budget()));if(record.kind==='symlink')body.notice=[body.notice,'Symbolic link target text; not followed.'].filter(Boolean).join(' ');}
  stages.push({...record,present:true,...body});
 }
 if(!(await list()).equals(before))throw selectionChanged('Conflict Index changed while reading; refresh status.');
 if(!(await changes(repo,mode,budget())).some(row=>row.id===id&&row.status==='conflicted'))throw selectionChanged('Selected conflict changed while reading; refresh status.');
 await confined(repo.root,entry.path);budget();
 return {id,path:entry.path,stages,snapshot:createHash('sha256').update(before).digest('hex')};
}

// SVN emits equivalent XML attributes in different orders; compare semantic fields, not wire bytes.
function stableSnapshot(value) {
  const canonical = item => Array.isArray(item) ? item.map(canonical) : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key,canonical(item[key])])) : item;
  return JSON.stringify(canonical(value));
}
const svnInfoSnapshot = buffer => stableSnapshot(parseXML(buffer));

/** Snapshot selected file metadata without following a symlink or entering a submodule. */
async function workingIdentity(root, file) {
  const target = await confined(root, file);
  try {
    const stat = await fs.lstat(target,{bigint:true});
    return [stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs,stat.isSymbolicLink() ? await fs.readlink(target) : ''].map(String).join(':');
  } catch (error) {if(error.code === 'ENOENT') return null;throw error;}
}

/** Bind mutable HEAD/Index to immutable objects, then reject any changed selection. */
export async function getComparison(repo, {mode = 'all',id,large = false,signal,svnModifiedPath} = {}) {
  if(typeof large !== 'boolean') throw Error('Invalid large comparison mode');
  if(large) return getWorkspaceLargeComparison(repo,{mode,id,signal});
  signal?.throwIfAborted();
  repo = await checkedRepo(repo,signal,undefined,false);modeFor(repo,mode);
  // A server-owned path from status is only a hint. Re-check current SVN membership and ID.
  const selectedPath = repo.type === 'svn' ? svnModifiedPath : undefined;
  if(selectedPath !== undefined) await confined(repo.root,selectedPath);
  const status = () => changes(repo,mode,{signal},selectedPath);
  const entry = (await status()).find(item => item.id === id && (selectedPath === undefined || item.status === 'modified'));
  if(!entry) throw selectionChanged('Change no longer exists; refresh repository status.');
  await confined(repo.root,entry.path);
  if(entry.oldPath) await confined(repo.root,entry.oldPath);
  const readsWorking = repo.type === 'svn' || mode !== 'staged' || entry.status === 'conflicted';
  const workBefore = readsWorking ? await workingIdentity(repo.root,entry.path) : undefined;
  let left = {text:''},right = {text:''},leftLabel,rightLabel,props,notice,verify;
  if(repo.type === 'git') {
    const run = args => git(repo.root,args,MAX_TEXT,{signal});
    const head = () => resolveHeadCommit(run);
    const indexArgs = ['ls-files','--stage','-z','--',entry.path];
    const readSnapshot = () => settledReads([head,()=>run(indexArgs)],signal);
    const [revision,index] = await readSnapshot();
    verify = async () => {
      const [currentHead,currentIndex] = await readSnapshot();
      if(revision !== currentHead || !index.equals(currentIndex)) throw selectionChanged();
    };
    leftLabel = mode === 'unstaged' ? 'Index' : 'HEAD';
    rightLabel = mode === 'staged' ? 'Index' : 'Working tree';
    if(entry.status === 'conflicted') {
      notice = 'Unmerged conflict: showing HEAD versus working tree (index has conflict stages).';
      leftLabel = 'HEAD';rightLabel = 'Working tree';
      [left,right] = await settledReads([
        ()=>revision ? gitBlob(repo.root,revision,entry.oldPath || entry.path,{signal}) : left,
        ()=>working(repo.root,entry.path,false,signal),
      ],signal);
    } else {
      const untracked = entry.indexStatus === '?';
      const addedToHead = entry.indexStatus === 'A' || entry.indexStatus === 'C';
      const readLeft = !untracked && (mode === 'unstaged' ? entry.indexStatus !== 'D' : revision && !addedToHead);
      [left,right] = await settledReads([
        ()=>readLeft ? gitBlob(repo.root,mode === 'unstaged' ? '' : revision,mode === 'unstaged' ? entry.path : entry.oldPath || entry.path,{signal},index) : left,
        ()=>mode !== 'staged' ? working(repo.root,entry.path,false,signal) : entry.indexStatus !== 'D' ? gitBlob(repo.root,'',entry.path,{signal},index) : right,
      ],signal);
    }
  } else {
    leftLabel = 'BASE';rightLabel = 'Working copy';
    const added = ['added','unversioned','replaced'].includes(entry.status);
    const info = () => svn(repo.root,['info','--xml','--',entry.path + '@'],undefined,{signal});
    const before = entry.status === 'unversioned' ? null : await info();
    const beforeEntry = before && parseXML(before).info.entry[0];
    if(selectedPath !== undefined) {
      const selectedRoot = beforeEntry?.['wc-info']?.['wcroot-abspath'];
      if(!selectedRoot || path.resolve(await fs.realpath(selectedRoot)) !== path.resolve(repo.root)) throw selectionChanged();
    }
    const readProperties = async () => {
      const base = () => added ? {} : properties(repo.root,entry.path,true,signal);
      const work = () => ['deleted','missing'].includes(entry.status) ? {} : properties(repo.root,entry.path,false,signal);
      const [left,right] = selectedPath === undefined ? [await base(),await work()] : await settledReads([base,work]);
      return {left,right};
    };
    verify = async () => {
      if(before && svnInfoSnapshot(before) !== svnInfoSnapshot(await info())) throw selectionChanged('SVN BASE selection changed; refresh repository status');
      if(props) {
        const after = await readProperties();
        if(stableSnapshot(after) !== stableSnapshot(props)) throw selectionChanged('SVN properties changed; refresh repository status');
      }
    };
    if(entry.status === 'replaced') notice = 'Replaced node: local SVN BASE is unavailable; showing empty versus working content without contacting the server.';
    let directory = false;
    try {directory = (await fs.lstat(await confined(repo.root,entry.path))).isDirectory();} catch(error) {if(error.code !== 'ENOENT') throw error;}
    if(!added && !directory) {
      directory = beforeEntry.kind === 'dir';
      if(!directory) left = await content(() => svn(repo.root,['cat','--revision','BASE','--',entry.path + '@'],MAX_TEXT,{signal}));
    }
    if(directory) {notice = 'Directory change; property differences are shown separately.';right = {text:'',previewReason:'unsupported-type',largeEligible:false};}
    else right = await working(repo.root,entry.path,true,signal);
    if(entry.status !== 'unversioned') props = await readProperties();
    if(entry.status === 'conflicted') notice = 'Conflicted working copy: showing BASE versus working content.';
  }
  await verify();
  if(!(await status()).some(row => row.id === id)) throw selectionChanged();
  if(readsWorking && workBefore !== await workingIdentity(repo.root,entry.path)) throw selectionChanged('Working selection changed; refresh repository status');
  signal?.throwIfAborted();
  if(entry.submodule) notice = [notice,`Submodule pointer ${entry.submodule.recorded} (checkout: ${entry.submodule.checkout}); nested commit and contents are not loaded by this preview; Git status may inspect nested state.`].filter(Boolean).join(' ');
  const result = {...entry,left:{label:leftLabel,text:left.text,encoding:left.encoding},right:{label:rightLabel,text:right.text,encoding:right.encoding},...(left.binary || right.binary ? {binary:true} : {}),...([notice,left.notice,right.notice].filter(Boolean).length ? {notice:[...new Set([notice,left.notice,right.notice].filter(Boolean))].join(' ')} : {}),...(props ? {properties:props} : {})};
  return withComparisonPreview(result,{left,right,allowLarge:repo.type === 'git',conflicted:entry.status === 'conflicted'});
}
