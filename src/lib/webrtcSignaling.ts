// Signaling helpers that keep ICE candidate application ordered and safe
// when Firestore delivers offer/answer/candidates in a burst.

export function createSerialQueue() {
  let chain = Promise.resolve();

  return {
    enqueue(task: () => Promise<void> | void) {
      chain = chain.then(() => task()).catch((err) => {
        console.warn('[WebRTC] Signaling task failed:', err);
      });
    },
    idle() {
      return chain;
    },
  };
}

export class IceCandidateBuffer {
  private pending: RTCIceCandidateInit[] = [];
  private remoteReady = false;

  add(candidate: RTCIceCandidateInit): 'queued' | 'ready' {
    if (!this.remoteReady) {
      this.pending.push(candidate);
      return 'queued';
    }
    return 'ready';
  }

  markRemoteDescriptionReady(): RTCIceCandidateInit[] {
    this.remoteReady = true;
    const drained = this.pending;
    this.pending = [];
    return drained;
  }
}
