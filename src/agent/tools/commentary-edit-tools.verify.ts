// Voiceover-led commentary workflow, end to end against a real editor draft:
// roles → assemble → transcribe_track (mocked Groq, language "hi") →
// transliterate_roman → plan (mocked approved-library search) → apply
// (real edit_item placements, one published change). No live API calls.
import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import type { ProjectDoc, Timeline, TimelineItem } from '../../editor/types';
import type { MediaAsset } from '../../editor/mediaTypes';
import type { AgentContext } from '../context';
import { TEMPLATES } from '../../editor/initial';
import { CURRENT_PROJECT_VERSION } from '../../../shared/project-version';
import type { LibraryAssetProvenance } from '../../../shared/asset-library/types';
import { identifyMediaRoles } from '../commentary/roles';
import { buildCommentaryPlan, DEFAULT_PLAN_OPTIONS, facecamTransform, type LibraryHit } from '../commentary/plan';
import { policyForTool } from '../execution-policy';
import { routedToolNames } from '../tool-routing';
import { TOOL_SCHEMAS } from '../tools';
import { execTranscriptTool } from './transcript-tools';
import { execCommentaryEditToolWith } from './commentary-edit-tools';
import type { AssetLibraryHttp } from './asset-library-tools';

const FPS = 30;
const asset = (id: string, kind: MediaAsset['kind'], seconds: number, extra: Partial<MediaAsset> = {}): MediaAsset => ({
  id, name: extra.name ?? id, kind, src: `/media/uploads/${id}`, durationInFrames: Math.round(seconds * FPS), ...extra,
});
const assets: MediaAsset[] = [
  asset('a-vo', 'audio', 40, { name: 'take3.wav', originalFilePath: '/media/rajesh/D/OpenChatCut-Library/Incoming/Voiceovers/take3.wav' }),
  asset('a-main', 'video', 95, { name: 'gameplay_2026-12-01.mp4', width: 1920, height: 1080 }),
  asset('a-face', 'image', 0.2, { name: 'facecam.png', width: 800, height: 800 }),
  asset('a-broll', 'video', 12, { name: 'broll-map-overview.mp4', width: 1920, height: 1080 }),
];
const originalAssets = JSON.stringify(assets);
const timeline: Timeline = {
  id: 'tl', name: 'test', order: 0, fps: FPS, width: 1920, height: 1080, items: [], selectedId: null,
  trackOrder: ['V1', 'A1'], tracks: { V1: { kind: 'video', name: 'Video 1' }, A1: { kind: 'audio', name: 'Audio 1' } },
};
const doc: ProjectDoc = { version: CURRENT_PROJECT_VERSION, assets, mediaFolders: [], timelines: [timeline], activeTimelineId: 'tl' };

// The "store": a draft engine whose applyDoc calls are counted (one per published change).
const store = makeDraft(doc);
let publishes = 0;
const commands = { ...store.commands, applyDoc: (next: ProjectDoc) => { publishes += 1; store.commands.applyDoc(next); } };
const ctx = {
  commands, getState: store.getState, getDoc: store.getDoc, getCreativeMode: () => null,
  getProjectId: () => 'disposable-project', templates: TEMPLATES.slice(0, 5), audio: [],
} as unknown as AgentContext;

// ── Registration ──
assert.ok(TOOL_SCHEMAS.some((s) => s.name === 'commentary_edit'));
assert.equal(policyForTool('commentary_edit', { action: 'plan' }).effect, 'read');
assert.equal(policyForTool('commentary_edit', { action: 'roles' }).effect, 'read');
assert.equal(policyForTool('commentary_edit', { action: 'apply' }).effect, 'reversible_edit');
assert.ok(routedToolNames('edit my hinglish commentary video with memes', false).has('commentary_edit'));

