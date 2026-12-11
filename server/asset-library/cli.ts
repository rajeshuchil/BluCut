// Asset library command line (run with Node 24: npm run library -- <command>).
//
//   status                       where the library is and what it holds
//   report                       counts by category and licence, empty categories, rejections
//   search "<query>" [--category c] [--type t] [--limit n]
//   acquire [--only <category>] [--dry-run]   run the starter plan (network)
//   reindex                      rebuild the search index from the manifest
//   remove <id...> --reason "…"  take assets out (file, preview, record) and log why
import { parseArgs } from 'node:util';
import { LIBRARY_CATEGORIES, LIBRARY_CATEGORY_IDS } from '../../shared/asset-library/types.ts';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { logRejection, readManifest, readRejections, writeManifest } from './manifest.ts';
import { runPlan } from './run-plan.ts';
import { AssetLibrary } from './service.ts';
import { STARTER_PLAN } from './starter-plan.ts';

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

function report(root: string): Record<string, unknown> {
  const { manifest, invalid } = readManifest(root);
  const byCategory = Object.fromEntries(LIBRARY_CATEGORY_IDS.map((id) => [id, manifest.assets.filter((a) => a.category === id).length]));
  const byLicence: Record<string, number> = {};
  for (const asset of manifest.assets) byLicence[asset.licence.id] = (byLicence[asset.licence.id] ?? 0) + 1;
  const byCategoryAndLicence: Record<string, Record<string, number>> = {};
  for (const asset of manifest.assets) {
    byCategoryAndLicence[asset.category] ??= {};
    byCategoryAndLicence[asset.category]![asset.licence.id] = (byCategoryAndLicence[asset.category]![asset.licence.id] ?? 0) + 1;
  }
  const rejections = readRejections(root);
  const rejectionReasons: Record<string, number> = {};
  for (const rejection of rejections) {
    const key = rejection.reason.replace(/"[^"]*"/g, '"…"').replace(/\d+ MiB/, 'N MiB').slice(0, 90);
    rejectionReasons[key] = (rejectionReasons[key] ?? 0) + 1;
  }
  return {
    approvedAssets: manifest.assets.length,
    byCategory,
    byLicence,
    byCategoryAndLicence,
    emptyCategories: LIBRARY_CATEGORY_IDS.filter((id) => byCategory[id] === 0).map((id) => `${id} (${LIBRARY_CATEGORIES[id].label})`),
    invalidManifestRecords: invalid,
    rejectedTotal: rejections.length,
    rejectionReasons,
  };
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      category: { type: 'string' }, type: { type: 'string' }, limit: { type: 'string' },
      only: { type: 'string' }, 'dry-run': { type: 'boolean' }, reason: { type: 'string' },
    },
  });
  const [command = 'status', ...rest] = positionals;
  const library = new AssetLibrary();
  try {
    if (command === 'status') {
      print(library.status());
    } else if (command === 'report') {
      print({ root: library.root, ...report(library.root) });
    } else if (command === 'reindex') {
      library.refresh(true);
      print(library.status());
    } else if (command === 'search') {
      const query = rest.join(' ');
      const type = values.type;
      print(library.search(query, {
        category: values.category,
        limit: Number(values.limit) || 8,
        ...(type === 'image' || type === 'gif' || type === 'video' || type === 'audio' ? { type } : {}),
      }).map((hit) => ({
        id: hit.id, title: hit.title, category: hit.category, type: hit.type,
        seconds: hit.durationSeconds, licence: hit.licence.id, attributionRequired: hit.licence.attributionRequired,
        creator: hit.creator, source: hit.sourceUrl, score: hit.score,
      })));
    } else if (command === 'remove') {
      if (!rest.length || !values.reason?.trim()) {
        print('usage: remove <id...> --reason "why"');
        return 2;
      }
      const { manifest } = readManifest(library.root);
      const removed: string[] = [];
      for (const id of rest) {
        const record = manifest.assets.find((asset) => asset.id === id);
        if (!record) continue;
        rmSync(join(library.root, record.file.relativePath), { force: true });
        if (record.thumbnail) rmSync(join(library.root, record.thumbnail), { force: true });
        logRejection(library.root, { provider: record.source.provider, sourceUrl: record.source.sourceUrl, title: record.title,
          detectedLicence: record.licence.id, reason: `removed after approval: ${values.reason.trim()}` });
        removed.push(id);
      }
      writeManifest(library.root, manifest.assets.filter((asset) => !removed.includes(asset.id)));
      library.refresh(true);
      print({ removed, notFound: rest.filter((id) => !removed.includes(id)), approvedAssets: library.status().approvedAssets });
    } else if (command === 'acquire') {
      const plan = values.only ? STARTER_PLAN.filter((entry) => entry.category === values.only) : STARTER_PLAN;
      if (values['dry-run']) {
        print(plan.map((entry) => `${entry.category} ← ${entry.source}:"${entry.query}" take ${entry.take}`));
        return 0;
      }
      const started = Date.now();
      const reports = await runPlan(library.root, plan, { log: (line) => print(line) });
      library.refresh(true);
      print({ seconds: Math.round((Date.now() - started) / 1000), entries: reports, summary: report(library.root) });
    } else {
      print(`unknown command ${command}`);
      return 2;
    }
    return 0;
  } finally {
    library.close();
  }
}

process.exitCode = await main();
