import { describe, it, expect } from 'vitest';
import { resolveEnglishLevel } from './userProfile';

describe('resolveEnglishLevel', () => {
  it('passes through a chosen intermediate level', () => {
    expect(resolveEnglishLevel('intermediate')).toBe('intermediate');
  });

  it('passes through a chosen advanced level', () => {
    expect(resolveEnglishLevel('advanced')).toBe('advanced');
  });

  it('passes through beginner', () => {
    expect(resolveEnglishLevel('beginner')).toBe('beginner');
  });

  it('defaults to beginner when the level is omitted', () => {
    expect(resolveEnglishLevel()).toBe('beginner');
    expect(resolveEnglishLevel(undefined)).toBe('beginner');
    expect(resolveEnglishLevel(null)).toBe('beginner');
    expect(resolveEnglishLevel('')).toBe('beginner');
  });

  it('defaults to beginner for an unknown value', () => {
    expect(resolveEnglishLevel('expert')).toBe('beginner');
  });
});