// ── 1. Roles ──
const roles = identifyMediaRoles(assets, FPS);
const roleOf = (id: string) => roles.assignments.find((a) => a.assetId === id)!;
assert.equal(roles.voiceoverAssetId, 'a-vo');
assert.equal(roleOf('a-vo').confidence, 'high', 'Incoming/Voiceovers folder is explicit');
assert.equal(roles.mainFootageAssetId, 'a-main');
assert.equal(roleOf('a-main').confidence, 'high', 'gameplay in the file name');
assert.equal(roles.facecamAssetId, 'a-face');
assert.deepEqual(roles.bRollAssetIds, ['a-broll']);
assert.equal(roles.needsConfirmation, false);
const ambiguous = identifyMediaRoles([asset('x1', 'video', 60), asset('x2', 'video', 55), asset('x3', 'audio', 30)], FPS);
assert.equal(ambiguous.needsConfirmation, true, 'similar-length unnamed videos need confirmation');
assert.ok(ambiguous.questions.some((q) => /main footage/.test(q)));
const confirmed = identifyMediaRoles([asset('x1', 'video', 60), asset('x2', 'video', 55)], FPS, { x2: 'main-footage', x1: 'b-roll' });
assert.equal(confirmed.mainFootageAssetId, 'x2', 'user confirmation wins');

// ── 2. Assemble ──
const assembled = await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx, { http: {} as AssetLibraryHttp }) as { ok: boolean; voiceoverTrack: string };
assert.equal(assembled.ok, true, JSON.stringify(assembled));
assert.equal(publishes, 1);
const items = (): TimelineItem[] => store.getState().items;
const vo = items().find((it) => it.sourceAssetId === 'a-vo')!;
const main = items().find((it) => it.sourceAssetId === 'a-main')!;
assert.equal(store.getState().tracks?.[vo.track]?.name, 'Voiceover');
assert.equal(vo.startFrame, 0);
assert.equal(main.track, 'V1');
assert.equal(main.durationInFrames, 40 * FPS, 'main footage trimmed to the voiceover');
assert.equal(main.volume, 0.2, 'game audio lowered under the voiceover');
const again = await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx, { http: {} as AssetLibraryHttp }) as { placed: string[] };
assert.deepEqual(again.placed, [], 'assemble is idempotent');
assert.equal(publishes, 1);

// ── 3. Transcription with language "hi" (mocked Groq route) ──
type W = [string, number, number];
const hindi: W[] = [
  ['भाई', 0.2, 0.5], ['आज', 0.55, 0.8], ['हम', 0.85, 1.0], ['नया', 1.05, 1.3], ['गेम', 1.35, 1.7], ['खेलेंगे', 1.75, 2.3],
  ['ये', 4.0, 4.2], ['तो', 4.25, 4.4], ['बहुत', 4.45, 4.7], ['बड़ी', 4.75, 5.0], ['गलती', 5.05, 5.5], ['हो', 5.55, 5.7], ['गई', 5.75, 6.1],
  ['अरे', 9.0, 9.3], ['ये', 9.35, 9.5], ['क्या', 9.55, 9.8], ['हो', 9.85, 10.0], ['गया!', 10.05, 10.5],
  ['चलो', 13.0, 13.3], ['अब', 13.35, 13.5], ['अगला', 13.55, 13.9], ['लेवल', 13.95, 14.4],
  ['फाइनली', 20.0, 20.5], ['जीत', 20.55, 20.8], ['गया', 20.85, 21.2],
  ['वाह', 27.0, 27.3], ['क्या', 27.35, 27.5], ['बात', 27.55, 27.8], ['है', 27.85, 28.0], ['हाहाहा', 28.1, 28.8],
  ['मतलब', 31.0, 31.3], ['ये', 31.35, 31.5], ['मैप', 31.55, 31.8], ['बहुत', 31.85, 32.1], ['बड़ा', 32.15, 32.4], ['है', 32.45, 32.6],
  ['क्योंकि', 32.65, 33.0], ['इसमें', 33.05, 33.3], ['तीन', 33.35, 33.6], ['एरिया', 33.65, 34.0], ['हैं', 34.05, 34.3],
];
const transcribeRequests: URL[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
  if (url.pathname === '/api/transcribe') {
    transcribeRequests.push(url);
    const words = hindi.map(([text, s, e]) => ({ text, start: Math.round(s * 1000), end: Math.round(e * 1000) }));
    return new Response(JSON.stringify({ text: words.map((w) => w.text).join(' '), words, utterances: [] }), { headers: { 'content-type': 'application/json' } });
  }
  return new Response(new Uint8Array(64), { headers: { 'content-type': 'audio/wav' } });
}) as typeof fetch;
let transcribed: { ok?: boolean; language?: string; error?: string };
try {
  transcribed = await execTranscriptTool('transcribe_track', { track: vo.track, provider: 'groq', language: 'hi' }, ctx) as typeof transcribed;
  if (!transcribed.ok) console.log('transcribe_track (mock) result:', transcribed);
} finally {
  globalThis.fetch = realFetch;
}
if (transcribed.ok) {
  assert.equal(transcribeRequests[0]?.searchParams.get('language'), 'hi', 'language override reaches the transcription route');
  assert.equal(transcribeRequests[0]?.searchParams.get('provider'), 'groq');
} else {
  // Source loading needs browser APIs in some paths; attach the same mocked ASR words directly.
  ctx.commands.setItemTranscript(vo.id, hindi.map(([text, s, e]) => ({ text, start: Math.round(s * 1000), end: Math.round(e * 1000) })));
}
const before = items().find((it) => it.id === vo.id)!.transcript!.map((w) => ({ ...w }));
assert.equal(before.length, hindi.length);
const skipAgain = await execTranscriptTool('transcribe_track', { track: vo.track, provider: 'groq', language: 'hi' }, ctx) as { results: Array<{ skipped?: boolean }> };
assert.equal(skipAgain.results[0]?.skipped, true, 'unchanged audio is not transcribed again');
assert.match(String((await execTranscriptTool('transcribe_track', { track: vo.track, language: 'hindi please' }, ctx) as { error?: string }).error), /unsupported language/);

