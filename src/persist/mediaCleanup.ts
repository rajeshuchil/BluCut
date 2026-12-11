// Asset reference inventory and cleaning. Solve two things:
// ① When deleting a project, cascade delete assets - but only delete files that are "no longer referenced by other projects" (copied project sharing
// Assets with the same name, reference counting ensures that they are not accidentally killed);
// ② Unowned asset cleaning - test/deleted project files left in /media/uploads/, click "All Project Documents"
// (Including soft deletion, which can be restored and counted as a reference) Find out the reference set and delete it after confirmation.
// Disk deletion goes through DELETE /upload (single segment security name on the server side); IDB media cache is cleared synchronously.
// R2 cloud objects are deliberately not moved: local deletion is reversible (it can still be retrieved when returning to the source).
import { deleteMediaBlob } from './mediaBlobStore';
import { listPacks } from '../plugins/store';
import { listProjectDocIds, listProjects, loadProject, loadRawProject, purgeProject } from './projectStore';
import { listVersions, loadRawVersions } from './versionStore';
import { collectUploadSrcs, rawUploadSrcs } from './projectTransfer';

const MEDIA_PREFIX = '/media/uploads/';

export interface UploadFileInfo {
  name: string;
  bytes: number;
  mtimeMs: number;
}
export interface UnreferencedSourceCandidate extends UploadFileInfo {
  kind: 'unreferenced-source';
  autoDelete: false;
}

/** Disk list (server scans the upload directory; dev has the same API as the desktop). */
export async function listUploadFiles(): Promise<UploadFileInfo[]> {
  const res = await fetch('/upload/list');
  if (!res.ok) throw new Error(`/upload/list → HTTP ${res.status}`);
  const body = (await res.json()) as { files?: UploadFileInfo[] };
  return Array.isArray(body.files) ? body.files : [];
}

/** Union of all references = project document (one ID can be excluded - the deleted project itself is excluded during cascade deletion)
 * ∪ Upload the LUT cube with the extension package installed (the reference is recorded in the shared extension storage, not in the project document. If it is missed, it will be accidentally killed).*/
export async function collectAllUploadRefs(excludeId?: string): Promise<Set<string>> {
  const refs = new Set<string>();
  for (const id of await listProjectDocIds()) {
    if (id === excludeId) continue;
    // Version snapshots reference assets the CURRENT document may have
    // dropped: deleting a clip then cleaning up would otherwise delete the
    // media that restoring a 5-minute-old snapshot still needs.
    for (const version of await listVersions(id)) {
      for (const src of collectUploadSrcs(version.doc)) refs.add(src);
    }
    // Display filtering omits future-version snapshots. Scan their raw records
    // too, just as we do for an unreadable current project document below.
    for (const src of rawUploadSrcs(await loadRawVersions(id))) refs.add(src);
    const doc = await loadProject(id);
    if (doc) {
      for (const src of collectUploadSrcs(doc)) refs.add(src);
      continue;
    }
    // Can't read ≠ No citation. The reason for the migration failure may simply be "This project was written by a newer version of the build"
    // (startingDocument also returns null for version > CURRENT), it's not broken at all. treated as zero reference
    // It will delete all the assets it is using, so it degenerates into scanning the path in the original bytes: it is better to keep more than to delete by mistake.
    for (const src of rawUploadSrcs(await loadRawProject(id))) refs.add(src);
  }
  for (const pack of await listPacks().catch(() => [])) {
    for (const url of Object.values(pack.cubeUrls ?? {})) {
      if (url.startsWith(MEDIA_PREFIX)) refs.add(url);
    }
  }
  return refs;
}

/** Pure function: disk list − reference set = no owner file.*/
export function unreferencedOf(files: UploadFileInfo[], refs: Set<string>): UploadFileInfo[] {
  return files.filter((f) => !refs.has(MEDIA_PREFIX + f.name));
}

/**
 * Extracted speech tracks (`<stem>.asr.ogg|mp3|wav|webm|m4a`) are caches next
 * to their source upload; project documents never reference them directly.
 */
const ASR_CACHE = /^(.+)\.asr\.(?:ogg|mp3|wav|webm|m4a|opus)$/i;

export function asrCacheStem(name: string): string | null {
  return ASR_CACHE.exec(name)?.[1] ?? null;
}

function referencedStems(refs: Set<string>): Set<string> {
  const stems = new Set<string>();
  for (const src of refs) {
    if (!src.startsWith(MEDIA_PREFIX)) continue;
    const name = src.slice(MEDIA_PREFIX.length);
    const dot = name.lastIndexOf('.');
    stems.add(dot > 0 ? name.slice(0, dot) : name);
  }
  return stems;
}

/**
 * Pure: unreferenced files minus ASR caches whose source is still in use.
 * Those were listed as "unreferenced" before, inviting the user to delete a
 * live cache; orphan caches (source gone) stay listed.
 */
