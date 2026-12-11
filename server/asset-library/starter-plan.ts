// Starter collection plan for Hindi gaming-commentary and comedy edits.
// Each entry is a search; candidates still pass full source verification, so
// an entry may legitimately end up with fewer (or zero) approved assets.
import type { LibraryCategory } from '../../shared/asset-library/types.ts';
import type { CommonsFileType } from './sources/wikimedia.ts';

export interface PlanEntry {
  readonly category: LibraryCategory;
  readonly source: 'freesound' | 'commons';
  readonly query: string;
  readonly fileType?: CommonsFileType;
  /** Approved assets wanted from this entry. */
  readonly take: number;
  /** Candidates examined at most (bounds requests per entry). */
  readonly maxAttempts?: number;
  readonly minSeconds?: number;
  readonly maxSeconds?: number;
  readonly tags: readonly string[];
  readonly mood?: readonly string[];
  readonly note?: string;
  /**
   * Case-insensitive pattern a candidate's source id or title must match
   * (e.g. an exact emoji codepoint), so loose search hits cannot be filed
   * under the wrong description. Non-matching candidates are skipped.
   */
  readonly titlePattern?: string;
}

const sfx = (query: string, take: number, tags: string[], mood: string[] = [], maxSeconds = 12): PlanEntry =>
  ({ category: 'sound-effects', source: 'freesound', query, take, maxAttempts: take + 4, maxSeconds, tags, mood });