// ── 4. Roman-script Hinglish, timing preserved ──
const roman = await execTranscriptTool('manage_transcript', { action: 'transliterate_roman', track: vo.track }, ctx) as { ok: boolean; converted: number; words: number; sample: string };
assert.equal(roman.ok, true, JSON.stringify(roman));
assert.equal(roman.words, hindi.length, 'one Roman word per source word');
assert.match(roman.sample, /^bhai aaj hum naya game khelenge ye toh bahut/);
const afterRoman = items().find((it) => it.id === vo.id)!;
assert.deepEqual(afterRoman.transcript, before, 'source transcript (text and timing) untouched');
assert.equal(afterRoman.variants?.[0]?.lang, 'Hinglish (Roman)');
const reuse = await execTranscriptTool('manage_transcript', { action: 'transliterate_roman', track: vo.track }, ctx) as { reused: boolean };
assert.equal(reuse.reused, true);

// ── 5. Plan (mocked approved-library search, modelled on the real library) ──
interface Hit { id: string; title: string; category: string; type: string; tags: string[]; durationSeconds?: number; licence: { id: string; attributionRequired: boolean; attributionText: string } }
const cc0 = { id: 'CC0-1.0', attributionRequired: false, attributionText: 'CC0' };
const ccby = (who: string) => ({ id: 'CC-BY-4.0', attributionRequired: true, attributionText: `"x" by ${who}, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/` });
const LIBRARY: Hit[] = [
  { id: 'fs-175409-wah-wah-sad-trombone-wav', title: 'wah wah sad trombone', category: 'sound-effects', type: 'audio', tags: ['fail', 'mistake', 'disappointment', 'trombone'], durationSeconds: 5.3, licence: cc0 },
  { id: 'fs-365132-crowd-cheering', title: 'Crowd Cheering', category: 'sound-effects', type: 'audio', tags: ['applause', 'cheer', 'celebration', 'victory'], durationSeconds: 13.3, licence: cc0 },
  { id: 'fs-431777-record-scratch-4', title: 'Record Scratch 4', category: 'sound-effects', type: 'audio', tags: ['record scratch', 'awkward', 'stop', 'funny'], durationSeconds: 1.9, licence: cc0 },
  { id: 'fs-351256-deep-whoosh-1', title: 'Deep Whoosh 1', category: 'sound-effects', type: 'audio', tags: ['whoosh', 'swoosh', 'transition'], durationSeconds: 3.2, licence: cc0 },
  { id: 'fs-106727-cartoon-bing-low-wav', title: 'CARTOON-BING-LOW', category: 'sound-effects', type: 'audio', tags: ['cartoon', 'boing', 'funny', 'comedy'], durationSeconds: 1, licence: ccby('timgormly') },
  { id: 'wmc-37289541-twemoji-1f62c', title: 'Twemoji 1f62c', category: 'reaction-images', type: 'image', tags: ['emoji', 'reaction', 'awkward', 'cringe', 'grimace', 'oops'], licence: ccby('Twitter') },
  { id: 'wmc-37289338-twemoji-1f525', title: 'Twemoji 1f525', category: 'stickers-vfx', type: 'image', tags: ['emoji', 'fire', 'lit', 'hype', 'sticker'], licence: ccby('Twitter') },
  { id: 'wmc-37289450-twemoji-1f602', title: 'Twemoji 1f602', category: 'stickers-vfx', type: 'image', tags: ['emoji', 'laugh', 'funny', 'tears of joy', 'lol'], licence: ccby('Twitter') },
  { id: 'wmc-37289057-twemoji-1f480', title: 'Twemoji 1f480', category: 'stickers-vfx', type: 'image', tags: ['emoji', 'skull', 'dead'], licence: ccby('Twitter') },
  { id: 'fs-335361-little-happy-tune', title: 'Little happy tune', category: 'background-music', type: 'audio', tags: ['funny', 'comedy', 'music', 'quirky'], durationSeconds: 40.1, licence: cc0 },
];
const searches: string[] = [];
const libraryHttp: AssetLibraryHttp = {
  getJson: async (url) => {
    const u = new URL(url, 'http://x');
    searches.push(u.search);
    const words = (u.searchParams.get('q') ?? '').toLowerCase().split(/\s+/);
    const results = LIBRARY
      .filter((h) => (!u.searchParams.get('category') || h.category === u.searchParams.get('category')) && (!u.searchParams.get('type') || h.type === u.searchParams.get('type')))
      .map((h) => ({ h, score: words.filter((w) => [h.title, ...h.tags].join(' ').toLowerCase().includes(w)).length }))
      .filter((r) => r.score > 0).sort((a, b) => b.score - a.score).map(({ h }) => ({ ...h, description: h.title }));
    return { approvedOnly: true, results };
  },
  postJson: async (_url, body) => {
    const ids = (body as { ids: string[] }).ids;
    return {
      imported: ids.map((id) => {
        const hit = LIBRARY.find((h) => h.id === id)!;
        const provenance: LibraryAssetProvenance = {
          libraryAssetId: id, title: hit.title, creator: 'fixture', provider: 'freesound', sourceUrl: `https://example.org/${id}`,
          licenceId: hit.licence.id as LibraryAssetProvenance['licenceId'], licenceName: hit.licence.id, licenceUrl: 'https://creativecommons.org/',
          attributionRequired: hit.licence.attributionRequired, attributionText: hit.licence.attributionText, verifiedAt: '2026-12-11T00:00:00.000Z',
        };
        return {
          file: hit.type === 'audio'
            ? { name: `${id}.wav`, src: `/media/uploads/${id}.wav`, storedName: `${id}.wav`, contentHash: `h-${id}`, kind: 'audio', size: 10, sourceModifiedAt: 0, durationSeconds: hit.durationSeconds ?? 2 }
            : { name: `${id}.png`, src: `/media/uploads/${id}.png`, storedName: `${id}.png`, contentHash: `h-${id}`, kind: 'image', size: 10, sourceModifiedAt: 0, width: 72, height: 72 },
          provenance,
        };
      }),
      errors: [],
    };
  },
};
let bRollQueries = 0;
const deps = {
  http: libraryHttp,
  findBRoll: async (text: string, ids: readonly string[]) => {
    bRollQueries += 1;
    return /map|maip|maiap|mep/.test(text) && ids.includes('a-broll') ? { assetId: 'a-broll', sourceStartMs: 2000, sourceEndMs: 6000, why: 'visual match "map overview"' } : null;
  },
};
const planned = await execCommentaryEditToolWith('commentary_edit', { action: 'plan', facecam: { position: 'bottom-right', size: 0.28 } }, ctx, deps) as {
  ok: boolean; planId: string; summary: string;
  entries: Array<{ id: string; operation: string; startFrame: number; endFrame: number; startSeconds: number; sourceAssetId: string; track: string; reason: string; cue?: string; transcript: string; effect: string }>;
  skipped: Array<{ cue: string; reason: string }>; attributionRequired: string[];
};
assert.equal(planned.ok, true, JSON.stringify(planned));
assert.equal(publishes, 1, 'planning does not touch the timeline');
const byCue = (cue: string) => planned.entries.filter((e) => e.cue === cue);
const ops = (cue: string) => byCue(cue).map((e) => e.operation).sort();
// fail punchline at "galti ho gayi" (5.0–6.1 s, then a long pause)
assert.ok(ops('fail').includes('add-sfx') && byCue('fail').some((e) => e.sourceAssetId === 'fs-175409-wah-wah-sad-trombone-wav'), 'sad trombone on the mistake');
assert.ok(ops('fail').includes('zoom'), 'punch-in zoom on the mistake');
assert.ok(byCue('fail').some((e) => e.operation === 'add-meme' && e.sourceAssetId === 'wmc-37289541-twemoji-1f62c'), 'grimace reaction on the mistake');
const failSfx = byCue('fail').find((e) => e.operation === 'add-sfx')!;
assert.ok(failSfx.startSeconds >= 5 && failSfx.startSeconds <= 6.2, `reaction lands on the line, got ${failSfx.startSeconds}`);
// win at "jit gaya"
assert.ok(byCue('win').some((e) => e.sourceAssetId === 'fs-365132-crowd-cheering'), 'cheer on the win');
assert.ok(byCue('win').some((e) => e.sourceAssetId === 'wmc-37289338-twemoji-1f525'), 'fire sticker on the win');
// topic change after a 2.5 s pause at "chalo ab"
assert.ok(byCue('topic').some((e) => e.sourceAssetId === 'fs-351256-deep-whoosh-1'), 'whoosh on the topic change');
// shock "arey ye kya ho gaya!" has no gasp/shock asset in this library: no SFX, no random substitute
assert.ok(!byCue('shock').some((e) => e.operation === 'add-sfx'), 'no irrelevant SFX for shock');
assert.ok(planned.skipped.some((s) => s.cue === 'shock / surprise'), 'shock moment is listed as skipped (spacing after the mistake)');
{
  // In isolation, a shock line with no gasp/shock asset in the library is skipped for relevance.
  const words = ['arey', 'ye', 'kya', 'ho', 'gaya!'].map((text, index) => ({ index, text, sourceText: text, fromFrame: 30 + index * 10, toFrame: 38 + index * 10 }));
  const lonely = await buildCommentaryPlan(
    { fps: FPS, words, voiceover: { itemId: 'v', startFrame: 0, endFrame: 300 }, main: null, bRollAssetIds: [] },
    async (query, opts) => ((await libraryHttp.getJson(`/api/asset-library/search?q=${encodeURIComponent(query)}${opts.category ? `&category=${opts.category}` : ''}${opts.type ? `&type=${opts.type}` : ''}`)) as { results: LibraryHit[] }).results,
    { ...DEFAULT_PLAN_OPTIONS, music: 'off' },
  );
  assert.deepEqual(lonely.entries, [], 'nothing irrelevant is inserted');
  assert.ok(lonely.skipped.some((s) => /no approved sound effect/.test(s.reason)), JSON.stringify(lonely.skipped));
}
assert.ok(!planned.entries.some((e) => e.sourceAssetId === 'wmc-37289057-twemoji-1f480'), 'skull sticker never forced in');
// B-roll on the explanation, music, silence, facecam
assert.ok(planned.entries.some((e) => e.operation === 'add-b-roll' && e.sourceAssetId === 'a-broll'), 'B-roll on the explanation');
assert.ok(bRollQueries >= 1);
const music = planned.entries.find((e) => e.operation === 'music-bed');
assert.equal(music?.sourceAssetId, 'fs-335361-little-happy-tune');
assert.equal(music?.startFrame, 0);
assert.ok(planned.entries.some((e) => e.operation === 'facecam' && e.sourceAssetId === 'a-face'));
// structure of every entry
for (const e of planned.entries) {
  assert.ok(e.id && e.operation && e.track && e.effect && e.reason && e.endFrame > e.startFrame, `entry ${e.id} complete`);
  assert.equal(typeof e.startSeconds, 'number');
}
// restraint: no asset twice, SFX at least 6 s apart
const libraryUses = planned.entries.filter((e) => e.operation !== 'zoom' && e.operation !== 'silence').map((e) => e.sourceAssetId);
assert.equal(new Set(libraryUses).size, libraryUses.length, 'no asset used twice');
const sfxFrames = planned.entries.filter((e) => e.operation === 'add-sfx').map((e) => e.startFrame).sort((a, b) => a - b);
for (let i = 1; i < sfxFrames.length; i += 1) assert.ok(sfxFrames[i]! - sfxFrames[i - 1]! >= 5 * FPS, 'SFX spaced out');
assert.ok(planned.attributionRequired.some((t) => /Twitter/.test(t)), 'CC BY attribution carried into the plan');
assert.ok(searches.every((q) => !/unverified|include/.test(q)));
console.log('plan:', planned.summary);

