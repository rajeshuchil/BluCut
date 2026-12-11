// Long-recording guard for cloud transcription (Priority 4).
//
// Providers cap the size of one upload: Groq free tier 25 MB (dev tier
// 100 MB), OpenAI 25 MB (https://console.groq.com/docs/speech-to-text,
// checked 2026-12-11). Short recordings never reach this code: the request
// goes to the provider unchanged. Only an upload above the provider's cap is
//   1. compacted to 16 kHz mono Opus 64 kbit/s (≈0.48 MB/min; a 10-minute
//      WAV of 19.2 MB becomes ≈5.8 MB, measured), and, only if still too big,
//   2. split into overlapping chunks that are transcribed one at a time,
//      shifted back to their original offsets and merged; words in each
//      overlap are kept from exactly one side (cut at the overlap midpoint).
// Successful chunk results are cached by content hash, so a retry after a
// failed chunk re-sends only the chunks that have no result yet.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from '../media-process.ts';
import type {
  CloudTranscriptionProvider,
  NormalizedTranscriptResult,
  NormalizedTranscriptWord,
} from './transcription-types.ts';

const MB = 1000 * 1000;
/** Documented per-file upload caps; providers not listed are never chunked. */
const DEFAULT_UPLOAD_LIMITS: Partial<Record<CloudTranscriptionProvider, number>> = {
  groq: 25 * MB,
  openai: 25 * MB,
};

/**
 * Upload cap for a provider, overridable per provider for paid tiers, e.g.
 * OPENCHATCUT_TRANSCRIPTION_MAX_UPLOAD_MB_GROQ=100 on the Groq dev tier.
 */
export function providerUploadLimitBytes(
  provider: CloudTranscriptionProvider,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = Number(env[`OPENCHATCUT_TRANSCRIPTION_MAX_UPLOAD_MB_${provider.toUpperCase()}`]);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw * MB);
  return DEFAULT_UPLOAD_LIMITS[provider] ?? null;
}

/** Opus 64 kbit/s ≈ 8,000 B/s plus container overhead. */
const COMPACT_BYTES_PER_SECOND = 8_400;
export const CHUNK_OVERLAP_MS = 4_000;
const MAX_CHUNK_MS = 20 * 60_000;
const MIN_CHUNK_MS = 60_000;

export interface AudioChunkPlan {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
}

/** Chunks sized to stay under the cap with headroom; adjacent chunks overlap. */
export function planAudioChunks(durationMs: number, limitBytes: number): AudioChunkPlan[] {
  const fit = Math.floor(((limitBytes * 0.8) / COMPACT_BYTES_PER_SECOND) * 1000);
  const chunkMs = Math.max(MIN_CHUNK_MS, Math.min(MAX_CHUNK_MS, fit));
  if (durationMs <= chunkMs) return [{ index: 0, startMs: 0, endMs: durationMs }];
  const plans: AudioChunkPlan[] = [];
  const step = chunkMs - CHUNK_OVERLAP_MS;
  for (let start = 0, index = 0; start < durationMs; start += step, index += 1) {
    const end = Math.min(durationMs, start + chunkMs);
    plans.push({ index, startMs: start, endMs: end });
    if (end >= durationMs) break;
  }
  return plans;
}

export interface ChunkTranscript {
  readonly plan: AudioChunkPlan;
  /** Word/utterance times relative to the chunk start. */
  readonly result: NormalizedTranscriptResult;
}

function joinWords(words: readonly NormalizedTranscriptWord[]): string {
  return words.map((word) => word.text).join(' ')
    .replace(/\s+([,.;:!?，。；：！？।])/gu, '$1');
}

/**
 * Shift every chunk to its original offset and keep each overlap's words
 * from one side only: chunk k owns [cut(k-1), cut(k)), where a cut is the
 * midpoint of the overlap between two neighbours. Word text, timestamps
 * and speaker labels are otherwise untouched.
 */
export function mergeChunkTranscripts(chunks: readonly ChunkTranscript[]): NormalizedTranscriptResult {
  const ordered = [...chunks].sort((a, b) => a.plan.startMs - b.plan.startMs);
  const words: NormalizedTranscriptWord[] = [];
  ordered.forEach((chunk, i) => {
    const prev = ordered[i - 1];
    const next = ordered[i + 1];
    const lo = prev ? Math.round((chunk.plan.startMs + prev.plan.endMs) / 2) : -Infinity;
    const hi = next ? Math.round((next.plan.startMs + chunk.plan.endMs) / 2) : Infinity;
    for (const word of chunk.result.words) {
      const start = word.start + chunk.plan.startMs;
      if (start < lo || start >= hi) continue;
      words.push({ ...word, start, end: word.end + chunk.plan.startMs });
    }
  });
  const text = words.length
    ? joinWords(words)
    : ordered.map((chunk) => chunk.result.text.trim()).filter(Boolean).join(' ');
  return { text, words, utterances: groupBySpeaker(words) };
}

function groupBySpeaker(words: readonly NormalizedTranscriptWord[]): NormalizedTranscriptResult['utterances'] {
  const out: NormalizedTranscriptResult['utterances'] = [];
  let current: NormalizedTranscriptWord[] = [];
  const flush = (): void => {
    const speaker = current[0]?.speaker;
    if (current.length && speaker != null) {
      out.push({ speaker, text: joinWords(current), start: current[0]!.start, end: current.at(-1)!.end, words: current });
    }
    current = [];
  };
  for (const word of words) {
    if (word.speaker == null) { flush(); continue; }
    if (current.length && current[0]!.speaker !== word.speaker) flush();
    current.push(word);
  }
  flush();
  return out;
}

