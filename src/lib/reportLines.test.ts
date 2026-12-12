import { describe, it, expect } from 'vitest';
import { buildReportLines, formatLinesForPrompt, attachCorrections } from './reportLines';

const merged = [
  { speaker: 'uidA', text: 'Hello. How are you doing today?' },
  { speaker: 'uidB', text: 'I am doing great, thank you.' },
  { speaker: 'uidA', text: 'I go to the park yesterday.' },
  { speaker: 'uidB', text: 'I plan to read a book.' },
];

describe('buildReportLines', () => {
  it('marks the report owner as user and the other uid as partner (caller vs callee)', () => {
    expect(buildReportLines(merged, 'uidA').map((l) => l.speaker)).toEqual(['user', 'partner', 'user', 'partner']);
    expect(buildReportLines(merged, 'uidB').map((l) => l.speaker)).toEqual(['partner', 'user', 'partner', 'user']);
  });

  it('does not depend on display names (identical or missing names)', () => {
    // Speaker keys are uids; the names that appear in the stored transcription
    // never reach this function, so "Maor" and "Maor" can't be swapped.
    const lines = buildReportLines(merged, 'uidB');
    expect(lines.every((l) => l.corrections === null)).toBe(true);
    expect(formatLinesForPrompt(lines).split('\n')[0]).toBe('L1 [PARTNER]: Hello. How are you doing today?');
    expect(formatLinesForPrompt(lines).split('\n')[1]).toBe('L2 [LEARNER]: I am doing great, thank you.');
  });

  it('single recording: the speaker with the recording is the user in their own report', () => {
    const only = [{ speaker: 'uidC', text: 'Shalom, I am fine.' }];
    expect(buildReportLines(only, 'uidC')[0].speaker).toBe('user');
    expect(buildReportLines(only, 'uidD')[0].speaker).toBe('partner');
  });

  it('drops empty lines and consecutive duplicates', () => {
    const lines = buildReportLines([{ speaker: 'a', text: ' ' }, { speaker: 'a', text: 'Yes' }, { speaker: 'a', text: 'yes.' }], 'a');
    expect(lines).toHaveLength(1);
  });
});

describe('attachCorrections', () => {
  const lines = buildReportLines(merged, 'uidA');

  it('attaches a valid correction to its learner line', () => {
    const out = attachCorrections(lines, [{ line: 3, wrong: 'I go', right: 'I went', explanation: 'past tense' }]);
    expect(out[2].corrections).toEqual([{ wrong: 'I go', right: 'I went', explanation: 'past tense' }]);
    expect(out[0].corrections).toBeNull();
    expect(lines[2].corrections).toBeNull(); // input not mutated
  });

  it('matches wrong text case-insensitively and ignoring extra spaces', () => {
    const out = attachCorrections(lines, [{ line: '3', wrong: '  i GO  ', right: 'I went', explanation: '' }]);
    expect(out[2].corrections).toHaveLength(1);
  });

  it('rejects an invalid index', () => {
    const out = attachCorrections(lines, [
      { line: 0, wrong: 'Hello', right: 'Hi', explanation: '' },
      { line: 99, wrong: 'Hello', right: 'Hi', explanation: '' },
      { line: 1.5, wrong: 'Hello', right: 'Hi', explanation: '' },
      { wrong: 'Hello', right: 'Hi', explanation: '' },
    ]);
    expect(out.every((l) => l.corrections === null)).toBe(true);
  });

  it('rejects a correction on a partner line', () => {
    const out = attachCorrections(lines, [{ line: 2, wrong: 'doing great', right: 'doing well', explanation: '' }]);
    expect(out[1].corrections).toBeNull();
  });

  it('rejects a correction whose wrong text is not in the line', () => {
    const out = attachCorrections(lines, [{ line: 3, wrong: 'Come campus', right: 'Come to campus', explanation: '' }]);
    expect(out[2].corrections).toBeNull();
  });

  it('ignores non-array input', () => {
    expect(attachCorrections(lines, undefined).every((l) => l.corrections === null)).toBe(true);
    expect(attachCorrections(lines, 'x' as unknown).length).toBe(4);
  });

  it('shows a transliterated Hebrew word in Hebrew letters inline', () => {
    const he = buildReportLines([{ speaker: 'u', text: 'It was beseder, thanks.' }], 'u');
    const out = attachCorrections(he, [{ line: 1, wrong: 'beseder', hebrew: 'בסדר', right: 'okay', explanation: 'Hebrew word' }]);
    expect(out[0].text).toBe('It was בסדר, thanks.');
    expect(out[0].corrections).toEqual([{ wrong: 'בסדר', right: 'okay', explanation: 'Hebrew word' }]);
  });
});
