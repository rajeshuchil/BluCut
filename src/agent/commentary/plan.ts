// Voiceover-led edit planning for Hindi/Hinglish commentary (pure, testable).
//
// Input: the voiceover's transcript as timeline-framed words (Roman script; the
// tool transliterates Devanagari first), the main footage clip, and a search
// function over the APPROVED asset library. Output: a structured plan where
// every entry names its time range, source asset, track, operation, effect and
// the transcript evidence for it.
//
// Principles (the user's editing profile):
// - The voiceover is the story. Nothing is placed without a cue in what was said.
// - A cue only becomes an edit when the library holds an asset whose own tags,
//   title or description match that cue; otherwise the moment is skipped and
//   reported (never "something random from the library").
// - Restraint: minimum gaps and per-minute caps for SFX, memes and zooms; no
//   asset is used twice; music sits under speech and rises only in pauses.
// - Silence is a choice: after a big punchline followed by a real pause the
//   music drops out instead of adding another sound.
import type { LibraryCategory } from '../../../shared/asset-library/types';
import { CUES, type CueDef } from './cues';

export { CUES } from './cues';

export interface PlanWord {
  readonly index: number;
  /** Roman-script text used for cue matching. */
  readonly text: string;
  /** Source transcript text (may be Devanagari) for evidence. */
  readonly sourceText: string;
  readonly fromFrame: number;
  readonly toFrame: number;
}

export interface LibraryHit {
  readonly id: string;
  readonly title: string;
  readonly category: LibraryCategory;
  readonly type: 'image' | 'gif' | 'video' | 'audio';
  readonly description: string;
  readonly tags: readonly string[];
  readonly durationSeconds?: number;
  readonly licence: { readonly id: string; readonly attributionRequired: boolean; readonly attributionText: string };
}

/** Finds a moment in the user's own B-roll that matches what is being said (existing media search). */
export type BRollFinder = (text: string, bRollAssetIds: readonly string[]) => Promise<null | {
  readonly assetId: string; readonly sourceStartMs: number; readonly sourceEndMs: number; readonly why: string;
}>;

export type LibrarySearch = (query: string, options: { category?: LibraryCategory; type?: LibraryHit['type'] }) => Promise<LibraryHit[]>;

export type Density = 'off' | 'light' | 'normal';
export type FacecamPosition = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

export interface PlanOptions {
  readonly sfx: Density;
  readonly memes: Density;
  readonly zooms: boolean;
  /** 'auto' picks a bed from the library by mood; 'off' never adds music; or a library id. */
  readonly music: 'auto' | 'off' | string;
  readonly facecam: null | {
    readonly assetId: string;
    readonly position: FacecamPosition;
    /** Fraction of the canvas (0.1–0.6). */
    readonly size: number;
    readonly startFrame: number;
    readonly endFrame: number;
  };
  readonly sfxVolume: number;
  readonly musicUnderSpeech: number;
  readonly musicInPauses: number;
}

export const DEFAULT_PLAN_OPTIONS: PlanOptions = {
  sfx: 'normal', memes: 'normal', zooms: true, music: 'auto', facecam: null,
  sfxVolume: 0.6, musicUnderSpeech: 0.1, musicInPauses: 0.28,
};

export interface PlanInput {
  readonly fps: number;
  readonly words: readonly PlanWord[];
  readonly voiceover: { readonly itemId: string; readonly startFrame: number; readonly endFrame: number };
  /** Main footage clip on the bottom track, when placed. */
  readonly main: null | { readonly itemId: string; readonly startFrame: number; readonly endFrame: number; readonly hasScaleKeyframes: boolean };
  readonly bRollAssetIds: readonly string[];
}

export type PlanOperation = 'add-sfx' | 'add-meme' | 'add-reaction-clip' | 'add-b-roll' | 'zoom' | 'music-bed' | 'silence' | 'facecam';
export type PlanTrack = 'SFX' | 'Memes' | 'Music' | 'Facecam' | 'B-roll' | 'Main';

export interface PlanEntry {
  readonly id: string;
  readonly operation: PlanOperation;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
  /** Library asset id (library:*), a pool asset id (facecam) or the main clip item id (zoom). */
  readonly sourceAssetId: string;
  readonly track: PlanTrack;
  readonly effect: string;
  readonly reason: string;
  readonly transcript: string;
  readonly cue?: string;
  readonly licence?: { readonly id: string; readonly attributionRequired: boolean };
  /** Operation parameters the executor applies (volume, transform, keyframes…). */
  readonly params: Readonly<Record<string, unknown>>;
}

