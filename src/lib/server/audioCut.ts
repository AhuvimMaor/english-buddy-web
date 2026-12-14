// Decoding a recording once and cutting utterance windows out of it.
//
// ffmpeg is only used to decode (webm/opus or mp4 -> 16 kHz mono PCM). Cutting a
// window afterwards is plain byte slicing, so a long call costs one ffmpeg run,
// not one per utterance. Production gets ffmpeg from nixpacks.toml; if it is
// missing, decodeToPcm16k throws FfmpegUnavailableError and the caller falls
// back to the full-track path.

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const PCM_SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // s16le, mono
const MAX_PCM_BYTES = 400 * 1024 * 1024; // ~3.5 hours; refuse anything silly
const DECODE_TIMEOUT_MS = 120_000;

export class FfmpegUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FfmpegUnavailableError';
  }
}

export function ffmpegBinary(): string {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

let loggedVersion = false;

function run(bin: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > MAX_PCM_BYTES) {
        child.kill('SIGKILL');
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4000) err += d.toString();
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT') reject(new FfmpegUnavailableError('ffmpeg binary not found (' + bin + ')'));
      else reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out), err });
    });
  });
}

// Decodes a whole recording to raw 16 kHz mono signed 16-bit little-endian PCM.
export async function decodeToPcm16k(buffer: Buffer, ext: string): Promise<Buffer> {
  const bin = ffmpegBinary();
  const dir = await mkdtemp(path.join(tmpdir(), 'eb-audio-'));
  try {
    // A real file (not a pipe): MP4 from iOS needs a seekable input.
    const input = path.join(dir, 'input.' + (ext.replace(/[^a-z0-9]/gi, '') || 'webm'));
    await writeFile(input, buffer);
    if (!loggedVersion) {
      loggedVersion = true;
      try {
        const v = await run(bin, ['-version'], 10_000);
        console.log('[audioCut] ffmpeg available:', v.out.toString().split('\n')[0] || 'unknown version');
      } catch (e) {
        if (e instanceof FfmpegUnavailableError) console.error('[audioCut] ffmpeg is NOT available:', e.message);
        throw e;
      }
    }
    const res = await run(
      bin,
      ['-v', 'error', '-nostdin', '-i', input, '-vn', '-ac', '1', '-ar', String(PCM_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      DECODE_TIMEOUT_MS
    );
    if (res.code !== 0 || res.out.length === 0) {
      throw new Error('ffmpeg decode failed (exit ' + res.code + '): ' + res.err.slice(0, 300));
    }
    return res.out;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function pcmDurationSec(pcm: Buffer): number {
  return pcm.length / (PCM_SAMPLE_RATE * BYTES_PER_SAMPLE);
}

export function pcmToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(PCM_SAMPLE_RATE, 24);
  header.writeUInt32LE(PCM_SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// A WAV file holding [startSec, endSec) of the decoded PCM.
export function sliceToWav(pcm: Buffer, startSec: number, endSec: number): Buffer {
  const sample = (sec: number) => Math.max(0, Math.min(Math.floor(pcm.length / BYTES_PER_SAMPLE), Math.round(sec * PCM_SAMPLE_RATE)));
  const from = sample(startSec) * BYTES_PER_SAMPLE;
  const to = Math.max(from, sample(endSec) * BYTES_PER_SAMPLE);
  return pcmToWav(pcm.subarray(from, to));
}
