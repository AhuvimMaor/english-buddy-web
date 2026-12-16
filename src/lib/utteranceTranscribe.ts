// Per-utterance transcription of one speaker's track. All I/O is injected so
// the whole flow (windows -> transcribe -> fallback -> filters -> timing) is
// unit tested with mocked OpenAI and ffmpeg.

import { isPhantomCaption } from './hebrew';
import { filterSegments, splitSentences, type Segment } from './transcript';
import { buildUtteranceWindows, type UtteranceWindow, type WindowOptions } from './utterances';
import type { SpeechInterval } from './speechActivity';

// Used for gpt-4o-transcribe / whisper-1 on each utterance. No language is
// forced, so Hebrew words stay Hebrew and are written in Hebrew letters.
export const UTTERANCE_PROMPT =
  'An English conversation between a Hebrew speaker who is learning English and a partner. ' +
  'Write English in English. When a speaker says a Hebrew word or sentence, write it in Hebrew letters, for example תודה, סבבה, בסדר.';

export type UtteranceModel = 'gpt-4o-transcribe' | 'whisper-1';

export interface UtteranceResult {
  // Text segments with times relative to the START of the utterance audio.
  segments: Segment[];
}

export interface UtteranceDeps {
  decode: (buffer: Buffer, ext: string) => Promise<Buffer>; // -> PCM
  cut: (pcm: Buffer, startSec: number, endSec: number) => Buffer; // -> WAV
  pcmDurationSec: (pcm: Buffer) => number;
  primary: (wav: Buffer, win: UtteranceWindow) => Promise<UtteranceResult>;
  fallback: (wav: Buffer, win: UtteranceWindow) => Promise<UtteranceResult>;
  concurrency?: number;
  windowOptions?: WindowOptions;
}

export interface UtteranceStats {
  windows: number;
  primaryOk: number;
  fallbackOk: number;
  failed: number;
  emptyText: number;
  droppedPhantom: number;
  droppedByMetadata: number;
  kept: number;
  audioSeconds: number;
}

const MAX_FAILURE_SHARE = 0.25;
const SHORT_WINDOW_S = 0.6;

async function pool<T, R>(items: T[], size: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const echoesPrompt = (text: string) => /an english conversation between a hebrew speaker/i.test(text);

// Sentences share the window's span in proportion to their length, so lines
// inside one utterance keep their order and roughly their timing.
function toSentenceSegments(seg: Segment, windowStart: number): Segment[] {
  const sentences = splitSentences(seg.text);
  const start = windowStart + seg.start;
  const end = windowStart + seg.end;
  if (sentences.length <= 1) return [{ ...seg, text: seg.text.trim(), start, end }];
  const total = sentences.reduce((n, s) => n + s.length, 0) || 1;
  let acc = 0;
  return sentences.map((text) => {
    const s = start + ((end - start) * acc) / total;
    acc += text.length;
    return { ...seg, text, start: s, end: start + ((end - start) * acc) / total };
  });
}

export async function transcribeByUtterance(
  input: { buffer: Buffer; ext: string; activity: SpeechInterval[] },
  deps: UtteranceDeps
): Promise<{ segments: Segment[]; stats: UtteranceStats }> {
  const pcm = await deps.decode(input.buffer, input.ext);
  const duration = deps.pcmDurationSec(pcm);
  const windows = buildUtteranceWindows(input.activity, { ...deps.windowOptions, durationSec: duration });

  const stats: UtteranceStats = {
    windows: windows.length, primaryOk: 0, fallbackOk: 0, failed: 0, emptyText: 0,
    droppedPhantom: 0, droppedByMetadata: 0, kept: 0, audioSeconds: 0,
  };

  const results = await pool(windows, deps.concurrency ?? 4, async (win) => {
    const wav = deps.cut(pcm, win.start, win.end);
    stats.audioSeconds += win.end - win.start;
    try {
      const r = await deps.primary(wav, win);
      stats.primaryOk++;
      return { win, result: r as UtteranceResult | null };
    } catch (e) {
      console.warn('[analyze] utterance primary failed, trying fallback:', (e as Error)?.message);
    }
    try {
      const r = await deps.fallback(wav, win);
      stats.fallbackOk++;
      return { win, result: r as UtteranceResult | null };
    } catch (e) {
      console.error('[analyze] utterance fallback failed:', (e as Error)?.message);
      stats.failed++;
      return { win, result: null };
    }
  });

  // Losing a few windows is tolerable; losing many means the full-track path
  // is the safer source of truth.
  if (windows.length > 0 && stats.failed / windows.length > MAX_FAILURE_SHARE) {
    throw new Error('utterance transcription failed for ' + stats.failed + ' of ' + windows.length + ' windows');
  }

  const raw: Segment[] = [];
  for (const { win, result } of results) {
    if (!result) continue;
    const short = win.speechEnd - win.speechStart < SHORT_WINDOW_S;
    for (const seg of result.segments) {
      const text = seg.text.trim();
      if (!text) { stats.emptyText++; continue; }
      if (echoesPrompt(text) || (short && isPhantomCaption(text))) { stats.droppedPhantom++; continue; }
      // gpt-4o-transcribe returns no timing: the utterance spans the detected speech.
      const timed = seg.end > seg.start
        ? { ...seg, text }
        : { ...seg, text, start: win.speechStart - win.start, end: win.speechEnd - win.start };
      raw.push(...toSentenceSegments(timed, win.start));
    }
  }

  // Whisper metadata (only present on the whisper-1 fallback) still applies.
  const filtered = filterSegments(raw);
  stats.droppedByMetadata = filtered.dropped.length;
  stats.kept = filtered.kept.length;
  return { segments: filtered.kept, stats };
}
