// Written voiceover script ↔ actual voiceover transcript (pure, local, no API).
//
// The script says what the creator MEANT (story, jokes, punchlines, planned
// B-roll/memes); the transcript says what was actually SAID and WHEN. This
// module lines the two up so the planner can use the script for context while
// every time stays the audio's:
//   - parseScript splits the script into sentences and pulls out bracketed
//     directions ([sfx: sad trombone], [meme: facepalm], [broll: map], [zoom],
//     [punchline], [pause]) and # headings (topic changes). Directions are
//     never treated as spoken text.
//   - alignScript matches each sentence, in order, to a run of transcript words
//     with fuzzy token matching (Devanagari or Roman on either side, Hinglish
//     spelling variants, fillers and ad-libs in between). A sentence is
//     "spoken", "paraphrased" or "missing"; missing sentences get no time and
//     must never produce an edit. Transcript stretches no sentence covers are
//     reported as unscripted (ad-libs).
// Nothing here changes the transcript.
import { transliterateWord } from '../../../shared/hinglish/transliterate';

export type DirectionKind = 'sfx' | 'meme' | 'broll' | 'zoom' | 'punchline' | 'pause' | 'music' | 'topic' | 'note';

export interface ScriptDirection {
  readonly kind: DirectionKind;
  /** What the direction asks for ("sad trombone"); may be empty ("[zoom]"). */
  readonly text: string;
}

export interface ScriptSection {
  readonly index: number;
  /** The sentence as written, directions removed. */
  readonly text: string;
  /** Roman-script words (punctuation kept) for cue matching. */
  readonly roman: readonly string[];
  /** Folded tokens for alignment. */
  readonly tokens: readonly string[];
  readonly directions: readonly ScriptDirection[];
}

export type SectionStatus = 'spoken' | 'paraphrased' | 'missing';

export interface AlignedSection extends ScriptSection {
  readonly status: SectionStatus;
  /** Weighted share of the sentence's words found in the recording (0–1). */
  readonly coverage: number;
  /** Positions in the words array given to alignScript (inclusive); absent when missing. */
  readonly fromWord?: number;
  readonly toWord?: number;
  readonly fromFrame?: number;
  readonly toFrame?: number;
}

export interface UnscriptedRun {
  readonly fromWord: number;
  readonly toWord: number;
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly text: string;
}

export interface ScriptAlignment {
  readonly sections: AlignedSection[];
  readonly unscripted: UnscriptedRun[];
  readonly counts: { readonly spoken: number; readonly paraphrased: number; readonly missing: number };
  /** Share of transcript words inside an aligned sentence. */
  readonly transcriptCoverage: number;
  /** Number of transcript words aligned against (guards against a stale alignment). */
  readonly wordCount: number;
}

export interface AlignWord {
  readonly text: string;
  readonly fromFrame: number;
  readonly toFrame: number;
}

// ── parsing ────────────────────────────────────────────────────────────────
const KINDS: ReadonlyArray<readonly [DirectionKind, RegExp]> = [
  ['sfx', /^(sfx|sound effect|sound|fx)\b/i],
  ['meme', /^(meme|reaction|sticker|emoji|gif)\b/i],
  ['broll', /^(b-?roll|cutaway|visual|show|footage)\b/i],
  ['zoom', /^(zoom in|zoom|punch[- ]?in)\b/i],
  ['punchline', /^(punch ?line|joke|laughs?|haha)\b/i],
  ['pause', /^(pause|beat|silence)\b/i],
  ['music', /^(music|bgm)\b/i],
];

export function parseDirection(raw: string): ScriptDirection {
  const body = raw.trim();
  for (const [kind, re] of KINDS) {
    const m = re.exec(body);
    if (m) return { kind, text: body.slice(m[0].length).replace(/^[\s:=\-–—]+/, '').trim() };
  }
  return { kind: 'note', text: body };
}

const DIRECTION = /\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\}/g;
const SPEAKER = /^\s*(?:vo|v\.o\.|voiceover|voice over|narrator|me|host)\s*:\s*/i;

interface Draft { text: string; directions: ScriptDirection[] }

