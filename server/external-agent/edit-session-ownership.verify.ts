// Priority 4: a vanished MCP client must not hold an edit session until the
// 60-minute transport sweep; a live owner must never be demoted.
import assert from 'node:assert/strict';
import { EditSessionOwnershipRegistry, setEditSessionTransportActivity } from './edit-session-ownership.ts';
import type { EditorBinding } from './broker-types.ts';

const binding: EditorBinding = { projectId: 'p1', editorInstanceId: 'editor-1', baseRevision: 'r1', ownershipEpoch: 1 };
const call = (id: string, ownerId: string, name: string, args: Record<string, unknown> = {}) => ({
  id, ownerId, binding, name, arguments: args,
});
const drafting = [{ editSessionId: 's1', status: 'drafting' }];
type Listed = Array<{ ownerOnline: boolean; orphaned: boolean; recoveryActions: string[]; ownedByCurrentTransport: boolean }>;

const live = new Set(['transport-A', 'transport-B']);
const pendingCalls = new Set<string>();
const registry = new EditSessionOwnershipRegistry((ownerId) => pendingCalls.has(ownerId));
setEditSessionTransportActivity((ownerId) => live.has(ownerId));
registry.finishApplied(call('c1', 'transport-A', 'begin_edit_session'), { editSessionId: 's1' });

// Active owner: another transport sees it online and cannot recover it.
let listed = registry.finishApplied(call('c2', 'transport-B', 'list_edit_sessions'), drafting) as Listed;
assert.equal(listed[0]!.ownerOnline, true);
assert.equal(listed[0]!.orphaned, false);
assert.deepEqual(listed[0]!.recoveryActions, []);
assert.throws(
  () => registry.reserveRecovery(call('c3', 'transport-B', 'recover_edit_session', { editSessionId: 's1', action: 'resume' })),
  /Only an orphaned edit session/,
);

// The owner itself always counts as live while it is the caller.
live.delete('transport-A');
listed = registry.finishApplied(call('c4', 'transport-A', 'list_edit_sessions'), drafting) as Listed;
assert.equal(listed[0]!.ownedByCurrentTransport, true, 'the caller is never demoted by its own listing');

// A silent transport with an editor call still in flight is not abandoned.
pendingCalls.add('transport-A');
listed = registry.finishApplied(call('c4b', 'transport-B', 'list_edit_sessions'), drafting) as Listed;
assert.equal(listed[0]!.ownerOnline, true, 'pending editor call keeps the owner live');
pendingCalls.delete('transport-A');

// Owner went silent (crashed client): another transport may adopt it.
listed = registry.finishApplied(call('c5', 'transport-B', 'list_edit_sessions'), drafting) as Listed;
assert.equal(listed[0]!.ownerOnline, false);
assert.equal(listed[0]!.orphaned, true);
assert.deepEqual(listed[0]!.recoveryActions, ['resume', 'discard']);
const resume = call('c6', 'transport-B', 'recover_edit_session', { editSessionId: 's1', action: 'resume' });
registry.reserveRecovery(resume);
registry.finishApplied(resume, { editSessionId: 's1' });
assert.equal(registry.owns('transport-B', binding, 's1'), true, 'resumed session now belongs to the adopter');
assert.equal(registry.owns('transport-A', binding, 's1'), false, 'the silent owner must recover before editing again');

// Default probe (no MCP transport layer installed) keeps the old behaviour.
setEditSessionTransportActivity(() => true);
const legacy = new EditSessionOwnershipRegistry();
legacy.finishApplied(call('d1', 'transport-A', 'begin_edit_session'), { editSessionId: 's1' });
listed = legacy.finishApplied(call('d2', 'transport-B', 'list_edit_sessions'), drafting) as Listed;
assert.equal(listed[0]!.ownerOnline, true);

// The MCP liveness probe: unknown transports are not live.
const { mcpOwnerIsLive, EDIT_SESSION_OWNER_IDLE_MS } = await import('./mcp.ts');
assert.equal(mcpOwnerIsLive('no-such-transport'), false);
assert.equal(EDIT_SESSION_OWNER_IDLE_MS < 60 * 60 * 1000, true, 'adoption happens well before the transport sweep');

console.log('edit-session ownership liveness checks passed');
process.exit(0);
