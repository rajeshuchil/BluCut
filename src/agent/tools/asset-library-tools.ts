// Agent tools for the local, licence-verified asset library (BluCut).
//
// search_library_assets  — natural-language search over APPROVED assets only;
//                          every result carries its licence and attribution.
// import_library_assets  — import approved assets by library id (never by URL
//                          or path); the licence provenance is stamped on the
//                          pool asset so every timeline use stays traceable.
// list_library_attributions — the attribution lines for library assets in the
//                          open project (for the video description).
// There is no flag that widens results to unverified material, and these tools
// never download anything from the internet.
import type { AgentContext } from '../context';
import type { AgentToolSchema } from '../tool-schema';
import { directoryFileToAsset } from '../../media/directoryImportAsset';
import type { DirectoryImportedFile } from '../../../shared/directory-import';
import {
  LIBRARY_CATEGORY_IDS,
  type LibraryAssetProvenance,
} from '../../../shared/asset-library/types';
import type { MediaAsset } from '../../editor/mediaTypes';

export const ASSET_LIBRARY_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'search_library_assets',
    description: [
      'Search the user\'s local, licence-verified asset library (memes/reaction images, illustrations, sound effects,',
      'background music, overlays, stickers, stock video, gaming graphics) in natural language,',
      'e.g. "funny reaction to a mistake", "short dramatic sound effect", "suspenseful background music".',
      'Returns ONLY approved assets (CC0, verified public domain, or CC BY with attribution recorded), each with its licence,',
      'creator, source URL and attribution text. Results never include unverified internet media; if nothing fits, say so',
      'instead of substituting other content. Assets already in the project are flagged inProject so you can avoid repeats.',
      'Then call import_library_assets with the chosen ids.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300, description: 'What the moment needs: emotion, joke context, sound or visual.' },
        category: { type: 'string', enum: [...LIBRARY_CATEGORY_IDS], description: 'Optional category filter.' },
        type: { type: 'string', enum: ['image', 'gif', 'video', 'audio'], description: 'Optional media type filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Default 8.' },
        excludeInProject: { type: 'boolean', description: 'Hide assets already imported into this project (default false; they are flagged instead).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'import_library_assets',
    description: [
      'Import approved assets from the local asset library into the media pool by library id (from search_library_assets).',
      'Files are referenced in place (not copied). The server re-checks each asset\'s licence approval and file integrity first.',
      'Each imported pool asset keeps its licence provenance (source, creator, licence, attribution text).',
      'Place the returned pool asset ids on the timeline with the normal editing tools.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        ids: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 3 }, description: 'Library asset ids.' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'list_library_attributions',
    description: [
      'List the licence and attribution lines for every library asset in the open project, and whether each is used on the timeline.',
      'CC BY assets require their attribution line in the video description; CC0/public-domain credits are optional.',
    ].join(' '),
    input_schema: { type: 'object', properties: {} },
  },
];

export const ASSET_LIBRARY_TOOL_NAMES = new Set(ASSET_LIBRARY_TOOL_SCHEMAS.map((schema) => schema.name));

export interface AssetLibraryHttp {
  readonly getJson: (url: string) => Promise<unknown>;
  readonly postJson: (url: string, body: unknown) => Promise<unknown>;
}

async function readJson(response: Response): Promise<unknown> {
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  if (!response.ok) {
    throw new Error(typeof payload?.error === 'string' ? payload.error : `asset library request failed with HTTP ${response.status}`);
  }
  return payload;
}

const defaultHttp: AssetLibraryHttp = {
  getJson: async (url) => readJson(await fetch(url)),
  postJson: async (url, body) => readJson(await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })),
};

interface SearchResponse {
  results?: Array<{ id: string } & Record<string, unknown>>;
}

interface ImportResponse {
  imported?: Array<{ file: Omit<DirectoryImportedFile, 'importId'>; provenance: LibraryAssetProvenance }>;
  duplicates?: Array<{ id: string; provenance: LibraryAssetProvenance }>;
  errors?: Array<{ id: string; error: string }>;
}

function libraryIdsInProject(ctx: AgentContext): Map<string, MediaAsset> {
  const map = new Map<string, MediaAsset>();
  for (const asset of ctx.getDoc().assets) {
    if (asset.libraryAsset?.libraryAssetId) map.set(asset.libraryAsset.libraryAssetId, asset);
  }
  return map;
}

function errorResult(error: unknown): Record<string, unknown> {
  return { error: error instanceof Error ? error.message : String(error) };
}

export function execAssetLibraryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: AgentContext,
): Promise<Record<string, unknown>> {
  return execAssetLibraryToolWithHttp(name, args, ctx, defaultHttp);
}

