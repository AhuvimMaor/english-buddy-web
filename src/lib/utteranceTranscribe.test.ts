import { describe, it, expect, vi } from 'vitest';
import { transcribeByUtterance, type UtteranceDeps, type UtteranceResult } from './utteranceTranscribe';
import { mergeSegments } from './transcript';

// "Audio" here is a PCM buffer whose length is the duration; cut() returns a
// buffer that remembers its window, so mocks can answer per utterance.
const SR = 16000;
const pcm = (seconds: number) => Buffer.alloc(seconds * SR * 2);
const cut = (_p: Buffer, a: number, b: number) => Buffer.from(JSON.stringify([a, b]));
const windowOf = (wav: Buffer) => JSON.parse(wav.toString()) as [number, number];

function deps(overrides: Partial<UtteranceDeps> = {}): UtteranceDeps {
  return {
    decode: async () => pcm(40),
    cut,
    pcmDurationSec: (p) => p.length / (SR * 2),
    primary: async () => ({ segments: [{ start: 0, end: 0, text: 'hello' }] }),
    fallback: async () => ({ segments: [{ start: 0, end: 0, text: 'fallback' }] }),
    ...overrides,
  };
}

const say = (table: Record<number, string>) => async (wav: Buffer): Promise<UtteranceResult> => {
  const [a] = windowOf(wav);
  const key = Math.round(a);
  const text = table[key] ?? table[Math.floor(a)] ?? '';
  return { segments: text ? [{ start: 0, end: 0, text }] : [] };
};

describe('transcribeByUtterance', () => {
  it('transcribes each utterance and times it from the speech window', async () => {
    const primary = vi.fn(say({ 2: 'Hello. How are you?', 15: 'I am fine.' }));
    const { segments, stats } = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[2, 4.9], [15.6, 19.4]] },
      deps({ primary })
    );
    expect(primary).toHaveBeenCalledTimes(2);
    expect(segments.map((s) => s.text)).toEqual(['Hello.', 'How are you?', 'I am fine.']);
    expect(segments[0].start).toBeCloseTo(2, 3);
    expect(segments[1].start).toBeGreaterThan(segments[0].start);
    expect(segments[2].start).toBeCloseTo(15.6, 3);
    expect(stats).toMatchObject({ windows: 2, primaryOk: 2, fallbackOk: 0, failed: 0, kept: 3 });
  });

  it('keeps Hebrew exactly as the model wrote it', async () => {
    const { segments } = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[5, 8]] },
      deps({ primary: async () => ({ segments: [{ start: 0, end: 0, text: 'The toilet, I have קקי. Yes.' }] }) })
    );
    expect(segments.map((s) => s.text)).toEqual(['The toilet, I have קקי.', 'Yes.']);
  });

  it('never sends silence: only windows with speech are transcribed', async () => {
    const primary = vi.fn(async (_wav: Buffer) => ({ segments: [{ start: 0, end: 0, text: 'ok then' }] }));
    await transcribeByUtterance({ buffer: Buffer.from('x'), ext: 'webm', activity: [[20, 21]] }, deps({ primary }));
    expect(primary).toHaveBeenCalledTimes(1);
    expect(windowOf(primary.mock.calls[0][0])[0]).toBeGreaterThanOrEqual(19);
  });

  it('falls back to whisper-1 for a window whose primary call fails', async () => {
    const primary = vi.fn(async (wav: Buffer) => {
      if (windowOf(wav)[0] < 10) throw new Error('boom');
      return { segments: [{ start: 0, end: 0, text: 'second one' }] };
    });
    const fallback = vi.fn(async () => ({
      segments: [{ start: 0.2, end: 2, text: 'שלום, first one', avgLogprob: -0.3, noSpeechProb: 0.02, compressionRatio: 1 }],
    }));
    const { segments, stats } = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[3, 5], [15, 17], [25, 27], [32, 34]] },
      deps({ primary, fallback })
    );
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(segments.map((s) => s.text)).toContain('שלום, first one');
    expect(stats.fallbackOk).toBe(1);
    expect(stats.failed).toBe(0);
  });

  it('skips a window that fails both models when only a few fail', async () => {
    const primary = vi.fn(async (wav: Buffer) => {
      if (Math.round(windowOf(wav)[0]) === 3) throw new Error('boom');
      return { segments: [{ start: 0, end: 0, text: 'fine' }] };
    });
    const { segments, stats } = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[3, 5], [10, 12], [15, 17], [20, 22], [25, 27]] },
      deps({ primary, fallback: async () => { throw new Error('boom2'); } })
    );
    expect(stats.failed).toBe(1);
    expect(segments).toHaveLength(4);
  });

  it('throws (so the caller uses the full-track path) when many windows fail', async () => {
    const fail = async () => { throw new Error('down'); };
    await expect(
      transcribeByUtterance(
        { buffer: Buffer.from('x'), ext: 'webm', activity: [[3, 5], [10, 12]] },
        deps({ primary: fail, fallback: fail })
      )
    ).rejects.toThrow(/failed for 2 of 2/);
  });

  it('propagates a decode failure such as missing ffmpeg', async () => {
    await expect(
      transcribeByUtterance(
        { buffer: Buffer.from('x'), ext: 'webm', activity: [[1, 2]] },
        deps({ decode: async () => { throw new Error('ffmpeg binary not found'); } })
      )
    ).rejects.toThrow(/ffmpeg/);
  });

  it('drops empty text, echoed prompt and a phantom phrase on a very short window', async () => {
    const answers = ['', 'An English conversation between a Hebrew speaker who is learning English and a partner.', 'Thank you.', 'Thank you.'];
    let i = 0;
    const { segments, stats } = await transcribeByUtterance(
      // 0.2s blip -> phantom dropped; 2s utterance -> "Thank you." kept
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[2, 3], [8, 9], [14, 14.2], [20, 22]] },
      deps({ primary: async () => ({ segments: [{ start: 0, end: 0, text: answers[i++] }] }) })
    );
    expect(segments.map((s) => s.text)).toEqual(['Thank you.']);
    expect(stats.emptyText).toBe(1);
    expect(stats.droppedPhantom).toBe(2);
  });

  it('applies whisper metadata filters to fallback segments', async () => {
    const { segments, stats } = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[3, 5]] },
      deps({
        primary: async () => { throw new Error('x'); },
        fallback: async () => ({ segments: [{ start: 0, end: 2, text: 'invented', avgLogprob: -1.8, noSpeechProb: 0.9, compressionRatio: 1 }] }),
      })
    );
    expect(segments).toEqual([]);
    expect(stats.droppedByMetadata).toBe(1);
  });

  it('keeps turn order across two speakers (QA dialogue)', async () => {
    const a = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[2.0, 4.9], [15.6, 19.4]] },
      deps({ primary: say({ 2: 'Hello. How are you doing today?', 15: 'I am good too.' }) })
    );
    const b = await transcribeByUtterance(
      { buffer: Buffer.from('x'), ext: 'webm', activity: [[8.4, 12.1], [22.9, 26.6]] },
      deps({ primary: say({ 8: 'I am doing great.', 23: 'I plan to read a book.' }) })
    );
    const merged = mergeSegments([
      { speaker: 'A', segments: a.segments, offsetSeconds: 0.219 },
      { speaker: 'B', segments: b.segments, offsetSeconds: 0 },
    ]);
    const turns = merged.map((m) => m.speaker).filter((s, i, arr) => i === 0 || arr[i - 1] !== s);
    expect(turns).toEqual(['A', 'B', 'A', 'B']);
  });
});
