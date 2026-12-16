import { containsHebrew, extractHebrewWords } from './hebrew';
import type { HebrewWord, TranscriptLine } from '@/types';

interface AnalysisLike {
  hebrewWords?: unknown;
  transcript?: unknown;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// Builds the "words to learn" table from the model output. The model's own
// hebrewWords list is the base, then any Hebrew word it corrected inline in the
// learner's transcript is added, so the table never misses a word that is shown
// in the conversation. Entries must contain Hebrew letters and an English
// translation; duplicates are merged on the Hebrew word.
export function mergeHebrewWords(analysis: AnalysisLike): HebrewWord[] {
  const byHebrew = new Map<string, HebrewWord>();

  const add = (hebrew: string, english: string, context: string) => {
    if (!hebrew || !english || !containsHebrew(hebrew)) return;
    const existing = byHebrew.get(hebrew);
    if (!existing) {
      byHebrew.set(hebrew, { hebrew, english, context });
    } else if (!existing.context && context) {
      existing.context = context;
    }
  };

  if (Array.isArray(analysis.hebrewWords)) {
    for (const w of analysis.hebrewWords as Array<Record<string, unknown>>) {
      add(clean(w?.hebrew), clean(w?.english), clean(w?.context));
    }
  }

  if (Array.isArray(analysis.transcript)) {
    for (const line of analysis.transcript as TranscriptLine[]) {
      if (line?.speaker !== 'user' || !Array.isArray(line.corrections)) continue;
      for (const c of line.corrections) {
        const wrong = clean(c?.wrong);
        if (containsHebrew(wrong)) add(wrong, clean(c?.right), clean(line.text));
      }
    }
  }

  return [...byHebrew.values()];
}

// Hebrew words in the learner's own lines, once each, in order of appearance.
export function collectLearnerHebrew(lines: Array<{ speaker: string; text: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    if (line.speaker !== 'user') continue;
    for (const w of extractHebrewWords(line.text)) {
      if (!seen.has(w)) {
        seen.add(w);
        out.push(w);
      }
    }
  }
  return out;
}

const MAX_BACKFILL = 40;

// Safety net behind the model: any Hebrew word the learner said that is not in
// the list yet (neither as its own entry nor inside a listed phrase) is added,
// so the Words to Learn table never misses a Hebrew word that was in the
// transcript. Its English stays empty when the model gave no translation.
export function ensureHebrewWords(words: HebrewWord[], lines: Array<{ speaker: string; text: string }>): HebrewWord[] {
  const out = [...words];
  const covered = (w: string) => out.some((e) => e.hebrew === w || e.hebrew.split(/\s+/).includes(w));
  let added = 0;
  for (const line of lines) {
    if (line.speaker !== 'user') continue;
    for (const w of extractHebrewWords(line.text)) {
      if (added >= MAX_BACKFILL) return out;
      if (covered(w)) continue;
      out.push({ hebrew: w, english: '', context: line.text });
      added++;
    }
  }
  return out;
}
