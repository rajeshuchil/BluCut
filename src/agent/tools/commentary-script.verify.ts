// commentary_edit with a written voiceover script, against a real editor draft:
// align_script (deviation report), plan using the remembered script (cached
// alignment, no re-analysis), script-directed B-roll, apply, and the original
// transcript left exactly as recorded. Mocked library and B-roll search; no
// network, no model. npx tsx src/agent/tools/commentary-script.verify.ts
import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import type { ProjectDoc, Timeline } from '../../editor/types';
import type { MediaAsset } from '../../editor/mediaTypes';
import type { AgentContext } from '../context';
import { TEMPLATES } from '../../editor/initial';
import { CURRENT_PROJECT_VERSION } from '../../../shared/project-version';
import { policyForTool } from '../execution-policy';
import { routedToolNames } from '../tool-routing';
import { TOOL_SCHEMAS } from '../tools';
import { execCommentaryEditToolWith } from './commentary-edit-tools';
import { alignmentRunCount, resetCommentaryScripts } from './commentary-script';
import type { AssetLibraryHttp } from './asset-library-tools';

const FPS = 30;
const asset = (id: string, kind: MediaAsset['kind'], seconds: number, name: string): MediaAsset => ({ id, name, kind, src: `/media/uploads/${id}`, durationInFrames: Math.round(seconds * FPS) });
const assets: MediaAsset[] = [
  asset('a-vo', 'audio', 20, 'voiceover take.wav'),
  asset('a-main', 'video', 60, 'gameplay main.mp4'),
  asset('a-broll', 'video', 12, 'broll-map-overview.mp4'),
];
const timeline: Timeline = {
  id: 'tl', name: 'test', order: 0, fps: FPS, width: 1920, height: 1080, items: [], selectedId: null,
  trackOrder: ['V1', 'A1'], tracks: { V1: { kind: 'video', name: 'Video 1' }, A1: { kind: 'audio', name: 'Audio 1' } },
};
const doc: ProjectDoc = { version: CURRENT_PROJECT_VERSION, assets, mediaFolders: [], timelines: [timeline], activeTimelineId: 'tl' };
const store = makeDraft(doc);
let publishes = 0;
const ctx = {
  commands: { ...store.commands, applyDoc: (next: ProjectDoc) => { publishes += 1; store.commands.applyDoc(next); } },
  getState: store.getState, getDoc: store.getDoc, getCreativeMode: () => null,
  getProjectId: () => 'disposable-project', templates: TEMPLATES.slice(0, 5), audio: [],
} as unknown as AgentContext;

// Registration
const schema = TOOL_SCHEMAS.find((s) => s.name === 'commentary_edit')!;
assert.ok(JSON.stringify(schema.input_schema).includes('align_script'));
assert.ok(JSON.stringify(schema.input_schema).includes('"script"'));
assert.equal(policyForTool('commentary_edit', { action: 'align_script' }).effect, 'read');
assert.ok(routedToolNames('here is my script for the voiceover', false).has('commentary_edit'), 'a pasted script reaches commentary_edit');