export const STARTER_PLAN: readonly PlanEntry[] = [
  sfx('whoosh', 3, ['whoosh', 'swoosh', 'transition', 'sfx'], ['energetic']),
  sfx('cartoon boing', 2, ['cartoon', 'boing', 'funny', 'comedy', 'bounce', 'sfx'], ['funny', 'silly']),
  sfx('sad trombone', 1, ['fail', 'mistake', 'disappointment', 'trombone', 'funny', 'sfx'], ['funny', 'sad']),
  sfx('record scratch', 1, ['record scratch', 'awkward', 'stop', 'funny', 'sfx'], ['awkward', 'funny']),
  sfx('crickets', 1, ['crickets', 'awkward', 'silence', 'cringe', 'sfx'], ['awkward'], 20),
  sfx('punch impact', 2, ['punch', 'impact', 'hit', 'dramatic', 'sfx'], ['dramatic']),
  sfx('drum roll', 1, ['drum roll', 'suspense', 'reveal', 'sfx'], ['suspense'], 15),
  sfx('crowd applause cheer', 1, ['applause', 'cheer', 'celebration', 'victory', 'crowd', 'sfx'], ['celebration'], 15),
  sfx('crowd laughter', 1, ['laugh', 'laughter', 'funny', 'crowd', 'comedy', 'sfx'], ['funny'], 15),
  sfx('dramatic sting', 1, ['dramatic', 'sting', 'suspense', 'reveal', 'sfx'], ['dramatic', 'suspense']),
  sfx('glitch', 1, ['glitch', 'digital', 'transition', 'error', 'sfx'], ['tense']),
  sfx('8 bit coin', 1, ['gaming', 'retro', '8bit', 'chiptune', 'coin', 'pickup', 'sfx'], ['playful']),
  sfx('retro game power up', 1, ['gaming', 'retro', 'power up', 'chiptune', 'level up', 'sfx'], ['celebration', 'playful']),
  sfx('game over', 1, ['gaming', 'game over', 'fail', 'lose', 'sfx'], ['sad', 'funny']),
  sfx('explosion', 1, ['explosion', 'boom', 'blast', 'dramatic', 'sfx'], ['dramatic']),
  sfx('wrong answer buzzer', 1, ['buzzer', 'wrong', 'fail', 'mistake', 'error', 'sfx'], ['funny']),
  sfx('correct answer ding', 1, ['ding', 'correct', 'success', 'win', 'sfx'], ['celebration']),
  sfx('gasp', 1, ['gasp', 'shock', 'surprise', 'shocked', 'reaction', 'sfx'], ['shocked']),
  sfx('slide whistle', 1, ['slide whistle', 'cartoon', 'funny', 'fall', 'fail', 'sfx'], ['funny', 'silly']),
  { category: 'background-music', source: 'freesound', query: 'suspense music loop', take: 1, maxAttempts: 6,
    minSeconds: 15, maxSeconds: 600, tags: ['suspense', 'tension', 'music', 'loop', 'background'], mood: ['suspenseful', 'tense'] },
  { category: 'background-music', source: 'freesound', query: 'chiptune loop', take: 1, maxAttempts: 6,
    minSeconds: 15, maxSeconds: 600, tags: ['gaming', 'chiptune', 'retro', 'music', 'loop', 'background'], mood: ['energetic', 'playful'] },
  { category: 'background-music', source: 'freesound', query: 'funny comedy music', take: 1, maxAttempts: 6,
    minSeconds: 15, maxSeconds: 600, tags: ['funny', 'comedy', 'music', 'background', 'quirky'], mood: ['funny', 'playful'] },
  { category: 'background-music', source: 'freesound', query: 'epic action music', take: 1, maxAttempts: 6,
    minSeconds: 15, maxSeconds: 600, tags: ['action', 'epic', 'intense', 'music', 'background'], mood: ['intense', 'energetic'] },
  { category: 'background-music', source: 'commons', fileType: 'audio', query: 'Kevin MacLeod', take: 2, maxAttempts: 6,
    minSeconds: 30, maxSeconds: 600, tags: ['music', 'background', 'instrumental'], mood: [] },
  { category: 'stickers-vfx', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f602', titlePattern: '^File:Twemoji\\d* 1f602\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'laugh', 'funny', 'sticker', 'tears of joy', 'lol'], mood: ['funny'] },
  { category: 'stickers-vfx', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f480', titlePattern: '^File:Twemoji\\d* 1f480\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'skull', 'dead', 'sticker', 'funny', 'i am dead'], mood: ['funny'] },
  { category: 'stickers-vfx', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f525', titlePattern: '^File:Twemoji\\d* 1f525\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'fire', 'lit', 'hype', 'sticker'], mood: ['energetic'] },
  { category: 'stickers-vfx', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f914', titlePattern: '^File:Twemoji\\d* 1f914\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'thinking', 'hmm', 'sticker', 'confused'], mood: ['curious'] },
  { category: 'stickers-vfx', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f92f', titlePattern: '^File:Twemoji\\d* 1f92f\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'mind blown', 'shock', 'shocked', 'sticker', 'surprise'], mood: ['shocked'] },
  { category: 'reaction-images', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f631', titlePattern: '^File:Twemoji\\d* 1f631\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'reaction', 'shock', 'shocked', 'scream', 'fear', 'surprise'], mood: ['shocked', 'scared'] },
  { category: 'reaction-images', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f926', titlePattern: '^File:Twemoji\\d* 1f926\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'reaction', 'facepalm', 'mistake', 'fail', 'disappointment', 'cringe'], mood: ['disappointed'] },
  { category: 'reaction-images', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f62c', titlePattern: '^File:Twemoji\\d* 1f62c\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'reaction', 'awkward', 'cringe', 'grimace', 'oops'], mood: ['awkward'] },
  { category: 'reaction-images', source: 'commons', fileType: 'drawing', query: 'Twemoji 1f614', titlePattern: '^File:Twemoji\\d* 1f614\\.svg$', take: 1, maxAttempts: 4,
    tags: ['emoji', 'reaction', 'sad', 'disappointment', 'pensive'], mood: ['sad', 'disappointed'] },
  { category: 'funny-illustrations', source: 'commons', fileType: 'drawing', query: 'openclipart cartoon surprised', take: 2, maxAttempts: 8,
    tags: ['cartoon', 'illustration', 'surprised', 'funny', 'clipart'], mood: ['funny', 'shocked'] },
  { category: 'funny-illustrations', source: 'commons', fileType: 'drawing', query: 'openclipart cartoon character angry', take: 1, maxAttempts: 6,
    tags: ['cartoon', 'illustration', 'angry', 'funny', 'clipart'], mood: ['angry', 'funny'] },
  { category: 'overlays', source: 'commons', fileType: 'drawing', query: 'speech bubble', take: 2, maxAttempts: 8,
    tags: ['speech bubble', 'comic', 'overlay', 'text', 'callout'], mood: ['funny'] },
  { category: 'overlays', source: 'commons', fileType: 'drawing', query: 'comic explosion burst', take: 1, maxAttempts: 6,
    tags: ['comic', 'burst', 'pow', 'boom', 'overlay', 'impact'], mood: ['dramatic', 'funny'] },
  { category: 'gaming-graphics', source: 'commons', fileType: 'drawing', query: 'game controller icon', take: 2, maxAttempts: 8,
    tags: ['gaming', 'game', 'controller', 'gamepad', 'icon'], mood: ['playful'] },
  { category: 'gaming-graphics', source: 'commons', fileType: 'drawing', query: 'pixel art heart', take: 1, maxAttempts: 6,
    tags: ['gaming', 'pixel', 'retro', '8bit', 'heart', 'health', 'life'], mood: ['playful'] },
  { category: 'stock-video', source: 'commons', fileType: 'video', query: 'cat jumping', take: 1, maxAttempts: 6, maxSeconds: 60,
    tags: ['stock video', 'animal', 'cat', 'funny', 'fail', 'b-roll'], mood: ['funny'] },
  { category: 'stock-video', source: 'commons', fileType: 'video', query: 'fireworks', take: 1, maxAttempts: 6, maxSeconds: 60,
    tags: ['stock video', 'fireworks', 'celebration', 'victory', 'b-roll'], mood: ['celebration'] },
  { category: 'meme-templates', source: 'commons', fileType: 'drawing', query: 'blank comic strip template', take: 1, maxAttempts: 6,
    tags: ['meme template', 'comic', 'blank', 'panels', 'template'], mood: [] },
  { category: 'transitions', source: 'commons', fileType: 'video', query: 'film leader countdown', take: 1, maxAttempts: 6, maxSeconds: 30,
    tags: ['transition', 'countdown', 'film', 'retro', 'intro'], mood: ['dramatic'] },
];
