/** UI status for the in-call screen. Independent of the Firestore call doc. */
export type CallUiStatus = 'mic' | 'init' | 'ringing' | 'connected' | 'ended';

export type CallUiEvent =
  | 'init_started'
  | 'waiting_for_peer'
  | 'peer_connected'
  | 'call_ended';

/**
 * Reduce the in-call UI status.
 *
 * `connected` and `ended` are sticky: a late "ringing" write (for example the
 * callee finishing an async Firestore update after ICE already connected)
 * must not roll the UI back to "Connecting…".
 */
export function reduceCallUiStatus(current: CallUiStatus, event: CallUiEvent): CallUiStatus {
  if (current === 'ended' || event === 'call_ended') return 'ended';
  if (current === 'connected' || event === 'peer_connected') return 'connected';
  if (event === 'waiting_for_peer') return 'ringing';
  if (event === 'init_started') return 'init';
  return current;
}

/** True when either the ICE or PeerConnection state means the media path is up. */
export function isRtcConnected(
  iceConnectionState: string,
  connectionState: string,
): boolean {
  return (
    connectionState === 'connected' ||
    iceConnectionState === 'connected' ||
    iceConnectionState === 'completed'
  );
}
