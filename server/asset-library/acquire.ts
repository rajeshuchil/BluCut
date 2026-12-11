// Acquisition pipeline: verify the licence at the source, then download into
// Quarantine/, check integrity, probe, and only then move the file into its
// category folder and add an approved manifest record. Anything that fails a
// licence or metadata check is deleted and logged with its reason; nothing
// unverified is ever placed where search or import can see it.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  attributionText,
  LICENCE_POLICY_VERSION,
  type LicenceClassification,
} from '../../shared/asset-library/licence-policy.ts';
import {
  LIBRARY_CATEGORIES,
  libraryRecordProblems,
  type LibraryAssetRecord,
  type LibraryAssetType,
  type LibraryCategory,
} from '../../shared/asset-library/types.ts';
import { logRejection, readManifest, upsertRecord } from './manifest.ts';
import { makeThumbnail, probeFile, type ProbedMedia } from './media-probe.ts';
import { verifyFreesoundSound } from './sources/freesound.ts';
import { httpGet, type FetchLike } from './sources/http.ts';
import type { DiscoveryCandidate } from './sources/openverse.ts';
import { verifyCommonsFile } from './sources/wikimedia.ts';

export const MAX_DOWNLOAD_BYTES: Readonly<Record<LibraryAssetType, number>> = {
  image: 15 * 1024 * 1024,
  gif: 15 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  video: 60 * 1024 * 1024,
};

export interface AcquireHints {
  readonly category: LibraryCategory;
  readonly tags?: readonly string[];
  readonly mood?: readonly string[];
  readonly note?: string;
}

export type AcquireOutcome =
  | { readonly status: 'approved'; readonly record: LibraryAssetRecord }
  | { readonly status: 'duplicate'; readonly existingId: string }
  | { readonly status: 'rejected'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string };

export interface AcquireDeps {
  readonly fetchImpl?: FetchLike;
  readonly now?: () => Date;
  /** Skip ffprobe/thumbnail (tests without media binaries). */
  readonly probe?: (path: string) => Promise<ProbedMedia>;
  readonly thumbnail?: (path: string, out: string, kind: 'visual' | 'audio', duration?: number) => Promise<void>;
}

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'video/webm': 'webm', 'video/ogg': 'ogv', 'application/ogg': 'ogg', 'video/mp4': 'mp4',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/webm': 'weba',
};

export function slug(value: string, max = 48): string {
  return value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '') || 'asset';
}

export function assetIdFor(candidate: Pick<DiscoveryCandidate, 'provider' | 'sourceId' | 'title'>): string {
  const prefix = candidate.provider === 'wikimedia-commons' ? 'wmc' : candidate.provider === 'freesound' ? 'fs' : candidate.provider;
  return `${prefix}-${slug(candidate.sourceId, 24)}-${slug(candidate.title, 40)}`;
}

function typeFor(mime: string, probed: ProbedMedia): LibraryAssetType {
  if (mime === 'image/gif') return 'gif';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (probed.hasVideo && (probed.durationSeconds ?? 0) > 0.2) return 'video';
  return 'audio';
}

async function sha(path: string, algorithm: 'sha256' | 'sha1'): Promise<string> {
  return createHash(algorithm).update(await readFile(path)).digest('hex');
}

async function download(url: string, out: string, maxBytes: number, fetchImpl?: FetchLike): Promise<{ mime: string }> {
  const res = await httpGet(url, { fetchImpl, minGapMs: 800, timeoutMs: 120_000 });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('file is larger than the download limit');
  let received = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxBytes) controller.error(new Error('file is larger than the download limit'));
      else controller.enqueue(chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body.pipeThrough(limiter) as unknown as WebReadableStream), createWriteStream(out));
  return { mime: (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() };
}

