'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthContext } from '@/components/AuthProvider';
import { EnglishLevelPicker } from '@/components/EnglishLevelPicker';
import { EnglishLevel } from '@/types';

export default function OnboardingPage() {
  const { firebaseUser, profile, loading, needsOnboarding, completeGoogleProfile } = useAuthContext();
  const router = useRouter();
  const [level, setLevel] = useState<EnglishLevel | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (loading) return;
    if (!firebaseUser) {
      router.replace('/login');
      return;
    }
    if (profile || !needsOnboarding) {
      router.replace('/partners');
    }
  }, [firebaseUser, profile, loading, needsOnboarding, router]);

  const handleContinue = async () => {
    if (!level) {
      setError('Please choose your English level');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await completeGoogleProfile(level);
      router.replace('/partners');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Could not save your English level');
    } finally {
      setSaving(false);
    }
  };

  if (loading || !firebaseUser || profile || !needsOnboarding) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold">🗣️</h1>
          <h2 className="text-2xl font-bold text-gray-900 mt-2">Choose your English level</h2>
          <p className="text-gray-500 mt-1">We use this to match you with practice partners</p>
        </div>

        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 space-y-4">
          {error && (
            <div className="bg-red-50 text-red-600 px-4 py-3 rounded-lg text-sm">{error}</div>
          )}

          <EnglishLevelPicker value={level} onChange={setLevel} />

          <button
            type="button"
            onClick={handleContinue}
            disabled={saving || !level}
            className="w-full py-3 bg-blue-500 text-white font-semibold rounded-xl hover:bg-blue-600 disabled:opacity-50 transition"
          >
            {saving ? 'Saving...' : 'Continue'}
          </button>
        </div>
      </div>
    </div>
  );
}