export interface SkippedMoment {
  readonly atSeconds: number;
  readonly cue: string;
  readonly transcript: string;
  readonly reason: string;
}

export interface CommentaryPlan {
  readonly version: 1;
  readonly fps: number;
  readonly voiceoverItemId: string;
  readonly durationSeconds: number;
  readonly entries: PlanEntry[];
  readonly skipped: SkippedMoment[];
  readonly attribution: string[];
  readonly summary: string;
}

const DENSITY = {
  // gaps in seconds between placements of a kind, and max per minute of voiceover
  normal: { sfxGap: 6, sfxPerMin: 6, memeGap: 12, memePerMin: 3, zoomGap: 9, zoomPerMin: 4 },
  light: { sfxGap: 10, sfxPerMin: 3, memeGap: 20, memePerMin: 2, zoomGap: 14, zoomPerMin: 2 },
} as const;

interface Phrase {
  readonly words: PlanWord[];
  readonly pauseBeforeMs: number;
  readonly pauseAfterMs: number;
}

interface Candidate {
  readonly cue: CueDef;
  readonly phrase: Phrase;
  /** Last word of the matched term: reactions land right after it. */
  readonly anchor: PlanWord;
  readonly punchline: boolean;
  readonly score: number;
}

const tokenOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
const framesToSeconds = (frames: number, fps: number): number => Math.round((frames / fps) * 100) / 100;

function phrasesOf(words: readonly PlanWord[], fps: number): Phrase[] {
  const out: Phrase[] = [];
  let current: PlanWord[] = [];
  const gapMs = (a: PlanWord, b: PlanWord): number => ((b.fromFrame - a.toFrame) / fps) * 1000;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const prev = words[i - 1];
    const sentenceEnd = prev && /[.!?।]$/.test(prev.sourceText);
    if (prev && (gapMs(prev, word) >= 450 || sentenceEnd || current.length >= 18)) {
      out.push({ words: current, pauseBeforeMs: 0, pauseAfterMs: 0 });
      current = [];
    }
    current.push(word);
  }
  if (current.length) out.push({ words: current, pauseBeforeMs: 0, pauseAfterMs: 0 });
  return out.map((phrase, i) => ({
    words: phrase.words,
    pauseBeforeMs: i === 0 ? Infinity : gapMs(out[i - 1]!.words.at(-1)!, phrase.words[0]!),
    pauseAfterMs: i === out.length - 1 ? Infinity : gapMs(phrase.words.at(-1)!, out[i + 1]!.words[0]!),
  }));
}

function matchCue(cue: CueDef, phrase: Phrase): PlanWord | null {
  const tokens = phrase.words.map((w) => tokenOf(w.text));
  for (const term of cue.terms) {
    const parts = term.toLowerCase().split(/\s+/).map(tokenOf).filter(Boolean);
    const startLimit = cue.needsPauseBeforeMs !== undefined ? 1 : tokens.length; // pause cues: phrase-initial only
    for (let i = 0; i < Math.min(startLimit, tokens.length - parts.length + 1); i += 1) {
      if (parts.every((part, k) => tokens[i + k] === part)) return phrase.words[i + parts.length - 1]!;
    }
  }
  return null;
}

function candidatesOf(phrases: readonly Phrase[]): Candidate[] {
  const out: Candidate[] = [];
  for (const phrase of phrases) {
    for (const cue of CUES) {
      if (cue.needsPauseBeforeMs !== undefined && phrase.pauseBeforeMs < cue.needsPauseBeforeMs) continue;
      const anchor = matchCue(cue, phrase);
      if (!anchor) continue;
      const exclaimed = phrase.words.some((w) => /[!?]$/.test(w.sourceText));
      const punchline = phrase.pauseAfterMs >= 700;
      out.push({ cue, phrase, anchor, punchline, score: cue.priority * 10 + (punchline ? 5 : 0) + (exclaimed ? 2 : 0) });
      break; // one cue per phrase: the strongest is listed first
    }
  }
  return out;
}

function relevant(hit: LibraryHit, gate: readonly string[]): boolean {
  const haystack = ` ${[hit.title, hit.description, ...hit.tags].join(' ').toLowerCase()} `;
  return gate.some((term) => haystack.includes(term.toLowerCase()));
}

const excerpt = (phrase: Phrase): string => phrase.words.map((w) => w.text).join(' ').slice(0, 160);

const FACECAM_OFFSETS: Readonly<Record<FacecamPosition, [number, number]>> = {
  'bottom-right': [1, 1], 'bottom-left': [-1, 1], 'top-right': [1, -1], 'top-left': [-1, -1],
};

