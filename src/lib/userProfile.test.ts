import { describe, it, expect } from 'vitest';
import {
  resolveEnglishLevel,
  planGoogleProfile,
  readPendingGoogleLevel,
  writePendingGoogleLevel,
  clearPendingGoogleLevel,
  needsGoogleLevelOnboarding,
  PENDING_GOOGLE_LEVEL_KEY,
} from './userProfile';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
    removeItem(key: string) {
      delete data[key];
    },
  };
}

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

describe('planGoogleProfile', () => {
  it('creates a new Google profile with the chosen intermediate level', () => {
    expect(planGoogleProfile({
      profileExists: false,
      chosenLevel: 'intermediate',
    })).toEqual({ action: 'create', englishLevel: 'intermediate' });
  });

  it('creates a new Google profile with the chosen advanced level', () => {
    expect(planGoogleProfile({
      profileExists: false,
      chosenLevel: 'advanced',
    })).toEqual({ action: 'create', englishLevel: 'advanced' });
  });

  it('creates a new Google profile with beginner only when the user chose beginner', () => {
    expect(planGoogleProfile({
      profileExists: false,
      chosenLevel: 'beginner',
    })).toEqual({ action: 'create', englishLevel: 'beginner' });
  });

  it('asks a new Google user to choose a level instead of defaulting to beginner', () => {
    expect(planGoogleProfile({ profileExists: false })).toEqual({ action: 'choose' });
    expect(planGoogleProfile({ profileExists: false, chosenLevel: null })).toEqual({ action: 'choose' });
    expect(planGoogleProfile({ profileExists: false, chosenLevel: '' })).toEqual({ action: 'choose' });
    expect(planGoogleProfile({ profileExists: false, chosenLevel: 'expert' })).toEqual({ action: 'choose' });
  });

  it('keeps a returning Google user on their existing advanced level', () => {
    expect(planGoogleProfile({
      profileExists: true,
      existingLevel: 'advanced',
      chosenLevel: 'beginner',
    })).toEqual({ action: 'keep', englishLevel: 'advanced' });
  });

  it('does not re-prompt a returning Google user who already has a profile', () => {
    expect(planGoogleProfile({
      profileExists: true,
      existingLevel: 'intermediate',
    })).toEqual({ action: 'keep', englishLevel: 'intermediate' });
  });

  it('does not overwrite a returning Google user even if the stored level is missing', () => {
    expect(planGoogleProfile({
      profileExists: true,
      chosenLevel: 'advanced',
    })).toEqual({ action: 'keep' });
  });
});

describe('pending Google English level', () => {
  it('stores and reads a chosen level for the Google redirect flow', () => {
    const storage = memoryStorage();
    writePendingGoogleLevel(storage, 'intermediate');
    expect(storage.getItem(PENDING_GOOGLE_LEVEL_KEY)).toBe('intermediate');
    expect(readPendingGoogleLevel(storage)).toBe('intermediate');
  });

  it('ignores a missing or invalid pending level', () => {
    expect(readPendingGoogleLevel(memoryStorage())).toBeNull();
    expect(readPendingGoogleLevel(memoryStorage({ [PENDING_GOOGLE_LEVEL_KEY]: 'expert' }))).toBeNull();
  });

  it('clears the pending level after it is consumed', () => {
    const storage = memoryStorage();
    writePendingGoogleLevel(storage, 'advanced');
    clearPendingGoogleLevel(storage);
    expect(readPendingGoogleLevel(storage)).toBeNull();
  });
});

describe('needsGoogleLevelOnboarding', () => {
  it('sends a new Google user without a profile to choose a level', () => {
    expect(needsGoogleLevelOnboarding({
      signedIn: true,
      isGoogleUser: true,
      profileExists: false,
    })).toBe(true);
  });

  it('does not re-prompt a returning Google user who already has a profile', () => {
    expect(needsGoogleLevelOnboarding({
      signedIn: true,
      isGoogleUser: true,
      profileExists: true,
    })).toBe(false);
  });
});
