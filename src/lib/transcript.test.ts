import { describe, it, expect } from 'vitest';
import { mergeSegments, computeOffsets, dedupeTranscriptLines, overlapScore } from './transcript';

const seg = (start: number, text: string) => ({ start, end: start + 2, text });

describe('mergeSegments', () => {
  it('interleaves speakers in time order', () => {
    const merged = mergeSegments([
      { speaker: 'A', segments: [seg(0, 'Hello how are you'), seg(10, 'I am fine thanks')] },
      { speaker: 'B', segments: [seg(4, 'Good and you today')] },
    ]);
    expect(merged.map((m) => m.speaker)).toEqual(['A', 'B', 'A']);
  });

  it('applies the per-speaker offset before ordering', () => {
    const merged = mergeSegments([
      { speaker: 'A', segments: [seg(0, 'first sentence here'), seg(20, 'third sentence here')] },
      { speaker: 'B', segments: [seg(1, 'second sentence there')], offsetSeconds: 8 },
    ]);
    expect(merged.map((m) => m.text)).toEqual(['first sentence here', 'second sentence there', 'third sentence here']);
  });

  it('drops the echoed copy of a sentence from the other track', () => {
    const merged = mergeSegments([
      { speaker: 'A', segments: [seg(5, 'I went to the market yesterday')] },
      { speaker: 'B', segments: [seg(6, 'I went to the market yesterday.')] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].speaker).toBe('A');
  });

  it('keeps short replies and repeated phrases far apart in time', () => {
    const merged = mergeSegments([
      { speaker: 'A', segments: [seg(0, 'Do you like pizza'), seg(60, 'Do you like pizza')] },
      { speaker: 'B', segments: [seg(3, 'Yes'), seg(63, 'yes')] },
    ]);
    expect(merged).toHaveLength(4);
  });

  it('ignores empty segments', () => {
    expect(mergeSegments([{ speaker: 'A', segments: [seg(0, '  ')] }])).toEqual([]);
  });
});

describe('computeOffsets', () => {
  it('aligns to the earliest recording start', () => {
    expect(computeOffsets({ a: 10_000, b: 12_500 })).toEqual({ a: 0, b: 2.5 });
  });
  it('falls back to zero when a start time is missing', () => {
    expect(computeOffsets({ a: 10_000, b: undefined })).toEqual({ a: 0, b: 0 });
    expect(computeOffsets({ a: null, b: null })).toEqual({ a: 0, b: 0 });
  });
});

describe('dedupeTranscriptLines', () => {
  it('removes consecutive duplicates and cross-speaker echoes', () => {
    const lines = [
      { speaker: 'user', text: 'I am going home now' },
      { speaker: 'user', text: 'I am going home now.' },
      { speaker: 'partner', text: 'I am going home now' },
      { speaker: 'partner', text: 'Ok see you' },
    ];
    expect(dedupeTranscriptLines(lines).map((l) => l.text)).toEqual(['I am going home now', 'Ok see you']);
  });
  it('keeps legitimate short back and forth', () => {
    const lines = [
      { speaker: 'user', text: 'Yes' },
      { speaker: 'partner', text: 'Yes' },
    ];
    expect(dedupeTranscriptLines(lines)).toHaveLength(2);
  });
});

describe('overlapScore', () => {
  it('is 1 for identical text ignoring punctuation and case', () => {
    expect(overlapScore('Hello, World!', 'hello world')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Bug 1: turn order (Whisper starts the first segment after silence at 0.0)
// ---------------------------------------------------------------------------
import {
  alignWordsToSegments,
  splitSegmentBySentence,
  anchorToSpeechActivity,
  filterSegments,
  prepareTrack,
  parseWhisperVerbose,
  type Segment,
  type WhisperWord,
} from './transcript';

const words = (startAt: number, text: string, step = 0.3): WhisperWord[] =>
  text.split(/\s+/).map((w, i) => ({ word: w.replace(/[.,!?]/g, ''), start: startAt + i * step, end: startAt + i * step + 0.25 }));

// The QA run (call CJeADeI2iB7C0JmZ2Yk0): A spoke at 2.0s and 15.6s, B at 8.4s
// and 22.9s. Whisper gave both tracks' first segment start=0.0, and A started
// recording 0.219s after B.
const qaA = {
  segments: [
    { start: 0, end: 4.9, text: 'Hello. How are you doing today?' },
    { start: 15.6, end: 19.4, text: 'I am good too. What are your plans for the weekend?' },
  ],
  words: [...words(2.0, 'Hello How are you doing today'), ...words(15.6, 'I am good too What are your plans for the weekend')],
};
const qaB = {
  segments: [
    { start: 0, end: 12.1, text: 'I am doing great, thank you. How about you?' },
    { start: 22.9, end: 26.6, text: 'I plan to read a book and go for a walk in the park.' },
  ],
  words: [...words(8.4, 'I am doing great thank you How about you'), ...words(22.9, 'I plan to read a book and go for a walk in the park')],
};

describe('turn order with word timestamps (QA reproduction)', () => {
  it('old behaviour: segment starts put B before A', () => {
    const merged = mergeSegments([
      { speaker: 'A', segments: qaA.segments, offsetSeconds: 0.219 },
      { speaker: 'B', segments: qaB.segments, offsetSeconds: 0 },
    ]);
    expect(merged[0].speaker).toBe('B');
  });

  it('first-word starts give A, B, A, B', () => {
    const a = prepareTrack(qaA.segments, qaA.words, null).kept;
    const b = prepareTrack(qaB.segments, qaB.words, null).kept;
    const merged = mergeSegments([
      { speaker: 'A', segments: a, offsetSeconds: 0.219 },
      { speaker: 'B', segments: b, offsetSeconds: 0 },
    ]);
    // Collapse consecutive sentences of one speaker into turns.
    const turns = merged.map((m) => m.speaker).filter((s, i, arr) => i === 0 || arr[i - 1] !== s);
    expect(turns).toEqual(['A', 'B', 'A', 'B']);
    expect(merged[0].text).toBe('Hello.');
    expect(merged[0].start).toBeCloseTo(2.219, 3);
  });

  it('splits multi-sentence segments, each timed by its first word', () => {
    const [aligned] = alignWordsToSegments([qaA.segments[1]], qaA.words.slice(6));
    const parts = splitSegmentBySentence(aligned);
    expect(parts.map((p) => p.text)).toEqual(['I am good too.', 'What are your plans for the weekend?']);
    expect(parts[0].start).toBeCloseTo(15.6, 5);
    expect(parts[1].start).toBeCloseTo(15.6 + 4 * 0.3, 5);
  });

  it('falls back to the segment start when there are no words', () => {
    const [aligned] = alignWordsToSegments([{ start: 3, end: 6, text: 'One. Two words.' }], []);
    expect(aligned.words).toEqual([]);
    const parts = splitSegmentBySentence(aligned);
    expect(parts.map((p) => [p.text, p.start])).toEqual([['One.', 3], ['Two words.', 3]]);
  });

  it('ignores a word run that drifted far from its segment', () => {
    const [aligned] = alignWordsToSegments([{ start: 30, end: 32, text: 'Hi there' }], words(2, 'Hi there'));
    expect(aligned.words).toEqual([]);
  });

  it('keeps contractions aligned (token counts, not raw words)', () => {
    const segs = [{ start: 0, end: 3, text: "I don't know." }, { start: 5, end: 6, text: 'Okay.' }];
    const ws: WhisperWord[] = [
      { word: 'I', start: 1, end: 1.2 }, { word: "don't", start: 1.3, end: 1.6 }, { word: 'know', start: 1.7, end: 2 },
      { word: 'Okay', start: 5.2, end: 5.5 },
    ];
    const aligned = alignWordsToSegments(segs, ws);
    expect(aligned[1].words.map((w) => w.word)).toEqual(['Okay']);
  });

  it('anchors a segment start on the first speech-activity onset inside it', () => {
    const seg: Segment = { start: 0, end: 12, text: 'I am doing great' };
    expect(anchorToSpeechActivity(seg, [[8.4, 12.1]]).start).toBe(8.4);
    expect(anchorToSpeechActivity({ ...seg, start: 9 }, [[8.4, 12.1]]).start).toBe(9); // never moved earlier
    expect(anchorToSpeechActivity(seg, null).start).toBe(0);
    expect(anchorToSpeechActivity(seg, [[20, 21]]).start).toBe(0); // no overlap -> untouched
  });

  it('speech activity alone fixes the order when Whisper returns no words', () => {
    const a = prepareTrack(qaA.segments, [], [[2.0, 4.9], [15.6, 19.4]]).kept;
    const b = prepareTrack(qaB.segments, [], [[8.4, 12.1], [22.9, 26.6]]).kept;
    const merged = mergeSegments([
      { speaker: 'A', segments: a, offsetSeconds: 0.219 },
      { speaker: 'B', segments: b, offsetSeconds: 0 },
    ]);
    expect(merged[0].speaker).toBe('A');
    const turns = merged.map((m) => m.speaker).filter((s, i, arr) => i === 0 || arr[i - 1] !== s);
    expect(turns).toEqual(['A', 'B', 'A', 'B']);
  });
});

describe('parseWhisperVerbose', () => {
  it('reads segments, metadata and words', () => {
    const parsed = parseWhisperVerbose({
      text: 'Hi',
      segments: [{ start: 0.5, end: 1, text: ' Hi ', avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 0.9 }],
      words: [{ word: 'Hi', start: 0.6, end: 0.9 }],
    });
    expect(parsed.segments).toEqual([{ start: 0.5, end: 1, text: 'Hi', avgLogprob: -0.2, noSpeechProb: 0.01, compressionRatio: 0.9 }]);
    expect(parsed.words).toEqual([{ word: 'Hi', start: 0.6, end: 0.9 }]);
  });
  it('falls back to the plain text when there are no segments', () => {
    expect(parseWhisperVerbose({ text: ' Hello ' }).segments).toEqual([{ start: 0, end: 0, text: 'Hello' }]);
    expect(parseWhisperVerbose(null)).toEqual({ segments: [], words: [] });
  });
});

// ---------------------------------------------------------------------------
// Bug 3: hallucinations on silence
// ---------------------------------------------------------------------------
describe('filterSegments', () => {
  const s = (start: number, text: string, meta: Partial<Segment> = {}): Segment => ({ start, end: start + 1, text, avgLogprob: -0.3, noSpeechProb: 0.05, compressionRatio: 1.1, ...meta });

  it('drops a hallucination with high no_speech_prob and low avg_logprob', () => {
    const { kept, dropped } = filterSegments([s(1, 'Great idea. I would love to see you this Sunday at 4pm.', { noSpeechProb: 0.8, avgLogprob: -1.2 })]);
    expect(kept).toEqual([]);
    expect(dropped[0].reason).toBe('no-speech');
  });

  it('drops very low confidence and high compression ratio', () => {
    expect(filterSegments([s(1, 'Something', { avgLogprob: -1.7 })]).dropped[0].reason).toBe('low-confidence');
    expect(filterSegments([s(1, 'la la la la la la la la', { compressionRatio: 3.1 })]).dropped[0].reason).toBe('compression-ratio');
  });

  it('keeps genuine short replies', () => {
    const segs = [s(1, 'Yes.'), s(5, 'Okay.'), s(9, 'Thank you.')];
    expect(filterSegments(segs).kept).toHaveLength(3);
    expect(filterSegments(segs, { speechActivity: [[1, 1.5], [5, 5.4], [9, 9.6]] }).kept).toHaveLength(3);
  });

  it('drops a phantom phrase only when no_speech_prob is elevated', () => {
    expect(filterSegments([s(1, 'Thank you.', { noSpeechProb: 0.45 })]).dropped[0].reason).toBe('phantom');
    expect(filterSegments([s(1, 'Thank you.', { noSpeechProb: 0.1 })]).kept).toHaveLength(1);
  });

  it('drops a short phrase looping 3+ times without support, keeps a confident one', () => {
    const loop = [s(20, 'Ok', { avgLogprob: -0.9 }), s(21, 'Ok', { avgLogprob: -0.95 }), s(22, 'Ok', { noSpeechProb: 0.4 })];
    const r = filterSegments(loop);
    expect(r.kept).toEqual([]);
    expect(r.dropped.every((d) => d.reason === 'loop')).toBe(true);
    // A learner who really says "okay" three times, confidently, keeps them.
    expect(filterSegments([s(1, 'Okay'), s(30, 'Okay'), s(60, 'Okay')]).kept).toHaveLength(3);
  });

  it('skips the activity gate cleanly when the timeline is missing', () => {
    const segs = [s(25, 'See you there'), s(27, 'Sure')];
    expect(filterSegments(segs, { speechActivity: null }).kept).toHaveLength(2);
    expect(filterSegments(segs).kept).toHaveLength(2);
  });

  it('activity gate drops the 12 lines invented during 11s of silence (QA run)', () => {
    const invented = ['Great idea.', 'I would love to see you this Sunday at 4pm.', 'Ok!', 'Come campus to see us', 'Ok', 'Great', 'See you there', 'Sure', 'Ok', "That's fine", 'Great', 'See you there'];
    // Even with confident-looking metadata, nothing was said after 19.4s.
    const segs = [s(2, 'Hello.'), s(15.6, 'I am good too.'), ...invented.map((t, i) => s(20 + i * 0.8, t))];
    const r = filterSegments(segs, { speechActivity: [[2.0, 4.9], [15.6, 19.4]] });
    expect(r.kept.map((k) => k.text)).toEqual(['Hello.', 'I am good too.']);
    expect(r.dropped).toHaveLength(12);
    expect(r.dropped.every((d) => d.reason === 'no-speech-activity')).toBe(true);
  });

  it('keeps a segment within the 0.5s margin of speech', () => {
    expect(filterSegments([{ start: 10, end: 10.5, text: 'Yes' }], { speechActivity: [[10.9, 11.2]] }).kept).toHaveLength(1);
    expect(filterSegments([{ start: 10, end: 10.5, text: 'Yes' }], { speechActivity: [[11.2, 11.5]] }).kept).toHaveLength(0);
  });
});
