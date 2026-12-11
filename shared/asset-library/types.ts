// Records of the local asset library. The manifest (Metadata/asset-manifest.json)
// is the source of truth; the search index is derived from it and rebuildable.
import {
  APPROVED_LICENCES,
  LICENCE_POLICY_VERSION,
  type ApprovedLicenceId,
} from './licence-policy.ts';

export const LIBRARY_CATEGORIES = {
  'reaction-images': { folder: 'Memes/Reaction-Images', label: 'Reaction images' },
  'funny-illustrations': { folder: 'Memes/Funny-Illustrations', label: 'Funny illustrations' },
  'meme-templates': { folder: 'Memes/Meme-Templates', label: 'Licensed meme templates' },
  'sound-effects': { folder: 'Audio/Sound-Effects', label: 'Sound effects' },
  'background-music': { folder: 'Audio/Background-Music', label: 'Background music' },
  'transitions': { folder: 'Visual-Assets/Transitions', label: 'Transitions' },
  'overlays': { folder: 'Visual-Assets/Overlays', label: 'Overlays' },
  'stickers-vfx': { folder: 'Visual-Assets/Stickers-VFX', label: 'Stickers and visual effects' },
  'stock-video': { folder: 'Stock-Video', label: 'Stock video clips' },
  'gaming-graphics': { folder: 'Visual-Assets/Gaming-Graphics', label: 'Gaming-related graphics' },
} as const;

export type LibraryCategory = keyof typeof LIBRARY_CATEGORIES;
export const LIBRARY_CATEGORY_IDS = Object.keys(LIBRARY_CATEGORIES) as LibraryCategory[];

export function isLibraryCategory(value: unknown): value is LibraryCategory {
  return typeof value === 'string' && Object.hasOwn(LIBRARY_CATEGORIES, value);
}

export type LibraryAssetType = 'image' | 'gif' | 'video' | 'audio';
export type LibraryProvider = 'freesound' | 'wikimedia-commons' | 'pexels' | 'pixabay' | 'unsplash';

export interface LibraryAssetLicence {
  readonly id: ApprovedLicenceId;
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly commercialUse: boolean;
  readonly modification: boolean;
  readonly attributionRequired: boolean;
  readonly attributionText: string;
  readonly conditions: readonly string[];
  readonly publicDomainBasis?: string;
}

export interface LibraryAssetRecord {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly type: LibraryAssetType;
  readonly category: LibraryCategory;
  readonly description: string;
  readonly tags: readonly string[];
  readonly mood: readonly string[];
  readonly file: {
    /** Path relative to the library root, POSIX separators. */
    readonly relativePath: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mime: string;
  };
  readonly media: {
    readonly durationSeconds?: number;
    readonly width?: number;
    readonly height?: number;
    readonly fps?: number;
    readonly videoCodec?: string;
    readonly audioCodec?: string;
    readonly sampleRate?: number;
    readonly channels?: number;
  };
  readonly thumbnail?: string;
  readonly source: {
    readonly provider: LibraryProvider;
    readonly discoveredVia: 'openverse' | 'direct-api' | 'fixture';
    readonly sourceId: string;
    readonly sourceUrl: string;
    readonly downloadUrl: string;
  };
  readonly creator: string;
  readonly licence: LibraryAssetLicence;
  readonly downloadedAt: string;
  readonly verifiedAt: string;
  readonly verification: {
    readonly status: 'approved';
    readonly method: string;
    readonly policyVersion: string;
    /** Raw licence facts seen at the source, kept as evidence. */
    readonly evidence: Readonly<Record<string, string>>;
  };
}

export interface LibraryManifest {
  readonly version: 1;
  readonly policyVersion: string;
  readonly updatedAt: string;
  readonly assets: readonly LibraryAssetRecord[];
}

/** The provenance stamped on a project media asset imported from the library. */
export interface LibraryAssetProvenance {
  readonly libraryAssetId: string;
  readonly title: string;
  readonly creator: string;
  readonly provider: LibraryProvider;
  readonly sourceUrl: string;
  readonly licenceId: ApprovedLicenceId;
  readonly licenceName: string;
  readonly licenceUrl: string;
  readonly attributionRequired: boolean;
  readonly attributionText: string;
  readonly verifiedAt: string;
}

