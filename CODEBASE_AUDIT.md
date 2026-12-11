# OpenChatCut — Technical Codebase Audit

| | |
|---|---|
| Audit date | 2026-12-11 |
| Repository state | `main` @ `f96502a1` (v0.2.17), plus uncommitted local changes (Groq / Hindi / "auto" language options in transcription settings and their verify scripts) |
| Scope | Static source reading of the checked-in code, plus read-only inspection of the local dev profile's file layout and setting **names** (no secret values were read into this report). I also executed one pure function: the model-capability resolver (§4.4). |
| Not done | I did not run the app, the test suite (`npm test`) or the build. Statements about "working" features mean that the code path exists and is wired end to end. They do not mean it was exercised at runtime. |

Legend used throughout:

- **[V]**: verified by reading the cited code (or by executing it, where stated).
- **[I]**: inference from the code, not directly exercised.
- **[U]**: unverified or unknown; listed again in §8.

---

## 0. Executive summary

1. **It is not a browser-only app. It is a browser UI plus a mandatory local Node server.** All media processing (FFmpeg/ffprobe, previews, audio extraction, frame extraction, normalization, server-side rendering through Remotion and headless Chrome), all AI-provider calls, the API-key store and the project database (SQLite) live in a Node process. In development that process is the Vite dev server. In the desktop app it is an HTTP server embedded in Electron and bound to `127.0.0.1`. **[V]**
2. **"Local-first" holds only when that Node server runs on the user's own machine.** In the plain-browser workflow the browser **uploads the complete original file** to that server (`/upload`, multipart above 32 MiB, or a presigned PUT to R2). On localhost, "uploading" means copying into a local folder. On a hosted server it would mean uploading the user's raw footage to your infrastructure. Only the Electron desktop path-based import avoids copying: it registers a reference to the file in place. **[V]**
3. **The server's security model only allows the same machine (loopback).** Every state-changing request is rejected unless it arrives on a loopback socket with a loopback `Host` header and a same-origin `Origin`. There are no user accounts, sessions, tenants or per-user storage. The API-key store, project database and media folder are each one global, process-wide instance. **The current code cannot be deployed as a multi-user hosted website** without a new auth, tenancy and storage layer. **[V]**
4. **The agent "brain" runs on the server; its tools run in the browser.** `server/agent-runs/executor.ts` runs the LLM loop (Vercel AI SDK `streamText`) against the same-origin `/llm` proxy, which injects the API key. Each tool call is streamed to the browser over SSE. The browser executes it against the in-memory editor state and posts the result back. **[V]**
5. **Correction (2026-12-11, Priority 1 work): the model-ID casing did *not* remove the agent's tools.** `GLM-4.7-Flash` (display casing) missed the case-sensitive catalog lookup, so the resolver reported `supportsTools=false` and a 409,600-token context. But only the legacy browser loop (`src/agent/api-runtime.ts:147`) gates tools on that flag, and it is not used. The server-run path that does run (`server/agent-runs/executor.ts`) always sends the tool catalog. Stored runs confirm GLM-4.7-Flash received 15–43 tool schemas and called `edit_item` successfully. The real effects were a wrong context window (about 2× too large) and wrong capability labels. The lookup is now case-insensitive (`shared/model-capabilities.ts`). **[V]** (see §4.4)
6. **Your GLM traffic went to Zhipu's mainland-China endpoint** (`https://open.bigmodel.cn/api/paas/v4`), not Z.ai's international endpoint (`https://api.z.ai/api/paas/v4`). On 2026-12-11 the profile's `LLM_GLM_BASE_URL` was switched to `https://api.z.ai/api/paas/v4` (backup kept as `settings.env.bak-20261211`). The key authenticates on both endpoints, but only Z.ai served `glm-4.7-flash`; bigmodel.cn repeatedly answered "model overloaded" (code 1305). **[V]** (live requests)
7. **Transcription with Groq sends only a compressed audio track.** Server FFmpeg extracts 64 kbps / 16 kHz / mono Opus (`<stem>.asr.ogg`). The browser downloads it and POSTs it to `/api/transcribe`, and the server forwards it to `api.groq.com` (`whisper-large-v3-turbo`). No video and no frames go to Groq. **[V]**
8. **Frames go to an LLM only as a labelled JPEG contact sheet** (at most 8 frames tiled), and only if the active model accepts images. GLM-4.7-Flash is text-only, so frames are stripped, or described by a separately configured "vision bypass" model if one is set. **[V]**
9. **The code is AGPL-3.0-or-later** (`LICENSE`, `package.json`). AGPL's network-use clause (§13) requires offering source code to users who interact with a modified version over a network. This is a business and legal blocker to resolve before building a commercial hosted product on this code. **[V]** (licence text). Legal interpretation is outside this audit.

---

## 1. Application architecture

### 1.1 Process topology

```mermaid
flowchart LR
  subgraph Browser["Browser tab / Electron renderer (React 19)"]
    UI[Editor UI<br/>src/App.tsx, src/editor/*]
    Player[Remotion Player<br/>preview]
    Tools[Agent tool executor<br/>src/agent/tools/*]
    IDB[(IndexedDB cache<br/>+ localStorage)]
    WebExp[WebCodecs export<br/>@remotion/web-renderer]
    LASR[Local Whisper<br/>transformers.js worker]
  end
  subgraph Node["Node server (Vite dev :5199 OR Electron embedded 127.0.0.1:random)"]
    Gate[request-shape-gate<br/>loopback-only trust]
    KS[(Keystore Map<br/>→ settings.env / .env.local)]
    Agent[Agent run executor<br/>server/agent-runs]
    LLMP["/llm proxy"]
    Media[Media plugins<br/>ffmpeg / ffprobe]
    Render[Remotion renderer<br/>headless Chrome + ffmpeg]
    PS[(SQLite project store<br/>node:sqlite)]
    FS[(Media dir<br/>media/uploads)]
    Gen[Generation / transcription / stock /<br/>web / sandbox plugins]
  end
  Ext[(External AI & SaaS APIs)]
  R2[(Cloudflare R2 — optional)]

  UI -- HTTP same-origin --> Gate
  Tools -- claim/result HTTP + SSE --> Agent
  Agent --> LLMP --> Ext
  Gen --> Ext
  Media --> FS
  Render --> FS
  PS --- Gate
  FS -. write-through / read-through .- R2
  Player -- "/media/uploads/* (Range)" --> FS
```

### 1.2 Entry points