// ── 6. Apply: genuine timeline changes, one published change ──
const voBefore = JSON.stringify(items().find((it) => it.id === vo.id));
const applied = await execCommentaryEditToolWith('commentary_edit', { action: 'apply', planId: planned.planId }, ctx, deps) as {
  ok: boolean; applied: number; createdItems: Array<{ itemId: string; track: string; fromFrame: number }>; skipped?: string[]; descriptionCredits: string[]; error?: string;
};
assert.equal(applied.ok, true, JSON.stringify(applied));
assert.equal(publishes, 2, 'the whole plan is ONE published change (one undo step)');
assert.equal(applied.skipped, undefined, JSON.stringify(applied.skipped));
const state = store.getState();
const trackNamed = (name: string) => Object.entries(state.tracks ?? {}).find(([, t]) => t?.name === name)?.[0];
for (const name of ['Memes', 'SFX', 'Music', 'Facecam', 'B-roll']) assert.ok(trackNamed(name), `track ${name} created`);
const on = (name: string) => state.items.filter((it) => it.track === trackNamed(name));
const sfx = on('SFX');
assert.equal(sfx.length, planned.entries.filter((e) => e.operation === 'add-sfx').length);
assert.ok(sfx.every((it) => it.volume === 0.6), 'SFX at 60%');
assert.ok(sfx.every((it) => it.durationInFrames <= 3 * FPS), 'SFX trimmed short');
const trombone = sfx.find((it) => store.getDoc().assets.find((a) => a.id === it.sourceAssetId)?.libraryAsset?.libraryAssetId === 'fs-175409-wah-wah-sad-trombone-wav')!;
assert.equal(trombone.startFrame, failSfx.startFrame, 'SFX placed exactly where planned');
const musicItem = on('Music')[0]!;
const volumeKeys = musicItem.keyframes?.volume ?? [];
assert.ok(volumeKeys.length >= 4, 'music has ducking keyframes');
assert.ok(volumeKeys.some((k) => k.value === 0.1) && volumeKeys.some((k) => k.value === 0.28), 'low under speech, up in pauses');
assert.ok(musicItem.durationInFrames <= 40 * FPS);
const faceItem = on('Facecam')[0]!;
assert.deepEqual(faceItem.transform && { scale: faceItem.transform.scale, x: faceItem.transform.x, y: faceItem.transform.y }, (({ scale, x, y }) => ({ scale, x, y }))(facecamTransform('bottom-right', 0.28)));
assert.ok(faceItem.transform!.x! > 0 && faceItem.transform!.y! > 0, 'bottom-right');
assert.equal(faceItem.durationInFrames, 40 * FPS, 'facecam spans the voiceover');
const meme = on('Memes')[0]!;
assert.ok(meme.transform?.scale && meme.transform.scale < 0.5, 'meme is an overlay, not full screen');
const mainAfter = state.items.find((it) => it.id === main.id)!;
assert.ok((mainAfter.keyframes?.scale?.length ?? 0) >= 4, 'punch-in zoom keyframes on the main footage');
assert.equal(on('B-roll')[0]?.volume, 0, 'B-roll muted under the voiceover');
assert.equal(JSON.stringify(state.items.find((it) => it.id === vo.id)), voBefore, 'voiceover clip untouched (primary audio)');
const pool = store.getDoc().assets;
assert.equal(JSON.stringify(pool.filter((a) => !a.libraryAsset)), originalAssets, 'original media assets unchanged');
assert.ok(pool.filter((a) => a.libraryAsset).every((a) => a.libraryAsset!.licenceId), 'imported assets keep licence provenance');
assert.ok(applied.descriptionCredits.some((c) => /Twitter/.test(c)), 'CC BY credits for used assets');

