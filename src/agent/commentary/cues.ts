// Cue vocabulary for the commentary planner (plan.ts): which spoken words
// mark a joke, fail, win, shock, etc., and which library assets may answer them.
import type { LibraryCategory } from '../../../shared/asset-library/types';

export interface CueDef {
  readonly id: string;
  readonly label: string;
  readonly terms: readonly string[];
  /** Cue only counts at a phrase start after a real pause (dramatic beat / topic change). */
  readonly needsPauseBeforeMs?: number;
  readonly priority: number;
  readonly sfx?: { readonly query: string; readonly gate: readonly string[] };
  readonly visual?: { readonly query: string; readonly gate: readonly string[]; readonly categories: readonly LibraryCategory[] };
  readonly zoom?: boolean;
}

// Roman-script Hinglish + English cue vocabulary. Terms match whole words
// (multi-word terms as whole phrases) in the transliterated voiceover.
export const CUES: readonly CueDef[] = [
  {
    id: 'fail', label: 'mistake / fail', priority: 3, zoom: true,
    terms: ['galti', 'galat', 'fail', 'failed', 'noob', 'oops', 'khatam', 'barbaad', 'bekaar', 'haar', 'haara', 'haar gaya',
      'mar gaya', 'mar gya', 'mara', 'mistake', 'wrong', 'ruined', 'game over', 'kaam se gaya', 'gadbad', 'bura'],
    sfx: { query: 'sad trombone fail wrong buzzer', gate: ['fail', 'trombone', 'wrong', 'buzzer', 'mistake', 'disappointment', 'game over', 'lose'] },
    visual: { query: 'facepalm cringe disappointment grimace', gate: ['facepalm', 'cringe', 'grimace', 'disappointment', 'pensive', 'oops', 'mistake', 'fail', 'sad'], categories: ['reaction-images', 'stickers-vfx'] },
  },
  {
    id: 'shock', label: 'shock / surprise', priority: 2, zoom: true,
    terms: ['kyaa', 'kya kya', 'what', 'omg', 'arey', 'arre', 'abey', 'abe', 'oh no', 'pagal', 'unbelievable', 'seriously',
      'bhai sahab', 'bhaisaab', 'hadd', 'kamaal', 'shocked', 'impossible', 'wtf'],
    sfx: { query: 'gasp shock surprise', gate: ['gasp', 'shock', 'surprise', 'shocked'] },
    visual: { query: 'shocked screaming mind blown', gate: ['shock', 'shocked', 'surprise', 'scream', 'mind blown', 'fear'], categories: ['reaction-images', 'stickers-vfx'] },
  },
  {
    id: 'win', label: 'win / celebration', priority: 2, zoom: true,
    terms: ['jeet', 'jeeta', 'jeet gaya', 'jit', 'win', 'won', 'victory', 'gg', 'finally', 'lets go', "let's go", 'maza aa gaya',
      'mazaa', 'op', 'boss', 'legend', 'clutch', 'champion', 'badhiya', 'zabardast', 'shandaar', 'level up'],
    sfx: { query: 'crowd cheering celebration victory power up', gate: ['cheer', 'celebration', 'victory', 'win', 'applause', 'power up', 'level up', 'success'] },
    visual: { query: 'fire trophy celebration hype', gate: ['fire', 'hype', 'lit', 'trophy', 'celebration', 'victory'], categories: ['stickers-vfx', 'gaming-graphics'] },
  },
  {
    id: 'laugh', label: 'joke / laugh', priority: 2,
    terms: ['haha', 'hahaha', 'hahahaha', 'lol', 'lmao', 'hasi', 'hass', 'mazaak', 'mazak', 'joke', 'comedy', 'funny'],
    sfx: { query: 'crowd laughter funny cartoon boing', gate: ['laugh', 'laughter', 'funny', 'comedy', 'boing', 'cartoon'] },
    visual: { query: 'laughing tears of joy lol', gate: ['laugh', 'tears of joy', 'lol', 'funny'], categories: ['stickers-vfx', 'reaction-images'] },
  },
  {
    id: 'awkward', label: 'awkward / cringe', priority: 2,
    terms: ['awkward', 'cringe', 'sharam', 'sharmindgi', 'chup', 'crickets', 'embarrassing', 'ajeeb', 'silence'],
    sfx: { query: 'crickets awkward silence', gate: ['crickets', 'awkward', 'silence', 'cringe'] },
    visual: { query: 'grimacing awkward cringe', gate: ['awkward', 'cringe', 'grimace', 'oops'], categories: ['reaction-images', 'stickers-vfx'] },
  },
  {
    id: 'sarcasm', label: 'sarcastic remark', priority: 2,
    terms: ['waah', 'wah', 'kya baat hai', 'bilkul', 'obviously', 'genius', 'great job', 'very nice', 'shabash', 'bahut badhiya'],
    sfx: { query: 'record scratch', gate: ['record scratch', 'awkward', 'stop'] },
    visual: { query: 'thinking hmm suspicious', gate: ['thinking', 'hmm', 'confused', 'suspicious'], categories: ['stickers-vfx', 'reaction-images'] },
  },
  {
    id: 'dramatic', label: 'dramatic turn', priority: 1, needsPauseBeforeMs: 600,
    terms: ['lekin', 'but', 'achanak', 'suddenly', 'tabhi', 'wait', 'ruko', 'phir kya hua', 'aur phir', 'twist', 'boss fight'],
    sfx: { query: 'dramatic sting drum roll impact', gate: ['dramatic', 'sting', 'suspense', 'drum roll', 'reveal', 'impact'] },
  },
  {
    id: 'topic', label: 'topic change', priority: 1, needsPauseBeforeMs: 1500,
    terms: ['ab', 'chalo', 'toh', 'so', 'next', 'aage', 'dusra', 'okay', 'ok', 'anyway'],
    sfx: { query: 'whoosh swoosh transition', gate: ['whoosh', 'swoosh', 'transition', 'swipe'] },
  },
  {
    id: 'gaming', label: 'game moment', priority: 1,
    terms: ['coin', 'power up', 'headshot', 'kill', 'respawn', 'boss', 'loot', 'xp', 'checkpoint'],
    sfx: { query: 'retro game coin power up 8 bit', gate: ['gaming', 'retro', 'chiptune', '8bit', 'coin', 'power up', 'pickup'] },
  },
];
