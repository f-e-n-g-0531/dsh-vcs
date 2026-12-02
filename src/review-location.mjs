import {selectExactHistoryPath} from './history-filter.mjs';
import {segmentReadingLocation} from './single-file-window.mjs';

// Navigation contains presentation coordinates only: never roots, grants or source text.
function viewerOptions(value) { return {sideBySide:value?.sideBySide!==false,ignoreWhitespace:value?.ignoreWhitespace===true,wrap:value?.wrap===true,enabled:value?.enabled!==false}; }
export function reviewLocation(value = {}) {
  const path = typeof value.path === 'string' && value.path.length <= 32768 ? value.path : null;
  return {
    id: typeof value.id === 'string' ? value.id : null,
    path,
    source: ['tree','blame-origin'].includes(value.source) ? value.source : 'comparison',
    tree: {directory: typeof value.tree?.directory === 'string' ? value.tree.directory.slice(0,32768) : '', offset: Number.isInteger(value.tree?.offset) && value.tree.offset >= 0 && value.tree.offset <= 100000 ? value.tree.offset : 0, query: typeof value.tree?.query === 'string' ? value.tree.query.slice(0,1024) : '', path: typeof value.tree?.path === 'string' && value.tree.path.length <= 32768 ? value.tree.path : null, viewer: viewerOptions(value.tree?.viewer)},
    origin: value.origin && typeof value.origin.commit === 'string' && typeof value.origin.path === 'string' ? {commit:value.origin.commit,path:value.origin.path.slice(0,32768),line:Number.isInteger(value.origin.line)&&value.origin.line>0?value.origin.line:null,viewer:viewerOptions(value.origin.viewer)} : null,
    blameStartLine: Number.isInteger(value.blameStartLine) && value.blameStartLine > 0 ? value.blameStartLine : 1,
    parentIndex: Number.isInteger(value.parentIndex) && value.parentIndex >= 0 && value.parentIndex <= 100 ? value.parentIndex : 0,
    line: Number.isInteger(value.line) && value.line > 0 ? value.line : null,
    fileQuery: typeof value.fileQuery === 'string' ? value.fileQuery.slice(0, 1024) : '',
    focused: value.focused === true,
    viewer: viewerOptions(value.viewer),
  };
}
export function pushReviewLocation(stack, location) {
  return [...stack, reviewLocation(location)].slice(-100);
}
export function patchReviewLocation(location, patch) {
  return reviewLocation({...location, ...patch, viewer: {...location.viewer, ...patch.viewer}});
}

// Sharing is separate from in-panel navigation: invalid input is rejected, never normalized.

const prefix = 'dsh-vcs:review:';
const oid = value => typeof value === 'string' && (value.length === 40 || value.length === 64) && !/[^a-f0-9]/.test(value);
const shareablePath = value => typeof value === 'string' && value.length > 0 && value.length <= 32768
  && value.isWellFormed() && !/[\\\0]/.test(value) && !/^[A-Za-z]:/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..');
const parent = value => Number.isInteger(value) && !Object.is(value,-0) && value >= 0 && value <= 100;
const line = value => Number.isSafeInteger(value) && value >= 1 && value <= 16777217;
export const MAX_REVIEW_COORDINATE_LENGTH = 6 * 32768 + 512;

function encodeFields(value) {
  if (!oid(value?.commit)) return null;
  const {commit, path, parentIndex} = value;
  switch (value.kind) {
    case 'commit': return parent(parentIndex) ? [1, 'commit', commit, parentIndex] : null;
    case 'change': return parent(parentIndex) && shareablePath(path) ? [1, 'change', commit, parentIndex, path] : null;
    case 'line': return line(value.line) && shareablePath(path) ? [1, 'line', commit, path, value.line] : null;
    default: return null;
  }
}

export function encodeReviewCoordinate(value) {
  const fields = encodeFields(value);
  return fields ? prefix + JSON.stringify(fields) : null;
}

export function parseReviewCoordinate(text) {
  if (typeof text !== 'string' || text.length > MAX_REVIEW_COORDINATE_LENGTH) return null;
  text = text.trim();
  if (!text.startsWith(prefix)) return null;
  let fields;
  try { fields = JSON.parse(text.slice(prefix.length)); } catch { return null; }
  if (!Array.isArray(fields) || fields[0] !== 1) return null;
  const [, kind, commit, fourth, fifth] = fields;
  if (kind === 'commit' && fields.length === 4 && parent(fourth) && oid(commit)) return {kind, commit, parentIndex: fourth};
  if (kind === 'change' && fields.length === 5 && parent(fourth) && oid(commit) && shareablePath(fifth)) return {kind, commit, parentIndex: fourth, path: fifth};
  if (kind === 'line' && fields.length === 5 && shareablePath(fourth) && oid(commit) && line(fifth)) return {kind, commit, path: fourth, line: fifth};
  return null;
}

// The pasted token never supplies scope. Resolve only against the caller's selected, authorized repository.
export async function resolveReviewCoordinate(text, {rpc, sessionId, repositoryId, signal}) {
  const coordinate = parseReviewCoordinate(text);
  if (!coordinate || !sessionId || !repositoryId) return {error: 'reviewLocationInvalid'};
  const {commit, path, parentIndex, line} = coordinate;
  const scope = {sessionId, repositoryId, commit};
  try {
    signal?.throwIfAborted();
    if (coordinate.kind === 'line') {
      const segment = await rpc('vcs/tree-segment', {...scope, path, line}, signal);
      signal?.throwIfAborted();
      const reading = segmentReadingLocation(segment, line, true);
      if (segment?.commit !== commit || segment.path !== path || !oid(segment.oid)
          || segment.encoding !== 'UTF-8' || typeof segment.text !== 'string' || segment.startsMidLine !== false || segment.startLine !== line
          || reading.target !== line) return {error: 'reviewLocationLineMissing'};
      return {coordinate, segment, reading};
    }
    const details = await rpc('vcs/commit', {...scope, parentIndex}, signal);
    signal?.throwIfAborted();
    if (details?.id !== commit || details.parentIndex !== parentIndex || !Array.isArray(details.parents) || !Array.isArray(details.changes)
        || parentIndex >= Math.max(1, details.parents.length)
        || details.parent !== (details.parents[parentIndex] ?? null)) return {error: 'reviewLocationUnavailable'};
    const changeId = coordinate.kind === 'change' && Array.isArray(details.changes)
      ? selectExactHistoryPath(details.changes, path) : null;
    if (coordinate.kind === 'change' && (typeof changeId !== 'string' || changeId.length !== 64 || /[^a-f0-9]/.test(changeId))) return {error: 'reviewLocationPathMissing'};
    return {coordinate, details, changeId};
  } catch (error) {
    if (signal?.aborted) throw error;
    return {error: error?.code === 'vcs/rediscover-required' ? 'reviewLocationSelectAgain' : 'reviewLocationUnavailable'};
  }
}