// ── 7. An edited plan (entries removed) applies only what is left ──
const fresh = makeDraft(doc);
const ctx2 = { ...ctx, commands: fresh.commands, getState: fresh.getState, getDoc: fresh.getDoc } as AgentContext;
await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx2, deps);
const vo2 = fresh.getState().items.find((it) => it.sourceAssetId === 'a-vo')!;
fresh.commands.setItemTranscript(vo2.id, before);
const plan2 = await execCommentaryEditToolWith('commentary_edit', { action: 'plan', music: 'off', memes: 'off', zooms: false, facecam: { enabled: false } }, ctx2, deps) as { planId: string; entries: Array<{ id: string; operation: string }> };
assert.ok(plan2.entries.every((e) => e.operation === 'add-sfx' || e.operation === 'add-b-roll'), 'options respected');
const keep = plan2.entries.filter((e) => e.operation === 'add-sfx').slice(0, 1);
const applied2 = await execCommentaryEditToolWith('commentary_edit', { action: 'apply', planId: plan2.planId, plan: { entries: keep } }, ctx2, deps) as { ok: boolean; applied: number };
assert.equal(applied2.ok, true);
assert.equal(applied2.applied, 1, 'only the kept entry is applied');
assert.match(String((await execCommentaryEditToolWith('commentary_edit', { action: 'apply', planId: 'plan_gone' }, ctx2, deps) as { error: string }).error), /no longer cached/);