/** Transform that puts a full-canvas layer scaled by `size` into a corner with a margin. */
export function facecamTransform(position: FacecamPosition, size: number): { scale: number; x: number; y: number; borderRadius: number } {
  const s = Math.min(0.6, Math.max(0.1, size));
  const [sx, sy] = FACECAM_OFFSETS[position];
  const offset = (margin: number): number => Math.round((50 - (s * 50) - margin) * 10) / 10;
  return { scale: s, x: sx * offset(3), y: sy * offset(4), borderRadius: 24 };
}

const EXPLAIN_TERMS = ['kyunki', 'kyonki', 'matlab', 'basically', 'because', 'samjho', 'explain', 'actually', 'dekho', 'example'];

export async function buildCommentaryPlan(
  input: PlanInput,
  search: LibrarySearch,
  options: PlanOptions = DEFAULT_PLAN_OPTIONS,
  findBRoll?: BRollFinder,
): Promise<CommentaryPlan> {
  const { fps, voiceover } = input;
  const entries: PlanEntry[] = [];
  const skipped: SkippedMoment[] = [];
  const used = new Set<string>();
  const attribution = new Map<string, string>();
  const durationSeconds = framesToSeconds(voiceover.endFrame - voiceover.startFrame, fps);
  const minutes = Math.max(0.5, durationSeconds / 60);
  let seq = 0;
  const push = (entry: Omit<PlanEntry, 'id' | 'startSeconds' | 'endSeconds'>): void => {
    seq += 1;
    entries.push({ ...entry, id: `e${seq}`, startSeconds: framesToSeconds(entry.startFrame, fps), endSeconds: framesToSeconds(entry.endFrame, fps) });
  };
  const remember = (hit: LibraryHit): void => {
    used.add(hit.id);
    if (hit.licence.attributionRequired) attribution.set(hit.id, hit.licence.attributionText);
  };
  const pick = async (query: string, gate: readonly string[], categories: readonly (LibraryCategory | undefined)[], type?: LibraryHit['type']): Promise<LibraryHit | null> => {
    for (const category of categories) {
      const hits = await search(query, { ...(category ? { category } : {}), ...(type ? { type } : {}) });
      const hit = hits.find((h) => !used.has(h.id) && relevant(h, gate));
      if (hit) return hit;
    }
    return null;
  };

  const phrases = phrasesOf(input.words, fps);
  const candidates = candidatesOf(phrases).sort((a, b) => b.score - a.score || a.anchor.fromFrame - b.anchor.fromFrame);
  const last = { sfx: [] as number[], meme: [] as number[], zoom: [] as number[] };
  const fits = (kind: keyof typeof last, frame: number, gapSeconds: number, perMin: number): boolean =>
    last[kind].length < Math.ceil(perMin * minutes) && last[kind].every((f) => Math.abs(f - frame) >= gapSeconds * fps);

  for (const candidate of candidates) {
    const { cue, phrase, anchor } = candidate;
    const at = anchor.toFrame;
    const transcript = excerpt(phrase);
    let placedSomething = false;
    const skip = (reason: string): void => {
      skipped.push({ atSeconds: framesToSeconds(at, fps), cue: cue.label, transcript, reason });
    };

    // Visual reaction (meme / sticker / reaction clip) for stronger cues.
    if (cue.visual && options.memes !== 'off') {
      const d = DENSITY[options.memes];
      if (fits('meme', at, d.memeGap, d.memePerMin)) {
        const visualCategories: (LibraryCategory | undefined)[] = [...cue.visual.categories, 'stock-video'];
        const hit = await pick(cue.visual.query, cue.visual.gate, visualCategories);
        if (hit && hit.type !== 'audio') {
          const isClip = hit.type === 'video';
          const seconds = isClip ? Math.min(2.5, hit.durationSeconds ?? 2.5) : hit.category === 'stickers-vfx' ? 1.2 : 1.8;
          const start = Math.max(voiceover.startFrame, at - Math.round(fps * 0.1));
          const end = Math.min(voiceover.endFrame, start + Math.round(seconds * fps));
          const sticker = hit.category === 'stickers-vfx';
          push({
            operation: isClip ? 'add-reaction-clip' : 'add-meme', startFrame: start, endFrame: end, sourceAssetId: hit.id, track: 'Memes',
            effect: sticker ? 'sticker pop, upper right' : isClip ? 'reaction clip picture-in-picture, right' : 'reaction image, right side',
            reason: `${cue.label} at "${anchor.text}"${candidate.punchline ? ' (punchline, followed by a pause)' : ''}; "${hit.title}" is tagged ${hit.tags.slice(0, 4).join(', ')}`,
            transcript, cue: cue.id, licence: { id: hit.licence.id, attributionRequired: hit.licence.attributionRequired },
            params: {
              kind: hit.type, fadeInSeconds: 0.1, fadeOutSeconds: 0.15,
              transform: sticker ? { scale: 0.22, x: 34, y: -28 } : { scale: 0.38, x: 27, y: -4, borderRadius: 18 },
              ...(isClip ? { volume: 0 } : {}),
            },
          });
          remember(hit);
          last.meme.push(at);
          placedSomething = true;
        } else if (!hit) {
          skip('no approved library image/clip is tagged for this moment');
        }
      }
    }

    // Sound effect.
    if (cue.sfx && options.sfx !== 'off') {
      const d = DENSITY[options.sfx];
      if (fits('sfx', at, d.sfxGap, d.sfxPerMin)) {
        const hit = await pick(cue.sfx.query, cue.sfx.gate, ['sound-effects'], 'audio');
        if (hit) {
          const seconds = Math.min(3, hit.durationSeconds ?? 1.5);
          const start = cue.id === 'topic' || cue.id === 'dramatic' ? Math.max(voiceover.startFrame, phrase.words[0]!.fromFrame - Math.round(seconds * fps * 0.5)) : at;
          push({
            operation: 'add-sfx', startFrame: start, endFrame: Math.min(voiceover.endFrame + fps * 2, start + Math.round(seconds * fps)),
            sourceAssetId: hit.id, track: 'SFX', effect: `sound effect at ${Math.round(options.sfxVolume * 100)}% volume`,
            reason: `${cue.label} at "${anchor.text}"; "${hit.title}" is tagged ${hit.tags.slice(0, 4).join(', ')}`,
            transcript, cue: cue.id, licence: { id: hit.licence.id, attributionRequired: hit.licence.attributionRequired },
            params: { kind: 'audio', volume: options.sfxVolume, maxSeconds: seconds },
          });
          remember(hit);
          last.sfx.push(at);
          placedSomething = true;
        } else {
          skip('no approved sound effect in the library matches this moment');
        }
      }
    }

    // Punch-in zoom on the main footage (keyframed scale, no clip splitting).
    if (cue.zoom && options.zooms && input.main && !input.main.hasScaleKeyframes) {
      const d = DENSITY.normal;
      const main = input.main;
      if (at >= main.startFrame && at < main.endFrame - fps && fits('zoom', at, d.zoomGap, d.zoomPerMin)) {
        const start = Math.max(main.startFrame, at - 3);
        push({
          operation: 'zoom', startFrame: start, endFrame: Math.min(main.endFrame, start + Math.round(1.3 * fps)), sourceAssetId: main.itemId, track: 'Main',
          effect: 'punch-in zoom to 115%', reason: `${cue.label} at "${anchor.text}" — emphasis on the reaction`, transcript, cue: cue.id,
          params: { peakScale: 1.15 },
        });
        last.zoom.push(at);
        placedSomething = true;
      }
    }
    if (!placedSomething && !skipped.some((s) => s.transcript === transcript)) skip('kept clean: spacing rules already used nearby moments');
  }

  // B-roll over longer explanations, only from the user's own B-roll and only
  // when media search finds a matching moment in it.
  if (findBRoll && input.bRollAssetIds.length) {
    let lastAt = -Infinity;
    for (const phrase of phrases) {
      const tokens = phrase.words.map((w) => tokenOf(w.text));
      if (phrase.words.length < 8 || !EXPLAIN_TERMS.some((term) => tokens.includes(term))) continue;
      const start = phrase.words[0]!.fromFrame;
      if (start - lastAt < 15 * fps) continue;
      const found = await findBRoll(excerpt(phrase), input.bRollAssetIds);
      if (!found) {
        skipped.push({ atSeconds: framesToSeconds(start, fps), cue: 'explanation', transcript: excerpt(phrase), reason: 'no matching moment in your B-roll' });
        continue;
      }
      const end = Math.min(phrase.words.at(-1)!.toFrame, start + Math.round(Math.min(4, (found.sourceEndMs - found.sourceStartMs) / 1000) * fps));
      push({
        operation: 'add-b-roll', startFrame: start, endFrame: end, sourceAssetId: found.assetId, track: 'B-roll',
        effect: 'B-roll cutaway over the main footage', reason: `explanation: ${found.why}`, transcript: excerpt(phrase), cue: 'explanation',
        params: { kind: 'video', sourceStartMs: found.sourceStartMs, volume: 0 },
      });
      lastAt = start;
    }
  }

  // Music bed: under speech, up in long pauses, out for a big punchline pause.
  if (options.music !== 'off' && durationSeconds >= 20) {
    const counts = new Map<string, number>();
    for (const c of candidatesOf(phrases)) counts.set(c.cue.id, (counts.get(c.cue.id) ?? 0) + 1);
    const n = (...ids: string[]): number => ids.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0);
    // Comedy cues outweigh the others on ties: this is a comedy profile.
    const funny = n('laugh', 'fail', 'awkward', 'sarcasm');
    const gaming = n('gaming', 'win');
    const tense = n('dramatic', 'shock');
    const mood = tense > funny && tense > gaming ? { query: 'suspense tension dramatic music', gate: ['suspense', 'tension', 'dramatic', 'epic'] }
      : gaming > funny ? { query: 'game chiptune retro music', gate: ['gaming', 'chiptune', 'retro', 'game'] }
        : { query: 'funny comedy happy quirky music', gate: ['funny', 'comedy', 'happy', 'quirky', 'playful'] };
    let hit: LibraryHit | null = null;
    if (options.music !== 'auto') {
      const hits = await search(options.music, { category: 'background-music' });
      hit = hits.find((h) => h.id === options.music) ?? null;
    } else {
      hit = await pick(mood.query, mood.gate, ['background-music'], 'audio');
    }
    if (hit) {
      const pauses: Array<[number, number]> = [];
      for (let i = 0; i < phrases.length - 1; i += 1) {
        const end = phrases[i]!.words.at(-1)!.toFrame;
        const next = phrases[i + 1]!.words[0]!.fromFrame;
        if (next - end >= 1.2 * fps) pauses.push([end, next]);
      }
      const silenceAt = candidates.find((c) => c.punchline && c.phrase.pauseAfterMs >= 900 && c.cue.priority >= 2);
      push({
        operation: 'music-bed', startFrame: voiceover.startFrame, endFrame: voiceover.endFrame, sourceAssetId: hit.id, track: 'Music',
        effect: `background music ${Math.round(options.musicUnderSpeech * 100)}% under speech, ${Math.round(options.musicInPauses * 100)}% in pauses, fades`,
        reason: `overall mood of the voiceover reads as ${mood.gate[0]}; "${hit.title}" fits and is ducked so the voiceover stays clear`,
        transcript: '', licence: { id: hit.licence.id, attributionRequired: hit.licence.attributionRequired },
        params: { kind: 'audio', under: options.musicUnderSpeech, pauses, inPauses: options.musicInPauses, maxSeconds: hit.durationSeconds ?? durationSeconds,
          silence: silenceAt ? [silenceAt.phrase.words.at(-1)!.toFrame, silenceAt.phrase.words.at(-1)!.toFrame + Math.round(Math.min(1.2, silenceAt.phrase.pauseAfterMs / 1000) * fps)] : null },
      });
      remember(hit);
      if (silenceAt) {
        const s = silenceAt.phrase.words.at(-1)!.toFrame;
        push({
          operation: 'silence', startFrame: s, endFrame: s + Math.round(Math.min(1.2, silenceAt.phrase.pauseAfterMs / 1000) * fps), sourceAssetId: hit.id,
          track: 'Music', effect: 'music drops out', reason: 'let the punchline land in silence instead of adding another sound',
          transcript: excerpt(silenceAt.phrase), cue: silenceAt.cue.id, params: {},
        });
      }
    } else {
      skipped.push({ atSeconds: 0, cue: 'background music', transcript: '', reason: 'no approved background track matches the mood; no music added' });
    }
  }

  if (options.facecam) {
    const f = options.facecam;
    push({
      operation: 'facecam', startFrame: f.startFrame, endFrame: f.endFrame, sourceAssetId: f.assetId, track: 'Facecam',
      effect: `facecam ${f.position}, ${Math.round(f.size * 100)}% size`, reason: 'facecam overlay from the editing profile',
      transcript: '', params: { transform: facecamTransform(f.position, f.size) },
    });
  }

  entries.sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const count = (op: PlanOperation): number => entries.filter((e) => e.operation === op).length;
  return {
    version: 1,
    fps,
    voiceoverItemId: voiceover.itemId,
    durationSeconds,
    entries,
    skipped,
    attribution: [...attribution.values()],
    summary: `${count('add-sfx')} sound effects, ${count('add-meme') + count('add-reaction-clip')} memes/reactions, ${count('add-b-roll')} B-roll cutaways, ${count('zoom')} zooms, ${count('music-bed') ? 'music bed' : 'no music'}${count('silence') ? ' with one silence beat' : ''}${count('facecam') ? ', facecam' : ''}; ${skipped.length} moments skipped.`,
  };
}
