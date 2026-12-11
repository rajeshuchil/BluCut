// Wikimedia Commons: keyless discovery and authoritative per-file licence data.
//
// Commons search finds candidates; each file is then verified individually from
// imageinfo extmetadata (License, Restrictions, NonFree, Artist) plus its
// transcluded templates (public-domain basis, personality rights, trademarks,
// deletion requests). Missing creator, restrictions or an unaccepted basis reject.
import {
  blockingCommonsTemplate,
  classifyCommonsLicence,
  type LicenceClassification,
} from '../../../shared/asset-library/licence-policy.ts';
import { getJson, stripHtml, type HttpOptions } from './http.ts';
import type { DiscoveryCandidate } from './openverse.ts';

export const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';

export type CommonsFileType = 'bitmap' | 'drawing' | 'video' | 'audio';

const ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml',
  'video/webm', 'application/ogg', 'video/ogg', 'video/mp4',
  'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/flac', 'audio/webm',
]);

export function commonsSearchUrl(query: string, fileType: CommonsFileType, limit: number): string {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2',
    list: 'search', srnamespace: '6', srlimit: String(Math.min(50, Math.max(1, limit))),
    srsearch: `${query} filetype:${fileType}`,
  });
  return `${COMMONS_API}?${params.toString()}`;
}

export async function searchCommons(query: string, fileType: CommonsFileType, limit: number, options: HttpOptions = {}): Promise<string[]> {
  const body = await getJson<{ query?: { search?: Array<{ title: string }> } }>(
    commonsSearchUrl(query, fileType, limit), { minGapMs: 2500, ...options });
  return (body.query?.search ?? []).map((hit) => hit.title).filter((title) => title.startsWith('File:'));
}

export function commonsFileInfoUrl(title: string): string {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', titles: title,
    prop: 'imageinfo|templates', tlnamespace: '10', tllimit: 'max',
    iiprop: 'url|size|mime|sha1|extmetadata', iiurlwidth: '1280',
    iiextmetadatafilter: 'License|LicenseShortName|LicenseUrl|UsageTerms|Artist|Credit|AttributionRequired|Copyrighted|Restrictions|NonFree|ObjectName|ImageDescription|Categories',
  });
  return `${COMMONS_API}?${params.toString()}`;
}

interface CommonsPage {
  title: string;
  pageid?: number;
  missing?: boolean;
  templates?: Array<{ title: string }>;
  imageinfo?: Array<{
    url: string; descriptionurl: string; thumburl?: string; size: number; width?: number; height?: number;
    duration?: number; mime: string; sha1: string;
    extmetadata?: Record<string, { value?: unknown }>;
  }>;
}

export interface CommonsVerification {
  readonly classification: LicenceClassification & { publicDomainBasis?: string };
  readonly candidate?: DiscoveryCandidate & { sha1: string; bytes: number; mime: string; width?: number; height?: number; rasterized: boolean };
  readonly evidence: Readonly<Record<string, string>>;
}

const meta = (page: CommonsPage, key: string): string => {
  const value = page.imageinfo?.[0]?.extmetadata?.[key]?.value;
  return typeof value === 'string' ? value : value === undefined ? '' : String(value);
};

export function evaluateCommonsPage(page: CommonsPage, maxBytes: number): CommonsVerification {
  const info = page.imageinfo?.[0];
  const templates = (page.templates ?? []).map((t) => t.title);
  const evidence: Record<string, string> = {
    License: meta(page, 'License'),
    LicenseShortName: meta(page, 'LicenseShortName'),
    LicenseUrl: meta(page, 'LicenseUrl'),
    UsageTerms: meta(page, 'UsageTerms'),
    AttributionRequired: meta(page, 'AttributionRequired'),
    Copyrighted: meta(page, 'Copyrighted'),
    Restrictions: meta(page, 'Restrictions'),
    NonFree: meta(page, 'NonFree'),
  };
  const reject = (reason: string, detected = evidence.LicenseShortName || evidence.License || 'unknown'): CommonsVerification =>
    ({ classification: { status: 'rejected', reason, detected }, evidence });
  if (page.missing || !info) return reject('file not found on Commons');
  if (evidence.NonFree && evidence.NonFree.toLowerCase() === 'true') return reject('Commons marks the file non-free');
  if (evidence.Restrictions.trim()) return reject(`Commons lists restrictions: ${evidence.Restrictions}`);
  const blocking = blockingCommonsTemplate(templates);
  if (blocking) return reject(`file carries the "${blocking}" template`);
  const classification = classifyCommonsLicence(evidence.License, templates);
  if (classification.status !== 'approved') return { classification, evidence };
  if (!ALLOWED_MIME.has(info.mime)) return reject(`unsupported file type ${info.mime}`);
  const creator = stripHtml(meta(page, 'Artist')).slice(0, 200);
  if (!creator) return reject('creator is not stated, so attribution cannot be recorded');
  if (classification.licence.attributionRequired && /^(unknown|anonymous|n\/a)\b/i.test(creator)) {
    return reject('CC BY needs a named creator, but the author is unknown');
  }
  const rasterized = info.mime === 'image/svg+xml';
  if (rasterized && !info.thumburl) return reject('no raster rendering available for the SVG');
  if (!rasterized && info.size > maxBytes) return reject(`file is larger than ${Math.round(maxBytes / 1048576)} MiB`);
  if (classification.publicDomainBasis) evidence.PublicDomainBasis = classification.publicDomainBasis;
  return {
    classification,
    evidence,
    candidate: {
      provider: 'wikimedia-commons',
      sourceId: String(page.pageid ?? page.title),
      title: (stripHtml(meta(page, 'ObjectName')) || page.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, '')).slice(0, 160),
      creator,
      sourceUrl: info.descriptionurl,
      downloadUrl: rasterized ? info.thumburl! : info.url,
      claimedLicence: evidence.LicenseShortName || evidence.License,
      tags: meta(page, 'Categories').split('|').map((c) => c.toLowerCase().trim()).filter(Boolean).slice(0, 20),
      description: stripHtml(meta(page, 'ImageDescription')).slice(0, 400),
      ...(typeof info.duration === 'number' ? { durationSeconds: info.duration } : {}),
      sha1: info.sha1,
      bytes: info.size,
      mime: rasterized ? 'image/png' : info.mime,
      ...(info.width ? { width: info.width } : {}),
      ...(info.height ? { height: info.height } : {}),
      rasterized,
    },
  };
}

export async function verifyCommonsFile(title: string, maxBytes: number, options: HttpOptions = {}): Promise<CommonsVerification> {
  const body = await getJson<{ query?: { pages?: CommonsPage[] } }>(commonsFileInfoUrl(title), { minGapMs: 2500, ...options });
  const page = body.query?.pages?.[0];
  if (!page) {
    return { classification: { status: 'rejected', reason: 'Commons returned no page', detected: 'unknown' }, evidence: {} };
  }
  return evaluateCommonsPage(page, maxBytes);
}