export function parseScript(script: string): ScriptSection[] {
  const drafts: Draft[] = [];
  let pending: ScriptDirection[] = [];
  for (const rawLine of script.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(rawLine);
    if (heading) { pending.push({ kind: 'topic', text: heading[1]!.trim() }); continue; }
    const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(SPEAKER, '');
    const lineDrafts: Draft[] = [];
    const leading: ScriptDirection[] = [];
    const addText = (text: string): void => {
      for (const sentence of text.split(/(?<=[.!?।])\s+/)) {
        const t = sentence.replace(/\s+/g, ' ').trim();
        if (!/[\p{L}\p{N}]/u.test(t)) continue;
        lineDrafts.push({ text: t, directions: lineDrafts.length ? [] : [...pending, ...leading] });
        if (lineDrafts.length === 1) { pending = []; leading.length = 0; }
      }
    };
    let last = 0;
    for (const m of line.matchAll(DIRECTION)) {
      addText(line.slice(last, m.index));
      last = m.index! + m[0].length;
      const direction = parseDirection(m[1] ?? m[2] ?? m[3] ?? '');
      if (lineDrafts.length) lineDrafts.at(-1)!.directions.push(direction);
      else leading.push(direction);
    }
    addText(line.slice(last));
    if (lineDrafts.length) drafts.push(...lineDrafts);
    else if (leading.length) {
      // A direction-only line belongs to the sentence before it (or the next one at the top).
      if (drafts.length && !pending.length) drafts.at(-1)!.directions.push(...leading);
      else pending.push(...leading);
    }
  }
  if (pending.length && drafts.length) drafts.at(-1)!.directions.push(...pending);
  return drafts.map((d, index) => {
    const words = d.text.split(/\s+/).filter(Boolean);
    const roman = words.map((w) => transliterateWord(w));
    return { index, text: d.text, roman, tokens: roman.map(foldToken).filter(Boolean), directions: d.directions };
  });
}

// ── matching ───────────────────────────────────────────────────────────────
/** Normalises a word so Hinglish spelling variants compare equal (kyaa/kya, toh/to, woh/vo). */
export function foldToken(word: string): string {
  let t = transliterateWord(word).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
  t = t.replace(/ph/g, 'f').replace(/w/g, 'v').replace(/z/g, 'j').replace(/q/g, 'k').replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/(.)\1+/g, '$1');
  return t.length > 2 ? t.replace(/h$/, '') : t;
}

function withinDistance(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, row[j]!);
    }
    if (best > max) return false;
    prev = row;
  }
  return prev[b.length]! <= max;
}

export function similarTokens(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n < 4) return false;
  return withinDistance(a, b, n >= 7 ? 2 : 1);
}

const STOP = new Set(['hai', 'hain', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein', 'main', 'to', 'ye', 'vo', 'aur', 'bhi', 'hi', 'na',
  'the', 'a', 'an', 'and', 'is', 'of', 'in', 'it', 'i', 'you', 'ek', 'tha', 'thi', 'ho', 'kar', 'par', 'so', 'that', 'this', 'ab', 'jo'].map(foldToken));
const weight = (token: string): number => (STOP.has(token) ? 0.3 : 1);

const MAX_SKIP = 3;
const CANDIDATES_PER_LINE = 8;

interface Match { readonly first: number; readonly last: number; readonly covered: number; readonly hits: number; readonly contentHits: number }
interface Found extends Match { readonly coverage: number; readonly status: Exclude<SectionStatus, 'missing'> }

function matchFrom(start: number, tokens: readonly string[], spoken: readonly string[], same: (a: string, b: string) => boolean): Match | null {
  let j = start;
  let first = -1;
  let last = -1;
  let covered = 0;
  let hits = 0;
  let contentHits = 0;
  for (const token of tokens) {
    for (let s = 0; s <= MAX_SKIP && j + s < spoken.length; s += 1) {
      if (!same(spoken[j + s]!, token)) continue;
      if (first < 0) first = j + s;
      last = j + s;
      j = j + s + 1;
      covered += weight(token);
      hits += 1;
      if (!STOP.has(token)) contentHits += 1;
      break;
    }
  }
  return first < 0 ? null : { first, last, covered, hits, contentHits };
}

/** Where one sentence could have been spoken: its best few in-order matches anywhere in the recording. */
function lineCandidates(section: ScriptSection, spoken: readonly string[], positions: (token: string) => readonly number[], same: (a: string, b: string) => boolean): Found[] {
  const total = section.tokens.reduce((sum, t) => sum + weight(t), 0);
  if (total <= 0) return [];
  const head = section.tokens.slice(0, 6).map((t, k) => [t, k] as const);
  const content = head.filter(([t]) => !STOP.has(t));
  const starts = new Set<number>();
  for (const [token, k] of content.length ? content : head) {
    // Try each start from the anchor word back to where the line would begin, so a
    // reworded line also has candidates that do not reach into the previous line.
    for (const pos of positions(token)) for (let back = 0; back <= k; back += 1) starts.add(Math.max(0, pos - back));
  }
  const short = section.tokens.length <= 2;
  const byFirst = new Map<number, Found>();
  for (const start of starts) {
    const m = matchFrom(start, section.tokens, spoken, same);
    if (!m || m.hits / (m.last - m.first + 1) < 0.45) continue;
    const coverage = Math.round((m.covered / total) * 100) / 100;
    const status: Found['status'] | null = short ? (coverage >= 1 ? 'spoken' : null)
      : coverage >= 0.6 ? 'spoken'
        : coverage >= 0.35 && m.hits >= 2 && m.contentHits >= 1 ? 'paraphrased' : null;
    if (!status) continue;
    const prev = byFirst.get(m.first);
    if (!prev || prev.covered < m.covered) byFirst.set(m.first, { ...m, coverage, status });
  }
  return [...byFirst.values()].sort((a, b) => b.covered - a.covered || a.first - b.first).slice(0, CANDIDATES_PER_LINE);
}

