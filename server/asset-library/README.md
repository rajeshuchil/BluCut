# Local asset library (BluCut)

A licence-verified library of reaction images, illustrations, sound effects,
music, overlays, stickers, stock video and gaming graphics, kept **outside the
repository** and searchable by the editor and the AI agent. Only assets whose
licence was verified at the source as allowing commercial use and modification
are ever indexed, searched or imported.

## Location

Resolved by `location.ts`. Candidates are tried in this order:

1. `OPENCUT_LIBRARY_PATH` (an explicit override). It is persisted.
2. The saved choice in `~/.openchatcut/asset-library.json` (mode 0600). Set
   `OPENCUT_LIBRARY_CONFIG` to use a different file.
3. The preferred drive, `/media/<user>/D/OpenChatCut-Library`. Set
   `OPENCUT_LIBRARY_PREFERRED` to change it.
4. The fallback, `$HOME/OpenChatCut-Library`.

A candidate is refused in any of these cases:

- it is inside a Git working tree;
- its drive is not in `/proc/mounts`;
- it is not writable.

Nothing is created until a candidate passes. If the drive is unavailable, the
fallback is used but never saved as the library path, so the drive is used again
once it is mounted. If no candidate is usable, the HTTP routes answer 503
rather than crashing.

```
OpenChatCut-Library/
  Incoming/{Main-Footage,Voiceovers,B-Roll,Facecam}
  Memes/{Reaction-Images,Funny-Illustrations,Meme-Templates}
  Audio/{Sound-Effects,Background-Music,Funny-Sounds}
  Visual-Assets/{Transitions,Overlays,Stickers-VFX,Gaming-Graphics,Backgrounds,Images}
  Stock-Video/  Exports/  Quarantine/
  Metadata/asset-manifest.json        approved records (source of truth)
  Metadata/rejected-assets.jsonl      every rejection with its reason
  Metadata/attribution/ATTRIBUTION.md credits for every approved asset
  Metadata/library-index.sqlite3      search index (rebuildable)
  Metadata/thumbs/                    320 px previews / waveforms
```

## Licence policy (`shared/asset-library/licence-policy.ts`)

Each licence is accepted only at an exact name and version. Creative Commons
licences are never treated as interchangeable.

| Accepted | Condition |
|---|---|
| CC0 1.0 | None. |
| Public domain (Wikimedia Commons) | Only with a worldwide basis template (PD-self, PD-author, PD-old-70/80/90/100…). |
| CC BY 1.0–4.0 | A named creator is required, and the attribution text is recorded. |
| Pexels, Pixabay and Unsplash licences | Platform licences, used only in stock search results. |

Everything else is rejected:

- NC, ND and SA licences;
- Sampling+;
- the Public Domain Mark alone;
- US-only and ineligibility public domain;
- GFDL;
- unknown, missing or ambiguous licences;
- Commons files with Restrictions, NonFree, or personality-rights, trademark or
  deletion templates;
- providers that have no source verifier.

`libraryRecordProblems()` rejects any record whose metadata is incomplete. A
complete record has all of the following:

- creator, source URL and download URL;
- a licence name, version and URL that match the policy;
- commercial use and modification both set to true;
- an attribution flag and attribution text;
- download and verification dates;
- verification status "approved";
- a public-domain basis, where one applies.

## Acquisition (`npm run library -- acquire`)

Acquisition is keyless and sequential, with polite delays between requests. It
uses the generic user agent `BluCut-local-asset-library/0.1`.

1. **Discover candidates.**
   - Audio: Openverse, restricted to `license=cc0,by` and `source=freesound`.
   - Images and video: Wikimedia Commons search.
2. **Verify at the source.**
   - Freesound: the sound page must contain exactly one licence link, and it
     must match the Openverse claim.
   - Commons: the API's `extmetadata` and templates are checked for each file.
3. **Download** into `Quarantine/`, with a size cap and a SHA-1 check for
   Commons files. The file's SHA-256 is used to catch byte-level duplicates.
4. **Probe and preview.** The app's bundled ffprobe reads the media details and
   a thumbnail or waveform is generated.
5. **Validate** the record, then move the file into its category folder and add
   it to the manifest.

Rejected candidates are deleted and logged. Categories are never force-filled.
The plan is in `starter-plan.ts`. The CLI commands are `status`, `report`,
`search "<query>"`, `acquire [--only <category>] [--dry-run]`, `reindex`, and
`remove <id...> --reason "…"`. The `remove` command deletes the file, preview and record, and logs the reason.
A plan entry can set `titlePattern`, for example an exact emoji codepoint, so loose search hits cannot be
filed under the wrong description. HTTP 429 and 503 responses are retried a bounded number of times,
honouring `Retry-After`.

When `FREESOUND_API_KEY` is set, stock search (`server/plugins/stock.ts`) sends
the API-side filter `(license:"Creative Commons 0" OR license:"Attribution")`.
It also re-checks the licence URL returned with each result. Pexels, Pixabay and
Unsplash results carry their platform licence. The library never stores API keys
or prints their values.

## Search, import and the agent

- **Index.** The search index uses SQLite FTS5 (the same approach as
  `server/storage/fulltext-search.ts`) and is synced incrementally using record
  digests. Search is natural-language, with a comedy, gaming and Hinglish
  synonym list, category and duration hints, and bm25 ranking. Every hit is
  re-validated against the policy before it is returned.
- **Routes.** These live under `/api/asset-library/`:
  - `status`;
  - `search` (approved results only, each with its licence);
  - `thumb`;
  - `import`, which accepts manifest ids only. Before importing, it re-checks
    each file's SHA-256 and confirms the file is inside the library, then
    references it in place.
- **Agent tools** (`src/agent/tools/asset-library-tools.ts`):
  - `search_library_assets` and `import_library_assets`. They accept ids, never
    URLs or paths. They have no option to include unverified material, and they
    never download anything.
  - `list_library_attributions`, which returns the credit lines for the video
    description.

Imported pool assets carry `libraryAsset` provenance: source, creator, licence
and attribution text. It is saved with the project, so it stays attached when
the asset is used on the timeline.

## Tests

`npm run verify:asset-library` covers the licence policy, the location logic,
the end-to-end pipeline and the agent tools, using mocked providers and no API
quota.
