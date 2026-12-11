// Written script ↔ transcript alignment and script-guided planning (pure, no
// network, no model). npx tsx src/agent/commentary/script-align.verify.ts
import assert from 'node:assert/strict';
import { alignScript, foldToken, parseDirection, parseScript, similarTokens } from './script-align';
import { buildCommentaryPlan, DEFAULT_PLAN_OPTIONS, type LibraryHit, type LibrarySearch, type PlanWord } from './plan';

const FPS = 30;

// ── parsing ──
{
  const sections = parseScript([
    '# Intro',
    'VO: Bhai aaj hum naya game khelenge. Ye toh bahut badi galti ho gayi! [sfx: sad trombone]',
    '[punchline]',
    '- (meme: facepalm) Arey ye kya ho gaya?',
    '',
    '[zoom] [note to self: re-record this?]',
  ].join('\n'));
  assert.deepEqual(sections.map((s) => s.text), ['Bhai aaj hum naya game khelenge.', 'Ye toh bahut badi galti ho gayi!', 'Arey ye kya ho gaya?']);
  assert.deepEqual(sections[0]!.directions, [{ kind: 'topic', text: 'Intro' }], 'heading → topic change on the next sentence');
  assert.deepEqual(sections[1]!.directions.map((d) => d.kind), ['sfx', 'punchline'], 'trailing and direction-only lines attach to the sentence before');
  assert.equal(sections[1]!.directions[0]!.text, 'sad trombone');
  assert.deepEqual(sections[2]!.directions.map((d) => d.kind), ['meme', 'zoom', 'note'], 'leading direction belongs to its line');
  assert.ok(!sections.some((s) => /VO:|\[|\(/.test(s.text)), 'speaker labels and directions are not spoken text');
  assert.deepEqual(parseDirection('SFX = record scratch'), { kind: 'sfx', text: 'record scratch' });
  assert.deepEqual(parseDirection('B-roll: map of the level'), { kind: 'broll', text: 'map of the level' });
  assert.equal(parseDirection('laughs').kind, 'punchline');
  const devanagari = parseScript('ये तो बहुत बड़ी गलती हो गई।');
  assert.equal(devanagari.length, 1);
  assert.ok(devanagari[0]!.roman.join(' ').startsWith('ye toh bahut'), devanagari[0]!.roman.join(' '));
}

// ── spelling-tolerant tokens ──
assert.equal(foldToken('kyaa'), foldToken('kya'));
assert.equal(foldToken('toh'), foldToken('to'));
assert.equal(foldToken('woh'), foldToken('vo'));
assert.equal(foldToken('jeet'), foldToken('jit'));
assert.equal(foldToken('क्या'), foldToken('kya'), 'Devanagari and Roman compare equal');
assert.ok(similarTokens(foldToken('khelenge'), foldToken('khelengey')));
assert.ok(!similarTokens('hai', 'hum'), 'short words must match exactly');

// ── alignment against the recording ──
type W = [string, number, number];
const spokenWords: W[] = [
  ['bhai', 0.2, 0.5], ['aaj', 0.55, 0.8], ['hum', 0.85, 1.0], ['naya', 1.05, 1.3], ['game', 1.35, 1.7], ['khelenge', 1.75, 2.3],
  ['ye', 4.0, 4.2], ['toh', 4.25, 4.4], ['bahut', 4.45, 4.7], ['badi', 4.75, 5.0], ['galtee', 5.05, 5.5], ['ho', 5.55, 5.7], ['gayi', 5.75, 6.1],
  // ad-lib, not in the script
  ['sach', 7.0, 7.2], ['mein', 7.25, 7.4], ['yaar', 7.45, 7.7], ['main', 7.75, 7.9], ['rone', 8.15, 8.5], ['wala', 8.55, 8.8], ['tha', 8.85, 9.0],
  ['waah', 12.0, 12.3], ['kya', 12.35, 12.5], ['baat', 12.55, 12.8], ['hai', 12.85, 13.0],
  ['finally', 13.2, 13.6], ['jeet', 13.65, 13.9], ['gaya!', 13.95, 14.4],
];
const words: PlanWord[] = spokenWords.map(([text, s, e], index) => ({ index, text, sourceText: text, fromFrame: Math.round(s * FPS), toFrame: Math.round(e * FPS) }));
const script = [
  'Bhai aaj hum naya game khelengey.',
  'Ye to bahut badi galti ho gayi. [sfx: sad trombone]',
  'Is game ka boss sabse mushkil hai, sab log yahin haar jaate hain. [meme: facepalm]',
  'Waah kya baat hai, ekdum genius move.',
  '# Boss fight',
  'Finally jeet gaya! [sfx: helicopter]',
].join('\n');
const alignment = alignScript(parseScript(script), words);
const status = alignment.sections.map((s) => s.status);
assert.deepEqual(status, ['spoken', 'spoken', 'missing', 'paraphrased', 'spoken'], JSON.stringify(alignment.sections.map((s) => [s.text, s.status, s.coverage])));
assert.equal(alignment.sections[1]!.fromFrame, words[6]!.fromFrame, 'times come from the recording');
assert.equal(alignment.sections[1]!.toFrame, words[12]!.toFrame);
assert.equal(alignment.sections[2]!.fromFrame, undefined, 'an unspoken line gets no time');
assert.deepEqual(alignment.counts, { spoken: 3, paraphrased: 1, missing: 1 });
assert.equal(alignment.unscripted.length, 1);
assert.match(alignment.unscripted[0]!.text, /^sach mein yaar/, 'the ad-lib is reported');
assert.equal(alignment.wordCount, words.length);
{
  // Order is respected: a line spoken twice aligns to its first take, the second take is unscripted.
  const twice = alignScript(parseScript('Ye toh bahut badi galti ho gayi.'), [...words.slice(6, 13), ...words.slice(6, 13).map((w, i) => ({ ...w, index: 20 + i, fromFrame: w.fromFrame + 300, toFrame: w.toFrame + 300 }))]);
  assert.equal(twice.sections[0]!.fromWord, 0);
  assert.equal(twice.unscripted.length, 1);
}
{
  // A script that has nothing to do with the recording aligns nothing.
  const unrelated = alignScript(parseScript('Today we review the new phone camera. Battery life is excellent.'), words);
  assert.equal(unrelated.counts.missing, 2);
  assert.equal(unrelated.transcriptCoverage, 0);
}

// ── planning with the script ──
const cc0 = { id: 'CC0-1.0', attributionRequired: false, attributionText: 'CC0' };
const LIBRARY: LibraryHit[] = [
  { id: 'lib-trombone', title: 'wah wah sad trombone', category: 'sound-effects', type: 'audio', description: 'sad trombone', tags: ['fail', 'mistake', 'trombone'], durationSeconds: 3, licence: cc0 },
  { id: 'lib-cheer', title: 'Crowd Cheering', category: 'sound-effects', type: 'audio', description: 'cheer', tags: ['cheer', 'celebration', 'victory'], durationSeconds: 4, licence: cc0 },
  { id: 'lib-facepalm', title: 'Facepalm', category: 'reaction-images', type: 'image', description: 'facepalm', tags: ['facepalm', 'fail'], licence: cc0 },
];
const search: LibrarySearch = async (query, options) => {
  const q = query.toLowerCase().split(/\s+/);
  return LIBRARY.filter((h) => (!options.category || h.category === options.category) && (!options.type || h.type === options.type))
    .filter((h) => q.some((w) => [h.title, ...h.tags].join(' ').toLowerCase().includes(w)));
};
const input = { fps: FPS, words, voiceover: { itemId: 'vo', startFrame: 0, endFrame: 15 * FPS }, main: null, bRollAssetIds: [] as string[] };
const options = { ...DEFAULT_PLAN_OPTIONS, music: 'off' as const, zooms: false };

// Without the script, the ASR spelling "galtee" is not a cue word: no trombone.
const plain = await buildCommentaryPlan(input, search, options);
assert.ok(!plain.entries.some((e) => e.sourceAssetId === 'lib-trombone'), JSON.stringify(plain.entries));

const guided = await buildCommentaryPlan({ ...input, script: alignment }, search, options);
const trombone = guided.entries.find((e) => e.sourceAssetId === 'lib-trombone');
assert.ok(trombone, `script direction places the trombone: ${JSON.stringify(guided.entries)}`);
assert.equal(trombone.startFrame, words[12]!.toFrame, 'reaction lands at the end of the spoken line (audio timing)');
assert.match(trombone.script ?? '', /galti/, 'entry names the script line');
assert.match(trombone.reason, /script/);
// The facepalm was planned on a line that was never recorded: no edit, reported instead.
assert.ok(!guided.entries.some((e) => /boss|mushkil/i.test(`${e.script ?? ''} ${e.transcript}`)), 'no edit for an unspoken script line');
const spokenLines = alignment.sections.filter((s) => s.status !== 'missing').map((s) => s.text.slice(0, 40));
for (const e of guided.entries.filter((x) => x.script)) assert.ok(spokenLines.some((t) => e.script!.startsWith(t)), `${e.id} guided by a spoken line`);
assert.ok(guided.skipped.some((s) => /not found in the recording/.test(s.reason) && /boss/.test(s.reason) && /meme/.test(s.reason)), JSON.stringify(guided.skipped));
// [sfx: helicopter] has no approved asset: skipped, nothing random instead.
assert.ok(guided.skipped.some((s) => /helicopter/.test(s.cue) && /no approved sound effect/.test(s.reason)), JSON.stringify(guided.skipped));
// "# Boss fight" starts a section but the recording runs straight on: no whoosh.
assert.ok(guided.skipped.some((s) => /runs straight on/.test(s.reason)));
// Every entry's time sits on recorded words.
for (const e of guided.entries) assert.ok(words.some((w) => e.startFrame >= w.fromFrame - FPS && e.startFrame <= w.toFrame + FPS), `${e.id} anchored on speech`);
// Script cue word rescues an ASR misspelling when no direction is given.
{
  const rescue = alignScript(parseScript('Ye to bahut badi galti ho gayi.'), words);
  const plan = await buildCommentaryPlan({ ...input, script: rescue }, search, options);
  const fail = plan.entries.find((e) => e.cue === 'fail' && e.operation === 'add-sfx');
  assert.ok(fail, JSON.stringify(plan.entries));
  assert.equal(fail.startFrame, words[10]!.toFrame, 'anchored on the spoken "galtee"');
}
// A stale alignment (transcript changed since) is ignored rather than mis-timed.
const stale = await buildCommentaryPlan({ ...input, words: words.slice(0, 20), script: alignment }, search, options);
assert.ok(!stale.entries.some((e) => e.script), 'stale script alignment not used');
// The transcript words are never modified by planning.
assert.deepEqual(words.map((w) => w.text), spokenWords.map(([t]) => t));

console.log(`script-align.verify: parsing, fuzzy alignment (${alignment.counts.spoken} spoken / ${alignment.counts.paraphrased} paraphrased / ${alignment.counts.missing} missing, 1 ad-lib) and script-guided planning verified`);
