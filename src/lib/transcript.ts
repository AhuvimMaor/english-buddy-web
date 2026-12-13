// Turning the two per-speaker Whisper transcripts into one clean conversation.
//
// Things that go wrong if we just sort Whisper's segments by start time:
//  1. Each phone starts recording at a slightly different moment, so the two
//     timelines are offset. We shift them onto one clock using the recording
//     start timestamps (computeOffsets).
//  2. Whisper stretches the first segment after a stretch of silence back to
//     the start of the silence (often start=0.0). Two tracks that both open
//     with silence then sort by that bogus 0.0 and the turn order flips. We
//     take each sentence's start from its first WORD timestamp instead, and
//     when the client recorded a speech-activity timeline we move a start that
//     precedes the first detected speech onto that onset.
//  3. A speaker's voice leaks into the other person's mic (speakerphone, echo),
//     so the same sentence is transcribed in both tracks. We drop the later copy.
//  4. On silence Whisper invents text ("Ok", "See you there", ...).
//     filterSegments drops those using the speech-activity timeline and the
//     confidence metadata Whisper already returns.

import { isPhantomCaption } from './hebrew';
import type { SpeechInterval } from './speechActivity';

export interface Segment {
  start: number;
  end: number;
  text: string;
  // Whisper verbose_json segment metadata (absent on fallbacks / old data).
  avgLogprob?: number;
  noSpeechProb?: number;
  compressionRatio?: number;
}

export interface WhisperWord {
  word: string;
  start: number;
  end: number;
}

export interface SpeakerSegment extends Segment {
  speaker: string;
}

export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

// Share of the shorter text's words that also appear in the other text.
export function overlapScore(a: string, b: string): number {
  const wa = normalizeWords(a);
  const wb = normalizeWords(b);
  if (wa.length === 0 || wb.length === 0) return 0;
  const setB = new Set(wb);
  const shared = new Set(wa.filter((w) => setB.has(w))).size;
  return shared / Math.min(new Set(wa).size, new Set(wb).size);
}

// ---------------------------------------------------------------------------
// Parsing the Whisper response
// ---------------------------------------------------------------------------

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// Normalizes a whisper-1 verbose_json response (segment + word granularity)
// into plain segments with metadata and a flat word list.
export function parseWhisperVerbose(response: unknown): { segments: Segment[]; words: WhisperWord[] } {
  const r = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  const rawSegments = Array.isArray(r.segments) ? (r.segments as Record<string, unknown>[]) : null;
  const segments: Segment[] = rawSegments
    ? rawSegments
        .filter((s) => s && typeof s.text === 'string')
        .map((s) => ({
          start: num(s.start) ?? 0,
          end: num(s.end) ?? 0,
          text: (s.text as string).trim(),
          avgLogprob: num(s.avg_logprob),
          noSpeechProb: num(s.no_speech_prob),
          compressionRatio: num(s.compression_ratio),
        }))
    : typeof r.text === 'string' && r.text.trim()
      ? [{ start: 0, end: 0, text: r.text.trim() }]
      : [];
  const words: WhisperWord[] = Array.isArray(r.words)
    ? (r.words as Record<string, unknown>[])
        .filter((w) => w && typeof w.word === 'string' && num(w.start) !== undefined)
        .map((w) => ({ word: w.word as string, start: num(w.start)!, end: num(w.end) ?? num(w.start)! }))
    : [];
  return { segments, words };
}

// ---------------------------------------------------------------------------
// Word alignment and sentence splitting
// ---------------------------------------------------------------------------

export interface AlignedSegment extends Segment {
  words: WhisperWord[];
}

// A word list that drifted away from its segment (e.g. a token mismatch earlier
// in the track) is ignored rather than trusted.
const ALIGN_TOLERANCE_S = 1.0;

// Words and segments come from the same decoding, in the same order, so we
// hand each segment the next run of words that covers its token count.
export function alignWordsToSegments(segments: Segment[], words: WhisperWord[]): AlignedSegment[] {
  let i = 0;
  return segments.map((seg) => {
    const need = normalizeWords(seg.text).length;
    const taken: WhisperWord[] = [];
    let got = 0;
    while (i < words.length && got < need) {
      const w = words[i++];
      const n = normalizeWords(w.word).length;
      if (n === 0) continue;
      taken.push(w);
      got += n;
    }
    const plausible =
      taken.length > 0 &&
      taken[0].start >= seg.start - ALIGN_TOLERANCE_S &&
      taken[taken.length - 1].end <= seg.end + ALIGN_TOLERANCE_S;
    return { ...seg, words: plausible ? taken : [] };
  });
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => normalizeWords(s).length > 0);
}

