import { describe, it, expect } from 'vitest';
import { buildUtteranceWindows } from './utterances';

describe('buildUtteranceWindows', () => {
  it('pads speech and keeps separate turns separate', () => {
    const w = buildUtteranceWindows([[2.0, 4.9], [15.6, 19.4]]);
    expect(w).toHaveLength(2);
    expect(w[0].start).toBeCloseTo(1.7, 5);
    expect(w[0].end).toBeCloseTo(5.2, 5);
    expect(w[1].speechStart).toBe(15.6);
  });

  it('keeps short pauses inside one utterance, splits on longer ones', () => {
    expect(buildUtteranceWindows([[1, 2], [2.5, 3.5]])).toHaveLength(1); // 0.5s pause
    expect(buildUtteranceWindows([[1, 2], [3.5, 4.5]])).toHaveLength(2); // 1.5s pause
  });

  it('clamps at 0 and at the recording duration', () => {
    const [w] = buildUtteranceWindows([[0.1, 1.0]], { durationSec: 1.1 });
    expect(w.start).toBe(0);
    expect(w.end).toBeCloseTo(1.1, 5);
  });

  it('never lets two windows share audio', () => {
    const w = buildUtteranceWindows([[1, 2], [2.9, 4]], { mergeGapSec: 0.5 });
    expect(w).toHaveLength(2);
    expect(w[0].end).toBeLessThanOrEqual(w[1].start + 1e-9);
    expect(w[0].end).toBeGreaterThanOrEqual(2);
    expect(w[1].start).toBeLessThanOrEqual(2.9);
  });

  it('ignores blips and invalid intervals', () => {
    expect(buildUtteranceWindows([[1, 1.05], [Number.NaN, 3], [5, 4]])).toEqual([]);
    expect(buildUtteranceWindows([])).toEqual([]);
  });

  it('keeps a short real word like "Yes"', () => {
    expect(buildUtteranceWindows([[10, 10.25]])).toHaveLength(1);
  });

  it('splits very long speech into windows no longer than maxLen', () => {
    const w = buildUtteranceWindows([[0, 50]], { maxLenSec: 20, padSec: 0 });
    expect(w).toHaveLength(3);
    expect(w.every((x) => x.end - x.start <= 20 + 1e-9)).toBe(true);
    expect(w[0].start).toBe(0);
    expect(w[2].end).toBeCloseTo(50, 5);
  });

  it('caps the number of windows by merging the smallest gaps', () => {
    const many = Array.from({ length: 300 }, (_, i) => [i * 3, i * 3 + 1] as [number, number]);
    const w = buildUtteranceWindows(many, { maxWindows: 100 });
    expect(w.length).toBeLessThanOrEqual(100);
    expect(w[0].speechStart).toBe(0);
    expect(w[w.length - 1].speechEnd).toBe(299 * 3 + 1);
  });

  it('is sorted even if the input is not', () => {
    const w = buildUtteranceWindows([[15, 16], [2, 3]]);
    expect(w.map((x) => x.speechStart)).toEqual([2, 15]);
  });
});
