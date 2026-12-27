'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { AuthProvider, useAuthContext } from './AuthProvider';
import { IncomingCallListener } from './IncomingCallListener';
import { connectEmulators } from '@/lib/firebase';

const ONBOARDING_EXEMPT_PATHS = ['/login', '/register', '/onboarding', '/logout'];

function GoogleOnboardingGate({ children }: { children: React.ReactNode }) {
  const { loading, needsOnboarding } = useAuthContext();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (loading || !needsOnboarding) return;
    if (ONBOARDING_EXEMPT_PATHS.includes(pathname)) return;
    router.replace('/onboarding');
  }, [loading, needsOnboarding, pathname, router]);

  return <>{children}</>;
}

export function Providers({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    connectEmulators();
  }, []);

  return (
    <AuthProvider>
      <GoogleOnboardingGate>
        <IncomingCallListener />
        {children}
      </GoogleOnboardingGate>
    </AuthProvider>
  );
}
