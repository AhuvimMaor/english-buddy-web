'use client';

import { EnglishLevel } from '@/types';

export const ENGLISH_LEVEL_OPTIONS: { value: EnglishLevel; label: string; desc: string }[] = [
  { value: 'beginner', label: '🌱 Beginner', desc: 'Just starting out' },
  { value: 'intermediate', label: '📚 Intermediate', desc: 'Can hold basic conversations' },
  { value: 'advanced', label: '🎯 Advanced', desc: 'Fluent but want to improve' },
];

export function EnglishLevelPicker({
  value,
  onChange,
}: {
  value: EnglishLevel | null;
  onChange: (level: EnglishLevel) => void;
}) {
  return (
    <div>
      <p className="font-semibold text-gray-700 mb-2">English Level</p>
      <div className="space-y-2">
        {ENGLISH_LEVEL_OPTIONS.map(level => (
          <button
            key={level.value}
            type="button"
            onClick={() => onChange(level.value)}
            className={`w-full text-left px-4 py-3 rounded-xl border transition ${
              value === level.value
                ? 'border-blue-500 bg-blue-50'
                : 'border-gray-200 hover:border-gray-300'
            }`}
          >
            <span className="font-medium">{level.label}</span>
            <span className="text-gray-500 text-sm ml-2">{level.desc}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
