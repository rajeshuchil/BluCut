import assert from 'node:assert/strict';
import {
  claimToolRequest,
  createRun,
  digestToolArgs,
  flushRunPersistence,
  resetServerRunStoreForTest,
  settleToolResult,
  waitForToolResult,
} from './store.ts';
import { runtimeEvent } from './store-values.ts';

resetServerRunStoreForTest();
const run = createRun({
  projectId: 'server-run-business-failure',
  sessionGeneration: 'legacy',
  provider: 'deepseek',
  model: 'test-model',
});
const argsDigest = digestToolArgs({ itemId: 'missing-clip' });
const result = waitForToolResult(run, 'call-business-failure', 'edit_item', argsDigest);
assert.equal(claimToolRequest(run, {
  toolCallId: 'call-business-failure',
  argsDigest,
  claimId: 'browser-1',
}), 'claimed');
assert.equal(settleToolResult(run, {
  toolCallId: 'call-business-failure',
  argsDigest,
  claimId: 'browser-1',
  result: { ok: false, error: 'unknown item' },
}), 'accepted');
await assert.rejects(result, /unknown item/,
  'business failure objects settle on the error channel instead of succeeding');
await flushRunPersistence(run);
const event = run.events.find((candidate) => candidate.type === 'tool-result');
assert(event, 'the failed result is written to the server ledger');
assert.deepEqual(event.data, {
  toolCallId: 'call-business-failure',
  toolName: 'edit_item',
  argsDigest,
  error: 'unknown item',
});
assert.deepEqual(runtimeEvent(event).outcome, {
  kind: 'terminal_failure',
  summary: 'unknown item',
}, 'the durable runtime ledger preserves the failure outcome');

// Priority 4: recovery hints next to `error` reach the model instead of being
// flattened away (measured: four blind manage_effects retries in one run).
{
  const hintDigest = digestToolArgs({ assetId: 'library:zoom:punch' });
  const hinted = waitForToolResult(run, 'call-hinted-failure', 'manage_effects', hintDigest);
  assert.equal(claimToolRequest(run, { toolCallId: 'call-hinted-failure', argsDigest: hintDigest, claimId: 'browser-1' }), 'claimed');
  assert.equal(settleToolResult(run, {
    toolCallId: 'call-hinted-failure',
    argsDigest: hintDigest,
    claimId: 'browser-1',
    result: { error: 'unknown effect library:zoom:punch', hint: 'use edit_item', available: ['glow', 'vhs'] },
  }), 'accepted');
  const failure = await hinted.then(() => null, (error: Error) => error.message);
  assert.ok(failure?.startsWith('unknown effect library:zoom:punch'));
  assert.match(failure ?? '', /"hint":"use edit_item"/);
  assert.match(failure ?? '', /"available":\["glow","vhs"\]/);
  const { toolFailureMessageForModel, MAX_TOOL_FAILURE_DETAIL_CHARS } = await import('../../src/agent/toolFailure.ts');
  assert.equal(toolFailureMessageForModel({ ok: false, error: 'plain' }), 'plain', 'no details, no suffix');
  const huge = toolFailureMessageForModel({ error: 'x', available: 'y'.repeat(10_000) });
  assert.ok(huge.length < MAX_TOOL_FAILURE_DETAIL_CHARS + 100, 'details are bounded');
}
console.log('server run store business-failure verification passed');
