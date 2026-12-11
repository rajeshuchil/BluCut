// Approved-asset manifest, rejection log and attribution file.
//
// Metadata/asset-manifest.json holds approved assets only. Every rejection is
// appended to Metadata/rejected-assets.jsonl with its reason so licence
// decisions stay auditable. Metadata/attribution/ATTRIBUTION.md is regenerated
// from the manifest after every change.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LICENCE_POLICY_VERSION } from '../../shared/asset-library/licence-policy.ts';
import {
  emptyManifest,
  LIBRARY_CATEGORIES,
  libraryRecordProblems,
  type LibraryAssetRecord,
  type LibraryManifest,
} from '../../shared/asset-library/types.ts';

export const manifestPath = (root: string): string => join(root, 'Metadata', 'asset-manifest.json');
export const rejectedLogPath = (root: string): string => join(root, 'Metadata', 'rejected-assets.jsonl');
export const attributionPath = (root: string): string => join(root, 'Metadata', 'attribution', 'ATTRIBUTION.md');

export interface ManifestRead {
  readonly manifest: LibraryManifest;
  /** Records present in the file but failing policy or metadata checks. */
  readonly invalid: ReadonlyArray<{ id: string; problems: string[] }>;
}

/** Read the manifest; records failing the policy are reported and dropped. */
export function readManifest(root: string): ManifestRead {
  const path = manifestPath(root);
  if (!existsSync(path)) return { manifest: emptyManifest(), invalid: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LibraryManifest>;
  const raw = Array.isArray(parsed.assets) ? parsed.assets : [];
  const assets: LibraryAssetRecord[] = [];
  const invalid: Array<{ id: string; problems: string[] }> = [];
  for (const record of raw) {
    const problems = libraryRecordProblems(record);
    if (problems.length) invalid.push({ id: String((record as { id?: unknown })?.id ?? '?'), problems });
    else assets.push(record as LibraryAssetRecord);
  }
  return {
    manifest: {
      version: 1,
      policyVersion: typeof parsed.policyVersion === 'string' ? parsed.policyVersion : LICENCE_POLICY_VERSION,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      assets,
    },
    invalid,
  };
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

export function writeManifest(root: string, assets: readonly LibraryAssetRecord[]): LibraryManifest {
  for (const record of assets) {
    const problems = libraryRecordProblems(record);
    if (problems.length) throw new Error(`refusing to write invalid record ${record.id}: ${problems.join('; ')}`);
  }
  const sorted = [...assets].sort((a, b) => a.id.localeCompare(b.id));
  const manifest: LibraryManifest = {
    version: 1,
    policyVersion: LICENCE_POLICY_VERSION,
    updatedAt: new Date().toISOString(),
    assets: sorted,
  };
  atomicWrite(manifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`);
  atomicWrite(attributionPath(root), attributionMarkdown(manifest));
  return manifest;
}

/** Add or replace one approved record (validated before anything is written). */
export function upsertRecord(root: string, record: LibraryAssetRecord): LibraryManifest {
  const problems = libraryRecordProblems(record);
  if (problems.length) throw new Error(`record ${record.id} rejected: ${problems.join('; ')}`);
  const { manifest } = readManifest(root);
  return writeManifest(root, [...manifest.assets.filter((asset) => asset.id !== record.id), record]);
}

export interface RejectionEntry {
  readonly at: string;
  readonly provider: string;
  readonly sourceUrl: string;
  readonly title?: string;
  readonly detectedLicence?: string;
  readonly reason: string;
}

export function logRejection(root: string, entry: Omit<RejectionEntry, 'at'>): void {
  mkdirSync(dirname(rejectedLogPath(root)), { recursive: true });
  appendFileSync(rejectedLogPath(root), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

export function readRejections(root: string): RejectionEntry[] {
  if (!existsSync(rejectedLogPath(root))) return [];
  return readFileSync(rejectedLogPath(root), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line) as RejectionEntry];
    } catch {
      return [];
    }
  });
}

export function attributionMarkdown(manifest: LibraryManifest): string {
  const lines = [
    '# Asset attributions',
    '',
    `Generated ${manifest.updatedAt} from asset-manifest.json (licence policy ${manifest.policyVersion}).`,
    'Copy the lines for the assets a video uses into its description. CC BY lines are required;',
    'CC0 and public-domain lines are optional courtesy credits.',
    '',
  ];
  for (const [category, info] of Object.entries(LIBRARY_CATEGORIES)) {
    const assets = manifest.assets.filter((asset) => asset.category === category);
    if (!assets.length) continue;
    lines.push(`## ${info.label}`, '');
    for (const asset of assets) {
      lines.push(`- **${asset.id}** (${asset.licence.attributionRequired ? 'attribution required' : 'credit optional'}): ${asset.licence.attributionText}`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
