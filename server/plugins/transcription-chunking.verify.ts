// Runnable check: `npx tsx server/plugins/transcription-chunking.verify.ts`.
// Long-recording transcription guard: no provider is called (mocked), ffmpeg
// is real so chunk offsets and durations are checked on actual audio.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import {
  CHUNK_OVERLAP_MS,
  chunkCacheSizeForTest,
  clearChunkCacheForTest,
  ffmpegAudioWorkspace,
  mergeChunkTranscripts,
  planAudioChunks,
  providerUploadLimitBytes,
  transcribeWithinProviderLimit,
  type AudioChunkPlan,
} from './transcription-chunking.ts';
import type { NormalizedTranscriptResult, NormalizedTranscriptWord } from './transcription-types.ts';

// ── documented caps ─────────────────────────────────────────────────────────
assert.equal(providerUploadLimitBytes('groq', {}), 25_000_000, 'Groq free tier: 25 MB');
assert.equal(providerUploadLimitBytes('openai', {}), 25_000_000);
assert.equal(providerUploadLimitBytes('deepgram', {}), null, 'providers without a known small cap are never chunked');
assert.equal(providerUploadLimitBytes('groq', { OPENCHATCUT_TRANSCRIPTION_MAX_UPLOAD_MB_GROQ: '100' }), 100_000_000);

// ── planning: overlap, coverage, a 10-minute file is one chunk on Groq ─────
assert.deepEqual(planAudioChunks(600_000, 25_000_000), [{ index: 0, startMs: 0, endMs: 600_000 }],
  'a 10-minute recording never needs chunking at 25 MB once compacted');
{
  const plans = planAudioChunks(150_000, 120_000);
  assert.ok(plans.length >= 3);
  assert.equal(plans[0]!.startMs, 0);
  assert.equal(plans.at(-1)!.endMs, 150_000, 'chunks cover the whole recording');
  for (let i = 1; i < plans.length; i += 1) {
    assert.equal(plans[i - 1]!.endMs - plans[i]!.startMs, CHUNK_OVERLAP_MS, 'neighbours overlap');
  }
}

// ── ground truth: one Hindi/Hinglish word per second, two speakers ─────────
const VOCAB = ['नमस्ते', 'dosto', 'आज', 'hum', 'बात', 'karenge', 'मज़ेदार', 'video'];
const truth: NormalizedTranscriptWord[] = Array.from({ length: 150 }, (_, i) => ({
  text: `${VOCAB[i % VOCAB.length]}${i}`,
  start: i * 1000 + 100,
  end: i * 1000 + 600,
  speaker: i < 75 ? 'A' : 'B',
}));

/** What a provider would return for one chunk: times relative to the chunk. */
function providerResultFor(plan: AudioChunkPlan): NormalizedTranscriptResult {
  const words = truth
    .filter((word) => word.start >= plan.startMs && word.end <= plan.endMs)
    .map((word) => ({ ...word, start: word.start - plan.startMs, end: word.end - plan.startMs }));
  return { text: words.map((word) => word.text).join(' '), words, utterances: [] };
}

// ── merge: offsets restored, overlap de-duplicated, nothing lost ───────────
{
  const plans = planAudioChunks(150_000, 120_000);
  const merged = mergeChunkTranscripts(plans.map((plan) => ({ plan, result: providerResultFor(plan) })).reverse());
  assert.deepEqual(merged.words, truth, 'every word exactly once, in order, with original timestamps and speakers');
  assert.match(merged.text, /^नमस्ते0 dosto1 आज2/u, 'Devanagari and Roman Hinglish text are untouched');
  assert.deepEqual(merged.utterances.map((u) => u.speaker), ['A', 'B'], 'speaker turns survive the merge');
  assert.equal(merged.utterances[1]!.start, truth[75]!.start);
}

// ── under the cap: the provider gets the original bytes, nothing else runs ─
{
  const sent: number[] = [];
  const audio = new Uint8Array(1000);
  await transcribeWithinProviderLimit({ provider: 'groq', audio, cacheScope: 'm|hi|0' }, {
    limitBytes: 25_000_000,
    transcribe: async (bytes) => { sent.push(bytes.byteLength); return { text: '', words: [], utterances: [] }; },
    workspace: async () => { throw new Error('short recordings must not touch ffmpeg'); },
  });
  assert.deepEqual(sent, [1000]);
}