// ── 8. Media the import auto-placed (live-run regression) ──
// Importing into an empty project appends every clip to V1 at full length and
// volume, and the voiceover to A1. assemble must lower the game audio, trim
// the tail past the voiceover, and drop the B-roll/facecam copies appended
// after the main footage, all as one change; pool media is untouched.
const autoTimeline: Timeline = {
  ...timeline,
  items: [
    { id: 'i-main', kind: 'video', track: 'V1', startFrame: 0, durationInFrames: 95 * FPS, sourceAssetId: 'a-main', name: 'gameplay_2026-12-01.mp4', src: '/media/uploads/a-main', volume: 1 },
    { id: 'i-broll', kind: 'video', track: 'V1', startFrame: 95 * FPS, durationInFrames: 12 * FPS, sourceAssetId: 'a-broll', name: 'broll-map-overview.mp4', src: '/media/uploads/a-broll', volume: 1 },
    { id: 'i-face', kind: 'image', track: 'V1', startFrame: 107 * FPS, durationInFrames: 150, sourceAssetId: 'a-face', name: 'facecam.png', src: '/media/uploads/a-face' },
    { id: 'i-vo', kind: 'audio', track: 'A1', startFrame: 0, durationInFrames: 40 * FPS, sourceAssetId: 'a-vo', name: 'take3.wav', src: '/media/uploads/a-vo', volume: 1 },
  ] as TimelineItem[],
};
const auto = makeDraft({ ...doc, timelines: [autoTimeline] });
let autoPublishes = 0;
const ctx3 = { ...ctx, commands: { ...auto.commands, applyDoc: (next: ProjectDoc) => { autoPublishes += 1; auto.commands.applyDoc(next); } }, getState: auto.getState, getDoc: auto.getDoc } as AgentContext;
const tidy = await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx3, deps) as { ok: boolean; placed: string[]; voiceoverTrack: string };
assert.equal(tidy.ok, true, JSON.stringify(tidy));
assert.equal(autoPublishes, 1, 'tidy-up is a single undo step');
const autoItems = auto.getState().items;
const autoMain = autoItems.find((it) => it.id === 'i-main')!;
assert.equal(autoMain.volume, 0.2, 'auto-placed game audio lowered');
assert.equal(autoMain.durationInFrames, 40 * FPS, 'auto-placed main trimmed to the voiceover');
assert.ok(!autoItems.some((it) => it.id === 'i-broll' || it.id === 'i-face'), 'appended B-roll/facecam copies removed from V1');
assert.equal(tidy.voiceoverTrack, 'A1', 'existing voiceover placement reused');
assert.equal(auto.getDoc().assets.length, assets.length, 'pool media kept');
const tidyAgain = await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx3, deps) as { placed: string[] };
assert.deepEqual(tidyAgain.placed, [], 'tidy-up is idempotent');
// A main clip the user already adjusted is left alone.
const adjusted = makeDraft({ ...doc, timelines: [{ ...autoTimeline, items: autoTimeline.items.map((it) => it.id === 'i-main' ? { ...it, volume: 0.5 } : it) }] });
const ctx4 = { ...ctx, commands: adjusted.commands, getState: adjusted.getState, getDoc: adjusted.getDoc } as AgentContext;
await execCommentaryEditToolWith('commentary_edit', { action: 'assemble' }, ctx4, deps);
assert.equal(adjusted.getState().items.find((it) => it.id === 'i-main')!.volume, 0.5, 'user volume kept');

