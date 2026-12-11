// Search index for the local asset library.
//
// Same storage approach as server/storage/fulltext-search.ts (node:sqlite FTS5,
// bm25 ranking, digest-gated incremental indexing), but in its own database
// inside the library (Metadata/library-index.sqlite3) so the index travels
// with the media and never mixes with project chat/transcript search.
//
// Natural-language queries are lowercased, stripped of filler words, expanded
// with an editing/comedy vocabulary (English plus common Hinglish words) and
// matched with OR semantics; bm25 then ranks the hits.
//
// Approved-only is enforced twice: only policy-valid records are indexed, and
// every hit is re-validated from its stored record before it is returned.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isLibraryCategory,
  libraryRecordProblems,
  type LibraryAssetRecord,
  type LibraryAssetType,
  type LibraryCategory,
} from '../../shared/asset-library/types.ts';

export const indexPath = (root: string): string => join(root, 'Metadata', 'library-index.sqlite3');

const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  funny: ['comedy', 'comic', 'humor', 'humour', 'laugh', 'hilarious', 'silly', 'goofy', 'cartoon'],
  laugh: ['laughter', 'laughing', 'giggle', 'funny'],
  reaction: ['react', 'face', 'expression', 'emotion'],
  mistake: ['fail', 'failure', 'oops', 'error', 'blunder', 'wrong', 'clumsy', 'disappointment'],
  fail: ['failure', 'mistake', 'oops', 'lose', 'loss', 'sad', 'trombone'],
  shocked: ['shock', 'surprise', 'surprised', 'astonished', 'gasp', 'wow', 'amazed'],
  surprise: ['surprised', 'shock', 'shocked', 'gasp', 'astonished'],
  dramatic: ['drama', 'suspense', 'tension', 'epic', 'impact', 'boom', 'sting', 'hit', 'intense'],
  suspense: ['suspenseful', 'tension', 'tense', 'thriller', 'mystery', 'dark', 'ominous', 'horror'],
  suspenseful: ['suspense', 'tension', 'tense', 'thriller', 'mystery', 'ominous'],
  celebration: ['celebrate', 'victory', 'win', 'winner', 'cheer', 'cheering', 'applause', 'fanfare', 'party', 'triumph', 'success'],
  victory: ['win', 'winner', 'celebration', 'fanfare', 'triumph', 'success'],
  gaming: ['game', 'gamer', 'videogame', 'arcade', 'retro', 'chiptune', 'pixel', '8bit', 'controller', 'joystick'],
  game: ['gaming', 'videogame', 'arcade', 'retro', 'chiptune', 'pixel'],
  disappointment: ['disappointed', 'sad', 'fail', 'sigh', 'letdown', 'trombone', 'wah', 'frown'],
  awkward: ['cringe', 'embarrassed', 'embarrassing', 'crickets', 'silence', 'uncomfortable', 'nervous'],
  cartoon: ['animation', 'animated', 'toon', 'drawing', 'illustration', 'comic', 'clipart'],
  whoosh: ['swoosh', 'swish', 'swipe', 'woosh', 'transition', 'swoop'],
  transition: ['whoosh', 'swoosh', 'swipe', 'wipe'],
  explosion: ['boom', 'blast', 'explode', 'bang'],
  intense: ['energetic', 'action', 'fast', 'epic', 'driving', 'adrenaline'],
  energetic: ['upbeat', 'energy', 'fast', 'action', 'driving', 'intense'],
  sad: ['sorrow', 'melancholy', 'cry', 'crying', 'disappointment'],
  angry: ['anger', 'rage', 'mad', 'furious'],
  scary: ['horror', 'creepy', 'spooky', 'fear', 'ominous'],
  music: ['song', 'track', 'loop', 'soundtrack', 'bgm', 'instrumental'],
  sfx: ['sound', 'effect'],
  meme: ['reaction', 'funny', 'cartoon'],
  // Hinglish
  hasi: ['laugh', 'funny'], hasna: ['laugh', 'funny'], mazak: ['funny', 'comedy'],
  gussa: ['angry', 'rage'], dukh: ['sad'], udaas: ['sad'], darr: ['scary', 'fear'], dar: ['scary', 'fear'],
  jeet: ['victory', 'win', 'celebration'], haar: ['fail', 'lose'], sharam: ['awkward', 'embarrassed'],
  dhamaka: ['explosion', 'boom'], jhatka: ['shock', 'surprise'],
};

