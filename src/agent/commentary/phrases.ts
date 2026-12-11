// Phrase segmentation and cue candidates for the commentary planner (plan.ts)
// and the written-script guide (script-guide.ts). Pure; timing is always the
// voiceover transcript's.
import { CUES, type CueDef } from './cues';

export interface PlanWord {
  readonly index: number;
  /** Roman-script text used for cue matching. */
  readonly text: string;
  /** Source transcript text (may be Devanagari) for evidence. */
  readonly sourceText: string;
  readonly fromFrame: number;
  readonly toFrame: number;
}

export interface Phrase {
  readonly words: PlanWord[];
  readonly pauseBeforeMs: number;
  readonly pauseAfterMs: number;
}

export interface Candidate {
  readonly cue: CueDef;
  readonly phrase: Phrase;
  /** Last word of the matched term: reactions land right after it. */
  readonly anchor: PlanWord;
  readonly punchline: boolean;
  readonly score: number;
  /** The written-script line that confirmed or directed this moment. */
  readonly script?: string;
}

export const tokenOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
export const framesToSeconds = (frames: number, fps: number): number => Math.round((frames / fps) * 100) / 100;
export const excerpt = (phrase: Phrase): string => phrase.words.map((w) => w.text).join(' ').slice(0, 160);

const gapMs = (a: PlanWord, b: PlanWord, fps: number): number => ((b.fromFrame - a.toFrame) / fps) * 1000;

export function phrasesOf(words: readonly PlanWord[], fps: number): Phrase[] {
  const out: Phrase[] = [];
  let current: PlanWord[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const prev = words[i - 1];
    const sentenceEnd = prev && /[.!?।]$/.test(prev.sourceText);
    if (prev && (gapMs(prev, word, fps) >= 450 || sentenceEnd || current.length >= 18)) {
      out.push({ words: current, pauseBeforeMs: 0, pauseAfterMs: 0 });
      current = [];
    }
    current.push(word);
  }
  if (current.length) out.push({ words: current, pauseBeforeMs: 0, pauseAfterMs: 0 });
  return out.map((phrase, i) => ({
    words: phrase.words,
    pauseBeforeMs: i === 0 ? Infinity : gapMs(out[i - 1]!.words.at(-1)!, phrase.words[0]!, fps),
    pauseAfterMs: i === out.length - 1 ? Infinity : gapMs(phrase.words.at(-1)!, out[i + 1]!.words[0]!, fps),
  }));
}

/** A phrase made of words[from..to] (inclusive) with the real pauses around it. */
export function spanPhrase(words: readonly PlanWord[], from: number, to: number, fps: number): Phrase {
  return {
    words: words.slice(from, to + 1),
    pauseBeforeMs: from === 0 ? Infinity : gapMs(words[from - 1]!, words[from]!, fps),
    pauseAfterMs: to >= words.length - 1 ? Infinity : gapMs(words[to]!, words[to + 1]!, fps),
  };
}

export function matchCue(cue: CueDef, phrase: Phrase): PlanWord | null {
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

export function candidateFor(cue: CueDef, phrase: Phrase, anchor: PlanWord, bonus = 0, script?: string): Candidate {
  const exclaimed = phrase.words.some((w) => /[!?]$/.test(w.sourceText));
  const punchline = phrase.pauseAfterMs >= 700;
  return { cue, phrase, anchor, punchline, score: cue.priority * 10 + (punchline ? 5 : 0) + (exclaimed ? 2 : 0) + bonus, ...(script ? { script } : {}) };
}

export function candidatesOf(phrases: readonly Phrase[]): Candidate[] {
  const out: Candidate[] = [];
  for (const phrase of phrases) {
    for (const cue of CUES) {
      if (cue.needsPauseBeforeMs !== undefined && phrase.pauseBeforeMs < cue.needsPauseBeforeMs) continue;
      const anchor = matchCue(cue, phrase);
      if (!anchor) continue;
      out.push(candidateFor(cue, phrase, anchor));
      break; // one cue per phrase: the strongest is listed first
    }
  }
  return out;
}