// Library (approved-only search, mocked) and the user's B-roll search (mocked)
const cc0 = { id: 'CC0-1.0', attributionRequired: false, attributionText: 'CC0' };
const LIBRARY = [
  { id: 'lib-trombone', title: 'wah wah sad trombone', category: 'sound-effects', type: 'audio', tags: ['fail', 'mistake', 'trombone'], durationSeconds: 3, licence: cc0 },
  { id: 'lib-whoosh', title: 'Deep Whoosh', category: 'sound-effects', type: 'audio', tags: ['whoosh', 'transition'], durationSeconds: 2, licence: cc0 },
];
const http: AssetLibraryHttp = {
  getJson: async (url) => {
    const u = new URL(url, 'http://x');
    const q = (u.searchParams.get('q') ?? '').toLowerCase().split(/\s+/);
    return {
      results: LIBRARY.filter((h) => (!u.searchParams.get('category') || h.category === u.searchParams.get('category')) && (!u.searchParams.get('type') || h.type === u.searchParams.get('type')))
        .filter((h) => q.some((w) => [h.title, ...h.tags].join(' ').includes(w))).map((h) => ({ ...h, description: h.title })),
    };
  },
  postJson: async (_url, body) => ({
    imported: (body as { ids: string[] }).ids.map((id) => ({
      file: { name: `${id}.wav`, src: `/media/uploads/${id}.wav`, storedName: `${id}.wav`, contentHash: `h-${id}`, kind: 'audio', size: 10, sourceModifiedAt: 0, durationSeconds: 3 },
      provenance: { libraryAssetId: id, title: id, creator: 'fixture', provider: 'freesound', sourceUrl: `https://example.org/${id}`, licenceId: 'CC0-1.0', licenceName: 'CC0', licenceUrl: 'https://creativecommons.org/', attributionRequired: false, attributionText: 'CC0', verifiedAt: '2026-12-11T00:00:00.000Z' },
    })),
    errors: [],
  }),
};
const bRollQueries: string[] = [];
const deps = {
  http,
  findBRoll: async (text: string, ids: readonly string[]) => {
    bRollQueries.push(text);
    return /map/i.test(text) && ids.includes('a-broll') ? { assetId: 'a-broll', sourceStartMs: 1000, sourceEndMs: 5000, why: 'visual match "map overview"' } : null;
  },
};
const run = (args: Record<string, unknown>) => execCommentaryEditToolWith('commentary_edit', args, ctx, deps) as Promise<Record<string, any>>;

// Assemble, then the recorded transcript (Devanagari, as Groq "hi" returns it)
assert.equal((await run({ action: 'assemble' })).ok, true);
const vo = store.getState().items.find((it) => it.sourceAssetId === 'a-vo')!;
type W = [string, number, number];
const recorded: W[] = [
  ['भाई', 0.2, 0.5], ['आज', 0.55, 0.8], ['हम', 0.85, 1.0], ['नया', 1.05, 1.3], ['गेम', 1.35, 1.7], ['खेलेंगे', 1.75, 2.3],
  ['ये', 4.0, 4.2], ['तो', 4.25, 4.4], ['बहुत', 4.45, 4.7], ['बड़ी', 4.75, 5.0], ['गलती', 5.05, 5.5], ['हो', 5.55, 5.7], ['गई', 5.75, 6.1],
  ['सच', 7.0, 7.2], ['में', 7.25, 7.4], ['यार', 7.45, 7.7], ['मैं', 7.75, 7.9], ['रोने', 8.15, 8.5], ['वाला', 8.55, 8.8], ['था', 8.85, 9.0],
  ['चलो', 12.5, 12.8], ['अब', 12.85, 13.0], ['अगला', 13.05, 13.4], ['लेवल', 13.45, 13.9],
  ['मतलब', 14.1, 14.4], ['ये', 14.45, 14.6], ['मैप', 14.65, 14.9], ['बहुत', 14.95, 15.2], ['बड़ा', 15.25, 15.5], ['है', 15.55, 15.7],
];
store.commands.setItemTranscript(vo.id, recorded.map(([text, s, e]) => ({ text, start: Math.round(s * 1000), end: Math.round(e * 1000) })));
const transcriptBefore = JSON.stringify(store.getState().items.find((it) => it.id === vo.id)!.transcript);

const script = `# Intro
Bhai aaj hum naya game khelenge.
Ye toh bahut badi galti ho gayi. [sfx: sad trombone]
Is game ka boss sabse mushkil hai, sab log yahin haar jaate hain. [meme: facepalm]
# Level 2
Chalo ab agla level.
Matlab ye map bahut bada hai. [broll: map overview]`;

// No script yet: plan works exactly as before and says so.
resetCommentaryScripts();
const noScript = await run({ action: 'plan', music: 'off', zooms: false, facecam: { enabled: false } });
assert.equal(noScript.ok, true, JSON.stringify(noScript));
assert.deepEqual(noScript.script, { used: false });
assert.match(String((await run({ action: 'align_script' })).error), /No script/);

