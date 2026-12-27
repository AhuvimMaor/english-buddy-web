import { EnglishLevel } from '@/types';

const ENGLISH_LEVELS: readonly EnglishLevel[] = ['beginner', 'intermediate', 'advanced'];

export const PENDING_GOOGLE_LEVEL_KEY = 'englishBuddy.pendingGoogleEnglishLevel';

export type PendingLevelStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type GoogleProfilePlan =
  | { action: 'keep'; englishLevel?: EnglishLevel }
  | { action: 'create'; englishLevel: EnglishLevel }
  | { action: 'choose' };

export function isEnglishLevel(level?: EnglishLevel | string | null): level is EnglishLevel {
  return !!level && (ENGLISH_LEVELS as readonly string[]).includes(level);
}

/** Returns a valid EnglishLevel, defaulting to 'beginner' when the value is missing or unknown. */
export function resolveEnglishLevel(level?: EnglishLevel | string | null): EnglishLevel {
  if (isEnglishLevel(level)) {
    return level;
  }
  return 'beginner';
}

/**
 * Decide how Google sign-in should treat the Firestore profile.
 * New users must carry a chosen level; returning users keep whatever is already stored.
 */
export function planGoogleProfile(opts: {
  profileExists: boolean;
  existingLevel?: EnglishLevel | string | null;
  chosenLevel?: EnglishLevel | string | null;
}): GoogleProfilePlan {
  if (opts.profileExists) {
    if (isEnglishLevel(opts.existingLevel)) {
      return { action: 'keep', englishLevel: opts.existingLevel };
    }
    return { action: 'keep' };
  }
  if (isEnglishLevel(opts.chosenLevel)) {
    return { action: 'create', englishLevel: opts.chosenLevel };
  }
  return { action: 'choose' };
}

export function writePendingGoogleLevel(storage: PendingLevelStorage, level: EnglishLevel): void {
  storage.setItem(PENDING_GOOGLE_LEVEL_KEY, level);
}

export function readPendingGoogleLevel(storage: PendingLevelStorage): EnglishLevel | null {
  const value = storage.getItem(PENDING_GOOGLE_LEVEL_KEY);
  return isEnglishLevel(value) ? value : null;
}

export function clearPendingGoogleLevel(storage: PendingLevelStorage): void {
  storage.removeItem(PENDING_GOOGLE_LEVEL_KEY);
}

export function needsGoogleLevelOnboarding(opts: {
  signedIn: boolean;
  isGoogleUser: boolean;
  profileExists: boolean;
}): boolean {
  return opts.signedIn && opts.isGoogleUser && !opts.profileExists;
}
