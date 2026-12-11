import assert from 'node:assert/strict';
import type { AgentContext } from '../context';
import { policyForTool } from '../execution-policy';
import { routedToolNames } from '../tool-routing';
import { TOOL_SCHEMAS } from '../tools';
import type { LibraryAssetProvenance } from '../../../shared/asset-library/types';
import {
  ASSET_LIBRARY_TOOL_NAMES,
  ASSET_LIBRARY_TOOL_SCHEMAS,
  execAssetLibraryToolWithHttp,
  type AssetLibraryHttp,
} from './asset-library-tools';

const provenance = (id: string, licence: 'cc0' | 'by'): LibraryAssetProvenance => ({
  libraryAssetId: id,
  title: id === 'wmc-5001-facepalm' ? 'Facepalm cartoon' : 'Sad trombone',
  creator: licence === 'by' ? 'Jane Doe' : 'ann',
  provider: licence === 'by' ? 'wikimedia-commons' : 'freesound',
  sourceUrl: `https://example.org/${id}`,
  licenceId: licence === 'by' ? 'CC-BY-4.0' : 'CC0-1.0',
  licenceName: licence === 'by' ? 'Creative Commons Attribution 4.0 International' : 'CC0 1.0 Universal (Public Domain Dedication)',
  licenceUrl: licence === 'by' ? 'https://creativecommons.org/licenses/by/4.0/' : 'https://creativecommons.org/publicdomain/zero/1.0/',
  attributionRequired: licence === 'by',
  attributionText: licence === 'by' ? '"Facepalm cartoon" by Jane Doe, CC BY 4.0' : '"Sad trombone" by ann, CC0',
  verifiedAt: '2026-12-11T00:00:00.000Z',
});

// ── Registration: tools exist, are classified, routed, and cannot widen the filter ──
for (const name of ASSET_LIBRARY_TOOL_NAMES) assert.ok(TOOL_SCHEMAS.some((schema) => schema.name === name), `${name} registered`);
assert.equal(policyForTool('search_library_assets').effect, 'read');
assert.equal(policyForTool('list_library_attributions').effect, 'read');
assert.equal(policyForTool('import_library_assets').effect, 'persistent_local');
assert.ok(routedToolNames('find a funny reaction meme for this mistake', false).has('search_library_assets'));
assert.ok(routedToolNames('add a whoosh sound effect', false).has('import_library_assets'));
for (const schema of ASSET_LIBRARY_TOOL_SCHEMAS) {
  const props = Object.keys((schema.input_schema as { properties?: object }).properties ?? {});
  for (const prop of props) assert.doesNotMatch(prop, /unverified|unapproved|includeRejected|url|path|download/i, `${schema.name}.${prop} must not bypass the filter`);
}

// ── Fake project and transport ──
const added: Array<Record<string, unknown>> = [];
let doc = {
  assets: [] as Array<Record<string, unknown>>,
  timelines: [] as Array<{ items: Array<Record<string, unknown>> }>,
};
let projectId = 'project-1';
const ctx = {
  getProjectId: () => projectId,
  getState: () => ({ fps: 30 }),
  getDoc: () => doc,
  commands: { addAsset: (asset: Record<string, unknown>) => { added.push(asset); doc = { ...doc, assets: [...doc.assets, asset] }; } },
} as unknown as AgentContext;

const calls: Array<{ method: 'GET' | 'POST'; url: string; body?: unknown }> = [];
let searchResults: Array<Record<string, unknown>> = [];
const http: AssetLibraryHttp = {
  getJson: async (url) => {
    calls.push({ method: 'GET', url });
    return { approvedOnly: true, results: searchResults };
  },
  postJson: async (url, body) => {
    calls.push({ method: 'POST', url, body });
    const ids = (body as { ids: string[] }).ids;
    return {
      imported: ids.filter((id) => id !== 'bad-id').map((id) => ({
        file: id === 'wmc-5001-facepalm'
          ? { name: 'facepalm.png', src: '/uploads/a.png', storedName: 'a.png', contentHash: 'hash-a', kind: 'image', size: 10, sourceModifiedAt: 0, width: 64, height: 64 }
          : { name: 'trombone.wav', src: '/uploads/b.wav', storedName: 'b.wav', contentHash: 'hash-b', kind: 'audio', size: 10, sourceModifiedAt: 0, durationSeconds: 1 },
        provenance: provenance(id, id === 'wmc-5001-facepalm' ? 'by' : 'cc0'),
      })),
      errors: ids.includes('bad-id') ? [{ id: 'bad-id', error: 'not an approved library asset' }] : [],
    };
  },
};
const run = (name: string, args: Record<string, unknown>) => execAssetLibraryToolWithHttp(name, args, ctx, http);

