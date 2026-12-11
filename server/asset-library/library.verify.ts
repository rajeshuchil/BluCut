// End-to-end check of the asset library with mocked providers (no network,
// no API quota): discovery → source licence verification → quarantine
// download → ffprobe/thumbnail → manifest → incremental index → search →
// import. Real ffprobe/ffmpeg (the app's bundled binaries) probe the fixtures.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { APPROVED_LICENCES } from '../../shared/asset-library/licence-policy.ts';
import type { LibraryAssetRecord } from '../../shared/asset-library/types.ts';
import { acquireCandidate } from './acquire.ts';
import { importLibraryAssets } from './import.ts';
import { attributionPath, manifestPath, readManifest, readRejections, upsertRecord } from './manifest.ts';
import { runPlan } from './run-plan.ts';
import { AssetLibrary } from './service.ts';
import { httpGet, setHttpPacingForTests, USER_AGENT } from './sources/http.ts';
import type { PlanEntry } from './starter-plan.ts';

setHttpPacingForTests(false);

// ---------- fixtures ----------
function wav(seconds: number, frequency: number): Buffer {
  const rate = 8000;
  const samples = Math.round(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * frequency * i) / rate)), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function png(size: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const out = Buffer.alloc(8 + body.length + 4);
    out.writeUInt32BE(body.length, 0);
    typed.copy(out, 4);
    out.writeUInt32BE(crc32(typed), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const sha1 = (bytes: Buffer): string => createHash('sha1').update(bytes).digest('hex');
const licenceLink = (url: string): string =>
  `<html><body><p>License</p><a title="Go to the full license text" href="${url}" rel="license">licence</a></body></html>`;
const CC0 = 'http://creativecommons.org/publicdomain/zero/1.0/';

interface SoundFixture { id: string; user: string; title: string; claim: [string, string]; page: string; seconds: number; freq: number; tags: string[] }
const SOUNDS: SoundFixture[] = [
  { id: '101', user: 'ann', title: 'Dramatic sting impact', claim: ['cc0', '1.0'], page: licenceLink(CC0), seconds: 1.5, freq: 220, tags: ['dramatic', 'sting', 'impact'] },
  { id: '102', user: 'bob', title: 'Suspense hit NC', claim: ['by', '4.0'], page: licenceLink('https://creativecommons.org/licenses/by-nc/4.0/'), seconds: 1, freq: 330, tags: ['suspense'] },
  { id: '103', user: 'cat', title: 'Claimed CC0 but BY', claim: ['cc0', '1.0'], page: licenceLink('https://creativecommons.org/licenses/by/4.0/'), seconds: 1, freq: 440, tags: ['boom'] },
  { id: '105', user: 'eve', title: 'No licence on page', claim: ['cc0', '1.0'], page: '<html><body>gone</body></html>', seconds: 1, freq: 550, tags: ['hit'] },
  { id: '106', user: 'fay', title: 'Long trombone jam', claim: ['cc0', '1.0'], page: licenceLink(CC0), seconds: 90, freq: 770, tags: ['trombone'] },
  { id: '104', user: 'dan', title: 'Sad trombone fail', claim: ['by', '3.0'], page: licenceLink('https://creativecommons.org/licenses/by/3.0/'), seconds: 1, freq: 660, tags: ['trombone', 'fail', 'sad'] },
];
const soundBytes = new Map(SOUNDS.map((sound) => [sound.id, wav(Math.min(sound.seconds, 2), sound.freq)]));

interface CommonsFixture { title: string; pageid: number; license: string; short: string; artist: string; templates?: string[]; restrictions?: string; size?: number; bytes: Buffer; badSha?: boolean; categories: string }
const COMMONS: CommonsFixture[] = [
  { title: 'File:Facepalm cartoon.png', pageid: 5001, license: 'cc-by-4.0', short: 'CC BY 4.0', artist: '<a href="//commons.wikimedia.org/wiki/User:Jane">Jane Doe</a>', bytes: png(64, [240, 200, 40]), categories: 'Facepalm|Cartoon faces|Embarrassment' },
  { title: 'File:Share alike face.png', pageid: 5002, license: 'cc-by-sa-4.0', short: 'CC BY-SA 4.0', artist: 'Sam', bytes: png(64, [10, 10, 10]), categories: 'Faces' },
  { title: 'File:Person photo.png', pageid: 5003, license: 'cc0', short: 'CC0', artist: 'Pat', templates: ['Template:Personality rights'], bytes: png(64, [20, 20, 20]), categories: 'People' },
  { title: 'File:Anonymous face.png', pageid: 5004, license: 'cc-by-4.0', short: 'CC BY 4.0', artist: 'Unknown author', bytes: png(64, [30, 30, 30]), categories: 'Faces' },
  { title: 'File:Restricted logo.png', pageid: 5005, license: 'cc0', short: 'CC0', artist: 'Lee', restrictions: 'trademarked', bytes: png(64, [40, 40, 40]), categories: 'Logos' },
  { title: 'File:Corrupted face.png', pageid: 5006, license: 'cc0', short: 'CC0', artist: 'Max', bytes: png(64, [50, 50, 50]), badSha: true, categories: 'Faces' },
  { title: 'File:Huge face.png', pageid: 5007, license: 'cc0', short: 'CC0', artist: 'Kim', size: 900 * 1024 * 1024, bytes: png(64, [60, 60, 60]), categories: 'Faces' },
  { title: 'File:US only trophy.png', pageid: 6001, license: 'pd', short: 'Public domain', artist: 'Old Studio', templates: ['Template:PD-US-expired'], bytes: png(64, [70, 70, 70]), categories: 'Trophies' },
  { title: 'File:Victory trophy.png', pageid: 6002, license: 'pd', short: 'Public domain', artist: 'Old Master', templates: ['Template:PD-Art', 'Template:PD-old-100-expired'], bytes: png(64, [200, 160, 20]), categories: 'Trophies|Video game icons' },
];
const commonsByTitle = new Map(COMMONS.map((file) => [file.title, file]));
const commonsByUpload = new Map(COMMONS.map((file) => [`https://upload.wikimedia.org/fixture/${file.pageid}.png`, file]));

const requests: Array<{ url: URL; userAgent: string }> = [];
const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  requests.push({ url, userAgent: String((init?.headers as Record<string, string> | undefined)?.['User-Agent'] ?? '') });
  if (url.hostname === 'api.openverse.org') {
    const q = url.searchParams.get('q') ?? '';
    const picked = q.includes('trombone') ? SOUNDS.filter((s) => s.title.toLowerCase().includes('trombone')) : SOUNDS.filter((s) => !s.title.toLowerCase().includes('trombone'));
    return json({ results: [
      { id: 'jam-1', title: 'Jamendo track', source: 'jamendo', foreign_landing_url: 'https://jamendo.com/x', url: 'https://jamendo.com/x.mp3', license: 'by', license_version: '4.0' },
      ...picked.map((s) => ({
        id: `ov-${s.id}`, title: s.title, creator: s.user, license: s.claim[0], license_version: s.claim[1], source: 'freesound',
        foreign_landing_url: `https://freesound.org/people/${s.user}/sounds/${s.id}/`,
        url: `https://cdn.freesound.org/previews/${s.id}.mp3`, duration: s.seconds * 1000, tags: s.tags.map((name) => ({ name })),
      })),
    ] });
  }
  if (url.hostname === 'freesound.org') {
    const id = /\/sounds\/(\d+)\//.exec(url.pathname)?.[1];
    const sound = SOUNDS.find((s) => s.id === id);
    return sound ? new Response(sound.page, { headers: { 'content-type': 'text/html' } }) : new Response('missing', { status: 404 });
  }
  if (url.hostname === 'cdn.freesound.org') {
    const bytes = soundBytes.get(/(\d+)\.mp3$/.exec(url.pathname)?.[1] ?? '');
    return bytes ? new Response(new Uint8Array(bytes), { headers: { 'content-type': 'audio/wav', 'content-length': String(bytes.length) } }) : new Response('', { status: 404 });
  }
  if (url.hostname === 'commons.wikimedia.org') {
    if (url.searchParams.get('list') === 'search') {
      const q = url.searchParams.get('srsearch') ?? '';
      const titles = COMMONS.filter((file) => (q.startsWith('trophy') ? file.pageid >= 6000 : file.pageid < 6000)).map((file) => ({ title: file.title }));
      return json({ query: { search: titles } });
    }
    const file = commonsByTitle.get(url.searchParams.get('titles') ?? '');
    if (!file) return json({ query: { pages: [{ title: url.searchParams.get('titles'), missing: true }] } });
    return json({ query: { pages: [{
      title: file.title, pageid: file.pageid, templates: (file.templates ?? []).map((title) => ({ title })),
      imageinfo: [{
        url: `https://upload.wikimedia.org/fixture/${file.pageid}.png`,
        descriptionurl: `https://commons.wikimedia.org/wiki/${file.title.replace(/ /g, '_')}`,
        size: file.size ?? file.bytes.length, width: 64, height: 64, mime: 'image/png',
        sha1: file.badSha ? '0'.repeat(40) : sha1(file.bytes),
        extmetadata: {
          License: { value: file.license }, LicenseShortName: { value: file.short }, Artist: { value: file.artist },
          Restrictions: { value: file.restrictions ?? '' }, ObjectName: { value: file.title.replace(/^File:|\.png$/g, '') },
          ImageDescription: { value: `Fixture ${file.title}` }, Categories: { value: file.categories },
        },
      }],
    }] } });
  }
  if (url.hostname === 'upload.wikimedia.org') {
    const file = commonsByUpload.get(url.href);
    return file ? new Response(new Uint8Array(file.bytes), { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 });
  }
  throw new Error(`unexpected request ${url.href}`);
}) as typeof fetch;

