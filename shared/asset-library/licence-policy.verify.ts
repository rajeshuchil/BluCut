import assert from 'node:assert/strict';
import {
  APPROVED_LICENCES,
  attributionText,
  blockingCommonsTemplate,
  classifyCommonsLicence,
  classifyCreativeCommonsCode,
  classifyCreativeCommonsUrl,
} from './licence-policy.ts';
import { libraryRecordProblems, type LibraryAssetRecord } from './types.ts';

const approved = (value: ReturnType<typeof classifyCreativeCommonsUrl>, id: string, label: string): void => {
  assert.equal(value.status, 'approved', `${label} should be approved`);
  if (value.status === 'approved') assert.equal(value.licence.id, id, label);
};
const rejected = (value: { status: string }, label: string): void => assert.equal(value.status, 'rejected', `${label} should be rejected`);

// CC0 and CC BY (each version mapped exactly) are accepted.
approved(classifyCreativeCommonsUrl('http://creativecommons.org/publicdomain/zero/1.0/'), 'CC0-1.0', 'CC0 over http');
approved(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by/4.0/'), 'CC-BY-4.0', 'CC BY 4.0');
approved(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by/3.0/deed.en'), 'CC-BY-3.0', 'CC BY 3.0 deed');
approved(classifyCreativeCommonsCode('by', '2.5'), 'CC-BY-2.5', 'CC BY 2.5 code');

// Non-commercial, no-derivatives, share-alike, Sampling+, PDM and unknown are rejected.
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by-nc/4.0/'), 'CC BY-NC 4.0');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by-nc-sa/3.0/'), 'CC BY-NC-SA 3.0');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by-nd/4.0/'), 'CC BY-ND 4.0');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by-sa/4.0/'), 'CC BY-SA 4.0');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/sampling+/1.0/'), 'Sampling+');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/publicdomain/mark/1.0/'), 'Public Domain Mark alone');
rejected(classifyCreativeCommonsUrl('https://creativecommons.org/licenses/by/9.9/'), 'unknown CC version');
rejected(classifyCreativeCommonsUrl('https://example.com/licenses/by/4.0/'), 'non-CC host');
rejected(classifyCreativeCommonsUrl('all rights reserved'), 'free text');
rejected(classifyCreativeCommonsCode('', ''), 'empty licence');
const nc = classifyCreativeCommonsCode('by-nc', '4.0');
assert.ok(nc.status === 'rejected' && /NonCommercial/.test(nc.reason), 'NC reason names the problem');
const sampling = classifyCreativeCommonsCode('sampling+', '1.0');
assert.ok(sampling.status === 'rejected' && /Sampling\+/.test(sampling.reason), 'Sampling+ is not reported as ShareAlike');

// Commons: public domain only with an accepted, worldwide basis.
const pdOld = classifyCommonsLicence('pd', ['Template:PD-Art', 'Template:PD-old-100-expired']);
assert.equal(pdOld.status, 'approved');
assert.equal(pdOld.publicDomainBasis, 'PD-old-100-expired');
assert.equal(classifyCommonsLicence('pd', ['Template:PD-self']).status, 'approved');
rejected(classifyCommonsLicence('pd', ['Template:PD-US-expired']), 'US-only public domain');
rejected(classifyCommonsLicence('pd', ['Template:PD-textlogo']), 'logo ineligibility');
rejected(classifyCommonsLicence('pd', ['Template:PD-USGov-NASA']), 'US government work');
rejected(classifyCommonsLicence('pd', []), 'public domain without basis');
approved(classifyCommonsLicence('cc0', []), 'CC0-1.0', 'Commons cc0');
approved(classifyCommonsLicence('cc-by-4.0', []), 'CC-BY-4.0', 'Commons cc-by-4.0');
rejected(classifyCommonsLicence('cc-by-sa-4.0', []), 'Commons cc-by-sa-4.0');
rejected(classifyCommonsLicence('cc-by-nc-2.0', []), 'Commons cc-by-nc-2.0');
rejected(classifyCommonsLicence('gfdl', []), 'GFDL');
rejected(classifyCommonsLicence('', []), 'Commons with no licence');
assert.equal(blockingCommonsTemplate(['Template:Personality rights']), 'Personality rights');
assert.equal(blockingCommonsTemplate(['Template:Trademarked']), 'Trademarked');
assert.equal(blockingCommonsTemplate(['Template:Information', 'Template:Cc-zero']), null);