// ── Search: approved-only flag, query/filters passed, no-substitution note ──
searchResults = [];
const empty = await run('search_library_assets', { query: 'suspenseful background music', category: 'background-music', type: 'audio', limit: 50 });
assert.equal(empty.approvedOnly, true);
assert.match(String(empty.note), /Do not substitute/);
const firstUrl = new URL(calls[0]!.url, 'http://x');
assert.equal(firstUrl.pathname, '/api/asset-library/search');
assert.equal(firstUrl.searchParams.get('q'), 'suspenseful background music');
assert.equal(firstUrl.searchParams.get('category'), 'background-music');
assert.equal(firstUrl.searchParams.get('type'), 'audio');
assert.equal(firstUrl.searchParams.get('limit'), '20', 'limit is clamped');
await run('search_library_assets', { query: 'x', category: 'movie-clips' });
assert.equal(new URL(calls[1]!.url, 'http://x').searchParams.get('category'), null, 'unknown category is ignored');
assert.match(String((await run('search_library_assets', { query: '  ' })).error), /query/);

// ── Import: provenance stamped on the pool asset; ids validated ──
assert.match(String((await run('import_library_assets', { ids: [] })).error), /1-20/);
assert.match(String((await run('import_library_assets', { ids: ['ab'] })).error), /1-20/);
assert.match(String((await run('import_library_assets', { ids: Array.from({ length: 21 }, (_, i) => `id-${i}`) })).error), /1-20/);
const imported = await run('import_library_assets', { ids: ['wmc-5001-facepalm', 'fs-104-trombone', 'bad-id'] });
assert.equal(imported.ok, true);
assert.equal(added.length, 2);
const face = added[0] as { name: string; kind: string; libraryAsset: LibraryAssetProvenance };
assert.equal(face.name, 'Facepalm cartoon');
assert.equal(face.kind, 'image');
assert.equal(face.libraryAsset.licenceId, 'CC-BY-4.0');
assert.equal(face.libraryAsset.attributionText, provenance('wmc-5001-facepalm', 'by').attributionText);
assert.equal((added[1] as { kind: string }).kind, 'audio');
assert.deepEqual((imported.errors as Array<{ id: string }>).map((e) => e.id), ['bad-id'], 'server errors are surfaced, not hidden');
const post = calls.find((c) => c.method === 'POST')!;
assert.deepEqual((post.body as { projectId: string }).projectId, 'project-1');

// Project switched mid-import: nothing is added to the wrong project.
const before = added.length;
const switching: AssetLibraryHttp = { ...http, postJson: async (url, body) => { projectId = 'project-2'; return http.postJson(url, body); } };
const switched = await execAssetLibraryToolWithHttp('import_library_assets', { ids: ['fs-104-trombone'] }, ctx, switching);
assert.match(String(switched.error), /project changed/);
assert.equal(added.length, before);
projectId = 'project-1';

// ── inProject flag and exclusion use the stamped provenance ──
searchResults = [{ id: 'wmc-5001-facepalm' }, { id: 'wmc-9-other' }];
const flagged = await run('search_library_assets', { query: 'facepalm' });
assert.deepEqual((flagged.results as Array<{ id: string; inProject: boolean }>).map((r) => r.inProject), [true, false]);
await run('search_library_assets', { query: 'facepalm', excludeInProject: true });
assert.equal(new URL(calls.at(-1)!.url, 'http://x').searchParams.get('exclude'), 'wmc-5001-facepalm,fs-104-trombone');

// ── Attributions: CC BY assets used on the timeline must be credited ──
const facePool = added[0] as { id: string };
const tromPool = added[1] as { id: string };
doc = { ...doc, timelines: [{ items: [{ id: 'i1', sourceAssetId: facePool.id }, { id: 'i2', sourceAssetId: tromPool.id }] }] };
const credits = await run('list_library_attributions', {});
assert.deepEqual(credits.descriptionCredits, [provenance('wmc-5001-facepalm', 'by').attributionText], 'only CC BY needs a credit line');
assert.equal((credits.assets as unknown[]).length, 2);
doc = { ...doc, timelines: [{ items: [{ id: 'i2', sourceAssetId: tromPool.id }] }] };
const optional = await run('list_library_attributions', {});
assert.deepEqual(optional.descriptionCredits, []);
assert.match(String(optional.note), /optional/);

console.log('asset-library-tools.verify: approved-only search, provenance-stamped import, project-switch guard and attribution credits verified');
