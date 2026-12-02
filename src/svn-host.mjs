import {createHandler} from '../index.mjs';
import {createSvnRuntime} from './svn-runtime.mjs';
import {createSvnRpc} from './svn-rpc.mjs';

const REMOTE_METHODS = new Set(['describe', 'approve', 'log', 'detail', 'compare', 'trace', 'copytrace', 'revoke']);
const REMOVED_ENDPOINTS = new Set(['vcs/branches', 'vcs/branch-switch-prepare', 'vcs/branch-switch-confirm', 'vcs/runtime-info', 'vcs/check-update']);

// Production VCS exposes only review operations, not retained transaction handlers.
const LOCAL_REVIEW_ENDPOINTS = new Set([
  'vcs/repositories', 'vcs/svn-identity', 'vcs/references', 'vcs/latest-commit', 'vcs/branch-delete-preview',
  'vcs/stash-list', 'vcs/reflog', 'vcs/grep', 'vcs/status', 'vcs/compare', 'vcs/conflict-stages',
  'vcs/history', 'vcs/commit', 'vcs/commit-compare', 'vcs/file-history', 'vcs/blame',
  'vcs/revision-changes', 'vcs/revision-compare', 'vcs/revision-image',
  'vcs/worktree-revision-changes', 'vcs/worktree-revision-compare',
  'vcs/tree', 'vcs/tree-page', 'vcs/tree-file', 'vcs/tree-segment', 'vcs/tree-history',
  'vcs/commit-image', 'vcs/workspace-image',
]);

// Shared host authorization; callers must explicitly supply a transport.
export function createSvnHost(ctx, api, {
  transport, transportFormat = 'cli', readBasicCredentials, readCachedCredential, now = Date.now, timeoutMs = 15000,
} = {}) {
  let resolveIdentity;
  const local = createHandler(ctx, api, 4, {
    now,
    bindSvnIdentityResolver: resolver => { resolveIdentity = resolver; },
  });
  const runtime = createSvnRuntime({resolveIdentity, transport, transportFormat, readBasicCredentials, readCachedCredential, now, timeoutMs});
  const remote = createSvnRpc(runtime, {timeoutMs});

  return {
    handle(endpoint, payload, signal, peer) {
      const method = typeof endpoint === 'string' && endpoint.startsWith('vcs/svn-') ? endpoint.slice(8) : '';
      if (REMOTE_METHODS.has(method)) return remote(endpoint, payload, signal, peer?.principal?.kind === 'owner');
      if (!LOCAL_REVIEW_ENDPOINTS.has(endpoint)) return {ok:false,error:{code:'vcs/not-found',
        message:REMOVED_ENDPOINTS.has(endpoint)?'This VCS feature has been removed.':'Unknown VCS review endpoint.',details:{}}};
      return local(endpoint, payload, signal);
    },
    revokeSession: sessionId => runtime.revokeSession(sessionId),
    dispose: () => {local.dispose?.();return runtime.dispose();},
  };
}
