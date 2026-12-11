// Import approved library assets into a project's media pool.
//
// Only manifest ids are accepted (never paths or URLs). Each id must resolve to
// an approved, policy-clean record whose file is inside the library and whose
// bytes still match the recorded SHA-256. The file is then registered through
// the same reference-in-place importer the watched-folder and agent path
// imports use (server/directory-watch-import.ts), so nothing is copied, and the
// licence provenance is returned with every imported file.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DirectoryImportedFile } from '../../shared/directory-import.ts';
import { provenanceOf, type LibraryAssetProvenance } from '../../shared/asset-library/types.ts';
import {
  canonicalCurrentUploadDirectory,
  importDirectoryCandidate,
  type DirectoryCandidateRequest,
} from '../directory-watch-import.ts';
import type { AssetLibrary } from './service.ts';

export const MAX_LIBRARY_IMPORT_IDS = 20;

export interface LibraryImportRequest {
  readonly ids: readonly string[];
  readonly projectId: string;
  readonly knownHashes: readonly string[];
}

export interface LibraryImportResult {
  readonly imported: ReadonlyArray<{ file: Omit<DirectoryImportedFile, 'importId'>; provenance: LibraryAssetProvenance }>;
  readonly duplicates: ReadonlyArray<{ id: string; provenance: LibraryAssetProvenance }>;
  readonly errors: ReadonlyArray<{ id: string; error: string }>;
}

export interface LibraryImportDeps {
  readonly importCandidate: typeof importDirectoryCandidate;
  readonly uploadDirectory: () => Promise<string>;
}

const DEFAULT_DEPS: LibraryImportDeps = {
  importCandidate: importDirectoryCandidate,
  uploadDirectory: canonicalCurrentUploadDirectory,
};

export async function importLibraryAssets(
  library: AssetLibrary,
  request: LibraryImportRequest,
  deps: LibraryImportDeps = DEFAULT_DEPS,
): Promise<LibraryImportResult> {
  const imported: Array<LibraryImportResult['imported'][number]> = [];
  const duplicates: Array<LibraryImportResult['duplicates'][number]> = [];
  const errors: Array<{ id: string; error: string }> = [];
  const knownHashes = new Set(request.knownHashes);
  const pinnedUploadDirectory = await deps.uploadDirectory();
  for (const id of [...new Set(request.ids)].slice(0, MAX_LIBRARY_IMPORT_IDS)) {
    const record = library.get(id);
    if (!record) {
      errors.push({ id, error: 'not an approved library asset (unknown id, or it failed licence re-validation)' });
      continue;
    }
    const path = library.filePath(record);
    if (!path) {
      errors.push({ id, error: 'the asset file is missing from the library (drive unmounted or file moved)' });
      continue;
    }
    const sha256 = createHash('sha256').update(await readFile(path)).digest('hex');
    if (sha256 !== record.file.sha256) {
      errors.push({ id, error: 'the file on disk no longer matches the verified download; re-verify before use' });
      continue;
    }
    const provenance = provenanceOf(record);
    const candidate: DirectoryCandidateRequest = {
      sourcePath: path,
      root: dirname(path),
      name: record.name,
      pinnedUploadDirectory,
      knownHashes,
      cancelled: () => false,
      signal: new AbortController().signal,
    };
    try {
      const result = await deps.importCandidate(candidate);
      if (result.status === 'imported') {
        imported.push({ file: result.prepared.file, provenance });
        knownHashes.add(result.prepared.file.contentHash);
      } else if (result.status === 'duplicate') {
        duplicates.push({ id, provenance });
      } else if (result.status === 'unsupported') {
        errors.push({ id, error: 'the media type is not supported by the editor' });
      } else {
        errors.push({ id, error: 'import failed and can be retried' });
      }
    } catch (error) {
      errors.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { imported, duplicates, errors };
}