// ── chunk result cache (successful chunks only) ─────────────────────────────
const CHUNK_CACHE_LIMIT = 48;
const chunkCache = new Map<string, NormalizedTranscriptResult>();

export function clearChunkCacheForTest(): void {
  chunkCache.clear();
}

export function chunkCacheSizeForTest(): number {
  return chunkCache.size;
}

function remember(key: string, value: NormalizedTranscriptResult): void {
  chunkCache.set(key, value);
  while (chunkCache.size > CHUNK_CACHE_LIMIT) chunkCache.delete(chunkCache.keys().next().value!);
}

// ── ffmpeg helpers ───────────────────────────────────────────────────────────
function runTool(command: string, args: string[], timeoutMs = 10 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { if (out.length < 64 * 1024) out += String(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { err = (err + String(chunk)).slice(-4_000); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${command} exited with ${code}: ${err.trim().slice(-500)}`));
    });
  });
}

const OPUS_ARGS = ['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg'];

export interface AudioWorkspace {
  /** Original upload compacted to Opus. */
  compact(): Promise<Uint8Array>;
  durationMs(): Promise<number>;
  /** One Opus chunk cut from the original upload (single lossy encode). */
  chunk(plan: AudioChunkPlan): Promise<Uint8Array>;
  dispose(): Promise<void>;
}

export async function ffmpegAudioWorkspace(audio: Uint8Array): Promise<AudioWorkspace> {
  const dir = await mkdtemp(join(tmpdir(), 'cc-asr-chunks-'));
  const source = join(dir, 'source.bin');
  const compactPath = join(dir, 'compact.ogg');
  await writeFile(source, audio);
  let compacted = false;
  const ensureCompact = async (): Promise<void> => {
    if (compacted) return;
    await runTool(ffmpegBin(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-i', source, ...ffmpegThreadArgs(), ...OPUS_ARGS, compactPath]);
    compacted = true;
  };
  return {
    async compact() {
      await ensureCompact();
      return readFile(compactPath);
    },
    async durationMs() {
      await ensureCompact();
      const out = await runTool(ffprobeBin(), ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', compactPath], 60_000);
      const seconds = Number(out.trim());
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('could not read audio duration');
      return Math.round(seconds * 1000);
    },
    async chunk(plan) {
      await ensureCompact();
      const out = join(dir, `chunk-${plan.index}.ogg`);
      await runTool(ffmpegBin(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(plan.startMs / 1000), '-i', source,
        '-t', String((plan.endMs - plan.startMs) / 1000), ...OPUS_ARGS, out]);
      const bytes = await readFile(out);
      await rm(out, { force: true });
      return bytes;
    },
    async dispose() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// ── orchestration ────────────────────────────────────────────────────────────
export interface LongAudioRequest {
  readonly provider: CloudTranscriptionProvider;
  readonly audio: Uint8Array;
  /** Everything that changes the transcript: model, language, diarization. */
  readonly cacheScope: string;
}

export interface LongAudioDeps {
  readonly transcribe: (audio: Uint8Array) => Promise<NormalizedTranscriptResult>;
  readonly workspace?: (audio: Uint8Array) => Promise<AudioWorkspace>;
  readonly limitBytes?: number | null;
  readonly log?: (message: string) => void;
}

/**
 * Transcribe one upload, splitting it only when it exceeds the provider cap.
 * Returns the provider result directly for anything under the cap.
 */
export async function transcribeWithinProviderLimit(
  request: LongAudioRequest,
  deps: LongAudioDeps,
): Promise<NormalizedTranscriptResult> {
  const limit = deps.limitBytes === undefined ? providerUploadLimitBytes(request.provider) : deps.limitBytes;
  if (limit === null || request.audio.byteLength <= limit) return deps.transcribe(request.audio);

  const workspace = await (deps.workspace ?? ffmpegAudioWorkspace)(request.audio);
  try {
    const compact = await workspace.compact();
    deps.log?.(`[transcribe] ${request.provider}: ${request.audio.byteLength} B over the ${limit} B upload cap; compacted to ${compact.byteLength} B Opus`);
    if (compact.byteLength <= limit) return await deps.transcribe(compact);

    const plans = planAudioChunks(await workspace.durationMs(), limit);
    const sourceHash = createHash('sha256').update(request.audio).digest('hex');
    deps.log?.(`[transcribe] ${request.provider}: splitting into ${plans.length} chunks with ${CHUNK_OVERLAP_MS} ms overlap`);
    const results: ChunkTranscript[] = [];
    // Sequential on purpose: respects per-minute provider limits and keeps
    // memory to one chunk. A failure stops here; finished chunks stay cached.
    for (const plan of plans) {
      const key = `${sourceHash}|${request.provider}|${request.cacheScope}|${limit}|${plan.startMs}-${plan.endMs}`;
      let result = chunkCache.get(key);
      if (!result) {
        result = await deps.transcribe(await workspace.chunk(plan));
        remember(key, result);
      }
      results.push({ plan, result });
    }
    return mergeChunkTranscripts(results);
  } finally {
    await workspace.dispose();
  }
}