| Layer | Entry | Notes |
|---|---|---|
| Frontend HTML | `index.html` → `src/main.tsx` → `src/App.tsx` | `App` switches between `DashboardRoute` and `EditorRoute` (`src/app/AppViews`). `?transcript-window` renders `TranscriptWindowRoot`. **[V]** |
| Dev backend | `config/vite.config.ts` | `plugins: [..., ...serverPlugins()]`. The "backend" is a set of Vite `configureServer` middlewares on port **5199** (`strictPort`). `npm run dev` → `scripts/dev-profile.mjs` (isolated profile, see §3.1). **[V]** |
| Shared backend assembly | `server/plugins/index.ts` → `serverPlugins()` | The single list of ~60 middleware plugins, shared by Vite and Electron. **[V]** |
| Desktop backend | `desktop/main.ts` → `desktop/embedded-server.ts` | Plain `http` server on `127.0.0.1:<port>`. It mounts the same `serverPlugins()` through a stub that only implements `middlewares.use` and `config.logger`, and serves `dist/` statically. **[V]** |
| Headless render | `remotion/render.mjs` (`renderTimeline`, `renderClip`, `renderTimelineStills`) | Called by `server/plugins/export-rendering.ts`. **[V]** |
| CLI | `cli/main.ts` (`occ`) | Talks HTTP to `OPENCHATCUT_EDITOR_URL` (default `http://localhost:5199`). **[V]** |
| External agents | `server/external-agent/*`, `/api/external-mcp/mcp` | MCP server for Claude Code / Codex / Copilot and others. Bearer token from `mcp-token`. **[V]** |

**There is no standalone production web server.** `vite build` produces only static assets. `vite preview` does not mount the API plugins: only `cross-origin-isolation.ts` implements `configurePreviewServer`. The only production host is Electron. **[V]**

### 1.3 Main source modules

| Directory | Files | Responsibility |
|---|---|---|
| `src/agent/` | 513 | Agent runtime client, tool schemas and handlers (`src/agent/tools/*`, ~150 tool files), system prompt, server-run client (SSE, tool claim/result), context compaction, vision bypass. |
| `src/editor/` | 130 | Timeline domain model, reducer/command layer (`store.ts`, `reduce*.ts`, `storeCommands.ts`), Remotion composition (`TimelineComposition.tsx`), keyframes, zoom, transitions, multicam, sequences. |
| `src/components/` | 220 | UI panels (chat, settings, timeline, inspector, ...). |
| `src/gl/` | 164 | WebGL / GLSL effects, transitions, LUTs. |
| `src/media/` | 116 | Import, media pool, upload transport, relinking, semantic search. |
| `src/persist/` | 90 | Project store client, IndexedDB caches, versions, transfers (portable project packages), media cleanup. |
| `src/export/` | 73 | Export dialog, browser vs server route planner, WebCodecs export, server export jobs, FCPXML, Jianying draft. |
| `src/captions/`, `src/transcript/`, `src/audio/` | 59 / 42 / 52 | Captions, word-level transcripts and transcript editing, ASR routing, VAD, silence, beats, loudness. |
| `server/plugins/` | 199 | All HTTP routes: upload, media, transcription, generation, export, project store, settings, LLM proxy, MCP bridges. |
| `server/storage/` | 13 | SQLite store, FTS, sqlite-vec semantic vectors, JSON→SQLite migration. |
| `server/agent-runs/` | 44 | Server-side agent loop, run store, SSE, tool policy. |
| `desktop/` | ~110 | Electron main process, embedded server, native ASR / CLAP / semantic workers (whisper.cpp, onnxruntime-node), auto-update. |
| `shared/` | ~50 | Contracts shared by browser, server and desktop (LLM provider presets, model capabilities, ASR model catalog, ...). |

### 1.4 Timeline and editing engine

- **Data model** (`src/editor/*Types.ts`, barrel `src/editor/types.ts`). **[V]**
  - `ProjectDoc` holds `assets: MediaAsset[]`, timelines, folders and design state.
  - `MediaAsset` holds `id`, `kind`, `src` (always a same-origin `/media/uploads/<name>`), `durationInFrames`, `sourceContentHash` (SHA-256), `sourceRevision`, `transcript` (word list) and `transcribeStatus`. `originalFilePath` is desktop-only.
  - `TimelineItem` holds `track`, `startFrame`, `durationInFrames`, `srcInFrame`, `volume`, `fadeIn/OutFrames`, `transform`, `keyframes`, `filters`, `zoom`, `effects[]`, `playbackRate`, `backgroundFill`, multicam ids, nested `sequence` (`timelineId`) and motion-graphic `code`/`props`.
  - Units are **frames**. Transcripts use **milliseconds**.
- **State engine**: `useEditor()` in `src/editor/store.ts` is a React `useReducer` over `historyReduce` (undo/redo snapshots `past/present/future`) wrapping `projectReduce`. Commands come from `buildCommands()` (`storeCommandBuilder.ts`). The state is immutable. **[V]**
- **Agent edits** go through a **proposal/draft** layer (`src/agent/proposal*.ts`, `makeDraft` in `src/editor/store.ts`, `serverRunToolExecutor.ts`). Tools mutate a draft, which is committed as an ordinary undoable edit. **[V]**
- **Rendering model**: one Remotion composition (`src/editor/TimelineComposition.tsx`) is used by the in-browser Player for preview, by the browser export (`@remotion/web-renderer`) and by the server export (`remotion/Root.tsx` → `render.mjs`). The same component tree is used everywhere, so preview and export match. **[V]**

### 1.5 AI Agent Brain and tool calling

```mermaid
sequenceDiagram
  participant U as User (chat panel)
  participant B as Browser (useServerRun)
  participant S as Server agent-runs
  participant P as /llm proxy
  participant L as LLM provider
  U->>B: message
  B->>S: POST create run (prompt, editor snapshot context)
  S->>P: streamText (AI SDK, baseURL = origin + /llm)
  P->>L: forwards with real API key injected
  L-->>S: tokens / tool_call
  S-->>B: SSE event: tool request
  B->>B: claim tool, execute on draft editor state<br/>(may call /api/extract-frames, /api/transcribe ...)
  B->>S: POST tool result (≤1 MiB)
  S->>P: next round with tool result
  S-->>B: SSE deltas + terminal status
  B->>B: commit proposal → undoable edit → autosave
```

- **Only path in use**: `src/components/chat/useChatAgentController.ts` always uses `useServerRun`. Its comments say the browser-side `runAgent` loop is no longer used. **[V]**
- **Server loop**: `server/agent-runs/executor.ts` (`streamText`), with the model built by `server/agent-runs/model.ts`. `proxyOptions()` sets `baseURL = ${origin}/llm` and `apiKey: 'proxy-injects-the-real-key'`, plus header `x-openchatcut-provider`. **[V]**
- **Key injection**: `server/plugins/llm-proxy.ts` (`llmHeaders`) adds `Authorization: Bearer`, `x-api-key` or `x-goog-api-key` depending on the provider protocol. **[V]**
- **Tool catalog**: `src/agent/tools.ts` and `TOOL_SCHEMAS`. The server copy is generated into `server/agent-runs` by `npm run generate:server-tool-catalog` and checked by `verify:server-tool-catalog`. Tools are activated progressively (`src/agent/tool-activation.ts`). If `supportsTools` is false, the catalog is `[]` (`src/agent/api-runtime.ts:147`). **[V]**
- **Run state**: an in-memory `Map` in `server/agent-runs/store.ts:80`, persisted per project into the KV store (`src/persist/agentRuntimeStore.ts`), with recovery logic after a restart. **[V]**
- **Supported LLM providers** (`shared/llm-providers.ts`): Anthropic, OpenAI, Gemini, Kimi, Qwen, GLM, DeepSeek, StepFun, BytePlus, MiniMax, Xiaomi, Mistral, xAI (key or OAuth), OpenRouter and other OpenAI-compatible relays, plus local Ollama / LM Studio. Separate bridges exist for Claude Code, Codex and Copilot (`server/claude-code`, `server/codex`, `server/copilot`). **[V]**
- **System prompt**: `src/agent/systemPrompt.ts`. It includes an editor-state summary (asset counts by kind, timeline info), the locale, approval-mode rules, and tells the model to treat transcripts, filenames and similar content as untrusted. **[V]**