// ── 9. retry_transcription takes a language (fix a wrong-language transcript) ──
auto.commands.setItemTranscript('i-vo', [{ text: 'है', start: 0, end: 200 }]);
const retryRequests: URL[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
  if (url.pathname === '/api/transcribe') {
    retryRequests.push(url);
    const words = [{ text: 'Ever', start: 0, end: 300 }, { text: 'walk', start: 300, end: 600 }];
    return new Response(JSON.stringify({ text: 'Ever walk', words, utterances: [] }), { headers: { 'content-type': 'application/json' } });
  }
  return new Response(new Uint8Array(64), { headers: { 'content-type': 'audio/wav' } });
}) as typeof fetch;
try {
  const retried = await execTranscriptTool('manage_transcript', { action: 'retry_transcription', track: 'A1', provider: 'groq', language: 'auto' }, ctx3) as { ok?: boolean; error?: string; language?: string };
  if (retried.ok) {
    assert.equal(retryRequests[0]?.searchParams.get('language'), 'auto', 'retry language reaches the route');
    assert.equal(retried.language, 'auto');
    assert.equal(auto.getState().items.find((it) => it.id === 'i-vo')!.transcript![0]!.text, 'Ever');
  } else {
    assert.doesNotMatch(String(retried.error), /unsupported language/, 'language accepted');
  }
  assert.match(String((await execTranscriptTool('manage_transcript', { action: 'retry_transcription', track: 'A1', language: 'english!' }, ctx3) as { error?: string }).error), /unsupported language/);
} finally {
  globalThis.fetch = realFetch;
}

console.log(`commentary-edit-tools.verify: roles, assemble, hi transcription${transcribed.ok ? ' (mocked route)' : ' (mocked words)'}, Roman Hinglish, structured plan and one-step apply verified`);
