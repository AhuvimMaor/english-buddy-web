import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  pcmToWav,
  sliceToWav,
  pcmDurationSec,
  decodeToPcm16k,
  FfmpegUnavailableError,
  PCM_SAMPLE_RATE,
} from './audioCut';

// 1 second of PCM where every sample of second N has the value N + 1.
function fakePcm(seconds: number): Buffer {
  const b = Buffer.alloc(seconds * PCM_SAMPLE_RATE * 2);
  for (let i = 0; i < seconds * PCM_SAMPLE_RATE; i++) b.writeInt16LE(Math.floor(i / PCM_SAMPLE_RATE) + 1, i * 2);
  return b;
}

describe('pcm helpers', () => {
  it('measures duration', () => {
    expect(pcmDurationSec(fakePcm(3))).toBe(3);
  });

  it('writes a valid WAV header', () => {
    const wav = pcmToWav(fakePcm(1));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(PCM_SAMPLE_RATE);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(40)).toBe(PCM_SAMPLE_RATE * 2);
    expect(wav.length).toBe(44 + PCM_SAMPLE_RATE * 2);
  });

  it('slices the requested span', () => {
    const wav = sliceToWav(fakePcm(10), 2.5, 4);
    expect(wav.readUInt32LE(40)).toBe(Math.round(1.5 * PCM_SAMPLE_RATE) * 2);
    expect(wav.readInt16LE(44)).toBe(3); // inside second 2 -> value 3
  });

  it('clamps out-of-range spans', () => {
    expect(sliceToWav(fakePcm(2), -5, 100).readUInt32LE(40)).toBe(2 * PCM_SAMPLE_RATE * 2);
    expect(sliceToWav(fakePcm(2), 5, 6).readUInt32LE(40)).toBe(0);
  });
});

describe('decodeToPcm16k', () => {
  const original = process.env.FFMPEG_PATH;
  afterEach(() => {
    if (original === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = original;
  });

  it('throws FfmpegUnavailableError when the binary does not exist', async () => {
    process.env.FFMPEG_PATH = '/nonexistent/ffmpeg-for-test';
    await expect(decodeToPcm16k(Buffer.from('x'), 'webm')).rejects.toBeInstanceOf(FfmpegUnavailableError);
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  it.skipIf(!hasFfmpeg)('decodes with the real ffmpeg when it is installed', async () => {
    delete process.env.FFMPEG_PATH;
    const pcm = await decodeToPcm16k(pcmToWav(fakePcm(2)), 'wav');
    expect(pcmDurationSec(pcm)).toBeCloseTo(2, 1);
  });
});