// Splits a segment into its sentences. Each sentence starts at its first word's
// timestamp (falls back to the segment start when there are no words).
export function splitSegmentBySentence(seg: AlignedSegment): Segment[] {
  const { words, ...meta } = seg;
  const sentences = splitSentences(seg.text);
  if (sentences.length === 0) return [];
  if (words.length === 0) {
    // No timing per sentence: keep them in order on the segment's timestamps.
    return sentences.map((text) => ({ ...meta, text }));
  }
  const out: Segment[] = [];
  let wi = 0;
  for (const text of sentences) {
    const need = normalizeWords(text).length;
    const taken: WhisperWord[] = [];
    let got = 0;
    while (wi < words.length && got < need) {
      const w = words[wi++];
      const n = normalizeWords(w.word).length;
      if (n === 0) continue;
      taken.push(w);
      got += n;
    }
    const prev = out[out.length - 1];
    const start = taken.length > 0 ? taken[0].start : prev ? prev.end : seg.start;
    const end = taken.length > 0 ? taken[taken.length - 1].end : Math.max(start, seg.end);
    out.push({ ...meta, text, start, end });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Speech-activity anchoring and hallucination filtering
// ---------------------------------------------------------------------------

function firstOverlap(intervals: SpeechInterval[], start: number, end: number, margin = 0): SpeechInterval | undefined {
  return intervals.find(([s, e]) => e >= start - margin && s <= end + margin);
}

// If a segment starts before the first speech the client detected inside it,
// move its start onto that speech onset.
export function anchorToSpeechActivity<T extends Segment>(seg: T, intervals: SpeechInterval[] | null): T {
  if (!intervals || intervals.length === 0) return seg;
  const hit = firstOverlap(intervals, seg.start, seg.end);
  if (!hit) return seg;
  const onset = hit[0];
  if (seg.start < onset) return { ...seg, start: Math.min(onset, seg.end) };
  return seg;
}

export const ACTIVITY_MARGIN_S = 0.5;
const MAX_COMPRESSION_RATIO = 2.4;
const NO_SPEECH_PROB = 0.6;
const NO_SPEECH_LOGPROB = -1.0;
const MIN_AVG_LOGPROB = -1.5;
const PHANTOM_NO_SPEECH_PROB = 0.3;
const LOOP_MAX_WORDS = 3;
const LOOP_MIN_COUNT = 3;
const LOOP_LOW_LOGPROB = -0.8;

export type DropReason = 'no-speech-activity' | 'compression-ratio' | 'no-speech' | 'low-confidence' | 'phantom' | 'loop';

export interface FilterResult<T extends Segment> {
  kept: T[];
  dropped: Array<{ segment: T; reason: DropReason }>;
}

// Drops segments Whisper most likely invented on silence. Three layers:
//  a) the client's speech-activity timeline (skipped when it is missing),
//  b) Whisper's own confidence metadata,
//  c) short phrases looping 3+ times on one track without support.
// Genuine short replies ("Yes", "Okay", "Thank you") survive as long as there
// was speech activity around them or Whisper was confident about them.
export function filterSegments<T extends Segment>(
  segments: T[],
  opts: { speechActivity?: SpeechInterval[] | null; marginSeconds?: number } = {}
): FilterResult<T> {
  const activity = opts.speechActivity ?? null;
  const margin = opts.marginSeconds ?? ACTIVITY_MARGIN_S;
  const kept: T[] = [];
  const dropped: FilterResult<T>['dropped'] = [];

  const hasActivity = (s: T) => activity !== null && firstOverlap(activity, s.start, s.end, margin) !== undefined;

  // Phrase counts for the loop layer.
  const phraseKey = (s: T) => normalizeWords(s.text).join(' ');
  const counts = new Map<string, number>();
  for (const s of segments) {
    const words = normalizeWords(s.text);
    if (words.length > 0 && words.length <= LOOP_MAX_WORDS) counts.set(phraseKey(s), (counts.get(phraseKey(s)) ?? 0) + 1);
  }

  for (const s of segments) {
    const nsp = s.noSpeechProb;
    const lp = s.avgLogprob;
    let reason: DropReason | null = null;

    if (activity !== null && !hasActivity(s)) reason = 'no-speech-activity';
    else if (s.compressionRatio !== undefined && s.compressionRatio > MAX_COMPRESSION_RATIO) reason = 'compression-ratio';
    else if (nsp !== undefined && lp !== undefined && nsp > NO_SPEECH_PROB && lp < NO_SPEECH_LOGPROB) reason = 'no-speech';
    else if (lp !== undefined && lp < MIN_AVG_LOGPROB) reason = 'low-confidence';
    else if (isPhantomCaption(s.text) && ((nsp !== undefined && nsp > PHANTOM_NO_SPEECH_PROB) || (activity !== null && !hasActivity(s)))) reason = 'phantom';
    else if ((counts.get(phraseKey(s)) ?? 0) >= LOOP_MIN_COUNT) {
      const unsupported =
        (activity !== null && !hasActivity(s)) ||
        (nsp !== undefined && nsp > PHANTOM_NO_SPEECH_PROB) ||
        (lp !== undefined && lp < LOOP_LOW_LOGPROB);
      if (unsupported) reason = 'loop';
    }

    if (reason) dropped.push({ segment: s, reason });
    else kept.push(s);
  }
  return { kept, dropped };
}

// Full per-track pipeline: align words, split into sentences timed by their
// first word, anchor onto speech activity, then filter hallucinations.
export function prepareTrack(
  segments: Segment[],
  words: WhisperWord[],
  speechActivity: SpeechInterval[] | null
): FilterResult<Segment> & { aligned: number } {
  const aligned = alignWordsToSegments(segments.filter((s) => s.text.trim().length > 0), words);
  const sentences = aligned
    .flatMap(splitSegmentBySentence)
    .map((s) => anchorToSpeechActivity(s, speechActivity));
  const result = filterSegments(sentences, { speechActivity });
  return { ...result, aligned: aligned.filter((a) => a.words.length > 0).length };
}

// ---------------------------------------------------------------------------
// Merging the two tracks
// ---------------------------------------------------------------------------

const ECHO_MIN_WORDS = 3; // short replies like "yes" or "okay" are never treated as echo
const ECHO_MIN_OVERLAP = 0.7;
const ECHO_WINDOW_S = 6; // an echo shows up within a few seconds of the original

function isEcho(seg: SpeakerSegment, original: SpeakerSegment): boolean {
  if (seg.speaker === original.speaker) return false;
  if (normalizeWords(seg.text).length < ECHO_MIN_WORDS) return false;
  if (Math.abs(seg.start - original.start) > ECHO_WINDOW_S) return false;
  return overlapScore(seg.text, original.text) >= ECHO_MIN_OVERLAP;
}

export function mergeSegments(
  tracks: Array<{ speaker: string; segments: Segment[]; offsetSeconds?: number }>
): SpeakerSegment[] {
  const all: SpeakerSegment[] = tracks.flatMap((t) =>
    t.segments
      .filter((s) => s.text.trim().length > 0)
      .map((s) => ({
        ...s,
        speaker: t.speaker,
        text: s.text.trim(),
        start: s.start + (t.offsetSeconds || 0),
        end: s.end + (t.offsetSeconds || 0),
      }))
  );
  all.sort((a, b) => a.start - b.start);

  const kept: SpeakerSegment[] = [];
  for (const seg of all) {
    const recent = kept.filter((k) => seg.start - k.start <= ECHO_WINDOW_S);
    if (recent.some((k) => isEcho(seg, k))) continue;
    kept.push(seg);
  }
  return kept;
}

// Seconds to add to each speaker's timestamps so they share the earliest start.
export function computeOffsets(startedAtMs: Record<string, number | null | undefined>): Record<string, number> {
  const valid = Object.values(startedAtMs).filter((v): v is number => typeof v === 'number' && v > 0);
  const earliest = valid.length > 0 ? Math.min(...valid) : 0;
  const offsets: Record<string, number> = {};
  for (const [id, v] of Object.entries(startedAtMs)) {
    offsets[id] = typeof v === 'number' && v > 0 && earliest > 0 ? (v - earliest) / 1000 : 0;
  }
  return offsets;
}

interface LineLike {
  speaker: string;
  text: string;
}

// Safety net: remove a line that repeats the previous one (same speaker, or
// the other speaker saying nearly the same words).
export function dedupeTranscriptLines<T extends LineLike>(lines: T[]): T[] {
  const out: T[] = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    if (prev) {
      const same = prev.speaker === line.speaker &&
        normalizeWords(prev.text).join(' ') === normalizeWords(line.text).join(' ');
      const echo = prev.speaker !== line.speaker && normalizeWords(line.text).length >= ECHO_MIN_WORDS &&
        overlapScore(prev.text, line.text) >= ECHO_MIN_OVERLAP;
      if (same || echo) continue;
    }
    out.push(line);
  }
  return out;
}