const STOPWORDS = new Set([
  'a', 'an', 'the', 'for', 'of', 'to', 'with', 'and', 'or', 'in', 'on', 'at', 'by', 'from', 'some', 'someone',
  'something', 'find', 'me', 'my', 'suitable', 'good', 'nice', 'please', 'show', 'get', 'give', 'that', 'this',
  'is', 'are', 'be', 'it', 'its', 'like', 'very', 'use', 'using', 'kind', 'type', 'wala', 'wali', 'ka', 'ki', 'ke',
  'section', 'moment', 'situation', 'video',
]);

const CATEGORY_HINTS: ReadonlyArray<[RegExp, LibraryCategory]> = [
  [/\b(music|song|bgm|soundtrack|track|loop)\b/, 'background-music'],
  [/\b(sfx|sound effect|sound|whoosh|boom|impact)\b/, 'sound-effects'],
  [/\b(meme|reaction)\b/, 'reaction-images'],
  [/\b(illustration|cartoon|drawing|clipart)\b/, 'funny-illustrations'],
  [/\b(sticker|emoji|vfx)\b/, 'stickers-vfx'],
  [/\b(overlay|frame|border)\b/, 'overlays'],
  [/\b(stock video|footage|clip|b-roll|broll)\b/, 'stock-video'],
  [/\b(gaming|game|controller|pixel)\b/, 'gaming-graphics'],
];

export function queryTerms(query: string): { terms: string[]; expanded: string[] } {
  const terms = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((term) => term.length > 1 && !STOPWORDS.has(term));
  const expanded = new Set<string>(terms);
  for (const term of terms) for (const synonym of SYNONYMS[term] ?? []) expanded.add(synonym);
  return { terms, expanded: [...expanded] };
}

export function inferredCategories(query: string): LibraryCategory[] {
  const lower = query.toLowerCase();
  return [...new Set(CATEGORY_HINTS.filter(([pattern]) => pattern.test(lower)).map(([, category]) => category))];
}

function durationHint(query: string): { max?: number; min?: number } {
  const lower = query.toLowerCase();
  if (/\b(short|quick|brief|chhota)\b/.test(lower)) return { max: 4 };
  if (/\b(long|full|lamba)\b/.test(lower)) return { min: 60 };
  return {};
}

const digestOf = (record: LibraryAssetRecord): string => createHash('sha256').update(JSON.stringify(record)).digest('hex');

export class LibrarySearchIndex {
  private readonly db: DatabaseSync;

