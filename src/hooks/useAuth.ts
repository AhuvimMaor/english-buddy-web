'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
  signOut as firebaseSignOut,
  updateProfile,
  User as FirebaseUser,
} from 'firebase/auth';
import { getDoc } from 'firebase/firestore';
import { doc, setDoc, onSnapshot, updateDoc, serverTimestamp } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { EnglishLevel, UserProfile } from '@/types';
import {
  resolveEnglishLevel,
  planGoogleProfile,
  readPendingGoogleLevel,
  writePendingGoogleLevel,
  clearPendingGoogleLevel,
  needsGoogleLevelOnboarding,
  type GoogleProfilePlan,
} from '@/lib/userProfile';

const EMPTY_AVAILABILITY = {
  sunday: [], monday: [], tuesday: [], wednesday: [],
  thursday: [], friday: [], saturday: [],
};

function browserSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isGoogleUser(user: FirebaseUser | null): boolean {
  return !!user?.providerData.some(provider => provider.providerId === 'google.com');
}

export function useAuth() {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [redirectReady, setRedirectReady] = useState(false);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      if (!user) {
        setProfile(null);
        setLoading(false);
      } else {
        setProfile(null);
        setLoading(true);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!firebaseUser) return;

    const userRef = doc(db, 'users', firebaseUser.uid);
    let resetDone = false;

    // Set online + lastSeen timestamp
    updateDoc(userRef, { isOnline: true, inCall: false, lastSeen: serverTimestamp() }).catch(() => {});

    const unsub = onSnapshot(userRef, (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        setProfile({ id: snap.id, ...data } as UserProfile);

        if (!resetDone && data.inCall) {
          resetDone = true;
          updateDoc(userRef, { inCall: false, isOnline: true }).catch(() => {});
        }
      } else {
        setProfile(null);
      }
      setLoading(false);
    });

    // Heartbeat - update lastSeen every 30s while active
    const heartbeat = setInterval(() => {
      if (!document.hidden) {
        updateDoc(userRef, { lastSeen: serverTimestamp() }).catch(() => {});
      }
    }, 30000);

    // Set offline when user leaves or hides app
    const goOffline = () => {
      updateDoc(userRef, { isOnline: false }).catch(() => {});
    };
    const goOnline = () => {
      updateDoc(userRef, { isOnline: true, lastSeen: serverTimestamp() }).catch(() => {});
    };
    const handleVisibility = () => {
      if (document.hidden) {
        goOffline();
      } else {
        goOnline();
      }
    };

    window.addEventListener('beforeunload', goOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearInterval(heartbeat);
      window.removeEventListener('beforeunload', goOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
      goOffline();
      unsub();
    };
  }, [firebaseUser]);

  const signIn = useCallback(async (email: string, password: string) => {
    await signInWithEmailAndPassword(auth, email, password);
  }, []);

  const signUp = useCallback(async (email: string, password: string, displayName: string, englishLevel?: EnglishLevel) => {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(cred.user, { displayName });

    await setDoc(doc(db, 'users', cred.user.uid), {
      displayName,
      email,
      photoURL: null,
      englishLevel: resolveEnglishLevel(englishLevel),
      nativeLanguage: 'hebrew',
      availability: EMPTY_AVAILABILITY,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      isOnline: true,
      fcmToken: null,
      totalCallMinutes: 0,
      callCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }, []);

  const createUserProfile = useCallback(async (
    user: FirebaseUser,
    chosenLevel?: EnglishLevel | string | null,
  ): Promise<GoogleProfilePlan> => {
    const userDocRef = doc(db, 'users', user.uid);
    const userDoc = await getDoc(userDocRef);
    const plan = planGoogleProfile({
      profileExists: userDoc.exists(),
      existingLevel: userDoc.exists() ? userDoc.data()?.englishLevel : null,
      chosenLevel,
    });

    if (plan.action === 'keep') {
      await updateDoc(userDocRef, {
        isOnline: true,
        updatedAt: serverTimestamp(),
      });
      return plan;
    }

    if (plan.action === 'choose') {
      return plan;
    }

    await setDoc(userDocRef, {
      displayName: user.displayName || 'User',
      email: user.email || '',
      photoURL: user.photoURL || null,
      englishLevel: plan.englishLevel,
      nativeLanguage: 'hebrew',
      availability: EMPTY_AVAILABILITY,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      isOnline: true,
      inCall: false,
      fcmToken: null,
      totalCallMinutes: 0,
      callCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return plan;
  }, []);

  const consumePendingGoogleLevel = useCallback((): EnglishLevel | null => {
    const storage = browserSessionStorage();
    if (!storage) return null;
    const pending = readPendingGoogleLevel(storage);
    clearPendingGoogleLevel(storage);
    return pending;
  }, []);

  // Handle redirect result on page load
  useEffect(() => {
    getRedirectResult(auth).then(async (result) => {
      if (result?.user) {
        await createUserProfile(result.user, consumePendingGoogleLevel());
      }
    }).catch(() => {}).finally(() => {
      setRedirectReady(true);
    });
  }, [createUserProfile, consumePendingGoogleLevel]);

  const signInWithGoogle = useCallback(async (englishLevel?: EnglishLevel): Promise<GoogleProfilePlan | void> => {
    const provider = new GoogleAuthProvider();
    const storage = browserSessionStorage();
    if (storage) {
      if (englishLevel) writePendingGoogleLevel(storage, englishLevel);
      else clearPendingGoogleLevel(storage);
    }
    try {
      const cred = await signInWithPopup(auth, provider);
      const pending = storage ? readPendingGoogleLevel(storage) : null;
      const plan = await createUserProfile(cred.user, englishLevel ?? pending);
      if (storage) clearPendingGoogleLevel(storage);
      return plan;
    } catch (err: any) {
      if (err.code === 'auth/popup-blocked' || err.code === 'auth/popup-closed-by-user') {
        await signInWithRedirect(auth, provider);
        return;
      }
      if (storage) clearPendingGoogleLevel(storage);
      throw err;
    }
  }, [createUserProfile]);

  const completeGoogleProfile = useCallback(async (englishLevel: EnglishLevel) => {
    if (!firebaseUser) throw new Error('Not signed in');
    const plan = await createUserProfile(firebaseUser, englishLevel);
    if (plan.action === 'choose') {
      throw new Error('Please choose your English level');
    }
    return plan;
  }, [firebaseUser, createUserProfile]);

  const signOut = useCallback(async () => {
    if (firebaseUser) {
      await updateDoc(doc(db, 'users', firebaseUser.uid), { isOnline: false }).catch(() => {});
    }
    await firebaseSignOut(auth);
  }, [firebaseUser]);

  const authLoading = loading || !redirectReady;
  const needsOnboarding = needsGoogleLevelOnboarding({
    signedIn: !!firebaseUser,
    isGoogleUser: isGoogleUser(firebaseUser),
    profileExists: !!profile,
  }) && !authLoading;

  return {
    firebaseUser,
    profile,
    loading: authLoading,
    needsOnboarding,
    signIn,
    signUp,
    signInWithGoogle,
    completeGoogleProfile,
    signOut,
  };
}
