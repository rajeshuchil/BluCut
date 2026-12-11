// Written script → planner guidance (pure).
//
// The script decides WHAT a moment is (joke, fail, topic change, a planned
// meme/SFX/B-roll); the recording decides WHEN. Every candidate made here is
// anchored on aligned transcript words, so its time comes from the audio:
//   - explicit directions ([sfx: …], [meme: …], [zoom], [broll: …]) on a
//     spoken sentence become top-priority candidates; the library must still
//     hold an asset whose tags match the direction, or the moment is skipped;
//   - cue words in the written sentence confirm (boost) an audio cue in the
//     same stretch, or add one when the transcript misspelled the word;
//   - [punchline]/[pause] mark the joke; the real pause after it decides
//     whether it plays as a punchline;
//   - a # heading is a topic change only where the recording has a pause;
//   - sentences that were not spoken produce no candidate, only a skipped note.
import { CUES, type CueDef } from './cues';
import { candidateFor, framesToSeconds, matchCue, spanPhrase, type Candidate, type Phrase, type PlanWord } from './phrases';
import { foldToken, similarTokens, type AlignedSection, type ScriptAlignment, type ScriptDirection } from './script-align';

export interface ScriptSkip { readonly atSeconds: number; readonly cue: string; readonly transcript: string; readonly reason: string }
export interface ScriptBRollHint { readonly startFrame: number; readonly endFrame: number; readonly query: string; readonly script: string }

export interface ScriptGuide {
  /** Audio candidates (boosted where the script confirms them) plus script-directed ones. */
  readonly candidates: Candidate[];
  readonly skipped: ScriptSkip[];
  readonly bRoll: ScriptBRollHint[];
  /** Written sentence covering a frame, for richer B-roll queries. */
  readonly scriptAt: (frame: number) => string | null;
}

const cueById = (id: string): CueDef => CUES.find((c) => c.id === id)!;
const gateOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
const quote = (text: string): string => (text.length > 90 ? `${text.slice(0, 87)}…` : text);

function directedCue(direction: ScriptDirection): CueDef | null {
  const gate = gateOf(direction.text);
  const label = `script direction [${direction.kind}${direction.text ? `: ${direction.text}` : ''}]`;
  if (direction.kind === 'sfx' && gate.length) return { id: 'script', label, terms: [], priority: 4, sfx: { query: direction.text, gate } };
  if (direction.kind === 'meme' && gate.length) {
    return { id: 'script', label, terms: [], priority: 4, visual: { query: direction.text, gate, categories: ['reaction-images', 'stickers-vfx'] } };
  }
  if (direction.kind === 'zoom') return { id: 'script', label, terms: [], priority: 4, zoom: true };
  return null;
}

export function scriptGuide(alignment: ScriptAlignment, words: readonly PlanWord[], audio: readonly Candidate[], fps: number): ScriptGuide {
  const skipped: ScriptSkip[] = [];
  const bRoll: ScriptBRollHint[] = [];
  const added: Candidate[] = [];
  const boost = new Map<Candidate, string>();
  const aligned = alignment.sections.filter((s): s is AlignedSection & { fromWord: number; toWord: number } => s.status !== 'missing' && s.fromWord !== undefined);
  const inSpan = (c: Candidate, s: { fromWord: number; toWord: number }): boolean => {
    const at = words.indexOf(c.anchor);
    return at >= s.fromWord && at <= s.toWord;
  };

  let lastFrame = 0;
  for (const section of alignment.sections) {
    if (section.status === 'missing' || section.fromWord === undefined) {
      const wanted = section.directions.filter((d) => d.kind !== 'note' && d.kind !== 'topic');
      const cue = CUES.find((c) => c.needsPauseBeforeMs === undefined && matchCue(c, { words: section.roman.map((text, index) => ({ index, text, sourceText: text, fromFrame: 0, toFrame: 0 })), pauseBeforeMs: 0, pauseAfterMs: 0 }));
      if (wanted.length || cue) {
        skipped.push({
          atSeconds: framesToSeconds(lastFrame, fps), cue: 'script', transcript: '',
          reason: `written in the script but not found in the recording, so no edit: "${quote(section.text)}"${wanted.length ? ` (planned ${wanted.map((d) => d.kind).join(', ')})` : ''}`,
        });
      }
      continue;
    }
    const span = section as AlignedSection & { fromWord: number; toWord: number };
    lastFrame = span.toFrame ?? lastFrame;
    const phrase: Phrase = spanPhrase(words, span.fromWord, span.toWord, fps);
    const last = phrase.words.at(-1)!;
    const line = quote(section.text);
    const audioHere = audio.filter((c) => inSpan(c, span));

    for (const direction of section.directions) {
      const cue = directedCue(direction);
      if (cue) { added.push(candidateFor(cue, phrase, last, 0, line)); continue; }
      if (direction.kind === 'broll') bRoll.push({ startFrame: phrase.words[0]!.fromFrame, endFrame: last.toFrame, query: direction.text || section.text, script: line });
      if (direction.kind === 'punchline' || direction.kind === 'pause') {
        if (audioHere.length) for (const c of audioHere) boost.set(c, line);
        else added.push(candidateFor({ ...cueById('laugh'), label: 'punchline (marked in the script)' }, phrase, last, 3, line));
      }
      if (direction.kind === 'topic' && span.fromWord > 0) { // the opening line is not a topic change
        const audioTopic = audioHere.filter((c) => c.cue.id === 'topic');
        if (audioTopic.length) for (const c of audioTopic) boost.set(c, line);
        else if (phrase.pauseBeforeMs >= 600) added.push(candidateFor({ ...cueById('topic'), label: `topic change (script section "${quote(direction.text)}")` }, phrase, phrase.words[0]!, 0, line));
        else skipped.push({ atSeconds: framesToSeconds(phrase.words[0]!.fromFrame, fps), cue: 'topic change', transcript: phrase.words.map((w) => w.text).join(' ').slice(0, 160), reason: `the script starts a new section ("${quote(direction.text)}") but the recording runs straight on; no transition added` });
      }
    }

    // Cue words in the written sentence.
    const written = { words: section.roman.map((text, index) => ({ index, text, sourceText: text, fromFrame: 0, toFrame: 0 })), pauseBeforeMs: phrase.pauseBeforeMs, pauseAfterMs: phrase.pauseAfterMs };
    const cue = CUES.find((c) => (c.needsPauseBeforeMs === undefined || phrase.pauseBeforeMs >= Math.min(600, c.needsPauseBeforeMs)) && matchCue(c, written));
    if (!cue) continue;
    const confirmed = audioHere.filter((c) => c.cue.id === cue.id);
    if (confirmed.length) { for (const c of confirmed) boost.set(c, line); continue; }
    if (audioHere.length) continue; // the audio already found another cue here
    // The transcript missed the word (ASR spelling): anchor on the spoken word that matches it, else the end of the line.
    const term = matchCue(cue, written)!;
    const folded = foldToken(term.text);
    const anchor = phrase.words.find((w) => similarTokens(foldToken(w.text), folded)) ?? last;
    added.push(candidateFor({ ...cue, label: `${cue.label} (from the script)` }, phrase, anchor, 1, line));
  }

  const candidates = [
    ...audio.map((c) => (boost.has(c) ? { ...c, score: c.score + 3, script: boost.get(c)! } : c)),
    ...added,
  ];
  const scriptAt = (frame: number): string | null => {
    const s = aligned.find((x) => frame >= (x.fromFrame ?? Infinity) && frame <= (x.toFrame ?? -Infinity));
    return s ? s.text : null;
  };
  return { candidates, skipped, bRoll, scriptAt };
}