  constructor(root: string) {
    mkdirSync(join(root, 'Metadata'), { recursive: true });
    this.db = new DatabaseSync(indexPath(root));
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, approved INTEGER NOT NULL, record TEXT NOT NULL
    )`);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS assets_fts USING fts5(
      id UNINDEXED, category UNINDEXED, type UNINDEXED, name, description, tags, mood, creator,
      tokenize = 'unicode61 remove_diacritics 2'
    )`);
  }

  close(): void {
    this.db.close();
  }

  /** Incremental sync with the manifest: only changed records are rewritten. */
  sync(records: readonly LibraryAssetRecord[]): { added: number; updated: number; removed: number; skippedInvalid: number; unchanged: number } {
    const stats = { added: 0, updated: 0, removed: 0, skippedInvalid: 0, unchanged: 0 };
    const existing = new Map(
      (this.db.prepare('SELECT id, digest FROM assets').all() as Array<{ id: string; digest: string }>).map((row) => [row.id, row.digest]),
    );
    const keep = new Set<string>();
    this.db.exec('BEGIN');
    try {
      for (const record of records) {
        if (libraryRecordProblems(record).length) {
          stats.skippedInvalid += 1;
          continue;
        }
        keep.add(record.id);
        const digest = digestOf(record);
        const previous = existing.get(record.id);
        if (previous === digest) {
          stats.unchanged += 1;
          continue;
        }
        this.db.prepare('DELETE FROM assets_fts WHERE id = ?').run(record.id);
        this.db.prepare(`INSERT INTO assets (id, digest, approved, record) VALUES (?, ?, 1, ?)
          ON CONFLICT(id) DO UPDATE SET digest = excluded.digest, approved = 1, record = excluded.record`)
          .run(record.id, digest, JSON.stringify(record));
        this.db.prepare(`INSERT INTO assets_fts (id, category, type, name, description, tags, mood, creator)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.id, record.category, record.type,
          `${record.name} ${record.title}`, record.description,
          [...record.tags, record.category.replace(/-/g, ' ')].join(' '), record.mood.join(' '), record.creator,
        );
        if (previous === undefined) stats.added += 1;
        else stats.updated += 1;
      }
      for (const id of existing.keys()) {
        if (keep.has(id)) continue;
        this.db.prepare('DELETE FROM assets WHERE id = ?').run(id);
        this.db.prepare('DELETE FROM assets_fts WHERE id = ?').run(id);
        stats.removed += 1;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return stats;
  }

  get(id: string): LibraryAssetRecord | null {
    const row = this.db.prepare('SELECT record, approved FROM assets WHERE id = ?').get(id) as
      | { record: string; approved: number } | undefined;
    if (!row || row.approved !== 1) return null;
    const record = JSON.parse(row.record) as LibraryAssetRecord;
    return libraryRecordProblems(record).length ? null : record;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM assets WHERE approved = 1').get() as { n: number }).n;
  }

  search(query: string, options: SearchOptions = {}): LibrarySearchHit[] {
    const limit = Math.min(50, Math.max(1, Math.round(options.limit ?? 10)));
    const { expanded } = queryTerms(query);
    const categoryFilter = options.category && isLibraryCategory(options.category) ? options.category : undefined;
    const exclude = new Set(options.excludeIds ?? []);
    const preferred = categoryFilter ? [] : inferredCategories(query);
    const duration = durationHint(query);
    let rows: Array<{ id: string; score: number }>;
    if (expanded.length) {
      const match = `{name description tags mood creator}: (${expanded.map((term) => `"${term.replace(/"/g, '')}"*`).join(' OR ')})`;
      rows = this.db.prepare(`SELECT id, bm25(assets_fts, 0, 0, 0, 4.0, 1.0, 3.0, 2.0, 0.5) AS score
        FROM assets_fts WHERE assets_fts MATCH ? ORDER BY score LIMIT 200`).all(match) as Array<{ id: string; score: number }>;
    } else {
      rows = this.db.prepare('SELECT id, 0 AS score FROM assets ORDER BY id LIMIT 200').all() as Array<{ id: string; score: number }>;
    }
    const hits: LibrarySearchHit[] = [];
    for (const row of rows) {
      if (exclude.has(row.id)) continue;
      const record = this.get(row.id); // re-validated: approved + policy-clean only
      if (!record) continue;
      if (categoryFilter && record.category !== categoryFilter) continue;
      if (options.type && record.type !== options.type) continue;
      let score = -row.score;
      if (preferred.includes(record.category)) score += 5;
      const seconds = record.media.durationSeconds;
      if (seconds !== undefined && duration.max !== undefined && seconds <= duration.max) score += 2;
      if (seconds !== undefined && duration.min !== undefined && seconds >= duration.min) score += 2;
      hits.push(toHit(record, score));
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

export interface SearchOptions {
  readonly limit?: number;
  readonly category?: string;
  readonly type?: LibraryAssetType;
  readonly excludeIds?: readonly string[];
}

export interface LibrarySearchHit {
  readonly id: string;
  readonly title: string;
  readonly category: LibraryCategory;
  readonly type: LibraryAssetType;
  readonly description: string;
  readonly tags: readonly string[];
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly creator: string;
  readonly sourceUrl: string;
  readonly provider: string;
  readonly licence: {
    readonly id: string;
    readonly name: string;
    readonly url: string;
    readonly commercialUse: boolean;
    readonly modification: boolean;
    readonly attributionRequired: boolean;
    readonly attributionText: string;
  };
  readonly verifiedAt: string;
  readonly score: number;
}

function toHit(record: LibraryAssetRecord, score: number): LibrarySearchHit {
  return {
    id: record.id,
    title: record.title,
    category: record.category,
    type: record.type,
    description: record.description.slice(0, 300),
    tags: record.tags.slice(0, 12),
    ...(record.media.durationSeconds !== undefined ? { durationSeconds: Math.round(record.media.durationSeconds * 100) / 100 } : {}),
    ...(record.media.width ? { width: record.media.width } : {}),
    ...(record.media.height ? { height: record.media.height } : {}),
    creator: record.creator,
    sourceUrl: record.source.sourceUrl,
    provider: record.source.provider,
    licence: {
      id: record.licence.id,
      name: record.licence.name,
      url: record.licence.url,
      commercialUse: record.licence.commercialUse,
      modification: record.licence.modification,
      attributionRequired: record.licence.attributionRequired,
      attributionText: record.licence.attributionText,
    },
    verifiedAt: record.verifiedAt,
    score: Math.round(score * 1000) / 1000,
  };
}
