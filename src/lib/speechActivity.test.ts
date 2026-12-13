import { describe, it, expect } from 'vitest';
import {
  SpeechActivityDetector,
  compactIntervals,
  flattenIntervals,
  parseSpeechActivity,
  rmsOfByteTimeDomain,
  SpeechActivityMeter,
  MAX_INTERVALS,
} from './speechActivity';

// Feeds RMS samples every 100ms; level(t) gives the RMS at time t.
function run(level: (t: number) => number, seconds: number, det = new SpeechActivityDetector()) {
  for (let i = 0; i <= seconds * 10; i++) {
    const t = i / 10;
    det.push(level(t), t);
  }
  return det.finish();
}

const inBursts = (bursts: Array<[number, number]>, loud: number, quiet: number) => (t: number) =>
  bursts.some(([s, e]) => t >= s && t < e) ? loud : quiet;

describe('SpeechActivityDetector', () => {
  it('finds speech bursts in digital silence', () => {
    const iv = run(inBursts([[2.0, 4.9], [15.6, 19.4]], 0.2, 0), 30);
    expect(iv).toHaveLength(2);
    expect(iv[0][0]).toBeCloseTo(2.0, 5);
    expect(iv[0][1]).toBeGreaterThanOrEqual(4.8);
    expect(iv[1][0]).toBeCloseTo(15.6, 5);
  });

  it('reports nothing for pure digital silence', () => {
    expect(run(() => 0, 30)).toEqual([]);
  });

  it('adapts to a steady noisy room and still finds speech', () => {
    const noise = (t: number) => 0.04 + 0.005 * Math.sin(t * 7);
    const level = (t: number) => (t >= 10 && t < 12) || (t >= 20 && t < 21) ? 0.25 : noise(t);
    const iv = run(level, 30);
    // Early samples may count the noise until the floor adapts (< ~2s),
    // but after that only the real bursts remain.
    const late = iv.filter(([s]) => s > 5);
    expect(late.map(([s]) => Math.round(s))).toEqual([10, 20]);
  });

  it('bridges short pauses inside a sentence and ignores single-sample blips', () => {
    const level = (t: number) => (t >= 1 && t < 2) || (t >= 2.2 && t < 3) ? 0.2 : 0;
    expect(run(level, 5)).toHaveLength(1);
    const det = new SpeechActivityDetector({ minSpeechSeconds: 0.25 });
    expect(run((t) => (Math.abs(t - 3) < 0.01 ? 0.3 : 0), 5, det)).toEqual([]);
  });

  it('closes an interval still open at the end', () => {
    const iv = run((t) => (t >= 4 ? 0.2 : 0), 5);
    expect(iv).toHaveLength(1);
    expect(iv[0][0]).toBeCloseTo(4, 5);
  });
});

describe('rmsOfByteTimeDomain', () => {
  it('is 0 for the 128 midline and > 0 for a signal', () => {
    expect(rmsOfByteTimeDomain(new Uint8Array(64).fill(128))).toBe(0);
    expect(rmsOfByteTimeDomain(Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 160 : 96)))).toBeCloseTo(0.25, 5);
  });
});

describe('compactIntervals / flatten / parse', () => {
  it('merges close intervals, sorts, clamps and rounds', () => {
    expect(compactIntervals([[5, 6], [-1, 1.004], [1.2, 2]])).toEqual([[0, 2], [5, 6]]);
  });

  it('caps the number of intervals by merging the smallest gaps', () => {
    const many = Array.from({ length: 1000 }, (_, i) => [i * 2, i * 2 + 1] as [number, number]);
    const out = compactIntervals(many, MAX_INTERVALS);
    expect(out.length).toBeLessThanOrEqual(MAX_INTERVALS);
    expect(out[0][0]).toBe(0);
    expect(out[out.length - 1][1]).toBe(1999);
    expect(flattenIntervals(out).length).toBeLessThanOrEqual(400);
  });

  it('round-trips through the flat Firestore form', () => {
    const iv: Array<[number, number]> = [[0.5, 1.5], [3, 4.25]];
    expect(parseSpeechActivity(flattenIntervals(iv))).toEqual(iv);
    expect(parseSpeechActivity([])).toEqual([]);
  });

  it('treats malformed data as unknown (null)', () => {
    expect(parseSpeechActivity(undefined)).toBeNull();
    expect(parseSpeechActivity([1])).toBeNull();
    expect(parseSpeechActivity([2, 1])).toBeNull();
    expect(parseSpeechActivity(['1', 2])).toBeNull();
    expect(parseSpeechActivity([-1, 2])).toBeNull();
    expect(parseSpeechActivity(new Array(402).fill(1))).toBeNull();
  });
});

describe('SpeechActivityMeter', () => {
  it('is a safe no-op without Web Audio (reports unknown, not silence)', () => {
    const m = new SpeechActivityMeter();
    m.start({} as MediaStream, 0);
    expect(m.result()).toBeNull();
  });
});