// ── real ffmpeg: 150 s of 16 kHz WAV over a tiny cap → chunked ─────────────
const dir = await mkdtemp(join(tmpdir(), 'cc-asr-chunk-verify-'));
try {
  const wavPath = join(dir, 'voice.wav');
  const made = spawnSync(ffmpegBin(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000:duration=150',
    '-ac', '1', '-c:a', 'pcm_s16le', wavPath]);
  assert.equal(made.status, 0, String(made.stderr));
  const wav = new Uint8Array(await readFile(wavPath));
  assert.ok(wav.byteLength > 4_000_000, 'WAV is large, like the browser WebAudio path');

  // Compaction alone is enough when Opus fits: one provider call, no chunks.
  {
    const sent: number[] = [];
    await transcribeWithinProviderLimit({ provider: 'groq', audio: wav, cacheScope: 'm|hi|0' }, {
      limitBytes: 2_000_000,
      transcribe: async (bytes) => { sent.push(bytes.byteLength); return { text: 'x', words: [], utterances: [] }; },
    });
    assert.equal(sent.length, 1);
    assert.ok(sent[0]! < 2_000_000 && sent[0]! < wav.byteLength / 3, `compacted to ${sent[0]} B`);
  }

  // Chunk audio really starts at the planned offset and lasts the planned length.
  {
    const workspace = await ffmpegAudioWorkspace(wav);
    try {
      const duration = await workspace.durationMs();
      assert.ok(Math.abs(duration - 150_000) < 100, `duration ${duration}`);
      const plan = { index: 1, startMs: 56_000, endMs: 116_000 };
      const chunkPath = join(dir, 'chunk.ogg');
      await writeFile(chunkPath, await workspace.chunk(plan));
      const probed = spawnSync(ffprobeBin(), ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', chunkPath], { encoding: 'utf8' });
      const seconds = Number(probed.stdout.trim());
      assert.ok(Math.abs(seconds - 60) < 0.2, `chunk lasts ${seconds}s`);
    } finally {
      await workspace.dispose();
    }
  }

  // Full path with a failure: only the failed chunk (and later ones) are re-sent.
  {
    clearChunkCacheForTest();
    const limit = 120_000;
    const plans = planAudioChunks(150_000, limit);
    let call = 0;
    let failOnce = true;
    const calls: number[] = [];
    const transcribe = async (): Promise<NormalizedTranscriptResult> => {
      const plan = plans[call % plans.length]!;
      if (plan.index === 1 && failOnce) {
        failOnce = false;
        throw new Error('429 from provider');
      }
      calls.push(plan.index);
      call += 1;
      return providerResultFor(plan);
    };
    const request = { provider: 'groq' as const, audio: wav, cacheScope: 'whisper-large-v3-turbo|hi|0' };
    await assert.rejects(transcribeWithinProviderLimit(request, { limitBytes: limit, transcribe }), /429/);
    assert.deepEqual(calls, [0], 'chunk 0 finished before chunk 1 failed');
    assert.equal(chunkCacheSizeForTest(), 1, 'the finished chunk is cached');
    const merged = await transcribeWithinProviderLimit(request, { limitBytes: limit, transcribe });
    assert.deepEqual(calls, [0, ...plans.slice(1).map((plan) => plan.index)], 'the retry skips chunk 0');
    assert.deepEqual(merged.words, truth, 'retried result equals a clean run');

    // A different language is a different transcript: no cross-language reuse.
    call = 1;
    calls.length = 0;
    await transcribeWithinProviderLimit({ ...request, cacheScope: 'whisper-large-v3-turbo|en|0' }, {
      limitBytes: limit,
      transcribe: async () => { calls.push(-1); return { text: '', words: [], utterances: [] }; },
    });
    assert.equal(calls.length, plans.length, 'language change re-transcribes every chunk');
    clearChunkCacheForTest();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('transcription chunking checks passed');
