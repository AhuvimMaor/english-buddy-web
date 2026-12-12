import { db } from './firebase';
import {
  collection, addDoc, onSnapshot, serverTimestamp,
} from 'firebase/firestore';
import { CHUNK_TIMESLICE_MS } from './recording';
import { isRtcConnected } from './callStatus';
import { SpeechActivityMeter } from './speechActivity';

// Production should set NEXT_PUBLIC_TURN_* to a TURN server you control. The
// public openrelay fallback is shared, rate limited and meant for development.
function buildIceServers(): RTCConfiguration {
  const iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  const turnUrls = (process.env.NEXT_PUBLIC_TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
  if (turnUrls.length > 0) {
    iceServers.push({
      urls: turnUrls,
      username: process.env.NEXT_PUBLIC_TURN_USERNAME,
      credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
    });
  } else {
    const fallback = { username: 'openrelayproject', credential: 'openrelayproject' };
    iceServers.push(
      { urls: 'stun:stun.relay.metered.ca:80' },
      { urls: 'turn:openrelay.metered.ca:80', ...fallback },
      { urls: 'turn:openrelay.metered.ca:443', ...fallback },
      { urls: 'turn:openrelay.metered.ca:443?transport=tcp', ...fallback },
    );
  }
  return { iceServers };
}

const ICE_SERVERS: RTCConfiguration = buildIceServers();

export class WebRTCCall {
  private pc: RTCPeerConnection;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private recordingStream: MediaStream | null = null;
  private localRecorder: MediaRecorder | null = null;
  private localChunks: Blob[] = [];
  private chunkIndex = 0;
  private recordingStartedAtMs: number | null = null;
  private speechMeter: SpeechActivityMeter | null = null;
  // Called for each recorded slice so the caller can upload it during the call.
  // Set this before startRecording(); leaving it null preserves the legacy
  // accumulate-and-upload-at-end behaviour.
  onChunk: ((blob: Blob, index: number, mime: string) => void) | null = null;
  private callId: string;
  private userId: string;
  private unsubSignaling: (() => void) | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private hasRemoteDescription = false;
  private audioContext: AudioContext | null = null;
  private mixedStream: MediaStream | null = null;

  onRemoteStream: ((stream: MediaStream) => void) | null = null;
  onConnectionState: ((state: RTCPeerConnectionState) => void) | null = null;

  constructor(callId: string, userId: string) {
    this.callId = callId;
    this.userId = userId;
    this.pc = new RTCPeerConnection(ICE_SERVERS);

    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        const sigRef = collection(db, 'calls', callId, 'signaling');
        addDoc(sigRef, {
          type: 'ice-candidate',
          from: userId,
          sdp: null,
          candidate: {
            candidate: e.candidate.candidate,
            sdpMid: e.candidate.sdpMid,
            sdpMLineIndex: e.candidate.sdpMLineIndex,
          },
          createdAt: serverTimestamp(),
        });
      }
    };

    this.pc.ontrack = (e) => {
      if (e.streams[0]) {
        this.remoteStream = e.streams[0];
        this.onRemoteStream?.(e.streams[0]);
      }
    };

    let notifiedConnected = false;

    this.pc.onconnectionstatechange = () => {
      console.log('[WebRTC] Connection state:', this.pc.connectionState);
      if (this.pc.connectionState === 'connected') {
        // Also fires after a transient 'disconnected' recovers, so the caller
        // can cancel its hang-up grace timer.
        notifiedConnected = true;
        this.onConnectionState?.('connected');
      } else if (this.pc.connectionState === 'disconnected' || this.pc.connectionState === 'failed') {
        this.onConnectionState?.(this.pc.connectionState);
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      console.log('[WebRTC] ICE state:', this.pc.iceConnectionState);
      if (isRtcConnected(this.pc.iceConnectionState, this.pc.connectionState) && !notifiedConnected) {
        notifiedConnected = true;
        this.onConnectionState?.('connected');
      }
    };
  }

  async start(): Promise<MediaStream> {
    // Get mic for WebRTC call
    this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.localStream.getTracks().forEach(t => this.pc.addTrack(t, this.localStream!));

    // Clone the stream for recording
    this.recordingStream = this.localStream.clone();
    console.log('[WebRTC] Using cloned stream for recording');

    this.listenSignaling();
    return this.localStream;
  }

  async createOffer(): Promise<void> {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    const sigRef = collection(db, 'calls', this.callId, 'signaling');
    await addDoc(sigRef, {
      type: 'offer',
      from: this.userId,
      sdp: offer.sdp,
      candidate: null,
      createdAt: serverTimestamp(),
    });
    console.log('[WebRTC] Offer sent');
  }

  private async addBufferedCandidates() {
    for (const candidate of this.pendingCandidates) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.warn('[WebRTC] Failed to add buffered candidate:', e);
      }
    }
    this.pendingCandidates = [];
  }

  private listenSignaling() {
    const sigRef = collection(db, 'calls', this.callId, 'signaling');

    this.unsubSignaling = onSnapshot(sigRef, (snap) => {
      snap.docChanges().forEach(async (change) => {
        if (change.type !== 'added') return;
        const data = change.doc.data();
        if (data.from === this.userId) return;

        console.log('[WebRTC] Received signaling:', data.type);

        if (data.type === 'offer' && data.sdp) {
          await this.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
          this.hasRemoteDescription = true;
          await this.addBufferedCandidates();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          await addDoc(sigRef, {
            type: 'answer',
            from: this.userId,
            sdp: answer.sdp,
            candidate: null,
            createdAt: serverTimestamp(),
          });
          console.log('[WebRTC] Answer sent');
        } else if (data.type === 'answer' && data.sdp) {
          await this.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          this.hasRemoteDescription = true;
          await this.addBufferedCandidates();
          console.log('[WebRTC] Answer received');
        } else if (data.type === 'ice-candidate' && data.candidate) {
          if (this.hasRemoteDescription) {
            try {
              await this.pc.addIceCandidate(new RTCIceCandidate(data.candidate));
            } catch (e) {
              console.warn('[WebRTC] Failed to add candidate:', e);
            }
          } else {
            this.pendingCandidates.push(data.candidate);
          }
        }
      });
    });
  }

  private createRecorder(stream: MediaStream, chunks: Blob[]): MediaRecorder | null {
    const mimeTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', ''];
    let selectedMime = '';
    for (const mime of mimeTypes) {
      if (!mime || MediaRecorder.isTypeSupported(mime)) {
        selectedMime = mime;
        break;
      }
    }
    try {
      const recorder = selectedMime
        ? new MediaRecorder(stream, { mimeType: selectedMime })
        : new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      return recorder;
    } catch (e) {
      console.error('[WebRTC] MediaRecorder creation failed:', e);
      return null;
    }
  }

  startRecording() {
    const stream = this.recordingStream || this.localStream;
    if (!stream) {
      console.warn('[WebRTC] No stream for recording');
      return;
    }

    this.localChunks = [];
    this.chunkIndex = 0;
    // Provisional values; replaced in onstart, when the recorder's media
    // timeline (the one Whisper's timestamps use) really begins.
    this.recordingStartedAtMs = Date.now();
    const meter = new SpeechActivityMeter();
    this.speechMeter = meter;
    meter.start(stream, performance.now());

    // Record only MY voice (dedicated stream, no echo cancellation = raw quality)
    this.localRecorder = this.createRecorder(stream, this.localChunks);
    if (this.localRecorder) {
      // Second listener: do NOT clobber createRecorder's ondataavailable (the
      // localChunks accumulation that powers the single-blob fallback). Each
      // slice is the same data; concatenating the slices server-side is
      // byte-identical to new Blob(localChunks).
      this.localRecorder.addEventListener('dataavailable', (e) => {
        if (e.data.size > 0 && this.onChunk) {
          // Synchronous increment guarantees monotonic, gap-free ordering
          // regardless of when each async upload completes.
          const index = this.chunkIndex++;
          this.onChunk(e.data, index, this.localRecorder!.mimeType || 'audio/webm');
        }
      });
      this.localRecorder.addEventListener('start', () => {
        this.recordingStartedAtMs = Date.now();
        meter.setOrigin(performance.now());
      }, { once: true });
      this.localRecorder.start(CHUNK_TIMESLICE_MS);
      console.log('[WebRTC] Per-speaker recording started (my mic only)');
    }
  }

  // Wall-clock start of this speaker's recording, used to line up both tracks.
  getRecordingStartedAt(): number | null {
    return this.recordingStartedAtMs;
  }

  // Flattened [start, end, ...] seconds of detected speech relative to the
  // recording start, or null when it could not be measured (never "silence").
  getSpeechActivity(): number[] | null {
    return this.speechMeter ? this.speechMeter.result() : null;
  }

  getChunkCount(): number {
    return this.chunkIndex;
  }

  getRecordingMime(): string {
    return this.localRecorder?.mimeType || 'audio/webm';
  }

  // Stops the recorder and resolves once the final slice has been flushed
  // through onChunk. MediaRecorder.stop() fires its last dataavailable event
  // asynchronously, so callers MUST await this before waiting on uploads or
  // reading getChunkCount(), otherwise the last slice is lost.
  stopRecording(): Promise<Blob | null> {
    const recorder = this.localRecorder;
    this.speechMeter?.stop();
    const buildBlob = (): Blob | null => {
      if (this.localChunks.length === 0) return null;
      const mime = recorder?.mimeType || 'audio/webm';
      const blob = new Blob(this.localChunks, { type: mime });
      console.log('[WebRTC] Recording:', blob.size, 'bytes');
      return blob;
    };

    if (!recorder || recorder.state === 'inactive') {
      return Promise.resolve(buildBlob());
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(buildBlob());
      };
      recorder.addEventListener('stop', finish, { once: true });
      // Safety net so a hang-up can never block forever on a broken recorder.
      setTimeout(finish, 3000);
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
  }

  // The cloned mic stream used for recording; shared with live captions.
  getRecordingStream(): MediaStream | null {
    return this.recordingStream || this.localStream;
  }

  toggleMute(): boolean {
    if (!this.localStream) return false;
    let isMuted = false;
    this.localStream.getAudioTracks().forEach(track => {
      track.enabled = !track.enabled;
      isMuted = !track.enabled;
    });
    
    // Make sure we also mute the recording stream so we don't record silence/noise while muted
    if (this.recordingStream) {
      this.recordingStream.getAudioTracks().forEach(track => {
        track.enabled = !isMuted;
      });
    }
    
    return isMuted;
  }

  async cleanup() {
    this.unsubSignaling?.();
    this.localStream?.getTracks().forEach(t => t.stop());
    this.recordingStream?.getTracks().forEach(t => t.stop());
    this.speechMeter?.stop();
    this.audioContext?.close().catch(() => {});
    this.pc.close();
  }
}