/** Same as execAssetLibraryTool with an injectable transport (verification). */
export async function execAssetLibraryToolWithHttp(
  name: string,
  args: Record<string, unknown>,
  ctx: AgentContext,
  http: AssetLibraryHttp,
): Promise<Record<string, unknown>> {
  if (name === 'search_library_assets') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) return { error: 'query is required' };
    const inProject = libraryIdsInProject(ctx);
    const params = new URLSearchParams({ q: query, limit: String(Math.min(20, Math.max(1, Number(args.limit) || 8))) });
    if (typeof args.category === 'string' && (LIBRARY_CATEGORY_IDS as string[]).includes(args.category)) params.set('category', args.category);
    if (args.type === 'image' || args.type === 'gif' || args.type === 'video' || args.type === 'audio') params.set('type', args.type);
    if (args.excludeInProject === true && inProject.size) params.set('exclude', [...inProject.keys()].join(','));
    let body: SearchResponse;
    try {
      body = await http.getJson(`/api/asset-library/search?${params.toString()}`) as SearchResponse;
    } catch (error) {
      return errorResult(error);
    }
    const results = (body.results ?? []).map((hit) => ({ ...hit, inProject: inProject.has(hit.id) }));
    return {
      ok: true,
      approvedOnly: true,
      results,
      ...(results.length ? {} : {
        note: 'No approved library asset matches. Do not substitute unverified internet media; tell the user what is missing.',
      }),
    };
  }
  if (name === 'import_library_assets') {
    const ids = args.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || !ids.every((id) => typeof id === 'string' && id.length >= 3)) {
      return { error: 'ids must be 1-20 library asset ids from search_library_assets' };
    }
    const projectId = ctx.getProjectId?.();
    if (!projectId) return { error: 'no open project; open a project before importing library assets' };
    const existing = libraryIdsInProject(ctx);
    const knownHashes = ctx.getDoc().assets
      .map((asset) => asset.sourceContentHash)
      .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0);
    let body: ImportResponse;
    try {
      body = await http.postJson('/api/asset-library/import', { ids, projectId, knownHashes }) as ImportResponse;
    } catch (error) {
      return errorResult(error);
    }
    const fps = ctx.getState().fps;
    const assets: MediaAsset[] = [];
    for (const entry of body.imported ?? []) {
      const asset = await directoryFileToAsset({ ...entry.file, importId: crypto.randomUUID() }, fps);
      assets.push({ ...asset, name: entry.provenance.title || asset.name, libraryAsset: entry.provenance });
    }
    if (ctx.getProjectId?.() !== projectId) {
      return { error: 'active project changed during import; retry in the intended project' };
    }
    for (const asset of assets) ctx.commands.addAsset(asset);
    const alreadyPresent = (body.duplicates ?? []).map((dup) => ({
      libraryAssetId: dup.id,
      poolAssetId: existing.get(dup.id)?.id ?? null,
      licence: dup.provenance.licenceName,
    }));
    return {
      ok: assets.length > 0 || alreadyPresent.length > 0,
      imported: assets.map((asset) => ({
        poolAssetId: asset.id,
        libraryAssetId: asset.libraryAsset!.libraryAssetId,
        name: asset.name,
        kind: asset.kind,
        durationInFrames: asset.durationInFrames,
        licence: asset.libraryAsset!.licenceName,
        attributionRequired: asset.libraryAsset!.attributionRequired,
      })),
      ...(alreadyPresent.length ? { alreadyInPool: alreadyPresent } : {}),
      ...(body.errors?.length ? { errors: body.errors } : {}),
    };
  }
  if (name === 'list_library_attributions') {
    const doc = ctx.getDoc();
    const used = new Set<string>();
    for (const timeline of doc.timelines ?? []) {
      for (const item of timeline.items ?? []) {
        const sourceAssetId = (item as { sourceAssetId?: unknown }).sourceAssetId;
        if (typeof sourceAssetId === 'string') used.add(sourceAssetId);
      }
    }
    const entries = doc.assets.filter((asset) => asset.libraryAsset).map((asset) => ({
      poolAssetId: asset.id,
      libraryAssetId: asset.libraryAsset!.libraryAssetId,
      usedOnTimeline: used.has(asset.id),
      licence: asset.libraryAsset!.licenceName,
      licenceUrl: asset.libraryAsset!.licenceUrl,
      attributionRequired: asset.libraryAsset!.attributionRequired,
      attributionText: asset.libraryAsset!.attributionText,
      sourceUrl: asset.libraryAsset!.sourceUrl,
    }));
    const required = entries.filter((entry) => entry.usedOnTimeline && entry.attributionRequired);
    return {
      ok: true,
      assets: entries,
      descriptionCredits: required.map((entry) => entry.attributionText),
      note: required.length
        ? 'Paste descriptionCredits into the video description; they are required by the CC BY licences.'
        : 'No used library asset requires attribution; crediting CC0/public-domain creators is optional.',
    };
  }
  return { error: `unknown tool ${name}` };
}
