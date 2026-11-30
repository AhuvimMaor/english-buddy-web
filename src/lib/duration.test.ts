import { describe, it, expect } from 'vitest';
import { formatCallDuration } from './duration';

describe('formatCallDuration', () => {
  it('formats a sub-minute call as 0:ss, not 0 min', () => {
    expect(formatCallDuration(48)).toBe('0:48');
  });

  it('formats a whole minute and a mixed duration', () => {
    expect(formatCallDuration(60)).toBe('1:00');
    expect(formatCallDuration(125)).toBe('2:05');
  });

  it('treats missing or invalid values as 0:00', () => {
    expect(formatCallDuration(null)).toBe('0:00');
    expect(formatCallDuration(undefined)).toBe('0:00');
    expect(formatCallDuration(0)).toBe('0:00');
    expect(formatCallDuration(Number.NaN)).toBe('0:00');
  });

  it('does not show a negative duration', () => {
    expect(formatCallDuration(-12)).toBe('0:00');
  });
});
