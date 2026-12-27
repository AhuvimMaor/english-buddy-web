'use client';

import { useAuthContext } from '@/components/AuthProvider';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

export default function Home() {
  const { firebaseUser, loading, needsOnboarding } = useAuthContext();
  const router = useRouter();

  useEffect(() => {
    if (loading) return;
    if (firebaseUser) {
      router.replace(needsOnboarding ? '/onboarding' : '/partners');
    } else {
      router.replace('/login');
    }
  }, [firebaseUser, loading, needsOnboarding, router]);

  return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full" />
    </div>
  );
}
