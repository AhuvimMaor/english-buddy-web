import { describe, it, expect } from 'vitest';
import { mergeHebrewWords, ensureHebrewWords, collectLearnerHebrew } from './vocabulary';

describe('mergeHebrewWords', () => {
  it('keeps the model word list', () => {
    expect(mergeHebrewWords({ hebrewWords: [{ hebrew: 'תודה', english: 'thank you', context: 'toda for the help' }] })).toEqual([
      { hebrew: 'תודה', english: 'thank you', context: 'toda for the help' },
    ]);
  });

  it('adds Hebrew words corrected inline in the learner transcript', () => {
    const result = mergeHebrewWords({
      hebrewWords: [],
      transcript: [
        { speaker: 'user', text: 'I made a מצגת', corrections: [{ wrong: 'מצגת', right: 'presentation', explanation: 'Hebrew word' }] },
        { speaker: 'partner', text: 'Nice', corrections: [{ wrong: 'שלום', right: 'hello', explanation: '' }] },
      ],
    });
    expect(result).toEqual([{ hebrew: 'מצגת', english: 'presentation', context: 'I made a מצגת' }]);
  });

  it('dedupes on the Hebrew word and fills a missing context', () => {
    const result = mergeHebrewWords({
      hebrewWords: [{ hebrew: 'מצגת', english: 'presentation', context: '' }],
      transcript: [{ speaker: 'user', text: 'my מצגת is ready', corrections: [{ wrong: 'מצגת', right: 'presentation', explanation: '' }] }],
    });
    expect(result).toHaveLength(1);
    expect(result[0].context).toBe('my מצגת is ready');
  });

  it('drops entries that are not Hebrew or have no translation', () => {
    expect(
      mergeHebrewWords({
        hebrewWords: [
          { hebrew: 'toda', english: 'thanks', context: '' },
          { hebrew: 'סבבה', english: '', context: '' },
        ],
      })
    ).toEqual([]);
  });

  it('survives garbage input', () => {
    expect(mergeHebrewWords({ hebrewWords: 'nope', transcript: [null, {}] })).toEqual([]);
    expect(mergeHebrewWords({})).toEqual([]);
  });
});

describe('collectLearnerHebrew', () => {
  it('lists Hebrew words from the learner lines only, once each', () => {
    const lines = [
      { speaker: 'user', text: 'The toilet, I have קקי. Yes.' },
      { speaker: 'partner', text: 'Okay, so חברים.' },
      { speaker: 'user', text: 'אז אני אומר בעברית, קקי.' },
    ];
    expect(collectLearnerHebrew(lines)).toEqual(['קקי', 'אז', 'אני', 'אומר', 'בעברית']);
  });
});

describe('ensureHebrewWords', () => {
  const lines = [
    { speaker: 'user', text: 'I went to the מכולת to buy חלב.' },
    { speaker: 'partner', text: 'Okay, so חברים.' },
  ];

  it('adds learner Hebrew words the model skipped, never the partner\'s', () => {
    const out = ensureHebrewWords([{ hebrew: 'חלב', english: 'milk', context: 'x' }], lines);
    expect(out.map((w) => w.hebrew)).toEqual(['חלב', 'מכולת']);
    expect(out[1]).toEqual({ hebrew: 'מכולת', english: '', context: 'I went to the מכולת to buy חלב.' });
  });

  it('does not duplicate a word already covered by a listed phrase', () => {
    const out = ensureHebrewWords([{ hebrew: 'מכולת חלב', english: 'grocery milk', context: '' }], lines);
    expect(out).toHaveLength(1);
  });

  it('keeps the model list untouched when there is no Hebrew', () => {
    const words = [{ hebrew: 'תודה', english: 'thanks', context: '' }];
    expect(ensureHebrewWords(words, [{ speaker: 'user', text: 'Hello there' }])).toEqual(words);
  });
});