function describe(title: string, category: LibraryCategory, type: LibraryAssetType, probed: ProbedMedia, hints: AcquireHints, sourceText?: string): string {
  const parts = [`${title}.`, `${LIBRARY_CATEGORIES[category].label} (${type}).`];
  const seconds = probed.durationSeconds;
  if (seconds !== undefined && type !== 'image') {
    parts.push(seconds < 4 ? `Short ${seconds.toFixed(1)} s clip.` : `${Math.round(seconds)} s long.`);
  }
  if (probed.width && probed.height) parts.push(`${probed.width}x${probed.height}.`);
  if (hints.note) parts.push(hints.note);
  if (sourceText) parts.push(sourceText.slice(0, 240));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

interface Verified {
  readonly classification: Extract<LicenceClassification, { status: 'approved' }> & { publicDomainBasis?: string };
  readonly candidate: DiscoveryCandidate & { sha1?: string; mime?: string };
  readonly method: string;
  readonly evidence: Record<string, string>;
}

async function verifyCandidate(candidate: DiscoveryCandidate, deps: AcquireDeps): Promise<Verified | { reason: string; detected?: string }> {
  if (candidate.provider === 'freesound') {
    const result = await verifyFreesoundSound(candidate.sourceUrl, { fetchImpl: deps.fetchImpl });
    if ('error' in result) return { reason: result.error };
    if (result.classification.status !== 'approved') return { reason: result.classification.reason, detected: result.classification.detected };
    const claimed = candidate.claimedLicence.toLowerCase().replace(/\s+/g, ' ');
    const verifiedId = result.classification.licence.id;
    const claimMatches = verifiedId === 'CC0-1.0'
      ? claimed.startsWith('cc0')
      : claimed === `by ${result.classification.licence.version}`;
    if (!claimMatches) return { reason: `discovery index claimed "${candidate.claimedLicence}" but the source page says ${verifiedId}`, detected: verifiedId };
    if (!candidate.creator) return { reason: 'creator is not stated, so attribution cannot be recorded' };
    return {
      classification: result.classification,
      candidate: { ...candidate, creator: result.ref.username, sourceUrl: result.ref.pageUrl },
      method: 'freesound-sound-page-licence-link',
      evidence: { pageLicenceLink: result.licenceUrl ?? '', discoveryClaim: candidate.claimedLicence },
    };
  }
  if (candidate.provider === 'wikimedia-commons') {
    const title = candidate.sourceId.startsWith('File:') ? candidate.sourceId : candidate.sourceUrl.split('/wiki/')[1];
    if (!title) return { reason: 'cannot determine the Commons file title' };
    const result = await verifyCommonsFile(decodeURIComponent(title), MAX_DOWNLOAD_BYTES.video, { fetchImpl: deps.fetchImpl });
    if (result.classification.status !== 'approved' || !result.candidate) {
      return {
        reason: result.classification.status === 'rejected' ? result.classification.reason : 'not verifiable',
        detected: result.classification.status === 'rejected' ? result.classification.detected : undefined,
      };
    }
    return { classification: result.classification, candidate: result.candidate, method: 'commons-api-extmetadata-and-templates', evidence: { ...result.evidence } };
  }
  return { reason: `licence verification at ${candidate.provider} is not supported` };
}

/** Verify, download, probe and register one candidate. Never throws. */
export async function acquireCandidate(root: string, candidate: DiscoveryCandidate, hints: AcquireHints, deps: AcquireDeps = {}): Promise<AcquireOutcome> {
  const now = deps.now ?? (() => new Date());
  const { manifest } = readManifest(root);
  const existing = manifest.assets.find((asset) => asset.source.sourceUrl === candidate.sourceUrl
    || (asset.source.provider === candidate.provider && asset.source.sourceId === candidate.sourceId));
  if (existing) return { status: 'duplicate', existingId: existing.id };

  let verified: Awaited<ReturnType<typeof verifyCandidate>>;
  try {
    verified = await verifyCandidate(candidate, deps);
  } catch (error) {
    return { status: 'error', reason: `verification request failed: ${(error as Error).message}` };
  }
  if (!('classification' in verified)) {
    logRejection(root, { provider: candidate.provider, sourceUrl: candidate.sourceUrl, title: candidate.title,
      detectedLicence: verified.detected ?? candidate.claimedLicence, reason: verified.reason });
    return { status: 'rejected', reason: verified.reason };
  }
  const verifiedAt = now().toISOString();
  const source = verified.candidate;
  const known = manifest.assets.find((asset) => asset.source.sourceUrl === source.sourceUrl
    || (asset.source.provider === source.provider && asset.source.sourceId === source.sourceId));
  if (known) return { status: 'duplicate', existingId: known.id };
  const id = assetIdFor(source);
  const quarantine = join(root, 'Quarantine', `${id}.part`);
  const expectedType: LibraryAssetType = source.mime?.startsWith('image/')
    ? (source.mime === 'image/gif' ? 'gif' : 'image')
    : source.mime?.startsWith('video/') || source.mime === 'application/ogg' ? 'video' : 'audio';
  try {
    const { mime: servedMime } = await download(source.downloadUrl, quarantine, MAX_DOWNLOAD_BYTES[expectedType], deps.fetchImpl);
    const mime = source.mime ?? servedMime;
    if (source.sha1 && !source.downloadUrl.includes('/thumb/')) {
      const actual = await sha(quarantine, 'sha1');
      if (actual !== source.sha1) throw new Error('downloaded bytes do not match the SHA-1 Commons reports');
    }
    const sha256 = await sha(quarantine, 'sha256');
    const sameBytes = manifest.assets.find((asset) => asset.file.sha256 === sha256);
    if (sameBytes) {
      rmSync(quarantine, { force: true });
      return { status: 'duplicate', existingId: sameBytes.id };
    }
    const probed = await (deps.probe ?? probeFile)(quarantine);
    const type = typeFor(mime, probed);
    const ext = EXT_BY_MIME[mime] ?? (type === 'audio' ? 'mp3' : 'bin');
    const relativePath = posix.join(LIBRARY_CATEGORIES[hints.category].folder, `${id}.${ext}`);
    const finalPath = join(root, relativePath);
    if (existsSync(finalPath)) throw new Error(`target file already exists: ${relativePath}`);

    const licence = verified.classification.licence;
    const tags = [...new Set([...(hints.tags ?? []), ...source.tags])].slice(0, 30);
    const record: LibraryAssetRecord = {
      id,
      name: `${slug(source.title, 60)}.${ext}`,
      title: source.title,
      type,
      category: hints.category,
      description: describe(source.title, hints.category, type, probed, hints, source.description),
      tags,
      mood: [...(hints.mood ?? [])],
      file: { relativePath, sha256, bytes: statSync(quarantine).size, mime },
      media: {
        ...(probed.durationSeconds !== undefined && type !== 'image' ? { durationSeconds: probed.durationSeconds } : {}),
        ...(probed.width ? { width: probed.width } : {}),
        ...(probed.height ? { height: probed.height } : {}),
        ...(probed.fps && type === 'video' ? { fps: probed.fps } : {}),
        ...(probed.videoCodec && type !== 'audio' ? { videoCodec: probed.videoCodec } : {}),
        ...(probed.audioCodec ? { audioCodec: probed.audioCodec } : {}),
        ...(probed.sampleRate ? { sampleRate: probed.sampleRate } : {}),
        ...(probed.channels ? { channels: probed.channels } : {}),
      },
      source: {
        provider: source.provider,
        discoveredVia: candidate.provider === 'freesound' ? 'openverse' : 'direct-api',
        sourceId: source.sourceId,
        sourceUrl: source.sourceUrl,
        downloadUrl: source.downloadUrl,
      },
      creator: source.creator,
      licence: {
        id: licence.id,
        name: licence.name,
        version: licence.version,
        url: licence.url,
        commercialUse: licence.commercialUse,
        modification: licence.modification,
        attributionRequired: licence.attributionRequired,
        attributionText: attributionText({ title: source.title, creator: source.creator, sourceUrl: source.sourceUrl, licence }),
        conditions: licence.conditions,
        ...(verified.classification.publicDomainBasis ? { publicDomainBasis: verified.classification.publicDomainBasis } : {}),
      },
      downloadedAt: now().toISOString(),
      verifiedAt,
      verification: {
        status: 'approved',
        method: verified.method,
        policyVersion: LICENCE_POLICY_VERSION,
        evidence: verified.evidence,
      },
    };
    const problems = libraryRecordProblems(record);
    if (problems.length) throw Object.assign(new Error(problems.join('; ')), { licence: true });
    renameSync(quarantine, finalPath);
    const thumb = posix.join('Metadata', 'thumbs', `${id}.${type === 'audio' ? 'png' : 'jpg'}`);
    try {
      await (deps.thumbnail ?? makeThumbnail)(finalPath, join(root, thumb), type === 'audio' ? 'audio' : 'visual', probed.durationSeconds);
    } catch {
      // A missing preview never blocks an approved asset.
    }
    const withThumb = existsSync(join(root, thumb)) ? { ...record, thumbnail: thumb } : record;
    upsertRecord(root, withThumb);
    return { status: 'approved', record: withThumb };
  } catch (error) {
    rmSync(quarantine, { force: true });
    const reason = (error as Error).message;
    if ((error as { licence?: boolean }).licence) {
      logRejection(root, { provider: candidate.provider, sourceUrl: candidate.sourceUrl, title: candidate.title, reason: `incomplete licence metadata: ${reason}` });
      return { status: 'rejected', reason };
    }
    return { status: 'error', reason };
  }
}
