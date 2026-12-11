// Library service: one place that resolves the location, reads the manifest,
// keeps the search index in sync, and answers search/get for the HTTP routes,
// the CLI and the agent tools.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { LibraryAssetRecord } from '../../shared/asset-library/types.ts';
import { resolveLibraryLocation, type LibraryLocation, type LibraryLocationDeps } from './location.ts';
import { readManifest } from './manifest.ts';
import { LibrarySearchIndex, type LibrarySearchHit, type SearchOptions } from './search-index.ts';

export interface LibraryStatus {
  readonly root: string;
  readonly source: LibraryLocation['source'];
  readonly usingFallback: boolean;
  readonly preferredPath: string;
  readonly preferredUnavailableReason?: string;
  readonly approvedAssets: number;
  readonly invalidManifestRecords: ReadonlyArray<{ id: string; problems: string[] }>;
  readonly indexSync: ReturnType<LibrarySearchIndex['sync']>;
}

export class AssetLibrary {
  readonly location: LibraryLocation;
  private readonly index: LibrarySearchIndex;
  private lastSync: ReturnType<LibrarySearchIndex['sync']> = { added: 0, updated: 0, removed: 0, skippedInvalid: 0, unchanged: 0 };
  private invalid: ReadonlyArray<{ id: string; problems: string[] }> = [];
  private manifestMtime = -1;

  constructor(deps?: LibraryLocationDeps) {
    this.location = resolveLibraryLocation(deps);
    this.index = new LibrarySearchIndex(this.location.root);
    this.refresh();
  }

  get root(): string {
    return this.location.root;
  }

  /** Re-sync the index when the manifest changed on disk (incremental). */
  refresh(force = false): void {
    const path = join(this.root, 'Metadata', 'asset-manifest.json');
    const mtime = existsSync(path) ? statSync(path).mtimeMs : 0;
    if (!force && mtime === this.manifestMtime) return;
    const { manifest, invalid } = readManifest(this.root);
    this.invalid = invalid;
    this.lastSync = this.index.sync(manifest.assets);
    this.manifestMtime = mtime;
  }

  status(): LibraryStatus {
    this.refresh();
    const preferred = this.location.checks.find((check) => check.path === this.location.preferredPath);
    return {
      root: this.root,
      source: this.location.source,
      usingFallback: this.location.usingFallback,
      preferredPath: this.location.preferredPath,
      ...(preferred && !preferred.usable && preferred.reason ? { preferredUnavailableReason: preferred.reason } : {}),
      approvedAssets: this.index.count(),
      invalidManifestRecords: this.invalid,
      indexSync: this.lastSync,
    };
  }

  search(query: string, options: SearchOptions = {}): LibrarySearchHit[] {
    this.refresh();
    return this.index.search(query, options);
  }

  /** An approved, policy-clean record, or null. */
  get(id: string): LibraryAssetRecord | null {
    this.refresh();
    return this.index.get(id);
  }

  /**
   * The absolute path of an approved asset's file, confined to the library
   * root (symlinks resolved), or null when missing or outside the library.
   */
  filePath(record: LibraryAssetRecord): string | null {
    const candidate = resolve(this.root, record.file.relativePath);
    if (!existsSync(candidate)) return null;
    const real = realpathSync(candidate);
    const rootReal = realpathSync(this.root);
    const rel = relative(rootReal, real);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(rootReal, rel) !== real) return null;
    return real;
  }

  thumbnailPath(record: LibraryAssetRecord): string | null {
    if (!record.thumbnail) return null;
    const candidate = resolve(this.root, record.thumbnail);
    return candidate.startsWith(resolve(this.root, 'Metadata', 'thumbs') + sep) && existsSync(candidate) ? candidate : null;
  }

  close(): void {
    this.index.close();
  }
}

let shared: AssetLibrary | null = null;

/** Process-wide library for the HTTP routes; resolved lazily on first use. */
export function sharedAssetLibrary(): AssetLibrary {
  shared ??= new AssetLibrary();
  return shared;
}

export function resetSharedAssetLibraryForTests(): void {
  shared?.close();
  shared = null;
}
