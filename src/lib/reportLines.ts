// Deterministic report transcript: who said what is decided on the server
// from the per-speaker recordings (by uid), never guessed by the LLM. GPT-4o
// only returns corrections that point at a line number, and we attach each
// one only when it really belongs to one of the learner's own lines.

import type { InlineCorrection, TranscriptLine } from '@/types';
import { containsHebrew } from './hebrew';
import { dedupeTranscriptLines, normalizeWords } from './transcript';

export interface UidSegment {
  speaker: string; // uid of the person who spoke
  text: string;
}

// 'user' for the report owner's own lines, 'partner' for everything else.
export function buildReportLines(segments: UidSegment[], participantUid: string): TranscriptLine[] {
  const lines: TranscriptLine[] = segments
    .filter((s) => s.text.trim().length > 0)
    .map((s) => ({
      speaker: s.speaker === participantUid ? 'user' : 'partner',
      text: s.text.trim(),
      corrections: null,
    }));
  return dedupeTranscriptLines(lines);
}

// Numbered lines for the prompt. Labels are fixed roles, not display names,
// so two people with the same name can't be confused.
export function formatLinesForPrompt(lines: TranscriptLine[]): string {
  return lines
    .map((l, i) => 'L' + (i + 1) + ' [' + (l.speaker === 'user' ? 'LEARNER' : 'PARTNER') + ']: ' + l.text)
    .join('\n');
}

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function lineContains(text: string, wrong: string): boolean {
  if (squash(text).includes(squash(wrong))) return true;
  const w = normalizeWords(wrong).join(' ');
  return w.length > 0 && (' ' + normalizeWords(text).join(' ') + ' ').includes(' ' + w + ' ');
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

// Validates GPT-4o's indexed corrections and returns a new transcript with
// them attached. A correction is kept only when its 1-based line exists, is a
// learner ('user') line, and its "wrong" text is actually in that line.
// When the learner said a Hebrew word that Whisper transliterated, GPT-4o may
// give the Hebrew spelling in "hebrew": we then show that word in Hebrew
// letters inline, as reports always did.
export function attachCorrections(lines: TranscriptLine[], raw: unknown): TranscriptLine[] {
  const out: TranscriptLine[] = lines.map((l) => ({ ...l, corrections: null }));
  if (!Array.isArray(raw)) return out;
  for (const c of raw as Array<Record<string, unknown>>) {
    if (!c || typeof c !== 'object') continue;
    const idx = typeof c.line === 'number' ? c.line : typeof c.line === 'string' ? Number.parseInt(c.line, 10) : NaN;
    if (!Number.isInteger(idx) || idx < 1 || idx > out.length) continue;
    const line = out[idx - 1];
    if (line.speaker !== 'user') continue;
    let wrong = str(c.wrong);
    const right = str(c.right);
    if (!wrong || !right) continue;
    const hebrew = str(c.hebrew);
    if (!containsHebrew(wrong)) {
      if (!lineContains(line.text, wrong)) continue;
      if (hebrew && containsHebrew(hebrew)) {
        const at = line.text.toLowerCase().indexOf(wrong.toLowerCase());
        if (at >= 0) {
          line.text = line.text.slice(0, at) + hebrew + line.text.slice(at + wrong.length);
          wrong = hebrew;
        }
      }
    } else if (!line.text.includes(wrong)) {
      continue;
    }
    const correction: InlineCorrection = { wrong, right, explanation: str(c.explanation) };
    line.corrections = [...(line.corrections ?? []), correction];
  }
  return out;
}
