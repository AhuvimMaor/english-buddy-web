import { EnglishLevel } from '@/types';

const ENGLISH_LEVELS: readonly EnglishLevel[] = ['beginner', 'intermediate', 'advanced'];

/** Returns a valid EnglishLevel, defaulting to 'beginner' when the value is missing or unknown. */
export function resolveEnglishLevel(level?: EnglishLevel | string | null): EnglishLevel {
  if (level && (ENGLISH_LEVELS as readonly string[]).includes(level)) {
    return level as EnglishLevel;
  }
  return 'beginner';
}
