import { describe, it, expect } from 'vitest';
import { isRtcConnected, reduceCallUiStatus, type CallUiStatus, type CallUiEvent } from './callStatus';

describe('reduceCallUiStatus', () => {
  it('walks the happy path for caller and callee to connected', () => {
    let status: CallUiStatus = 'mic';
    status = reduceCallUiStatus(status, 'init_started');
    expect(status).toBe('init');
    status = reduceCallUiStatus(status, 'waiting_for_peer');
    expect(status).toBe('ringing');
    status = reduceCallUiStatus(status, 'peer_connected');
    expect(status).toBe('connected');
  });

  it('does not roll back to ringing after ICE has already connected (callee race)', () => {
    // Repro: callee awaits updateDoc(status: active), ICE connects first,
    // then the late setStatus('ringing') used to overwrite Connected.
    let status: CallUiStatus = 'mic';
    status = reduceCallUiStatus(status, 'init_started');
    status = reduceCallUiStatus(status, 'peer_connected');
    expect(status).toBe('connected');
    status = reduceCallUiStatus(status, 'waiting_for_peer');
    expect(status).toBe('connected');
    status = reduceCallUiStatus(status, 'init_started');
    expect(status).toBe('connected');
  });

  it('treats ended as terminal', () => {
    const events: CallUiEvent[] = ['init_started', 'waiting_for_peer', 'peer_connected', 'call_ended'];
    for (const event of events) {
      expect(reduceCallUiStatus('ended', event)).toBe('ended');
    }
    expect(reduceCallUiStatus('connected', 'call_ended')).toBe('ended');
    expect(reduceCallUiStatus('ringing', 'call_ended')).toBe('ended');
  });

  it('can connect directly from init (ICE finished during setup)', () => {
    expect(reduceCallUiStatus('init', 'peer_connected')).toBe('connected');
    expect(reduceCallUiStatus('mic', 'peer_connected')).toBe('connected');
  });
});

describe('isRtcConnected', () => {
  it('is true for ICE connected/completed or peer connection connected', () => {
    expect(isRtcConnected('connected', 'connecting')).toBe(true);
    expect(isRtcConnected('completed', 'connecting')).toBe(true);
    expect(isRtcConnected('checking', 'connected')).toBe(true);
    expect(isRtcConnected('connected', 'connected')).toBe(true);
  });

  it('is false while still checking or failed', () => {
    expect(isRtcConnected('checking', 'connecting')).toBe(false);
    expect(isRtcConnected('new', 'new')).toBe(false);
    expect(isRtcConnected('disconnected', 'disconnected')).toBe(false);
    expect(isRtcConnected('failed', 'failed')).toBe(false);
  });
});