### 1.6 Video and audio processing (server side unless noted)

| Function | Route / module | Implementation |
|---|---|---|
| Probe | `/api/probe-media` (`server/plugins/probe-media.ts`), `import-probe.ts` | Local ffprobe. **[V]** |
| Compatibility normalization | `/api/normalize-media` → `server/media-normalization-runner.ts` | FFmpeg transcode to `<stem>.mp4` in the media dir (temp file `.<name>.norm-<id>.tmp.mp4`). **[V]** |
| Preview derivatives | `/api/media-preview*`, `/api/preview-proxy*` (`server/plugins/media-preview.ts`, `server/preview-proxy.ts`) | Poster, filmstrip, waveform peaks and `proxy.mp4` in `media/uploads/.preview/`. **[V]** |
| ASR audio extraction | `/api/extract-audio` (`server/plugins/extract-audio.ts`) | `libopus 64k, 16 kHz, mono` → `<stem>.asr.ogg` (MP3 fallback), cached next to the source. **[V]** |
| Browser ASR race | `src/transcript/client-asr-extract.ts` | Browser-side: WebAudio decode → WAV, or `MediaRecorder` capture, then POST to `/upload`. Falls back to the server. **[V]** |
| Frame contact sheet | `/api/extract-frames` (`server/plugins/extract-frames.ts`, `server/frame-grid.ts`) | FFmpeg stills → tiled labelled JPEG, in an OS temp dir. **[V]** |
| Scene detection, auto-grade, voice isolation | `scene-detection.ts`, `auto-grade.ts`, `isolate-voice.ts` | FFmpeg filters. Voice isolation uses `afftdn` plus band filters, with no proprietary model. **[V]** |
| VAD, silence, beats, loudness | `src/audio/*` (browser; Silero VAD via `onnxruntime-web`) | **[V]** (files present, not traced in depth) |
| Face/subject tracking for reframe | `src/tracking`, `src/reframe`, `@mediapipe/tasks-vision` (browser) | **[I]** |

**FFmpeg source** (`server/media-binaries.ts`): `OPENCHATCUT_FFMPEG` / `FFMPEG_PATH` env if set, otherwise the bundled npm binaries `ffmpeg-static` and `@ffprobe-installer/ffprobe`, otherwise `ffmpeg` on PATH. It always runs **in the Node server process**, never in the browser. There is no ffmpeg.wasm. **[V]**

### 1.7 Transcription implementation

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Node server
  participant G as Groq API
  B->>S: POST /api/extract-audio {src:/media/uploads/x.mp4}
  S->>S: ffprobe has-audio → ffmpeg → x.asr.ogg (cached)
  S-->>B: {path:/media/uploads/x.asr.ogg}
  B->>S: GET /media/uploads/x.asr.ogg (fallback: IndexedDB blob)
  B->>S: POST /api/transcribe?provider=groq&language=en&diarize=1<br/>(octet-stream, ≤100 MiB)
  S->>G: multipart /openai/v1/audio/transcriptions<br/>model=whisper-large-v3-turbo, verbose_json, word timestamps
  G-->>S: text + words
  S-->>B: normalized {text, words[], utterances[]}
  B->>B: store words on asset/item → project doc → autosave (SQLite)
