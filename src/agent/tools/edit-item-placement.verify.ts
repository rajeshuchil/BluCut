// edit_item must never claim a placement that did not happen: unknown track
// names are rejected, results report the real position, and a change the
// timeline cannot make fails the batch.
import { strict as assert } from 'node:assert';
import { makeDraft } from '../../editor/store';
import type { ProjectDoc, TimelineItem } from '../../editor/types';
import { CURRENT_PROJECT_VERSION } from '../../../shared/project-version';
import type { AgentContext } from '../context';
import { execEditItemTool } from './edit-item-tools';
import { execTrackTool } from './track-tools';

const clip = (id: string, startFrame: number, durationInFrames: number): TimelineItem => ({
  id, track: 'tB', startFrame, durationInFrames, name: id, kind: 'video', src: '/media/g.mp4', srcInFrame: 0,
});
const doc: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION,
  mediaFolders: [],
  activeTimelineId: 't',
  assets: [{ id: 'a', kind: 'video', name: 'g.mp4', src: '/media/g.mp4', durationInFrames: 900, width: 1920, height: 1080 }],
  timelines: [{
    id: 't', name: 't', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null,
    trackOrder: ['tB', 'tMain', 'tVo'],
    tracks: { tB: { kind: 'video', name: 'B-roll' }, tMain: { kind: 'video', name: 'Main footage' }, tVo: { kind: 'audio', name: 'Voiceover' } },
    items: [clip('first', 300, 60), clip('second', 380, 60)],
  }],
};

function setup() {
  const draft = makeDraft(structuredClone(doc));
  const ctx = { commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc, templates: [], audio: [] } as unknown as AgentContext;
  type Result = { ok?: boolean; error?: string; results: Array<{ warning?: string; startFrame?: number; placed?: { itemId: string; track: string; startFrame: number } }> };
  const edit = (args: Record<string, unknown>) => execEditItemTool('edit_item', args, ctx) as Promise<Result>;
  return { draft, ctx, edit };
}
const add = { type: 'video', assetId: 'a', fromFrame: 600, durationInFrames: 30 };

// A display name, or a track of the wrong kind, is an error and changes nothing.
for (const entry of [
  { ...add, track: 'B-roll' },
  { ...add, track: 'tVo' },
  { type: 'text', text: 'x', track: 'Text', fromFrame: 0 },
]) {
  const { draft, edit } = setup();
  const res = await edit({ adds: [entry] });
  assert.match(String(res.error), /no video track/, JSON.stringify(entry));
  assert.equal(draft.getState().items.length, 2);
}

// An omitted track still uses the default lane.
{
  const { edit } = setup();
  assert.equal((await edit({ adds: [add] })).ok, true);
}

// An occupied frame is reported as where the clip really is, with a warning.
{
  const { draft, edit } = setup();
  const res = await edit({ adds: [{ ...add, track: 'tB', fromFrame: 310 }] });
  const placed = res.results[0]!.placed!;
  const item = draft.getState().items.find((it) => it.id === placed.itemId)!;
  assert.equal(placed.startFrame, item.startFrame);
  assert.notEqual(item.startFrame, 310);
  assert.match(String(res.results[0]!.warning), /occupied/);
}

// A locked track drops the clip: error, not success.
{
  const { draft, ctx, edit } = setup();
  await execTrackTool('edit_track', { action: 'update', trackId: 'tB', json: '{"locked":true}' }, ctx);
  const res = await edit({ adds: [{ ...add, track: 'tB' }] });
  assert.match(String(res.error), /was not placed/);
  assert.equal(draft.getState().items.length, 2);
}

// Slow motion with no room used to be ignored while reporting ok.
{
  const { draft, edit } = setup();
  const res = await edit({ updates: [{ type: 'video', itemId: 'first', speed: 0.5 }] });
  assert.match(String(res.error), /speed 0\.5 was not applied/);
  assert.equal(draft.getState().items[0]!.durationInFrames, 60);
}
// …and with room it still works and reports the doubled length.
{
  const { draft, edit } = setup();
  assert.equal((await edit({ updates: [{ type: 'video', itemId: 'second', speed: 0.5 }] })).ok, true);
  assert.equal(draft.getState().items.find((it) => it.id === 'second')!.durationInFrames, 120);
}

console.log('edit-item-placement.verify: unknown tracks, real positions and ignored changes OK');
