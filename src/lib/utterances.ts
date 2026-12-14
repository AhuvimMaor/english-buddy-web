// Turns a speaker's speech-activity timeline into the audio windows that get
// transcribed one by one ("utterances"). Pure and unit tested: no audio, no I/O.
//
// Why: sending a whole track to Whisper with language forced to English
// translated or dropped the Hebrew a learner mixes into English, and made
// Whisper invent text on silence. Cutting by what the client heard as speech
// means silence is never transcribed and each short window can keep its own
// language.

import type { SpeechInterval } from './speechActivity';

export interface UtteranceWindow {
  start: number; // seconds into the recording, including padding
  end: number;
  speechStart: number; // the detected speech inside the window (no padding)
  speechEnd: number;
}

export interface WindowOptions {
  padSec?: number; // audio kept before/after the detected speech
  mergeGapSec?: number; // pauses shorter than this stay in one utterance
  maxLenSec?: number; // longer speech is split
  minSpeechSec?: number; // shorter blips are ignored
  maxWindows?: number; // hard cap on requests per speaker
  durationSec?: number; // recording length, when known
}

export const DEFAULT_WINDOW_OPTIONS: Required<Omit<WindowOptions, 'durationSec'>> = {
  padSec: 0.3,
  mergeGapSec: 0.8,
  maxLenSec: 20,
  minSpeechSec: 0.15,
  maxWindows: 120,
};

interface Span {
  s: number;
  e: number;
}

export function buildUtteranceWindows(intervals: SpeechInterval[], options: WindowOptions = {}): UtteranceWindow[] {
  const o = { ...DEFAULT_WINDOW_OPTIONS, ...options };
  const sorted: Span[] = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => ({ s: Math.max(0, s), e }))
    .sort((a, b) => a.s - b.s);

  // 1. Group intervals separated by short pauses into utterances.
  let groups: Span[] = [];
  for (const iv of sorted) {
    const last = groups[groups.length - 1];
    if (last && iv.s - last.e <= o.mergeGapSec && Math.max(last.e, iv.e) - last.s <= o.maxLenSec) {
      last.e = Math.max(last.e, iv.e);
    } else {
      groups.push({ s: iv.s, e: iv.e });
    }
  }

  // 2. Drop blips, split anything longer than maxLen into equal parts.
  groups = groups
    .filter((g) => g.e - g.s >= o.minSpeechSec)
    .flatMap((g) => {
      const len = g.e - g.s;
      const parts = Math.ceil(len / o.maxLenSec);
      if (parts <= 1) return [g];
      const step = len / parts;
      return Array.from({ length: parts }, (_, i) => ({ s: g.s + i * step, e: g.s + (i + 1) * step }));
    });

  // 3. Over the cap: merge across the smallest gaps (coverage only grows).
  while (groups.length > Math.max(1, o.maxWindows)) {
    let best = 1;
    for (let i = 2; i < groups.length; i++) {
      if (groups[i].s - groups[i - 1].e < groups[best].s - groups[best - 1].e) best = i;
    }
    groups[best - 1].e = groups[best].e;
    groups.splice(best, 1);
  }

  // 4. Pad, never letting two windows share audio (split overlap in the middle).
  const duration = options.durationSec;
  return groups.map((g, i) => {
    const prev = groups[i - 1];
    const next = groups[i + 1];
    let start = Math.max(0, g.s - o.padSec);
    let end = g.e + o.padSec;
    if (prev) start = Math.max(start, Math.min(g.s, (prev.e + g.s) / 2));
    if (next) end = Math.min(end, Math.max(g.e, (g.e + next.s) / 2));
    if (typeof duration === 'number' && duration > 0) end = Math.min(end, duration);
    return { start, end, speechStart: g.s, speechEnd: g.e };
  }).filter((w) => w.end > w.start);
}