export function provenanceOf(record: LibraryAssetRecord): LibraryAssetProvenance {
  return {
    libraryAssetId: record.id,
    title: record.title,
    creator: record.creator,
    provider: record.source.provider,
    sourceUrl: record.source.sourceUrl,
    licenceId: record.licence.id,
    licenceName: record.licence.name,
    licenceUrl: record.licence.url,
    attributionRequired: record.licence.attributionRequired,
    attributionText: record.licence.attributionText,
    verifiedAt: record.verifiedAt,
  };
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isoDate = (value: unknown): boolean => nonEmpty(value) && !Number.isNaN(Date.parse(value));
const httpsUrl = (value: unknown): boolean => {
  if (!nonEmpty(value)) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * Re-check one record against the licence policy and the required-metadata
 * rules. Returns the problems; an empty list means the record may be used.
 * Run at index, search and import time, not only at download time.
 */
export function libraryRecordProblems(record: unknown): string[] {
  const problems: string[] = [];
  if (!record || typeof record !== 'object') return ['record is not an object'];
  const r = record as Partial<LibraryAssetRecord>;
  if (!nonEmpty(r.id) || !/^[a-z0-9][a-z0-9-]{2,120}$/.test(r.id)) problems.push('id is missing or malformed');
  if (!nonEmpty(r.name)) problems.push('name is missing');
  if (!nonEmpty(r.title)) problems.push('title is missing');
  if (!['image', 'gif', 'video', 'audio'].includes(r.type as string)) problems.push('type is missing or unsupported');
  if (!isLibraryCategory(r.category)) problems.push('category is missing or unknown');
  if (!nonEmpty(r.creator)) problems.push('creator is missing');
  if (!r.file || !nonEmpty(r.file.relativePath) || !/^[0-9a-f]{64}$/.test(r.file.sha256 ?? '')) {
    problems.push('file path or sha256 is missing');
  } else if (r.file.relativePath.startsWith('/') || r.file.relativePath.split('/').includes('..')) {
    problems.push('file path escapes the library');
  }
  if (!r.source || !httpsUrl(r.source.sourceUrl) || !nonEmpty(r.source.provider) || !nonEmpty(r.source.sourceId)) {
    problems.push('source URL, provider or id is missing');
  }
  if (!isoDate(r.downloadedAt)) problems.push('download date is missing');
  if (!isoDate(r.verifiedAt)) problems.push('verification date is missing');
  if (r.verification?.status !== 'approved') problems.push('verification status is not approved');
  if (!nonEmpty(r.verification?.method)) problems.push('verification method is missing');
  const licence = r.licence;
  const terms = licence && Object.hasOwn(APPROVED_LICENCES, licence.id) ? APPROVED_LICENCES[licence.id] : undefined;
  if (!licence || !terms) {
    problems.push('licence is missing or not approved by policy');
  } else {
    if (licence.name !== terms.name || licence.version !== terms.version || licence.url !== terms.url) {
      problems.push('licence name, version or URL does not match the approved licence');
    }
    if (licence.commercialUse !== true) problems.push('commercial use is not permitted');
    if (licence.modification !== true) problems.push('modification is not permitted');
    if (licence.attributionRequired !== terms.attributionRequired) problems.push('attribution requirement does not match the licence');
    if (!nonEmpty(licence.attributionText)) problems.push('attribution text is missing');
    if (terms.attributionRequired && licence.attributionText && !licence.attributionText.includes(terms.url)) {
      problems.push('attribution text does not name the licence URL');
    }
    if (terms.id === 'PUBLIC-DOMAIN' && !nonEmpty(licence.publicDomainBasis)) problems.push('public-domain basis is missing');
  }
  return problems;
}

export function emptyManifest(now = new Date()): LibraryManifest {
  return { version: 1, policyVersion: LICENCE_POLICY_VERSION, updatedAt: now.toISOString(), assets: [] };
}
