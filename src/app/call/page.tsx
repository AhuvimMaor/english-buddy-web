'use client';

import { useAuthContext } from '@/components/AuthProvider';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, useCallback, Suspense } from 'react';
import { db, storage, auth } from '@/lib/firebase';
import { doc, addDoc, collection, onSnapshot, updateDoc, serverTimestamp, getDoc } from 'firebase/firestore';
import { ref, uploadBytes } from 'firebase/storage';
import { WebRTCCall } from '@/lib/webrtc';
import { chunkObjectPath, chunkPrefix, extFromMime } from '@/lib/recording';
import { withRetry } from '@/lib/retry';
import { LiveCaptioner } from '@/lib/liveCaptions';
import { useCaptions } from '@/hooks/useCaptions';
import { reduceCallUiStatus, type CallUiEvent } from '@/lib/callStatus';
import { LiveCaptions } from '@/components/LiveCaptions';
import { Capacitor } from '@capacitor/core';
import { AudioToggle } from '@anuradev/capacitor-audio-toggle';
import { AudioSession } from '@capgo/capacitor-audio-session';

function CallContent() {
  const { firebaseUser } = useAuthContext();
  const router = useRouter();
  const searchParams = useSearchParams();
  const partnerId = searchParams.get('partnerId');
  const callIdParam = searchParams.get('callId');
  const isCallee = searchParams.get('role') === 'callee';

  const [partnerName, setPartnerName] = useState('');
  const [status, setStatus] = useState<'mic' | 'init' | 'ringing' | 'connected' | 'ended'>('mic');
  const applyStatus = (event: CallUiEvent) => {
    setStatus((current) => reduceCallUiStatus(current, event));
  };
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(true);
  const [captionsOn, setCaptionsOn] = useState(true);
  const captionerRef = useRef<LiveCaptioner | null>(null);
  const ringtoneRef = useRef<HTMLAudioElement | null>(null);
  const [callId, setCallId] = useState(callIdParam || '');
  // Mirror of callId for callbacks created before setCallId has flushed (the
  // WebRTC state handlers close over the first render's empty callId).
  const callIdRef = useRef(callIdParam || '');
  const disconnectTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [error, setError] = useState('');
  const endingRef = useRef(false);
  const mountedRef = useRef(true);

  const webrtcRef = useRef<WebRTCCall | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const durationRef = useRef(0);

  // Chunked recording upload: slices are uploaded during the call so long calls
  // are resilient and the hang-up has no large upload to wait on.
  const chunkUploadsRef = useRef<Promise<void>[]>([]);
  const anyChunkUploadedRef = useRef(false);
  const recordingMimeRef = useRef('audio/webm');

  // Stop recording, wait for in-flight chunk uploads, and persist the recording
  // metadata. Falls back to a single-file upload only if no chunk was uploaded
  // (e.g. MediaRecorder unavailable), preserving the legacy behaviour.
  const finalizeRecording = async (rtc: WebRTCCall, cid: string, uid: string) => {
    captionerRef.current?.stop();
    captionerRef.current = null;
    const fallbackBlob = await rtc.stopRecording(); // resolves after the final slice went through onChunk
    await Promise.allSettled(chunkUploadsRef.current);

    const speechActivity = rtc.getSpeechActivity();
    if (anyChunkUploadedRef.current) {
      await updateDoc(doc(db, 'calls', cid), {
        [`recordingChunkPrefix_${uid}`]: chunkPrefix(cid, uid),
        [`recordingChunkCount_${uid}`]: rtc.getChunkCount(),
        [`recordingMime_${uid}`]: recordingMimeRef.current,
        [`recordingStartedAt_${uid}`]: rtc.getRecordingStartedAt(),
        ...(speechActivity ? { [`speechActivity_${uid}`]: speechActivity } : {}),
      });
      console.log('[Call] Chunked recording finalized:', rtc.getChunkCount(), 'chunks');
      return;
    }

    if (fallbackBlob && fallbackBlob.size > 0) {
      const ext = extFromMime(fallbackBlob.type);
      const myPath = `recordings/${cid}/${uid}.${ext}`;
      await uploadBytes(ref(storage, myPath), fallbackBlob);
      await updateDoc(doc(db, 'calls', cid), {
        [`recording_${uid}`]: myPath,
        [`recordingStartedAt_${uid}`]: rtc.getRecordingStartedAt(),
        ...(speechActivity ? { [`speechActivity_${uid}`]: speechActivity } : {}),
      });
      console.log('[Call] Single-file recording uploaded (fallback):', myPath);
    }
  };

  const handleRemoteHangup = async () => {
    if (endingRef.current) return;
    endingRef.current = true;
    const callId = callIdRef.current;
    const wasConnected = durationRef.current > 0;
    if (mountedRef.current) applyStatus('call_ended');
    if (timerRef.current) clearInterval(timerRef.current);

    try {
      const rtc = webrtcRef.current;
      if (rtc) {
        if (callId && firebaseUser && wasConnected) {
          try {
            await finalizeRecording(rtc, callId, firebaseUser.uid);
          } catch (e: any) {
            console.error('[Call] Upload failed:', e?.message || e);
          }
        } else {
          await rtc.stopRecording();
        }
        await rtc.cleanup();
        webrtcRef.current = null;
      }
    } catch (err) {
      console.error('[Call] Remote hangup cleanup error:', err);
    }

    if (wasConnected) {
      router.push(`/call/processing?callId=${callId}&start=1`);
    } else {
      router.push('/partners');
    }
  };

  const handleEnd = async () => {
    if (endingRef.current) return;
    endingRef.current = true;
    if (mountedRef.current) applyStatus('call_ended');
    if (timerRef.current) clearInterval(timerRef.current);

    const callId = callIdRef.current;
    const wasConnected = durationRef.current > 0;

    try {
      const rtc = webrtcRef.current;
      if (rtc) {
        if (callId && firebaseUser) {
          try {
            await finalizeRecording(rtc, callId, firebaseUser.uid);
          } catch (uploadErr: any) {
            console.error('[Call] Recording upload failed:', uploadErr?.message || uploadErr);
          }
        } else {
          await rtc.stopRecording();
        }
        await rtc.cleanup();
        webrtcRef.current = null;
      }

      if (callId) {
        await updateDoc(doc(db, 'calls', callId), {
          status: 'ended',
          endedAt: serverTimestamp(),
          durationSeconds: durationRef.current,
        });
      }
    } catch (err) {
      console.error('[Call] End error:', err);
    }

    if (wasConnected) {
      router.push(`/call/processing?callId=${callId}&start=1`);
    } else {
      router.push('/partners');
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Ensure speaker state is correctly synced with native when connected
  useEffect(() => {
    if (status === 'connected' && Capacitor.isNativePlatform()) {
      // Delay slightly on initial connect to let WebRTC finish audio session setup
      setTimeout(() => {
        if (Capacitor.getPlatform() === 'ios') {
          AudioSession.overrideOutput({ type: speakerOn ? 'speaker' : 'default' } as any).catch(console.error);
        } else {
          AudioToggle.setSpeakerOn({ speakerOn }).catch(console.error);
        }
      }, 1000);
    }
  }, [status]); // deliberately omitting speakerOn to run just once when connected

  // Caller hears "toot...toot...toot" dial tone
  useEffect(() => {
    if (status === 'ringing' && !isCallee) {
      let ctx: AudioContext | null = null;
      
      const playDialTone = () => {
        try {
          if (!ctx) ctx = new AudioContext();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.frequency.value = 425; // Standard dial tone frequency
          gain.gain.value = 0.12;
          osc.start();
          osc.stop(ctx.currentTime + 1.0); // 1 second beep
          gain.gain.setValueAtTime(0.12, ctx.currentTime + 1.0);
          gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 1.0);
        } catch {}
      };

      playDialTone();
      const intervalId = setInterval(playDialTone, 3000); // beep every 3s (1s on, 2s off)

      return () => {
        clearInterval(intervalId);
        ctx?.close().catch(() => {});
      };
    }
  }, [status, isCallee]);

  useEffect(() => {
    if (!partnerId) return;
    getDoc(doc(db, 'users', partnerId)).then(snap => {
      if (snap.exists() && mountedRef.current) setPartnerName(snap.data().displayName);
    }).catch(() => {});
  }, [partnerId]);

  // Set user status to "inCall" on mount, restore on unmount
  useEffect(() => {
    if (!firebaseUser) return;
    const userRef = doc(db, 'users', firebaseUser.uid);
    updateDoc(userRef, { inCall: true, isOnline: false }).catch(() => {});

    const resetStatus = () => {
      updateDoc(userRef, { inCall: false, isOnline: true }).catch(() => {});
    };

    window.addEventListener('beforeunload', resetStatus);
    return () => {
      window.removeEventListener('beforeunload', resetStatus);
      resetStatus();
      if (timerRef.current) clearInterval(timerRef.current);
      if (disconnectTimerRef.current) clearTimeout(disconnectTimerRef.current);
      captionerRef.current?.stop();
      webrtcRef.current?.cleanup();
    };
  }, [firebaseUser]);

  // Listen for other side hanging up
  useEffect(() => {
    if (!callId) return;
    const unsub = onSnapshot(doc(db, 'calls', callId), (snap) => {
      if (!mountedRef.current) return;
      const data = snap.data();
      if (!data) return;
      if (data.status === 'ended' && !endingRef.current) {
        handleRemoteHangup();
      }
      if (data.status === 'declined' || data.status === 'missed') {
        webrtcRef.current?.cleanup();
        webrtcRef.current = null;
        router.push('/partners');
      }
    });
    return unsub;
  }, [callId]); // eslint-disable-line react-hooks/exhaustive-deps

  const initCall = useCallback(async () => {
    if (!firebaseUser || !partnerId) return;
    if (mountedRef.current) applyStatus('init_started');

    let cid = callIdRef.current;
    if (!isCallee) {
      try {
        const callRef = await addDoc(collection(db, 'calls'), {
          callerId: firebaseUser.uid,
          calleeId: partnerId,
          status: 'ringing',
          startedAt: null,
          endedAt: null,
          durationSeconds: null,
          recordingPath: null,
          transcription: null,
          analysisStatus: 'pending',
          createdAt: serverTimestamp(),
        });
        cid = callRef.id;
        callIdRef.current = cid;
        if (mountedRef.current) setCallId(cid);
      } catch (err: any) {
        if (mountedRef.current) setError(`Failed to create call: ${err.message}`);
        return;
      }
    }

    const rtc = new WebRTCCall(cid, firebaseUser.uid);
    webrtcRef.current = rtc;

    rtc.onRemoteStream = (stream) => {
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = stream;
        remoteAudioRef.current.play().catch(() => {});
      }
    };

    rtc.onConnectionState = (state) => {
      if (!mountedRef.current) return;
      if (state === 'connected' && disconnectTimerRef.current) {
        // Transient network blip recovered: keep the call (and recording) alive.
        clearTimeout(disconnectTimerRef.current);
        disconnectTimerRef.current = undefined;
      }
      if (state === 'connected' && !timerRef.current) {
        applyStatus('peer_connected');
        chunkUploadsRef.current = [];
        anyChunkUploadedRef.current = false;
        rtc.onChunk = (blob, index, mime) => {
          recordingMimeRef.current = mime;
          // Use cid from this closure (not the callId state) to avoid the
          // empty-string race before setCallId has flushed.
          const path = chunkObjectPath(cid, firebaseUser.uid, index, extFromMime(mime));
          chunkUploadsRef.current.push(
            withRetry(() => uploadBytes(ref(storage, path), blob))
              .then(() => { anyChunkUploadedRef.current = true; })
              .catch((e) => console.error('[Call] chunk upload failed', index, e?.message || e))
          );
        };
        rtc.startRecording();
        const micStream = rtc.getRecordingStream();
        if (micStream && !captionerRef.current && LiveCaptioner.isSupported()) {
          captionerRef.current = new LiveCaptioner({
            stream: micStream,
            callId: cid,
            getToken: async () => {
              const user = auth.currentUser;
              if (!user) throw new Error('not signed in');
              return user.getIdToken();
            },
          });
          captionerRef.current.start();
        }
        timerRef.current = setInterval(() => {
          durationRef.current += 1;
          if (mountedRef.current) setDuration(d => d + 1);
        }, 1000);
      } else if (state === 'failed') {
        handleEnd();
      } else if (state === 'disconnected' && !disconnectTimerRef.current) {
        // 'disconnected' is often temporary (Wi-Fi/cell handover). Give the
        // connection a few seconds to recover before hanging up and finalizing.
        disconnectTimerRef.current = setTimeout(() => {
          disconnectTimerRef.current = undefined;
          handleEnd();
        }, 8000);
      }
    };

    try {
      await rtc.start();
    } catch (err: any) {
      const msg = err?.message || err?.name || String(err);
      if (msg.includes('Permission') || msg.includes('NotAllowed')) {
        if (mountedRef.current) setError('Microphone blocked. On iPhone: Settings → Safari → Microphone → Allow. Then reload.');
      } else if (msg.includes('NotFound') || msg.includes('DevicesNotFound')) {
        if (mountedRef.current) setError('No microphone found on this device.');
      } else {
        if (mountedRef.current) setError(`Call setup failed: ${msg}`);
      }
      return;
    }

    if (!isCallee) {
      await rtc.createOffer();
      if (mountedRef.current) applyStatus('waiting_for_peer');
    } else {
      // Set ringing immediately. The Firestore write is async and can finish
      // after ICE is already up; applyStatus will not roll back from connected.
      if (mountedRef.current) applyStatus('waiting_for_peer');
      try {
        await updateDoc(doc(db, 'calls', cid), {
          status: 'active',
          startedAt: serverTimestamp(),
        });
      } catch (err) {
        console.error('[Call] Failed to update call status:', err);
      }
    }
  }, [firebaseUser, partnerId, callId, isCallee]); // eslint-disable-line react-hooks/exhaustive-deps

  const requestMicAndStart = async () => {
    try {
      await initCall();
      localStorage.setItem('mic_granted', '1');
    } catch (err: any) {
      if (mountedRef.current) setError(`Call failed: ${err.message}`);
    }
  };

  // Auto-start if mic already granted
  useEffect(() => {
    if (status !== 'mic' || !firebaseUser || !partnerId) return;

    if (localStorage.getItem('mic_granted') === '1') {
      initCall().catch(() => {});
    } else if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'microphone' as any }).then(res => {
        if (res.state === 'granted' && mountedRef.current) {
          initCall().catch(() => {});
        }
      }).catch(() => {});
    }
  }, [firebaseUser, partnerId, status, initCall]);

  const captions = useCaptions(callId, captionsOn && status === 'connected');

  const handleMute = () => {
    const isMuted = webrtcRef.current?.toggleMute() ?? false;
    setMuted(isMuted);
  };

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
  };

  if (status === 'mic' && !error) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-gradient-to-b from-slate-900 to-slate-800 text-white p-8">
        <div className="text-center max-w-sm">
          <div className="text-6xl mb-6">🎤</div>
          <h2 className="text-xl font-bold mb-2">Microphone Access Needed</h2>
          <p className="text-white/60 mb-8">
            English Buddy needs your microphone to make voice calls. Tap the button below and allow access when prompted.
          </p>
          <button
            onClick={requestMicAndStart}
            className="w-full py-4 bg-blue-500 text-white font-semibold rounded-xl hover:bg-blue-600 transition text-lg active:scale-95"
          >
            Allow Microphone & Call
          </button>
          <button
            onClick={() => router.push('/partners')}
            className="mt-4 text-sm text-white/40 hover:text-white/60"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-between bg-gradient-to-b from-slate-900 to-slate-800 text-white p-8">
      <audio ref={remoteAudioRef} autoPlay playsInline />

      <div className="text-center pt-12">
        <p className="text-xl tabular-nums text-white/60">
          {status === 'connected' ? formatTime(duration) : ''}
        </p>
        {status === 'connected' && (
          <div className="flex items-center justify-center gap-2 mt-2">
            <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse" />
            <span className="text-xs text-red-400 font-bold">REC</span>
          </div>
        )}
      </div>

      <div className="text-center">
        <div className="w-28 h-28 rounded-full bg-white/10 flex items-center justify-center text-5xl font-bold mx-auto mb-6">
          {partnerName ? partnerName.charAt(0).toUpperCase() : '?'}
        </div>
        <h2 className="text-2xl font-bold">{partnerName || 'Connecting...'}</h2>
        <p className="text-white/50 mt-1">
          {!error && status === 'init' && 'Setting up...'}
          {status === 'ringing' && (isCallee ? 'Connecting...' : 'Calling...')}
          {status === 'connected' && 'Connected'}
          {status === 'ended' && 'Call ended'}
        </p>
        {error && (
          <div className="mt-4 bg-red-500/20 text-red-300 px-4 py-3 rounded-xl text-sm max-w-xs mx-auto">
            {error}
            <button onClick={() => router.push('/partners')} className="block mt-2 text-white underline">
              Go back
            </button>
          </div>
        )}
      </div>

      {status === 'connected' && captionsOn && (
        <LiveCaptions captions={captions} myUid={firebaseUser?.uid || ''} partnerName={partnerName} />
      )}

      <div className="flex items-center gap-3 sm:gap-8 pb-12">
        <button
          onClick={handleMute}
          className={`w-16 h-16 rounded-full flex items-center justify-center text-2xl transition active:scale-90 ${
            muted ? 'bg-white/20' : 'bg-white/10 hover:bg-white/15'
          }`}
        >
          {muted ? '🔇' : '🎤'}
        </button>

        <button
          onClick={() => setCaptionsOn(v => !v)}
          aria-pressed={captionsOn}
          aria-label="Toggle live captions"
          className={`w-16 h-16 rounded-full flex items-center justify-center text-sm font-bold transition active:scale-90 ${
            captionsOn ? 'bg-white/20' : 'bg-white/10 hover:bg-white/15'
          }`}
        >
          CC
        </button>

        <button
          onClick={handleEnd}
          className="w-20 h-20 rounded-full bg-red-500 hover:bg-red-600 flex items-center justify-center text-3xl transition active:scale-90"
        >
          ✕
        </button>

        <button
          onClick={async () => {
            const nextSpeaker = !speakerOn;
            setSpeakerOn(nextSpeaker);
            
            if (Capacitor.isNativePlatform()) {
              try {
                if (Capacitor.getPlatform() === 'ios') {
                  await AudioSession.overrideOutput({ type: nextSpeaker ? 'speaker' : 'default' } as any);
                } else {
                  await AudioToggle.setSpeakerOn({ speakerOn: nextSpeaker });
                }
              } catch (e) {
                console.error('Audio routing error', e);
              }
            } else if (remoteAudioRef.current) {
              (remoteAudioRef.current as any).setSinkId?.(!nextSpeaker ? 'earpiece' : 'default').catch(() => {});
            }
          }}
          className={`w-16 h-16 rounded-full flex items-center justify-center text-2xl transition active:scale-90 ${
            speakerOn ? 'bg-white/20' : 'bg-white/10 hover:bg-white/15'
          }`}
        >
          {speakerOn ? '🔊' : '🔈'}
        </button>
      </div>
    </div>
  );
}

export default function CallPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center bg-slate-900">
        <div className="animate-spin w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full" />
      </div>
    }>
      <CallContent />
    </Suspense>
  );
}
