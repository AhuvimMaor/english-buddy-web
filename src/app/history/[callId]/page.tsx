'use client';

import { useAuthContext } from '@/components/AuthProvider';
import { NavBar } from '@/components/NavBar';
import { db } from '@/lib/firebase';
import { collection, query, where, limit, onSnapshot } from 'firebase/firestore';
import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Report, TranscriptLine } from '@/types';
import { tokenizeCaption } from '@/lib/hebrew';
import { formatCallDuration } from '@/lib/duration';

function ScoreRing({ score }: { score: number | null }) {
  const s = score || 0;
  const circumference = 2 * Math.PI * 42;
  const offset = circumference - (s / 10) * circumference;
  const color = s >= 7 ? 'var(--accent-green)' : s >= 5 ? 'var(--accent-amber)' : 'var(--accent-coral)';

  return (
    <div className="relative w-28 h-28 mx-auto animate-scale-in">
      <svg className="w-full h-full -rotate-90" viewBox="0 0 100 100">
        <circle cx="50" cy="50" r="42" stroke="#f3f4f6" strokeWidth="8" fill="none" />
        <circle
          cx="50" cy="50" r="42"
          stroke={color}
          strokeWidth="8"
          fill="none"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          className="transition-all duration-1000 ease-out"
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-3xl font-bold text-[var(--text-primary)]">{s}</span>
        <span className="text-[10px] text-[var(--text-muted)] font-medium">/10</span>
      </div>
    </div>
  );
}

