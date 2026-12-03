import { describe, it, expect } from 'vitest';
import { deployedCommitSha } from './deployInfo';

describe('deployedCommitSha', () => {
  it('returns the Railway commit SHA when present', () => {
    expect(deployedCommitSha({ RAILWAY_GIT_COMMIT_SHA: 'e254b175b5b01ee33d59d0a31a6693a5c8f8bb55' }))
      .toBe('e254b175b5b01ee33d59d0a31a6693a5c8f8bb55');
  });

  it('trims whitespace and falls back to unknown', () => {
    expect(deployedCommitSha({ RAILWAY_GIT_COMMIT_SHA: '  abc123  ' })).toBe('abc123');
    expect(deployedCommitSha({})).toBe('unknown');
    expect(deployedCommitSha({ RAILWAY_GIT_COMMIT_SHA: '' })).toBe('unknown');
    expect(deployedCommitSha({ RAILWAY_GIT_COMMIT_SHA: '   ' })).toBe('unknown');
  });

  it('ignores unrelated env vars', () => {
    expect(deployedCommitSha({ RAILWAY_GIT_COMMIT_MESSAGE: 'hello', OPENAI_API_KEY: 'secret' }))
      .toBe('unknown');
  });
});