// align_script: the deviation report
const report = await run({ action: 'align_script', script });
assert.equal(report.ok, true, JSON.stringify(report));
assert.deepEqual(report.sections.map((s: { status: string }) => s.status), ['spoken', 'spoken', 'missing', 'spoken', 'spoken'], JSON.stringify(report.sections));
assert.equal(report.missing, 1);
assert.equal(report.sections[2].from, undefined, 'an unrecorded line has no time');
const near = (actual: number, expected: number, slack: number): boolean => Math.abs(actual - expected) <= slack;
// Word times go through the app's own word→frame mapper (same as playback, with its small edge padding).
assert.ok(near(report.sections[1].from, 4, 0.25), `times come from the recording, got ${report.sections[1].from}`);
assert.ok(report.unscripted.some((u: { text: string }) => /^sach mein yaar/.test(u.text)), 'ad-lib reported');
assert.deepEqual(report.sections[4].directions, ['broll: map overview']);
assert.equal(publishes, 1, 'align_script does not change the timeline');
assert.equal(alignmentRunCount(), 1);

// plan: script remembered (not passed again), alignment reused
const planned = await run({ action: 'plan', music: 'off', zooms: false, facecam: { enabled: false } });
assert.equal(planned.ok, true, JSON.stringify(planned));
assert.equal(planned.script.used, true);
assert.equal(planned.script.source, 'remembered');
assert.equal(alignmentRunCount(), 1, 'no second alignment for an unchanged script and transcript');
const trombone = planned.entries.find((e: { sourceAssetId: string }) => e.sourceAssetId === 'lib-trombone');
assert.ok(trombone && /galti/.test(trombone.script), JSON.stringify(planned.entries));
assert.ok(near(trombone.startFrame, 6.1 * FPS, 8), `SFX at the end of the spoken line, got ${trombone.startFrame}`);
const broll = planned.entries.find((e: { operation: string }) => e.operation === 'add-b-roll');
assert.ok(broll && broll.sourceAssetId === 'a-broll', JSON.stringify(planned.entries));
assert.ok(near(broll.startFrame, 14.1 * FPS, 8), `B-roll where the line was actually spoken, got ${broll.startFrame}`);
assert.ok(bRollQueries.includes('map overview'), `script direction used as the B-roll query: ${JSON.stringify(bRollQueries)}`);
assert.ok(!planned.entries.some((e: { script?: string }) => /boss/.test(e.script ?? '')), 'no edit for the unrecorded line');
assert.ok(planned.skipped.some((s: { reason: string }) => /not found in the recording/.test(s.reason)));
assert.ok(planned.entries.some((e: { sourceAssetId: string }) => e.sourceAssetId === 'lib-whoosh'), 'topic change (pause in the recording + script heading)');

// apply: one change; the transcript (spoken dialogue) stays exactly as recorded
const applied = await run({ action: 'apply', planId: planned.planId });
assert.equal(applied.ok, true, JSON.stringify(applied));
assert.equal(publishes, 2);
assert.equal(JSON.stringify(store.getState().items.find((it) => it.id === vo.id)!.transcript), transcriptBefore, 'spoken dialogue preserved');

// A changed transcript re-aligns once; an empty script forgets it.
store.commands.setItemTranscript(vo.id, recorded.slice(0, 13).map(([text, s, e]) => ({ text, start: Math.round(s * 1000), end: Math.round(e * 1000) })));
const realigned = await run({ action: 'align_script' });
assert.equal(realigned.ok, true);
assert.equal(alignmentRunCount(), 2, 'new transcript → one new alignment');
assert.deepEqual(realigned.sections.map((s: { status: string }) => s.status), ['spoken', 'spoken', 'missing', 'missing', 'missing']);
const forgot = await run({ action: 'plan', script: '', music: 'off', facecam: { enabled: false } });
assert.deepEqual(forgot.script, { used: false });
assert.match(String((await run({ action: 'align_script', script: 42 })).error), /script must be/);

console.log('commentary-script.verify: align_script report, remembered + cached script, script-guided plan (SFX, B-roll, topic), unrecorded lines skipped, transcript preserved');