/**
 * Global in-order alignment: choose for every line one candidate or "missing"
 * so that chosen spans never overlap or go backwards and the script words they
 * explain are maximal (a small cost per skipped recorded word keeps lines near
 * each other). A stray partial match therefore cannot push later lines aside.
 */
export function alignScript(sections: readonly ScriptSection[], words: readonly AlignWord[]): ScriptAlignment {
  const spoken = words.map((w) => foldToken(w.text));
  const index = new Map<string, number[]>();
  spoken.forEach((t, i) => { if (t) (index.get(t) ?? index.set(t, []).get(t)!).push(i); });
  const vocabulary = [...index.keys()];
  const sameCache = new Map<string, boolean>();
  const same = (a: string, b: string): boolean => {
    if (a === b) return true;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    let hit = sameCache.get(key);
    if (hit === undefined) { hit = similarTokens(a, b); sameCache.set(key, hit); }
    return hit;
  };
  const positionCache = new Map<string, number[]>();
  const positions = (token: string): readonly number[] => {
    let list = positionCache.get(token);
    if (!list) {
      list = vocabulary.filter((v) => same(v, token)).flatMap((v) => index.get(v)!);
      positionCache.set(token, list);
    }
    return list;
  };

  interface State { readonly end: number; readonly score: number; readonly prev: number; readonly line: number; readonly found: Found | null }
  const states: State[] = [{ end: -1, score: 0, prev: -1, line: -1, found: null }];
  sections.forEach((section, line) => {
    const fresh: State[] = [];
    for (const c of lineCandidates(section, spoken, positions, same)) {
      let best = -Infinity;
      let from = -1;
      for (let s = 0; s < states.length; s += 1) {
        const st = states[s]!;
        if (st.end >= c.first) continue;
        const value = st.score + c.covered - Math.min(1.5, (c.first - st.end - 1) * 0.004);
        if (value > best) { best = value; from = s; }
      }
      if (from >= 0) fresh.push({ end: c.last, score: best, prev: from, line, found: c });
    }
    states.push(...fresh);
  });
  const chosen = new Map<number, Found>();
  let at = states.reduce((bestIdx, st, i) => (st.score > states[bestIdx]!.score ? i : bestIdx), 0);
  while (at > 0) {
    const st = states[at]!;
    if (st.found) chosen.set(st.line, st.found);
    at = st.prev;
  }
  const out: AlignedSection[] = sections.map((section, line) => {
    const found = chosen.get(line);
    return found
      ? { ...section, status: found.status, coverage: found.coverage, fromWord: found.first, toWord: found.last, fromFrame: words[found.first]!.fromFrame, toFrame: words[found.last]!.toFrame }
      : { ...section, status: 'missing' as const, coverage: 0 };
  });

  const covered = new Array<boolean>(words.length).fill(false);
  for (const s of out) if (s.fromWord !== undefined) for (let i = s.fromWord; i <= s.toWord!; i += 1) covered[i] = true;
  const unscripted: UnscriptedRun[] = [];
  for (let i = 0; i < words.length;) {
    if (covered[i]) { i += 1; continue; }
    let j = i;
    while (j + 1 < words.length && !covered[j + 1]) j += 1;
    if (j - i + 1 >= 3) {
      unscripted.push({ fromWord: i, toWord: j, fromFrame: words[i]!.fromFrame, toFrame: words[j]!.toFrame, text: words.slice(i, j + 1).map((w) => w.text).join(' ').slice(0, 200) });
    }
    i = j + 1;
  }
  const count = (status: SectionStatus): number => out.filter((s) => s.status === status).length;
  return {
    sections: out,
    unscripted,
    counts: { spoken: count('spoken'), paraphrased: count('paraphrased'), missing: count('missing') },
    transcriptCoverage: words.length ? Math.round((covered.filter(Boolean).length / words.length) * 100) / 100 : 0,
    wordCount: words.length,
  };
}