// Attribution text names title, author, source and licence (with URL) for CC BY.
const ccBy = APPROVED_LICENCES['CC-BY-4.0'];
const text = attributionText({ title: 'Boing', creator: 'Ann', sourceUrl: 'https://freesound.org/people/ann/sounds/1/', licence: ccBy });
for (const part of ['"Boing"', 'Ann', 'https://freesound.org/people/ann/sounds/1/', ccBy.name, ccBy.url, 'Edited']) {
  assert.ok(text.includes(part), `attribution includes ${part}`);
}

// Record validation: complete records pass; incomplete or inconsistent ones fail.
const base: LibraryAssetRecord = {
  id: 'fs-1-boing', name: 'boing.mp3', title: 'Boing', type: 'audio', category: 'sound-effects',
  description: 'Boing.', tags: ['boing'], mood: [],
  file: { relativePath: 'Audio/Sound-Effects/fs-1-boing.mp3', sha256: 'a'.repeat(64), bytes: 10, mime: 'audio/mpeg' },
  media: { durationSeconds: 1 },
  source: { provider: 'freesound', discoveredVia: 'fixture', sourceId: '1', sourceUrl: 'https://freesound.org/people/ann/sounds/1/', downloadUrl: 'https://cdn.freesound.org/x.mp3' },
  creator: 'Ann',
  licence: { id: 'CC-BY-4.0', name: ccBy.name, version: ccBy.version, url: ccBy.url, commercialUse: true, modification: true,
    attributionRequired: true, attributionText: text, conditions: ccBy.conditions },
  downloadedAt: '2026-12-11T00:00:00.000Z', verifiedAt: '2026-12-11T00:00:00.000Z',
  verification: { status: 'approved', method: 'fixture', policyVersion: 'test', evidence: {} },
};
assert.deepEqual(libraryRecordProblems(base), [], 'a complete CC BY record is valid');
const broken = (patch: Record<string, unknown>, label: string, expected: RegExp): void => {
  const problems = libraryRecordProblems({ ...base, ...patch });
  assert.ok(problems.some((problem) => expected.test(problem)), `${label}: ${problems.join('; ')}`);
};
broken({ licence: { ...base.licence, attributionText: '' } }, 'missing attribution text', /attribution text/);
broken({ licence: { ...base.licence, url: 'https://creativecommons.org/licenses/by-nc/4.0/' } }, 'licence URL swapped', /does not match/);
broken({ licence: { ...base.licence, id: 'CC-BY-NC-4.0' } }, 'non-approved licence id', /not approved/);
broken({ licence: { ...base.licence, commercialUse: false } }, 'no commercial use', /commercial/);
broken({ licence: { ...base.licence, modification: false } }, 'no modification', /modification/);
broken({ licence: { ...base.licence, attributionRequired: false } }, 'attribution flag mismatch', /attribution requirement/);
broken({ creator: '' }, 'missing creator', /creator/);
broken({ source: { ...base.source, sourceUrl: '' } }, 'missing source URL', /source URL/);
broken({ verifiedAt: '' }, 'missing verification date', /verification date/);
broken({ downloadedAt: 'not a date' }, 'bad download date', /download date/);
broken({ verification: { ...base.verification, status: 'pending' } }, 'not approved', /verification status/);
broken({ file: { ...base.file, relativePath: '../outside.mp3' } }, 'path escape', /escapes/);
broken({ category: 'movie-clips' }, 'unknown category', /category/);
const pdRecord = { ...base, licence: { ...base.licence, ...APPROVED_LICENCES['PUBLIC-DOMAIN'], attributionText: 'x', conditions: [] } };
assert.ok(libraryRecordProblems(pdRecord).some((p) => /public-domain basis/.test(p)), 'public domain needs its basis');

console.log('licence-policy.verify: CC0/CC BY accepted; NC/ND/SA/Sampling+/PDM/unknown rejected; metadata completeness enforced');
