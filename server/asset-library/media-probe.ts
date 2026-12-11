// ffprobe metadata and small previews for library assets, using the app's
// bundled ffmpeg/ffprobe at below-normal priority (server/media-process.ts).
// Previews are tiny (320 px JPEG, or a waveform PNG for audio) and generated
// once per asset, so indexing stays light on an 8 GB machine.
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { spawnMediaProcess } from '../media-process.ts';

export interface ProbedMedia {
  durationSeconds?: number;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  formatName?: string;
}

function run(command: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${String(chunk)}`.slice(-4000); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(-400)}`));
    });
  });
}

function rate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const [num, den] = value.split('/').map(Number);
  if (!num || !den) return undefined;
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 && fps < 1000 ? Math.round(fps * 1000) / 1000 : undefined;
}

export function parseProbe(json: string): ProbedMedia {
  const data = JSON.parse(json) as {
    format?: { duration?: string; format_name?: string };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = data.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video'
    && (stream.disposition as { attached_pic?: number } | undefined)?.attached_pic !== 1);
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number(data.format?.duration);
  return {
    ...(Number.isFinite(duration) && duration > 0 ? { durationSeconds: Math.round(duration * 1000) / 1000 } : {}),
    ...(typeof video?.width === 'number' ? { width: video.width } : {}),
    ...(typeof video?.height === 'number' ? { height: video.height } : {}),
    ...(rate(video?.avg_frame_rate) ? { fps: rate(video?.avg_frame_rate) } : {}),
    ...(typeof video?.codec_name === 'string' ? { videoCodec: video.codec_name } : {}),
    ...(typeof audio?.codec_name === 'string' ? { audioCodec: audio.codec_name } : {}),
    ...(Number(audio?.sample_rate) > 0 ? { sampleRate: Number(audio?.sample_rate) } : {}),
    ...(typeof audio?.channels === 'number' ? { channels: audio.channels } : {}),
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    ...(data.format?.format_name ? { formatName: data.format.format_name } : {}),
  };
}

export async function probeFile(path: string): Promise<ProbedMedia> {
  const json = await run(ffprobeBin(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  return parseProbe(json);
}

/** A 320 px wide JPEG for images/GIFs/videos, or a waveform PNG for audio. */
export async function makeThumbnail(path: string, out: string, kind: 'visual' | 'audio', durationSeconds?: number): Promise<void> {
  if (kind === 'audio') {
    await run(ffmpegBin(), ['-v', 'error', '-y', '-i', path, '-filter_complex',
      'aformat=channel_layouts=mono,showwavespic=s=320x80:colors=#5aa9e6', '-frames:v', '1', out]);
    return;
  }
  const seek = durationSeconds && durationSeconds > 2 ? ['-ss', String(Math.min(1, durationSeconds / 3))] : [];
  await run(ffmpegBin(), ['-v', 'error', '-y', ...seek, '-i', path, '-frames:v', '1',
    '-vf', 'scale=320:-2:flags=bilinear', '-q:v', '5', out]);
}
