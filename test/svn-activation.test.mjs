import test from 'node:test';import assert from 'node:assert/strict';import {apply,RPC_CHANNEL} from '../index.mjs';
test('production activation registers fixed SVN RPC locally and disposes runtime on plugin unload',async()=>{let handler;const cleanups=[],ctx={sessions:{get:()=>({header:{cwd:'/missing'}})},sessionPersistence:{stat:async()=>undefined},effect:fn=>{const cleanup=fn();if(typeof cleanup==='function')cleanups.push(cleanup);},webServer:{register:()=>()=>{}},connection:{register:(owner,channel,cb)=>{assert.equal(owner,ctx);assert.equal(channel,RPC_CHANNEL);handler=cb;},fetch:{register:()=>()=>{}}}};apply(ctx);const p={sessionId:'s',repositoryId:'r'};assert.equal((await handler('vcs/svn-describe',p)).error.code,'vcs/rediscover-required');assert.equal((await handler('vcs/svn-log',{...p,token:'a'.repeat(64),snapshot:'2'})).ok,false);assert.equal((await handler('vcs/svn-log',{...p,url:'https://other.test'})).ok,false);cleanups.forEach(fn=>fn());assert.equal((await handler('vcs/svn-describe',p)).error.code,'vcs/cancelled');});

test('production registration blocks retained transactions before repository lookup', async () => {
  let handler, lookups = 0;
  const cleanups = [];
  const ctx = {
    sessions: {get: () => { lookups++; return {header: {cwd: '/missing'}}; }},
    sessionPersistence: {stat: async () => undefined},
    effect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
    webServer: {register: () => () => {}},
    connection: {register: (_owner, _channel, cb) => { handler = cb; }, fetch: {register: () => () => {}}},
  };
  apply(ctx);
  try {
    const payload = {sessionId: 's', repositoryId: 'r'};
    const operations = [
      'commit', 'amend', 'branch-switch', 'branch-create', 'tag-create', 'lightweight-tag',
      'index-stage', 'index-unstage', 'partial-stage', 'partial-unstage', 'line-stage', 'line-unstage',
    ];
    for (const name of operations) {
      for (const phase of ['plan', 'prepare', 'confirm']) {
        const endpoint = `vcs/${name}-${phase}`;
        assert.equal((await handler(endpoint, payload)).error.code, 'vcs/not-found', endpoint);
      }
    }
    for (const endpoint of ['vcs/branches', 'vcs/branch-switch-prepare', 'vcs/branch-switch-confirm', 'vcs/runtime-info', 'vcs/check-update']) {
      const result = await handler(endpoint, payload);
      assert.equal(result.error.code, 'vcs/not-found', endpoint);
      assert.equal(result.error.message, 'This VCS feature has been removed.', endpoint);
    }
    assert.equal((await handler('vcs/future-unknown-operation', payload)).error.code, 'vcs/not-found');
    assert.equal(lookups, 0);
    for (const endpoint of ['vcs/status', 'vcs/history', 'vcs/svn-describe']) {
      assert.equal((await handler(endpoint, payload)).error.code, 'vcs/rediscover-required', endpoint);
    }
    assert.ok(lookups > 0);
  } finally {
    cleanups.forEach(fn => fn());
  }
});
