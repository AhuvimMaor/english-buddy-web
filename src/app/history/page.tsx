'use client';

import { useAuthContext } from '@/components/AuthProvider';
import { NavBar } from '@/components/NavBar';
import { db, auth } from '@/lib/firebase';
import { collection, query, where, limit, onSnapshot, doc, getDoc } from 'firebase/firestore';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Call } from '@/types';
import { formatCallDuration } from '@/lib/duration';
import { analysisStatusLabel, isAnalysisComplete, isAnalysisRetryable } from '@/lib/analysisStatus';
import { requestAnalysis } from '@/lib/analyzeClient';

function CallItem({ call, userId, index }: { call: Call; userId: string; index: number }) {
  const [partnerName, setPartnerName] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const router = useRouter();
  const isOutgoing = call.callerId === userId;
  const partnerId = isOutgoing ? call.calleeId : call.callerId;

  useEffect(() => {
    getDoc(doc(db, 'users', partnerId)).then(snap => {
      if (snap.exists()) setPartnerName(snap.data().displayName);
    }).catch(() => setPartnerName('Partner'));
  }, [partnerId]);

  const duration = formatCallDuration(call.durationSeconds);
  const hasReport = isAnalysisComplete(call.analysisStatus);
  const canRetry = isAnalysisRetryable(call.analysisStatus);
  const statusLabel = analysisStatusLabel(call.analysisStatus);

  const timeAgo = call.endedAt?.seconds
    ? getTimeAgo(call.endedAt.seconds * 1000)
    : '';

  function getTimeAgo(ms: number): string {
    const diff = Date.now() - ms;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(ms).toLocaleDateString();
  }

  const openCall = () => {
    if (hasReport) router.push(`/history/${call.id}`);
    else router.push(`/call/processing?callId=${call.id}`);
  };

  const handleRetry = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const user = auth.currentUser;
    if (!user || retrying) return;
    setRetrying(true);
    setRetryError('');
    try {
      const token = await user.getIdToken();
      const result = await requestAnalysis(call.id, token);
      if (!result.ok && result.status < 502) {
        setRetryError(result.error || 'Retry failed');
        return;
      }
      router.push(`/call/processing?callId=${call.id}`);
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={openCall}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCall(); } }}
      className={`animate-fade-in-up stagger-${Math.min(index + 1, 5)} w-full bg-white rounded-[var(--radius-md)] p-4 flex items-center gap-4 text-left shadow-[var(--shadow-sm)] border border-gray-50 hover-lift cursor-pointer`}
    >
      <div className={`w-12 h-12 rounded-full flex items-center justify-center text-white font-bold ${
        hasReport
          ? 'bg-gradient-to-br from-[var(--accent-blue)] to-[var(--accent-purple)]'
          : 'bg-gray-300'
      }`}>
        {partnerName ? partnerName.charAt(0).toUpperCase() : '?'}
      </div>
      <div className="flex-1">
        <p className="font-semibold text-[var(--text-primary)] text-[15px]">{partnerName || '...'}</p>
        <p className="text-xs text-[var(--text-muted)] mt-0.5">
          {duration} · {call.analysisStatus === 'failed' ? '❌' : hasReport ? '✅' : '⏳'} {statusLabel}{timeAgo ? ` · ${timeAgo}` : ''}
        </p>
        {retryError && (
          <p className="text-xs text-[var(--accent-coral)] mt-1">{retryError}</p>
        )}
      </div>
      {canRetry && (
        <button
          type="button"
          onClick={handleRetry}
          disabled={retrying}
          className="flex-shrink-0 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--accent-blue)] text-white hover:opacity-90 disabled:opacity-50"
        >
          {retrying ? 'Retrying...' : 'Retry'}
        </button>
      )}
      {hasReport && (
        <div className="text-[var(--accent-blue)]">
          <svg width="20" height="20" fill="currentColor" viewBox="0 0 24 24">
            <path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/>
          </svg>
        </div>
      )}
    </div>
  );
}

export default function HistoryPage() {
  const { firebaseUser, loading: authLoading } = useAuthContext();
  const router = useRouter();
  const [calls, setCalls] = useState<Call[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!authLoading && !firebaseUser) router.replace('/login');
  }, [authLoading, firebaseUser, router]);

  useEffect(() => {
    if (!firebaseUser) return;
    // Rules only allow reading calls the user is part of, so the queries must be
    // constrained to them. Two queries (as caller / as callee), merged by id.
    const uid = firebaseUser.uid;
    const byId = new Map<string, Call>();
    const publish = () => {
      const userCalls = [...byId.values()]
        .filter(c => c.status === 'ended')
        .sort((a, b) => (b.endedAt?.seconds || 0) - (a.endedAt?.seconds || 0));
      setCalls(userCalls);
      setLoading(false);
    };
    const listen = (field: 'callerId' | 'calleeId') => {
      return onSnapshot(
        query(collection(db, 'calls'), where(field, '==', uid), limit(50)),
        (snap) => {
          snap.docs.forEach(d => { byId.set(d.id, { id: d.id, ...d.data() } as Call); });
          snap.docChanges().forEach(ch => { if (ch.type === 'removed') byId.delete(ch.doc.id); });
          publish();
        },
        () => setLoading(false),
      );
    };
    const unsubs = [listen('callerId'), listen('calleeId')];
    return () => unsubs.forEach(u => u());
  }, [firebaseUser]);

  return (
    <div className="min-h-screen bg-warm-gradient bg-dots pb-20">
      <NavBar />
      <main className="px-5 pt-12">
        <h1 className="text-2xl font-bold text-red-500 mb-6 animate-fade-in-up">Your Reports</h1>

        {loading ? (
          <div className="flex justify-center py-16">
            <div className="animate-spin w-8 h-8 border-4 border-[var(--accent-coral)] border-t-transparent rounded-full" />
          </div>
        ) : calls.length === 0 ? (
          <div className="text-center py-16 animate-fade-in">
            <div className="text-5xl mb-4 animate-float">📊</div>
            <p className="text-lg font-semibold text-[var(--text-primary)]">No reports yet</p>
            <p className="text-sm text-[var(--text-muted)] mt-1">Complete a call to get your first analysis</p>
          </div>
        ) : (
          <div className="space-y-3">
            {calls.map((c, i) => (
              <CallItem key={c.id} call={c} userId={firebaseUser!.uid} index={i} />
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