function TranscriptView({ transcript }: { transcript: TranscriptLine[] }) {
  if (!transcript || transcript.length === 0) return null;

  return (
    <div className="mb-6 animate-fade-in-up stagger-3">
      <h2 className="text-base font-bold text-[var(--text-primary)] mb-3 flex items-center gap-2">
        <span className="w-7 h-7 rounded-lg bg-[var(--accent-blue-light)] flex items-center justify-center text-sm">💬</span>
        Conversation
      </h2>
      <div className="space-y-3">
        {transcript.map((line, i) => {
          const corrections = line.corrections || [];
          const isUser = line.speaker === 'user';

          return (
            <div key={i} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[85%] ${isUser ? 'items-end' : 'items-start'}`}>
                {/* Speaker label */}
                <p className={`text-[10px] font-bold uppercase tracking-wider mb-1 ${
                  isUser ? 'text-right text-[var(--accent-blue)]' : 'text-left text-[var(--text-muted)]'
                }`}>
                  {isUser ? 'You' : 'Buddy'}
                </p>

                {/* Chat bubble */}
                <div className={`rounded-2xl px-4 py-2.5 ${
                  isUser
                    ? 'bg-[var(--accent-blue)] text-white rounded-br-md'
                    : 'bg-white border border-gray-100 shadow-[var(--shadow-sm)] text-[var(--text-primary)] rounded-bl-md'
                }`}>
                  <p className="text-[14px] leading-relaxed">
                    {tokenizeCaption(line.text).map((t, k) =>
                      t.hebrew ? (
                        <span key={k} dir="rtl" className={`rounded px-1 font-semibold ${isUser ? 'bg-white/25' : 'bg-amber-100 text-amber-800'}`}>{t.text}</span>
                      ) : (
                        <span key={k}>{t.text}</span>
                      )
                    )}
                  </p>
                </div>

                {/* Corrections - only show on YOUR messages */}
                {isUser && corrections.length > 0 && (
                  <div className={`mt-2 space-y-1.5 ${isUser ? 'mr-1' : 'ml-1'}`}>
                    {corrections.map((corr: any, j: number) => {
                      const wrong = corr.wrong || corr.original || '';
                      const right = corr.right || corr.corrected || '';
                      const explanation = corr.explanation || '';
                      const isHebrew = /[֐-׿]/.test(wrong);

                      return (
                        <div key={j} className="bg-[var(--accent-amber-light)] rounded-xl px-3 py-2">
                          {isHebrew ? (
                            <p className="text-xs">
                              <span className="font-semibold text-[var(--text-primary)]">{wrong}</span>
                              <span className="text-[var(--text-muted)] mx-1.5">=</span>
                              <span className="font-semibold text-[var(--accent-blue)]">{right}</span>
                            </p>
                          ) : (
                            <div>
                              <p className="text-xs">
                                <span className="text-[var(--accent-coral)] line-through decoration-1">{wrong}</span>
                                <span className="mx-1.5">→</span>
                                <span className="text-[var(--accent-green)] font-semibold">{right}</span>
                              </p>
                              {explanation && (
                                <p className="text-[10px] text-[var(--text-muted)] mt-0.5">{explanation}</p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function ReportPage() {
  const { firebaseUser } = useAuthContext();
  const params = useParams();
  const callId = params.callId as string;
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!firebaseUser || !callId) return;
    const q = query(
      collection(db, 'reports'),
      where('callId', '==', callId),
      where('userId', '==', firebaseUser.uid),
      limit(1),
    );
    const unsub = onSnapshot(q, snap => {
      if (!snap.empty) setReport({ id: snap.docs[0].id, ...snap.docs[0].data() } as Report);
      setLoading(false);
    });
    return unsub;
  }, [callId, firebaseUser]);

  if (loading) {
    return (
      <div className="min-h-screen bg-warm-gradient flex items-center justify-center">
        <div className="animate-spin w-8 h-8 border-4 border-[var(--accent-coral)] border-t-transparent rounded-full" />
      </div>
    );
  }

  if (!report) {
    return (
      <div className="min-h-screen bg-warm-gradient bg-dots pb-20">
        <NavBar />
        <div className="text-center py-20 animate-fade-in">
          <div className="text-5xl mb-4 animate-float">⏳</div>
          <p className="text-lg font-semibold text-[var(--text-primary)]">Report not ready</p>
          <p className="text-sm text-[var(--text-muted)] mt-1">Still analyzing your conversation</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-warm-gradient bg-dots pb-20">
      <NavBar />
      <main className="px-5 pt-10 max-w-lg mx-auto">
        {/* Score */}
        <div className="text-center mb-6 animate-fade-in-up">
          <ScoreRing score={report.fluencyScore} />
          <p className="text-sm text-[var(--text-muted)] mt-3">
            {formatCallDuration(report.callDuration)} conversation
          </p>
        </div>

        {/* Summary */}
        <div className="bg-white rounded-[var(--radius-md)] shadow-[var(--shadow-sm)] p-4 mb-6 animate-fade-in-up stagger-2">
          <p className="text-sm text-[var(--text-secondary)] leading-relaxed">{report.summary}</p>
        </div>

        {/* Transcript */}
        <TranscriptView transcript={report.transcript} />

        {/* Grammar */}
        {report.grammarMistakes?.length > 0 && (
          <div className="mb-6 animate-fade-in-up stagger-4">
            <h2 className="text-base font-bold text-[var(--text-primary)] mb-3 flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-[var(--accent-coral-light)] flex items-center justify-center text-sm">❌</span>
              Mistakes ({report.grammarMistakes.length})
            </h2>
            <div className="space-y-2">
              {report.grammarMistakes.map((m, i) => (
                <div key={i} className="bg-white rounded-[var(--radius-sm)] shadow-[var(--shadow-sm)] p-4">
                  <p className="text-sm text-[var(--accent-coral)] line-through decoration-1">{m.original}</p>
                  <p className="text-sm text-[var(--accent-green)] font-medium mt-1">✓ {m.corrected}</p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-2">{m.explanation}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Hebrew words: study table */}
        {report.hebrewWords?.length > 0 && (
          <div className="mb-6 animate-fade-in-up stagger-5">
            <h2 className="text-base font-bold text-[var(--text-primary)] mb-3 flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-[var(--accent-purple-light)] flex items-center justify-center text-sm">🇮🇱</span>
              Words to Learn ({report.hebrewWords.length})
            </h2>
            <div className="bg-white rounded-[var(--radius-sm)] shadow-[var(--shadow-sm)] overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Hebrew words you used, with their English translation</caption>
                <thead>
                  <tr className="border-b border-gray-100 text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                    <th scope="col" className="px-4 py-3 font-bold">Hebrew</th>
                    <th scope="col" className="px-4 py-3 font-bold">English</th>
                    <th scope="col" className="px-4 py-3 font-bold">You said</th>
                  </tr>
                </thead>
                <tbody>
                  {report.hebrewWords.map((w, i) => (
                    <tr key={i} className="border-b border-gray-50 last:border-0 align-top">
                      <td dir="rtl" className="px-4 py-3 text-lg font-bold text-[var(--text-primary)] whitespace-nowrap">{w.hebrew}</td>
                      <td className="px-4 py-3 font-semibold text-[var(--accent-blue)]">{w.english || "—"}</td>
                      <td dir="auto" className="px-4 py-3 text-xs text-[var(--text-muted)]">{w.context}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Tips */}
        {report.tips?.length > 0 && (
          <div className="mb-6">
            <h2 className="text-base font-bold text-[var(--text-primary)] mb-3 flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-[var(--accent-amber-light)] flex items-center justify-center text-sm">💡</span>
              Tips
            </h2>
            <div className="space-y-2">
              {report.tips.map((tip, i) => (
                <div key={i} className="bg-white rounded-[var(--radius-sm)] shadow-[var(--shadow-sm)] p-4">
                  <p className="text-sm text-[var(--text-secondary)] leading-relaxed">{tip}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