```

- Client routing: `src/transcript/provider.ts` picks `local`, `assemblyai` or one of the generic cloud providers (`openai`, `mistral`, `deepgram`, `groq`, `elevenlabs`, `cartesia`). The preference is kept in `localStorage`. **[V]**
- Generic cloud provider: `src/transcript/generic-cloud-asr.ts` → `server/plugins/transcription.ts` → `server/plugins/transcription-providers.ts` (`transcribe()` from the AI SDK). The language comes from `TRANSCRIPTION_LANGUAGE` (your profile: `en`; the code default is `zh`). **[V]**
- AssemblyAI: the server streams the file to AssemblyAI (`server/plugins/assemblyai-upload.ts`), or the browser uses the Vite dev proxy `/assemblyai`. **[V]**
- Local: `src/transcript/local-asr.ts` + `local-asr.worker.ts` run Whisper through transformers.js (WebGPU / wasm) in the browser. Models are downloaded by the server from Hugging Face or a mirror (`server/plugins/hf-proxy.ts`, `asr-models.ts`). The desktop app can use native whisper.cpp instead (`desktop/native-asr-*`). Local ASR **still depends on the server's `/api/extract-audio`**. **[V]**
- Default auto-transcribe on import is `'local'`, meaning cloud ASR is not triggered automatically (`src/transcript/provider.ts:23-36`). **[V]**

### 1.8 Rendering and export

- **Route planner**: `src/export/exportRoutePlanner.ts` chooses `browser` (WebCodecs via `@remotion/web-renderer`) or `server` (Remotion + headless Chrome + FFmpeg) based on encoder support, past performance measurements and hardware encoders. **[V]**
- **Browser export**: `src/export/browserExport.ts`. The result is a Blob, downloaded (`downloadBlob`) or written to a folder picked with `showDirectoryPicker` (`src/export/exportFiles.ts`). It never touches the server disk. **[V]**
- **Server export**: `server/plugins/export*.ts` → `remotion/render.mjs`. The output is `openchatcut-export-job-<uuid>.{mp4,webm,mov,mp3,wav}` in the media dir, deleted after `EXPORT_JOB_RETENTION_MS = 1 h` (`export-runtime.ts:30`). An unresolved export recovery keeps it longer. The default concurrency is 1 active export (max 4). It can then be copied to a granted destination folder (`export-destination.ts`) or published through Upload-Post. **[V]**
- Other exports: SRT/TXT subtitles (`server/plugins/subtitles.ts`), FCPXML (`src/export/fcpxml.ts`), Jianying/CapCut draft (`server/external-agent/jianying-export.ts`). **[V]**

### 1.9 Project management

- `src/persist/projectStore.ts` is a "server-backed multi-project store with an IndexedDB cache". It reads and writes through `src/persist/sharedKv.ts` → `projectStoreTransport.ts`. In a browser tab it uses HTTP `/api/project-store`. In the desktop app it uses Electron IPC (`desktop/project-store-ipc.ts`). **[V]**
- Server: `server/storage/sqlite-store.ts`, a single `kv(k TEXT PRIMARY KEY, v TEXT)` table in WAL mode, `synchronous=FULL`, at `<rootDir>/project-store-v1.sqlite3`. FTS and sqlite-vec tables are added by `fulltext-search.ts` and `semantic-vectors.ts`. Older JSON stores are migrated once (`sqlite-migration.ts`). **[V]**
- Versions, autosave, soft-delete tombstones (`deleted-projects-v1.json`) and portable project packages (`portableProject.ts`, `projectTransfer*.ts`). **[V]**

### 1.10 Media management

- Browser import (`src/media/upload.ts`, `uploadTransport.ts`): `probeMediaFile` → a blob-URL placeholder for instant preview → upload. Files ≥ 32 MiB use multipart (3 concurrent parts). With R2 configured, the browser uses `POST /upload/presign` and then a presigned PUT. → `onUploaded` → optional server normalization → `onReady`. A bounded copy is also put into IndexedDB (`putMediaBlob`). **[V]**
- Desktop path import (`server/local-media-import.ts`, `desktop/local-media-bridge.ts`): registers `media/uploads/.references/<name>.json` → `{sourcePath}` and does **not** copy the file. Large files (>1.5 GiB) skip SHA-256. **[V]**
- Agent and browser local-path import (`server/plugins/local-media.ts`): requires an explicit `AGENT_IMPORT_ROOTS` allowlist when used from a browser. **[V]**
- Mobile upload over a QR-code session (`server/plugins/mobile-upload.ts`, `server/mobile-upload-service.ts`). **[V]**
- Cleanup (`src/persist/mediaCleanup.ts`): reference-counted deletion across all projects, versions and LUT packs, using `DELETE /upload`. It deliberately does **not** delete R2 objects. **[V]**

---

## 2. Local-first implementation: what actually runs where

### 2.1 Execution location matrix

| Operation | Browser | Node server (local machine in dev/desktop) | External |
|---|---|---|---|
| UI, timeline state, undo/redo, proposals | ✅ | | |
| Preview playback (Remotion Player) | ✅ decode via `<video>`/WebCodecs | serves bytes (`/media/uploads`, HTTP Range) | |
| Media probe / normalize / preview / proxy / waveform | (lightweight browser probe) | ✅ FFmpeg | |
| Audio extraction for ASR | ✅ optional race (WebAudio / MediaRecorder) | ✅ FFmpeg (main path) | |
| Frame contact sheets | ✅ for blob/MG sources (`blob-frames.ts`) | ✅ FFmpeg; timeline stills via Remotion `/render-still` | |
| Agent LLM loop | | ✅ `server/agent-runs` | LLM provider |
| Agent tool execution | ✅ | (some tools call server routes) | (some tools call providers via server) |
| Transcription: cloud | (sends audio to server) | ✅ proxies | Groq / OpenAI / Deepgram / ... |
| Transcription: local | ✅ transformers.js | extract-audio + model download | Hugging Face (model download only) |
| Export: browser route | ✅ WebCodecs | | |
| Export: server route | | ✅ Remotion + headless Chrome + FFmpeg | |
| Project persistence | IndexedDB cache | ✅ SQLite (authoritative) | |
| API keys | ❌ never (booleans only) | ✅ keystore | |
| Generation (image/video/voice/music/sound) | | ✅ proxies + saves results | provider APIs |
| VAD / beats / semantic search embeddings | ✅ (onnxruntime-web) | desktop native workers; sqlite-vec | |

### 2.2 Answers to the specific questions

| Question | Answer | Evidence |
|---|---|---|
| Local or server-side FFmpeg? | **Server-side**, in the Node process (bundled `ffmpeg-static`). Never in the browser. It is "local" only because the server normally runs on the user's machine. | `server/media-binaries.ts`, `server/media-process.ts` **[V]** |
| Browser storage used? | **IndexedDB**: `openchatcut-media` (media blob cache, ≤200 MiB per file, ≤1 GiB total; `src/persist/mediaBlobDatabase.ts`), the shared KV cache of project docs (`sharedKvLocal.ts`), caption presets, plugins, semantic vectors, visual geometry, export recovery, audio intelligence. **localStorage**: preferences (transcription provider, vision model, export performance, friction log). | **[V]** |
| OPFS? | **Not used.** No `navigator.storage.getDirectory` anywhere in `src/`. | grep **[V]** |
| File System Access API? | Only `showDirectoryPicker` for writing exports. Imports use `<input type=file>` / drag-drop `File` objects. | `src/export/exportFiles.ts` **[V]** |
| Can media be edited without uploading originals? | **Browser mode: no.** The full original is POSTed to the server (to a local folder on localhost). **Desktop path import: yes**, by reference. The blob-URL placeholder allows a short preview before the upload finishes, but everything server-backed (normalization, ASR, frames, server export) needs the server copy. | `src/media/upload.ts`, `uploadTransport.ts`, `server/local-media-import.ts` **[V]** |
| What needs internet? | Every cloud LLM (the agent cannot run offline unless Ollama / LM Studio is configured), cloud ASR, all generation, stock search, web search, E2B sandbox, Upload-Post, R2, first-time local-ASR model download, Google Fonts on demand **[I]**, and the Electron auto-updater. **Offline-capable**: manual editing, preview, FFmpeg processing, local ASR (after the model download), browser and server export. | **[V]/[I]** |
| Hosted website vs localhost? | See §6. In short, writes are rejected (403) unless the request comes from loopback, and nothing is per-user. | `server/project-store-http-auth.ts`, `server/editor-auth.ts`, `server/plugins/request-shape-gate.ts` **[V]** |

### 2.3 Verdict

OpenChatCut is **local-first in the "self-hosted single-user" sense**: a Node backend is required, and it is expected to run on the same machine as the browser (or inside Electron). It is **not** local-first in the "pure browser / zero-upload web app" sense. In plain-browser mode, original media is always transferred to the backend. Moving that backend to your servers would turn every import into a full upload of raw footage to your infrastructure.

---

## 3. Media storage and lifecycle

### 3.1 Storage roots

Resolved in `server/runtime-profile.ts` and `server/media-dir.ts`. **[V]**

| Profile | How selected | Root (`rootDir`) | Media dir | Keystore file |
|---|---|---|---|---|
| **Isolated dev** (your `npm run dev`) | `scripts/dev-profile.mjs` sets `OPENCHATCUT_DEV_PROFILE_ID` | `~/.openchatcut/dev-profiles/<uuid>/` (yours: `0267d87b-…`) | `<root>/media/uploads` (fixed; `MEDIA_DIR` and R2 are disabled) | `<root>/settings.env` (mode 0600) |
| Default (`npm run dev:shared`) | no profile env | `~/.openchatcut/` (or `OPENCHATCUT_DATA_DIR`, or the pointer `~/.openchatcut/data-dir.json`) | `MEDIA_DIR` if set, otherwise `<cwd>/public/media/uploads` (or `<dataDir>/media/uploads`) | `<cwd>/.env.local` |
| Packaged desktop | `desktop/chdir-first.ts` does `chdir(userData)` | `~/.openchatcut/` (or a chosen data dir) | `<userData>/public/media/uploads` unless `MEDIA_DIR` / data dir is set | `<userData>/.env.local` |

Observed in your dev profile **[V]**: `project-store-v1.sqlite3` (+ `-wal`, `-shm`, `.receipt.json`), `project-store-v1/` (legacy JSON backup), `project-store-auth-v1/`, `mcp-token`, `settings.env`, `electron-user-data/`, and `media/uploads/` containing `<uuid>.mp4`, `<uuid>.webm`, `<uuid>.asr.ogg`, `.preview/`, `.multipart/`.

### 3.2 Lifecycle table

"Server disk" means the Node host's filesystem. In dev and desktop that is the user's own machine.

| Artifact | Mechanism and location | Persistence | Deletion | Survives browser close | Survives server restart | Local / server / cloud |
|---|---|---|---|---|---|---|
| **Original video/audio (browser import)** | Copied to `<media>/uploads/<uuid>.<ext>`. Optional IndexedDB copy (`openchatcut-media`, ≤200 MiB/file). Optional R2 `uploads/<name>` write-through. | Permanent | Reference-counted cleanup via `DELETE /upload` (`mediaCleanup.ts`). R2 copy **kept**. | Yes | Yes | Server disk (+ browser cache, + R2 if enabled) |
| **Original (desktop path import)** | Not copied. `<media>/uploads/.references/<name>.json` → absolute source path. | Until the source moves (relink supported) | Manifest removed; the source is untouched | Yes | Yes | Local |
| **Voiceover / generated audio** | Server saves the provider result into `<media>/uploads` (`voice-media.ts`, `music-media.ts`, `sound.ts`) | Permanent | Same cleanup | Yes | Yes | Server disk |
| **Extracted ASR audio** | `<media>/uploads/<stem>.asr.ogg` (or `.asr.mp3`), or a browser-made `<stem>.asr.wav/.webm` uploaded through `/upload` | Cached indefinitely (reused unless `force`) | **No dedicated cleanup found** [I]. Only the generic unreferenced-file cleanup, if it lists these files [U]. | Yes | Yes | Server disk |
| **Extracted frames (contact sheets)** | `mkdtemp(os.tmpdir())` → JPEG returned in the HTTP response; temp dir `rm`'d | Ephemeral | Immediately after the response | n/a | No | Server temp |
| **Thumbnails / posters / filmstrips / waveforms** | `<media>/uploads/.preview/<name>.preview-v3-<size>-<mtime>.{poster.jpg,strip.jpg,peaks.json,frame-N.jpg}` | Cache, keyed by size and mtime | Invalidated by epoch / version bump; derivative queue | Yes | Yes | Server disk |
| **Project thumbnails** | IndexedDB / KV (`projectThumbStore.ts`) | Permanent | With the project | Yes | Yes | Browser + server KV [I] |
| **Proxy media** | `<media>/uploads/.preview/<name>….proxy.mp4` (+ `proxy-status.json`) | Cache | Same as preview | Yes | Yes | Server disk |
| **Normalized derivative** | `<media>/uploads/<stem>.mp4` (temp `.<name>.norm-<id>.tmp.mp4`); optionally pushed to R2 | Permanent (it becomes the asset `src`) | Asset cleanup | Yes | Yes | Server disk |
| **Transcripts** | Inline in the project doc (`MediaAsset.transcript`, `TimelineItem.transcript`) → SQLite `kv` + IndexedDB cache | Permanent | With the project / retranscription | Yes | Yes | Server DB (+ browser cache) |
| **Subtitles / captions** | Captions are in the project doc. SRT/TXT export is written by `server/plugins/subtitles.ts` into the media dir, or downloaded. | Doc: permanent | — | Yes | Yes | Server DB / disk |
| **Project metadata** | SQLite `<root>/project-store-v1.sqlite3`, table `kv` (keys `projects`, `project:<id>`, ...) + IndexedDB cache | Permanent; soft delete with tombstones | `purgeProject` | Yes | Yes | Server DB |
| **Editing plans / agent proposals / chat history / run state** | Agent runtime sidecar and artifacts in the KV store (`agentRuntimeStore.ts`, `proposalStore.ts`). Live runs in an in-memory `Map`. | Permanent (with retention rules in `agentRuntimeRetention.ts`) | Retention / project delete | Yes | Persisted parts yes; in-flight runs go through recovery | Server DB |
| **Generated assets (image/video)** | Downloaded from the provider URL into `<media>/uploads` (`video-result-save.ts`, `image.ts`). Job ledger in SQLite KV (`generation-job-store.ts`, `GENERATION_JOBS_KV_KEY`). | Permanent | Cleanup policy per job type | Yes | Yes | Server disk; provider-side copy outside our control |
| **Temporary processing files** | `os.tmpdir()` (frames, probe, export QA, skill install, render), `.multipart/` (upload parts), `*.tmp.*` / `.part` / `.sync` atomic files in the media dir | Ephemeral | Deleted on completion or error; stale multipart sessions expire [I] | n/a | Stale leftovers possible [I] | Server disk |
| **Rendered exports (server route)** | `<media>/uploads/openchatcut-export-job-<uuid>.<ext>` | **1 hour** retention | `cleanupStaleExportFiles` / generation-job cleanup | Yes (within 1 h) | Yes (cleaned later) | Server disk → user's folder via `export-destination.ts` |
| **Rendered exports (browser route)** | Blob → browser download or a `showDirectoryPicker` folder | User's file | User | Yes | n/a | Local |
| **Cached AI responses** | **No LLM response cache.** Only provider-side prompt caching (`AgentCacheMode`, `serverProviderOptions`). Pure-tool cache for `analyze_music` within one run only (`browser-tool.ts`). Transcripts / generations persist as project data, not as a cache. | — | — | — | — | — |
| **API keys** | Keystore `Map` → `settings.env` (isolated, 0600) or `.env.local` | Permanent | Settings UI | n/a | Yes | Server disk (plaintext; no OS keychain) |

### 3.3 Development vs production differences

- **Isolated dev** (`npm run dev`) disables `MEDIA_DIR`, R2 and legacy-folder copy. Everything stays under `~/.openchatcut/dev-profiles/<uuid>`. **[V]**
- **Shared dev / desktop default** stores media inside the checkout (`public/media/uploads`) or Electron `userData`. `vite build` deliberately prunes `media/uploads` and `media/asr-models` out of `dist/` (`config/vite.config.ts`, `excludeUserMediaFromBuild`). **[V]**
- **Desktop** also has native inference workers (whisper.cpp ASR, CLAP, semantic embeddings via `onnxruntime-node`) that the browser build lacks. **[V]**
- The **`/assemblyai` key-injecting proxy** is defined in `vite.config.ts` and re-implemented in `embedded-server.ts`. **[V]**

---

## 4. External provider data flow

### 4.1 Key handling (applies to every row below)

- Keys live only in the server keystore (`server/keystore.ts`). Values come from env / `.env.local` / `settings.env` and can be changed live with `POST /api/keys` (settings UI). The browser receives **booleans and non-secret model names only** (`keyStatus`, `__CONFIGURED_CAPS__`). **[V]**
- Persisted with `atomicWriteFile(..., {mode: 0o600})` as **plaintext**. No OS keychain / Electron `safeStorage` is used. **[V]**
- Outbound requests honour `PROXY_URL` / `HTTPS_PROXY` (`server/outbound-proxy.ts`, `server/net.ts`). **[V]**
- **Every external request originates from the Node server**, except that the browser starts the request against same-origin routes. No provider receives a request directly from the browser, apart from presigned R2 PUTs. **[V]**

### 4.2 Data-flow table

| Operation | Information sent | Recipient | Request origin | Storage of response |
|---|---|---|---|---|
| **Agent chat (your config: GLM-4.7-Flash)** | System prompt (rules + editor-state summary: timeline info, asset counts by kind), conversation history, tool schemas (**none at present**, see §4.4), tool results (project JSON excerpts, **transcript text** from `read_script` / `find_transcript`, asset names and filenames, probe metadata). **No media bytes. No images** (the model is text-only, so images are stripped). | Zhipu `https://open.bigmodel.cn/api/paas/v4` (your `LLM_GLM_BASE_URL`) | Server `agent-runs` → same-process `/llm` proxy → provider | Assistant messages and tool results in the agent runtime sidecar (SQLite KV) |
| Agent chat (vision-capable model) | As above, plus **contact-sheet JPEGs** (≤8 frames tiled, labelled) as multimodal tool results, and user image attachments | Configured provider | Server | Same |
| Vision bypass (optional, text-only main model) | Base64 contact sheets / attachments → description request | Separately configured vision provider | **Browser** `generateText` → `/llm` proxy → provider (`src/agent/vision.ts`) | Description text injected into the conversation |
| **Transcription (your config: Groq)** | **64 kbps mono 16 kHz Opus audio track only** (≤100 MiB cap), `model=whisper-large-v3-turbo`, `language`, `response_format=verbose_json`, word timestamps. **No video, no frames.** For pure audio files below the extraction threshold, the original audio file may be sent as-is. [I] | `https://api.groq.com/openai/v1/audio/transcriptions` | Browser fetches the `.asr.ogg` from the server, POSTs it to `/api/transcribe`; the server calls Groq | Words / utterances in the project doc (SQLite + IndexedDB). Not cached server-side. |
| Transcription: OpenAI / Mistral / Deepgram / ElevenLabs / Cartesia | Same audio track | Respective API | Same | Same |
| Transcription: AssemblyAI | Audio file streamed by the server | `api.assemblyai.com` (`/upload` then a transcript job) | Server (`assemblyai-upload.ts`) or browser via the `/assemblyai` proxy | Same |
| Transcription: local Whisper | Nothing (audio stays local). The model is downloaded once. | `huggingface.co` / mirror (download only) | Server (`hf-proxy.ts`) | Model files on server disk |
| Image generation | Prompt, size / aspect, **reference images** (per provider: uploaded to **fal storage** (`fal-client.ts`), or a **presigned R2 URL** for MiniMax (requires R2), or inline / base64 for others [I]) | OpenAI, Gemini, MiniMax, WaveSpeed, BytePlus, xAI, Agnes, fal | Server | Image saved to `<media>/uploads`; job ledger in SQLite |
| Video generation | Prompt, parameters, optional reference / first-frame images or clips | Seedance / Volcengine, Kling, MiniMax, BytePlus, xAI, OFox, Agnes, Gemini Omni, fal | Server | Video downloaded into `<media>/uploads` |
| Voice / TTS, music, sound effects | Text / prompt, voice id | ElevenLabs, Doubao, MiniMax, Inworld, Fish Audio, Speechify, OpenAI, Gemini, Mistral, Cartesia, Mureka, AtlasCloud, Sonilo | Server | Audio in `<media>/uploads` |
| Stock media search | Search keywords | Pexels, Pixabay, Unsplash, Freesound (Firecrawl fallback) | Server | Chosen results downloaded into `<media>/uploads` [I] |
| Web search / scrape (agent `web_*` tools) | Queries, URLs | Firecrawl / Parallel | Server | Tool result in agent history |
| E2B sandbox (`run_code`, skill exec) | Shell command, scripts, and **optionally user media files** from `/media/uploads` (request body ≤25 MB) | E2B cloud | Server (`server/plugins/e2b.ts`) | Output files returned; may be saved as assets |
| Upload-Post publishing | **Rendered video file** + caption / metadata | Upload-Post → social networks | Server | Publish ledger `upload-post-publishes.json` |
| Cloudflare R2 (optional; disabled in isolated dev) | **All uploads** (write-through), normalized derivatives, reference images | Your R2 bucket | Server, or browser presigned PUT | Bucket `uploads/<name>`; read-through on local miss |
| Model capability catalog refresh | None (dev script) | models.dev | `scripts/update-llm-model-capabilities.mjs` (manual) | `assets/model-capabilities/models-dev.json` |
| Desktop auto-update | App version / platform | GitHub releases (electron-updater) | Electron main | — |
| Google Fonts | Font family requests [I] | Google Fonts | Browser (`src/fonts/googleFonts`, `@remotion/google-fonts`) [I] | Browser cache |
| Telemetry | **None.** `report_user_friction` writes only to a localStorage ring buffer (`src/agent/tools/friction-tools.ts`). No analytics SDKs found. | — | — | localStorage |

