import { describe, it, expect } from 'vitest';
import { analysisStatusLabel, isAnalysisRetryable, isAnalysisComplete, shouldAutoStartAnalysis } from './analysisStatus';

describe('analysisStatusLabel', () => {
  it('distinguishes a failed call from one still processing', () => {
    expect(analysisStatusLabel('failed')).toBe('Failed');
    expect(analysisStatusLabel('pending')).toBe('Processing...');
    expect(analysisStatusLabel('transcribing')).toBe('Processing...');
    expect(analysisStatusLabel('analyzing')).toBe('Processing...');
    expect(analysisStatusLabel('complete')).toBe('Report ready');
  });
});

describe('isAnalysisRetryable', () => {
  it('allows retry for failed and pending, but not in-flight or complete work', () => {
    expect(isAnalysisRetryable('failed')).toBe(true);
    expect(isAnalysisRetryable('pending')).toBe(true);
    expect(isAnalysisRetryable('transcribing')).toBe(false);
    expect(isAnalysisRetryable('analyzing')).toBe(false);
    expect(isAnalysisRetryable('complete')).toBe(false);
  });
});

describe('isAnalysisComplete', () => {
  it('is true only for a finished report', () => {
    expect(isAnalysisComplete('complete')).toBe(true);
    expect(isAnalysisComplete('failed')).toBe(false);
  });
});

describe('shouldAutoStartAnalysis', () => {
  it('is true only for the explicit hang-up start=1 flag', () => {
    expect(shouldAutoStartAnalysis('1')).toBe(true);
    expect(shouldAutoStartAnalysis(null)).toBe(false);
    expect(shouldAutoStartAnalysis(undefined)).toBe(false);
    expect(shouldAutoStartAnalysis('')).toBe(false);
    expect(shouldAutoStartAnalysis('true')).toBe(false);
    expect(shouldAutoStartAnalysis('0')).toBe(false);
  });
});