// ---------- run ----------
const scratch = mkdtempSync(join(tmpdir(), 'blucut-library-e2e-'));
let library: AssetLibrary | null = null;
try {
  const root = join(scratch, 'OpenChatCut-Library');
  const libraryDeps = {
    env: { OPENCUT_LIBRARY_PATH: root, OPENCUT_LIBRARY_CONFIG: join(scratch, 'asset-library.json') },
    homeDir: scratch, username: 'tester', mountPoints: () => [],
  };
  library = new AssetLibrary(libraryDeps); // creates the layout
  assert.equal(library.status().approvedAssets, 0);

  const plan: PlanEntry[] = [
    { category: 'sound-effects', source: 'freesound', query: 'dramatic sting', take: 2, maxAttempts: 6, maxSeconds: 12, tags: ['dramatic', 'sfx'], mood: ['dramatic'] },
    { category: 'sound-effects', source: 'freesound', query: 'sad trombone', take: 1, maxAttempts: 4, maxSeconds: 12, tags: ['fail', 'mistake', 'disappointment', 'funny', 'sfx'], mood: ['funny', 'sad'] },
    { category: 'reaction-images', source: 'commons', query: 'facepalm', fileType: 'bitmap', take: 3, maxAttempts: 10, tags: ['reaction', 'facepalm', 'mistake', 'embarrassed'], mood: ['funny'] },
    { category: 'gaming-graphics', source: 'commons', query: 'trophy', fileType: 'bitmap', take: 1, maxAttempts: 4, tags: ['gaming', 'celebration', 'victory', 'trophy'], mood: ['celebration'] },
  ];
  const reports = await runPlan(root, plan, { fetchImpl });
  const [dramatic, trombone, facepalm, trophy] = reports;

  // Freesound via Openverse: only the page-verified CC0 sound passes; the
  // category is not force-filled (take 2, approved 1).
  assert.deepEqual(dramatic!.approved, ['fs-101-dramatic-sting-impact']);
  assert.equal(dramatic!.rejected.length, 3);
  assert.ok(dramatic!.rejected.some((r) => /NonCommercial/.test(r.reason)), 'NC page rejected even though Openverse claimed BY');
  assert.ok(dramatic!.rejected.some((r) => /claimed "cc0 1.0" but the source page says CC-BY-4.0/.test(r.reason)), 'claim/page mismatch rejected');
  assert.ok(dramatic!.rejected.some((r) => /exactly one licence/.test(r.reason)), 'page without licence rejected');
  assert.deepEqual(trombone!.approved, ['fs-104-sad-trombone-fail']);
  assert.equal(trombone!.skippedByDuration, 1, 'over-long candidate skipped before any request');

  // Commons: per-file verification.
  assert.deepEqual(facepalm!.approved, ['wmc-5001-facepalm-cartoon']);
  const reasons = facepalm!.rejected.map((r) => r.reason).join(' | ');
  for (const pattern of [/ShareAlike/, /Personality rights/, /author is unknown/, /restrictions/, /larger than/]) assert.match(reasons, pattern);
  assert.equal(facepalm!.errors.length, 1);
  assert.match(facepalm!.errors[0]!, /SHA-1/, 'corrupted download is discarded');
  assert.deepEqual(trophy!.approved, ['wmc-6002-victory-trophy']);
  assert.ok(trophy!.rejected.some((r) => /PD-US-expired|United States|US-only|basis/i.test(r.reason)), `US-only PD rejected: ${JSON.stringify(trophy!.rejected)}`);

  // Unsupported provider and unknown licence are rejected without download.
  const unsupported = await acquireCandidate(root, {
    provider: 'pixabay' as 'freesound', sourceId: '9', title: 'Random meme', creator: 'x', sourceUrl: 'https://pixabay.com/x',
    downloadUrl: 'https://pixabay.com/x.png', claimedLicence: 'unknown', tags: [],
  }, { category: 'reaction-images' }, { fetchImpl });
  assert.equal(unsupported.status, 'rejected');

  // Re-running is idempotent: everything already known is a duplicate.
  const rerun = await runPlan(root, [plan[0]!], { fetchImpl });
  assert.deepEqual(rerun[0]!.approved, []);
  assert.deepEqual(rerun[0]!.duplicates, ['fs-101-dramatic-sting-impact']);

  // Manifest: approved only, complete metadata, ffprobe data, files in place.
  const { manifest, invalid } = readManifest(root);
  assert.deepEqual(invalid, []);
  const ids = manifest.assets.map((a) => a.id).sort();
  assert.deepEqual(ids, ['fs-101-dramatic-sting-impact', 'fs-104-sad-trombone-fail', 'wmc-5001-facepalm-cartoon', 'wmc-6002-victory-trophy']);
  const byId = new Map(manifest.assets.map((a) => [a.id, a]));
  const sting = byId.get('fs-101-dramatic-sting-impact')!;
  assert.equal(sting.licence.id, 'CC0-1.0');
  assert.equal(sting.licence.attributionRequired, false);
  assert.equal(sting.creator, 'ann');
  assert.equal(sting.file.relativePath, 'Audio/Sound-Effects/fs-101-dramatic-sting-impact.wav');
  assert.ok(Math.abs((sting.media.durationSeconds ?? 0) - 1.5) < 0.05, 'ffprobe duration');
  assert.equal(sting.media.sampleRate, 8000);
  const tromboneRecord = byId.get('fs-104-sad-trombone-fail')!;
  assert.equal(tromboneRecord.licence.id, 'CC-BY-3.0');
  assert.ok(tromboneRecord.licence.attributionText.includes('dan') && tromboneRecord.licence.attributionText.includes(APPROVED_LICENCES['CC-BY-3.0'].url));
  const face = byId.get('wmc-5001-facepalm-cartoon')!;
  assert.equal(face.licence.id, 'CC-BY-4.0');
  assert.equal(face.creator, 'Jane Doe');
  assert.equal(face.media.width, 64);
  assert.equal(face.source.sourceUrl, 'https://commons.wikimedia.org/wiki/File:Facepalm_cartoon.png');
  const trophyRecord = byId.get('wmc-6002-victory-trophy')!;
  assert.equal(trophyRecord.licence.id, 'PUBLIC-DOMAIN');
  assert.equal(trophyRecord.licence.publicDomainBasis, 'PD-old-100-expired');
  for (const record of manifest.assets) {
    assert.ok(existsSync(join(root, record.file.relativePath)), `${record.id} file exists`);
    assert.ok(record.thumbnail && existsSync(join(root, record.thumbnail)), `${record.id} thumbnail generated`);
    assert.equal(record.verification.status, 'approved');
    assert.ok(record.downloadedAt && record.verifiedAt);
  }
  assert.deepEqual(readdirSync(join(root, 'Quarantine')), [], 'quarantine is emptied');

  // Rejection log and attribution file.
  const rejections = readRejections(root);
  assert.ok(rejections.length >= 9, `rejections logged: ${rejections.length}`);
  assert.ok(rejections.every((r) => r.reason && r.sourceUrl && r.at));
  const attribution = readFileSync(attributionPath(root), 'utf8');
  assert.ok(attribution.includes('Jane Doe') && attribution.includes('https://creativecommons.org/licenses/by/4.0/'));
  assert.ok(attribution.includes('dan'));

  // Search: incremental sync, natural language, approved only, licence attached.
  library.refresh(true);
  assert.equal(library.status().approvedAssets, 4);
  assert.deepEqual(library.status().indexSync, { added: 4, updated: 0, removed: 0, skippedInvalid: 0, unchanged: 0 });
  library.refresh(true);
  assert.equal(library.status().indexSync.unchanged, 4, 'second sync rewrites nothing');
  upsertRecord(root, { ...tromboneRecord, tags: [...tromboneRecord.tags, 'wah'] });
  library.refresh(true);
  assert.deepEqual(library.status().indexSync, { added: 0, updated: 1, removed: 0, skippedInvalid: 0, unchanged: 3 });

  const top = (query: string): string[] => library!.search(query).map((hit) => hit.id);
  assert.equal(top('Funny reaction to a mistake')[0], 'wmc-5001-facepalm-cartoon');
  assert.equal(top('Dramatic sound effect')[0], 'fs-101-dramatic-sting-impact');
  const disappointment = top('Cartoon disappointment');
  assert.ok(disappointment.includes('fs-104-sad-trombone-fail') && disappointment.includes('wmc-5001-facepalm-cartoon'), disappointment.join());
  assert.equal(top('Gaming celebration')[0], 'wmc-6002-victory-trophy');
  assert.equal(top('jeet')[0], 'wmc-6002-victory-trophy', 'Hinglish synonym');
  const suspense = library.search('Suspenseful background music');
  assert.ok(!suspense.some((hit) => hit.id.startsWith('fs-102')), 'rejected NC sound is never searchable');
  const hit = library.search('facepalm')[0]!;
  assert.equal(hit.licence.id, 'CC-BY-4.0');
  assert.equal(hit.licence.commercialUse, true);
  assert.equal(hit.licence.modification, true);
  assert.equal(hit.licence.attributionRequired, true);
  assert.ok(hit.licence.attributionText.includes('Jane Doe'));
  assert.equal(hit.creator, 'Jane Doe');
  assert.equal(hit.sourceUrl, face.source.sourceUrl);
  assert.deepEqual(library.search('trombone', { category: 'reaction-images' }), [], 'category filter');

  // A record edited by hand to a non-approved licence is never indexed or served.
  const raw = JSON.parse(readFileSync(manifestPath(root), 'utf8')) as { assets: LibraryAssetRecord[] };
  raw.assets.push({ ...sting, id: 'fs-999-tampered-nc', title: 'Tampered dramatic', licence: { ...sting.licence, url: 'https://creativecommons.org/licenses/by-nc/4.0/' } });
  writeFileSync(manifestPath(root), JSON.stringify(raw));
  library.refresh(true);
  assert.equal(library.status().invalidManifestRecords.length, 1);
  assert.equal(library.get('fs-999-tampered-nc'), null);
  assert.ok(!top('Tampered dramatic').includes('fs-999-tampered-nc'));
  assert.equal(library.status().approvedAssets, 4);

  // File access is confined to the library.
  const outside = join(scratch, 'outside.wav');
  writeFileSync(outside, 'x');
  symlinkSync(outside, join(root, 'Audio', 'Sound-Effects', 'escape.wav'));
  assert.equal(library.filePath({ ...sting, file: { ...sting.file, relativePath: 'Audio/Sound-Effects/escape.wav' } }), null);

  // Import by id: provenance travels with the file; unknown/tampered ids fail.
  const uploads = join(scratch, 'uploads');
  mkdirSync(uploads);
  const importDeps = {
    uploadDirectory: async () => uploads,
    importCandidate: (async (request: { sourcePath: string; name: string }) => ({
      status: 'imported',
      prepared: { file: { name: request.name, src: `/uploads/${randomUUID()}`, storedName: request.name, contentHash: randomUUID(), kind: request.name.endsWith('.png') ? 'image' : 'audio', size: 1, sourceModifiedAt: 0 } },
    })) as never,
  };
  const imported = await importLibraryAssets(library, {
    ids: ['wmc-5001-facepalm-cartoon', 'fs-104-sad-trombone-fail', 'fs-999-tampered-nc', 'not-a-real-id'], projectId: 'p1', knownHashes: [],
  }, importDeps);
  assert.deepEqual(imported.imported.map((i) => i.provenance.libraryAssetId), ['wmc-5001-facepalm-cartoon', 'fs-104-sad-trombone-fail']);
  assert.equal(imported.imported[0]!.provenance.licenceId, 'CC-BY-4.0');
  assert.ok(imported.imported[0]!.provenance.attributionText.includes('Jane Doe'));
  assert.deepEqual(imported.errors.map((e) => e.id), ['fs-999-tampered-nc', 'not-a-real-id']);
  appendFileSync(join(root, tromboneRecord.file.relativePath), Buffer.from([1]));
  const afterTamper = await importLibraryAssets(library, { ids: ['fs-104-sad-trombone-fail'], projectId: 'p1', knownHashes: [] }, importDeps);
  assert.match(afterTamper.errors[0]?.error ?? '', /no longer matches/);

  // A title pattern keeps loose search hits out of an exact-intent entry.
  const strict = await runPlan(root, [{ ...plan[3]!, titlePattern: '^File:Twemoji\\d* 1f480\\.svg$' }], { fetchImpl });
  assert.equal(strict[0]!.skippedByTitle, 2);
  assert.deepEqual([...strict[0]!.approved, ...strict[0]!.duplicates, ...strict[0]!.rejected.map((r) => r.title)], []);

  // HTTP 429 is retried (bounded) instead of failing the whole entry.
  let throttled = 0;
  const limited = (async () => (++throttled < 3 ? new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }) : new Response('ok'))) as unknown as typeof fetch;
  assert.equal((await httpGet('https://commons.wikimedia.org/x', { fetchImpl: limited })).status, 200);
  assert.equal(throttled, 3);
  throttled = -10;
  assert.equal((await httpGet('https://commons.wikimedia.org/x', { fetchImpl: limited, retries: 2 })).status, 429, 'gives up after the bound');

  // Discovery asked Openverse only for licences the policy can approve, and
  // every request used the generic client name.
  const openverse = requests.find((r) => r.url.hostname === 'api.openverse.org')!;
  assert.equal(openverse.url.searchParams.get('license'), 'cc0,by');
  assert.equal(openverse.url.searchParams.get('source'), 'freesound');
  assert.ok(requests.every((r) => r.userAgent === USER_AGENT));
  assert.ok(!requests.some((r) => r.url.hostname.includes('jamendo')), 'non-Freesound discovery results are not fetched');
} finally {
  library?.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log('library.verify: discovery, source verification, quarantine, ffprobe, manifest, incremental index, approved-only search and provenance-preserving import all verified');