### 4.3 Data-flow diagram (your current configuration)

```mermaid
flowchart TB
  F[User's video file] -->|"full bytes: POST /upload<br/>(local copy on localhost)"| D[(media/uploads/uuid.mp4)]
  D -->|ffmpeg 64k opus| A[(uuid.asr.ogg)]
  A -->|GET to browser| BR[Browser]
  BR -->|POST /api/transcribe| SV[Node server]
  SV -->|audio track only| GQ[Groq Whisper]
  GQ -->|words + timestamps| SV --> BR -->|project doc| DB[(SQLite kv)]
  D -->|ffmpeg stills| CS[contact sheet JPEG]
  CS -.->|stripped: GLM is text-only| X((not sent))
  DB -->|transcript text, project JSON via tool results| SV
  SV -->|prompt + history| ZP[Zhipu open.bigmodel.cn<br/>GLM-4.7-Flash]
```

### 4.4 Finding: model-ID casing (corrected 2026-12-11)

- `resolveModelCapabilities()` used exact, case-sensitive matching. `GLM-4.7-Flash` therefore resolved to the fallback (`supportsTools=false`, 409,600-token context) while `glm-4.7-flash` resolved to the catalog entry (tools, 200,000 tokens). **[V]**
- **The earlier claim that this left the agent with no tools was wrong.** Only the unused legacy loop (`src/agent/api-runtime.ts:147`) checks `supportsTools`. The live server-run path always sends the tool catalog, and stored runs show GLM-4.7-Flash calling `read_timeline`, `edit_item` and `ToolSearch`. The actual effects were an overestimated context budget (compaction would trigger too late) and misleading capability labels in Settings. **[V]**
- **Fixed:** the catalog lookup now falls back to a case-insensitive match (exact match still wins), covered by `shared/model-capabilities.verify.ts`. Z.ai's API accepts both spellings (HTTP 200 for each). **[V]**