export function cleanupCandidatesOf(files: UploadFileInfo[], refs: Set<string>): UploadFileInfo[] {
  const liveStems = referencedStems(refs);
  return unreferencedOf(files, refs).filter((file) => {
    const stem = asrCacheStem(file.name);
    return stem === null || !liveStems.has(stem);
  });
}

/** Pure: ASR caches that belonged to deleted sources and nothing else uses. */
export function orphanAsrCachesFor(
  deletedSrcs: readonly string[],
  files: readonly UploadFileInfo[],
  remainingRefs: Set<string>,
): string[] {
  const deletedStems = referencedStems(new Set(deletedSrcs));
  const liveStems = referencedStems(remainingRefs);
  return files
    .map((file) => file.name)
    .filter((name) => {
      const stem = asrCacheStem(name);
      return stem !== null && deletedStems.has(stem) && !liveStems.has(stem)
        && !remainingRefs.has(MEDIA_PREFIX + name);
    });
}

export interface DiscardUploadDeps {
  collectRefs: () => Promise<Set<string>>;
  deleteFile: (name: string) => Promise<boolean>;
}

/**
 * Remove a just-uploaded duplicate after import resolved it to an existing
 * pool master by SHA-256. Re-checks every project and version first; any
 * reference (or any error) keeps the file.
 */
export async function discardUnreferencedUpload(
  src: string,
  deps: DiscardUploadDeps = { collectRefs: () => collectAllUploadRefs(), deleteFile: deleteUploadFile },
): Promise<boolean> {
  if (!src.startsWith(MEDIA_PREFIX)) return false;
  const name = src.slice(MEDIA_PREFIX.length);
  if (!name || name.includes('/')) return false;
  try {
    const refs = await deps.collectRefs();
    if (refs.has(src)) return false;
    return await deps.deleteFile(name);
  } catch {
    return false;
  }
}

/** Delete an uploaded file (disk + IDB cache). Returns whether the server confirms.*/
export async function deleteUploadFile(name: string): Promise<boolean> {
  const res = await fetch(`/upload?name=${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
  // Only drop the browser cache copy once the server confirms the disk file is
  // gone. Deleting it after a rejected DELETE would remove one of the three
  // fallback layers while the file itself still exists.
  if (res.ok) await deleteMediaBlob(MEDIA_PREFIX + name).catch(() => {});
  return res.ok;
}

export interface CleanupScan {
  orphanDocsPurged: number;
  /** Backward-compatible candidate list used by the existing confirmation dialog. */
  files: UnreferencedSourceCandidate[];
  sourceCandidates: UnreferencedSourceCandidate[];
}

/** Pure decision: which project docs are orphans safe to purge. An empty index
 * while docs exist means the index itself is lost or unreadable (listProjects
 * degrades to [] on any read error) — treating every doc as an orphan then
 * would permanently destroy all projects, so nothing qualifies. */
export function orphanDocIdsToPurge(
  indexedIds: ReadonlySet<string>,
  docIds: readonly string[],
): string[] {
  if (indexedIds.size === 0 && docIds.length > 0) return [];
  return docIds.filter((id) => !indexedIds.has(id));
}

/** Inventory only: orphan project records may be purged, but source uploads are
 * returned as confirmation-required candidates and are never deleted here. */
export async function scanUnreferenced(): Promise<CleanupScan> {
  const indexed = new Set((await listProjects({ includeDeleted: true })).map((m) => m.id));
  let orphanDocsPurged = 0;
  for (const id of orphanDocIdsToPurge(indexed, await listProjectDocIds())) {
    await purgeProject(id);
    orphanDocsPurged += 1;
  }
  const [files, refs] = await Promise.all([listUploadFiles(), collectAllUploadRefs()]);
  const sourceCandidates = cleanupCandidatesOf(files, refs).map((file) => ({
    ...file,
    kind: 'unreferenced-source' as const,
    autoDelete: false as const,
  }));
  return { orphanDocsPurged, files: sourceCandidates, sourceCandidates };
}

/** Delete the project + cascade to delete its exclusive assets (reserved assets that are also referenced by other projects).*/
export async function purgeProjectCascade(id: string): Promise<{ filesDeleted: number }> {
  const doc = await loadProject(id);
  const own = doc ? collectUploadSrcs(doc) : [];
  await purgeProject(id);
  let filesDeleted = 0;
  if (own.length) {
    const refs = await collectAllUploadRefs();
    const deleted: string[] = [];
    for (const src of own) {
      if (refs.has(src)) continue;
      if (await deleteUploadFile(src.slice(MEDIA_PREFIX.length))) {
        filesDeleted += 1;
        deleted.push(src);
      }
    }
    // The extracted speech track of a deleted source is a regenerable cache:
    // remove it too instead of leaving it on disk indefinitely.
    if (deleted.length) {
      const files = await listUploadFiles().catch(() => [] as UploadFileInfo[]);
      for (const name of orphanAsrCachesFor(deleted, files, refs)) {
        if (await deleteUploadFile(name)) filesDeleted += 1;
      }
    }
  }
  return { filesDeleted };
}
