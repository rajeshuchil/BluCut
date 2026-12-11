// HTTP routes for the local asset library (local device only, like every
// other route in this server):
//   GET  /api/asset-library/status
//   GET  /api/asset-library/search?q=&category=&type=&limit=&exclude=a,b
//   GET  /api/asset-library/thumb?id=<asset id>
//   POST /api/asset-library/import { ids, projectId, knownHashes }
// Search and import only ever see approved, licence-verified assets; there is
// deliberately no parameter that includes unverified or rejected material.
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { isDirectoryImportProjectId, normalizeDirectoryImportHashes } from '../../shared/directory-import.ts';
import { importLibraryAssets, MAX_LIBRARY_IMPORT_IDS } from '../asset-library/import.ts';
import { sharedAssetLibrary } from '../asset-library/service.ts';
import { projectStoreHttpAuthorized, projectStoreReadAuthorized } from '../project-store-http-auth.ts';
import { UploadTooLargeError } from '../r2.ts';
import { readBody, sendError, sendJson } from './upload-route-http.ts';

export const ASSET_LIBRARY_ROUTE = '/api/asset-library';

// Browsers omit Origin on same-origin GETs, so reads (status/search/thumb)
// use the read rule (loopback + Sec-Fetch-Site); the import POST keeps the
// stricter same-origin write rule.
export function assetLibraryRequestAuthorized(req: IncomingMessage): boolean {
  return req.method === 'GET' || req.method === 'HEAD'
    ? projectStoreReadAuthorized(req)
    : projectStoreHttpAuthorized(req);
}

function authorized(req: IncomingMessage, res: ServerResponse): boolean {
  if (assetLibraryRequestAuthorized(req)) return true;
  req.resume();
  sendError(res, 403, 'asset library access is not authorized for this request');
  return false;
}

function libraryOrError(res: ServerResponse): ReturnType<typeof sharedAssetLibrary> | null {
  try {
    return sharedAssetLibrary();
  } catch (error) {
    sendJson(res, 503, { error: `asset library unavailable: ${error instanceof Error ? error.message : String(error)}` });
    return null;
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!authorized(req, res)) return;
  if (req.method === 'GET' && path === '/status') {
    const library = libraryOrError(res);
    if (library) sendJson(res, 200, library.status());
    return;
  }
  if (req.method === 'GET' && path === '/search') {
    const library = libraryOrError(res);
    if (!library) return;
    const type = url.searchParams.get('type');
    const hits = library.search(url.searchParams.get('q') ?? '', {
      limit: Number(url.searchParams.get('limit')) || 10,
      category: url.searchParams.get('category') ?? undefined,
      ...(type === 'image' || type === 'gif' || type === 'video' || type === 'audio' ? { type } : {}),
      excludeIds: (url.searchParams.get('exclude') ?? '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 200),
    });
    sendJson(res, 200, { approvedOnly: true, libraryRoot: library.root, results: hits });
    return;
  }
  if (req.method === 'GET' && path === '/thumb') {
    const library = libraryOrError(res);
    if (!library) return;
    const record = library.get(url.searchParams.get('id') ?? '');
    const file = record ? library.thumbnailPath(record) : null;
    if (!file) {
      sendError(res, 404, 'no thumbnail');
      return;
    }
    res.writeHead(200, { 'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    createReadStream(file).pipe(res);
    return;
  }
  if (req.method === 'POST' && path === '/import') {
    const library = libraryOrError(res);
    if (!library) return;
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req, 512 * 1024);
      const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object');
      body = parsed as Record<string, unknown>;
    } catch (error) {
      sendError(res, error instanceof UploadTooLargeError ? 413 : 400, error instanceof Error ? error.message : String(error));
      return;
    }
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_LIBRARY_IMPORT_IDS
      || !ids.every((id): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,120}$/.test(id))) {
      sendError(res, 400, `ids must contain 1-${MAX_LIBRARY_IMPORT_IDS} library asset ids`);
      return;
    }
    if (!isDirectoryImportProjectId(body.projectId)) {
      sendError(res, 400, 'a valid projectId is required');
      return;
    }
    const knownHashes = normalizeDirectoryImportHashes(body.knownHashes ?? []);
    if (!knownHashes) {
      sendError(res, 400, 'knownHashes must be SHA-256 hex digests');
      return;
    }
    sendJson(res, 200, await importLibraryAssets(library, { ids, projectId: body.projectId, knownHashes }));
    return;
  }
  req.resume();
  sendError(res, 404, 'unknown asset library route');
}

export function assetLibraryPlugin(): Plugin {
  return {
    name: 'openchatcut-asset-library',
    configureServer(server) {
      server.middlewares.use(ASSET_LIBRARY_ROUTE, (req, res) => {
        void handle(req, res).catch((error) => {
          sendError(res, 500, error instanceof Error ? error.message : String(error));
        });
      });
    },
  };
}