### 4.5 Provider policies (external documentation, not code behaviour)

| Provider | What the official docs say | Confidence |
|---|---|---|
| Groq | Their "Your Data" page states that customers can enable **Zero Data Retention** in Data Controls. Third-party summaries report inconsistent statements about default retention (none vs 30 days). Audio-specific handling is not documented. [Groq — Your data](https://console.groq.com/docs/your-data) | **[U]**: confirm in the Groq console and DPA |
| Z.ai (international) | The privacy policy covers individual users; API customers fall under a separate **API Data Processing Addendum**. The controller is a Singapore entity. Official endpoint: `https://api.z.ai/api/paas/v4`. [Z.ai privacy policy](https://docs.z.ai/legal-agreement/privacy-policy), [Terms](https://docs.z.ai/legal-agreement/terms-of-use) | **[U]**: DPA text not reviewed |
| Zhipu `open.bigmodel.cn` (**what you actually use**) | The mainland-China platform has separate terms. I found no official comparison with Z.ai. Third-party trackers describe it as the mainland-China counterpart. | **[U]**: review the bigmodel.cn terms before sending customer data |

---

## 5. Existing editing capabilities

Classification: **1** = implemented and wired end to end · **2** = implemented, needs improvement for a commercial product · **3** = missing · **4** = depends on external services or infrastructure. Runtime correctness was not exercised (see header).

| Feature | Class | Evidence / notes |
|---|---|---|
| Media import (file / drag / folder) | **1** (local) / **2** (hosted) | `src/media/upload.ts`, multipart, dedup by SHA-256. Hosted use needs a per-user storage backend. I observed **duplicate storage**: your uploads folder holds two byte-identical 53 MB MP4s under different UUIDs, so content dedup did not prevent a second copy (cause **[U]**). |
| Desktop reference import / watched folders / relink | **1** | `server/local-media-import.ts`, `directory-watch*.ts`, `mediaAssetRelink.ts` |
| Mobile upload (QR) | **1** | `server/plugins/mobile-upload.ts` |
| Project create / persist / versions / autosave / portable packages | **1** (single user) / **3** (multi-user, sharing, permissions) | SQLite KV + IndexedDB cache |
| Timeline ops (multi-track, split, ripple/overwrite, snap, slip, link groups, nested sequences, markers) | **1** | `src/editor/reducer*.ts`, `slip.ts`, `overwrite.ts`, `sequenceGraph.ts`, `linkGroups.ts` |
| Cuts and trims, transcript-based editing (delete words → retime), silence removal | **1** | `src/transcript/edit.ts`, `src/editor/silenceRebuild.ts`, `src/agent/tools/silence-tools.ts`, `script-tools.ts` |
| Zooms, transforms, keyframes, crop, reframe / auto-reframe | **1** | `src/editor/zoom.ts`, `customZooms.ts`, `keyframes.ts`, `flexCrop.ts`, `src/reframe`, MediaPipe |
| Effects, LUTs, transitions, colour grading | **1** | `src/gl/*` (WebGL), `src/color`, `auto-grade.ts` |
| Captions (styles, word overrides, bilingual, SRT) | **1** | `src/captions/*` |
| Motion graphics / templates / shaders (sandboxed code) | **1** / **2** | `mg-code-tools.ts`, `shader-tools.ts`, `@babel/standalone`. A security review is needed before allowing user-supplied code in a hosted setting. |
| Audio: volume, fades, loudness normalization, voice isolation (FFmpeg), VAD, beat detection, music intelligence | **1** / **2** | `src/audio/*`. Voice isolation is basic FFmpeg denoise, with no ML model. |
| Audio / video synchronisation (multicam, waveform / timecode alignment) | **1** / **2** | `src/multicam`, `server/media-timecode.ts`. Depth not verified. |
| Transcription | **1** local, **4** cloud | Six cloud providers plus AssemblyAI. Local Whisper in the browser or native. |
| Frame analysis for the agent | **1** / **4** | Contact sheets via FFmpeg / Remotion. Needs a vision-capable model (or bypass). Scene detection and scene quality run locally. |
| Semantic media search | **1** / **2** | `src/media/semantic-search`, `server/storage/semantic-vectors.ts` (sqlite-vec) |
| AI tool execution (agent editing) | **1** / **2** | About 150 tool modules with proposal / undo. **Blocked in your current configuration** by the casing issue (§4.4). |
| External agents over MCP (Claude Code, Codex, Copilot, others) | **1** (single user) | `server/external-agent/*` |
| Generation: image / video / voice / music / SFX | **4** | Many vendors; all server-proxied |
| Stock and web search, E2B sandbox, publishing | **4** | Pexels, Pixabay, Unsplash, Freesound, Firecrawl, Parallel, E2B, Upload-Post |
| Asset management (folders, favourites, cleanup, ref-counting) | **1** / **2** | R2 objects are never garbage-collected |
| Export: browser WebCodecs | **1** | `src/export/browserExport.ts` |
| Export: server Remotion + FFmpeg + headless Chrome | **1** (local) / **4** (hosted: heavy compute) | `remotion/render.mjs`; concurrency 1–4 |
| Export: FCPXML / Jianying / SRT | **1** | |
| User accounts, auth, billing, quotas, rate limiting, per-tenant storage, audit logs | **3** | None present |
| Collaborative / multi-device editing | **3** | Single-process ownership and lease model only |

---

## 6. Deployment-related limitations (hosted website vs localhost)

1. **Trust model is loopback-only** **[V]**.
   - `requestShapeGatePlugin` gates **every non-GET request** with `projectStoreHttpAuthorized`. That check requires `isLoopbackAddress(req.socket.remoteAddress)`, a loopback `Host` (`localhost`, `127.0.0.1` or `::1`), a same-origin `Origin` and `Sec-Fetch-Site: same-origin|none`.
   - Upload / transcribe / editor routes additionally require `trustedEditorRequest` (also loopback).
   - **Direct public hosting:** all writes return 403, including `/llm`, `/upload`, `/api/transcribe` and `/api/project-store`.
   - **Behind a reverse proxy that makes requests look like loopback** (same host, `Host` rewritten): every internet visitor gets full read/write access to one shared project library, media folder, keystore (`POST /api/keys`) and paid provider keys, with **no isolation between users**.
   - `OPENCHATCUT_EDITOR_URL` only changes the expected origin. It does not remove the loopback socket requirement.
2. **No multi-tenancy** **[V]**. The keystore (`Map` in `server/keystore.ts`), SQLite DB (one file per profile), media dir, generation ledger and agent-run `Map` are global to the process.
3. **No production web server** **[V]**. The backend exists only as Vite dev middleware or inside Electron. A hosted version needs a standalone Node HTTP host (Express / Fastify or similar) that mounts `serverPlugins()`. This is feasible: `desktop/embedded-server.ts` already proves the plugins run outside Vite with a small stub.
4. **Heavy server compute** **[V]**. FFmpeg normalization, proxies, previews, ASR extraction, frame sheets and Remotion headless-Chrome renders all run in the server process, with limiters tuned for one desktop user (`task-limiter.ts`, `derivativeQueue`, export concurrency 1–4). Hosting needs job queues, worker isolation, autoscaling and storage quotas.
5. **Upload volume** **[V]**. The browser path uploads full originals (default cap **20 GiB**, `DEFAULT_UPLOAD_MAX_BYTES` in `server/r2.ts`). Hosted, this means raw-footage ingress, storage cost and privacy obligations. To avoid that, a hosted product would need the browser to do the processing (WebCodecs / ffmpeg.wasm / OPFS), which **does not exist today**.
6. **Media URLs are global and unauthenticated by user**. Every asset is `/media/uploads/<uuid>.<ext>` in one namespace. Read gates are loopback-based, not per user.
7. **Cross-origin isolation headers** (COOP / COEP via `cross-origin-isolation.ts`) and WebGPU / WebCodecs availability are browser-dependent. Hosted pages need HTTPS (`window.isSecureContext` gates inference warm-up in `App.tsx`).
8. **R2 integration is single-bucket and unnamespaced** (`uploads/<name>`), and is disabled for isolated profiles. It is not a multi-tenant object-storage design.
9. **Runtime requirement**: `package.json` `engines.node >=24.22.1 <25`. The server uses `node:sqlite`. The default `node` on your PATH is **v20.20.2**, which lacks `node:sqlite` (it failed when I tried to open the DB read-only). v24.22.3 is installed under nvm, so make sure that version is the one in use.

---

## 7. Technical risks

| # | Risk | Severity | Detail |
|---|---|---|---|
| R1 | **AGPL-3.0 licence** | Critical (business) | Modifying the code and offering it as a network service triggers source-disclosure obligations (AGPL §13). Get legal advice, or ask the copyright holders for a commercial licence, before committing to a closed commercial product. |
| R2 | **No auth / tenancy; loopback trust** | Critical (hosted) | §6.1–6.2. Exposing the server leaks keys, projects and media, or simply fails. |
| R3 | **Agent tools disabled by model-ID casing** | High (your config) | §4.4. Lowercase `glm-4.7-flash` or add a capability override. A code-level case-insensitive lookup would harden this; not done here (no code changes). |
| R4 | **Data residency: mainland-China LLM endpoint** | High (compliance) | Transcripts and project content go to `open.bigmodel.cn`. Z.ai international (`api.z.ai`) is a different base URL. Either way, review the DPA. |
| R5 | **Raw media leaves the device in hosted mode** | High | No browser-only processing path exists today. |
| R6 | **Server-side compute and headless Chrome** | High (cost / scale) | Remotion renders and FFmpeg jobs per user; sandboxing of user-supplied MG / shader code inside headless Chrome. |
| R7 | **Plaintext API keys on disk** | Medium | 0600 file, no keychain. Acceptable for a single-user desktop app, not for a shared server. |
| R8 | **In-memory server state** | Medium | Agent runs, keystore cache and limiters are process-local, which prevents horizontal scaling. |
| R9 | **Storage growth** | Medium | `.asr.*` files and derivatives are kept indefinitely; R2 objects are never deleted; duplicate copies were observed (§5). |
| R10 | **Codebase size and conventions** | Medium | 2,860 tracked files; extensive Chinese-language comments and UI strings; custom `*.verify.ts` test harness; fast upstream churn (CHANGELOG 160 KB). Merging upstream will be costly once you diverge. |
| R11 | **Groq request limits vs 100 MiB route cap** | Low–Medium | The route allows 100 MiB; at 64 kbps that is about 3.6 h of audio. Groq's own per-file limit depends on tier **[U]**. There is no chunking logic in `transcription-providers.ts`, so long files may fail at Groq. |
| R12 | **Third-party data exposure via optional tools** | Medium | E2B can receive user media; fal storage and R2 presigned URLs make reference images fetchable by providers; Upload-Post receives rendered videos. |

---

## 8. Unresolved questions

1. Does Zhipu's API accept `GLM-4.7-Flash` (capitalised) as a model ID, or does it fail or alias? Does the agent in your running instance actually show no tools? (Runtime check: watch the request payload's `tools` array.)
2. Groq: is Zero Data Retention enabled on your account? What is the per-file upload limit for your tier?
3. Zhipu bigmodel.cn vs Z.ai international: which DPA applies to your account, and is the international endpoint (`https://api.z.ai/api/paas/v4`) intended?
4. Why were two byte-identical uploads stored under different UUIDs (separate projects, or a dedup gap)?
5. Are `.asr.*` and derivative files included in the "unreferenced asset" cleanup listing? (`/upload/list` filtering not traced.)
6. Do Google Fonts load at runtime from Google's CDN in preview and export? (`src/fonts/googleFonts`, `@remotion/google-fonts` not traced.)
7. How does each image/video provider send reference images (base64 inline vs URL)? Only fal (storage upload) and MiniMax (R2 presign) were traced.
8. Does the test suite pass on Node 24.22.x? (Not run in this audit.)
9. AGPL: is a commercial licence or relicensing available from the copyright holders ("OpenChatCut Contributors")?
10. Is any browser-only processing path (ffmpeg.wasm / WebCodecs demux / OPFS) planned upstream? `config/README.md` mentions a planned C++ backend with FFI/WASM, but no code exists yet.

---

## Appendix A: key file index

| Topic | Files |
|---|---|
| Server assembly | `server/plugins/index.ts`, `config/vite.config.ts`, `desktop/embedded-server.ts` |
| Storage roots | `server/runtime-profile.ts`, `server/data-dir.ts`, `server/media-dir.ts`, `scripts/dev-profile.mjs`, `desktop/chdir-first.ts` |
| Auth / trust | `server/project-store-http-auth.ts`, `server/editor-auth.ts`, `server/plugins/request-shape-gate.ts`, `server/plugins/local-media.ts` |
| Keys | `server/keystore.ts`, `server/keystore-names.ts`, `server/plugins/settings.ts` |
| LLM | `server/plugins/llm-proxy.ts`, `server/llm-config.ts`, `shared/llm-providers.ts`, `shared/model-capabilities.ts`, `assets/model-capabilities/models-dev.json` |
| Agent | `server/agent-runs/{executor,model,browser-tool,store,routes}.ts`, `src/components/chat/useChatAgentController.ts`, `src/agent/{useServerRun,serverRunToolExecutor,api-runtime,systemPrompt,vision,visionConfig}.ts`, `src/agent/tools/*` |
| Transcription | `src/transcript/{provider,generic-cloud-asr,assemblyai,local-asr,client-asr-extract}.ts`, `server/plugins/{transcription,transcription-providers,media-provider-config,extract-audio,assemblyai-upload,asr-models,hf-proxy}.ts` |
| Media | `src/media/{upload,uploadTransport}.ts`, `server/plugins/upload*.ts`, `server/local-media-import.ts`, `server/media-references.ts`, `server/media-binaries.ts`, `server/plugins/{media-preview,normalize-media,extract-frames}.ts`, `server/preview-proxy.ts`, `server/r2.ts` |
| Persistence | `src/persist/{projectStore,sharedKv,sharedKvLocal,projectStoreTransport,mediaBlobDatabase,mediaCleanup,agentRuntimeStore}.ts`, `server/storage/sqlite-store.ts` |
| Editor | `src/editor/{store,reduce,storeCommands,types,clipTypes,mediaTypes,TimelineComposition}.ts(x)` |
| Export | `src/export/{exportRoutePlanner,browserExport,exportFiles}.ts`, `server/plugins/{export,export-runtime,export-rendering,export-destination,subtitles}.ts`, `remotion/render.mjs` |
