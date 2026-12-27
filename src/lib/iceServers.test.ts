import { describe, it, expect } from 'vitest';
import {
  FALLBACK_ICE_SERVERS,
  GOOGLE_STUN_SERVERS,
  fallbackIceConfig,
  hasTurnServer,
  iceServersHaveTurn,
  normalizeIceServers,
  parseTurnUrls,
  summarizeIceServers,
} from './iceServers';

describe('parseTurnUrls', () => {
  it('splits comma-separated URLs and drops blanks', () => {
    expect(parseTurnUrls(' turn:a.example:3478, turns:a.example:443 ,')).toEqual([
      'turn:a.example:3478',
      'turns:a.example:443',
    ]);
  });

  it('returns an empty list for missing input', () => {
    expect(parseTurnUrls(undefined)).toEqual([]);
    expect(parseTurnUrls('')).toEqual([]);
  });
});

describe('normalizeIceServers', () => {
  it('accepts a Metered-style array and a Cloudflare-style wrapper', () => {
    const metered = [{ urls: 'stun:stun.relay.metered.ca:80' }, { urls: 'turn:relay.metered.ca:80', username: 'u', credential: 'p' }];
    expect(normalizeIceServers(metered)).toEqual(metered);
    expect(normalizeIceServers({ iceServers: metered })).toEqual(metered);
  });

  it('drops entries without urls and non-objects', () => {
    expect(normalizeIceServers([null, { username: 'u' }, { urls: 'stun:ok' }, 'nope'])).toEqual([
      { urls: 'stun:ok' },
    ]);
  });

  it('returns an empty list for unexpected payloads', () => {
    expect(normalizeIceServers(null)).toEqual([]);
    expect(normalizeIceServers({ servers: [] })).toEqual([]);
  });
});

describe('TURN detection and summaries', () => {
  it('detects turn: and turns: URLs', () => {
    expect(hasTurnServer({ urls: 'stun:stun.l.google.com:19302' })).toBe(false);
    expect(hasTurnServer({ urls: 'turn:turn.example:3478' })).toBe(true);
    expect(hasTurnServer({ urls: ['stun:x', 'turns:turn.example:443'] })).toBe(true);
    expect(iceServersHaveTurn([{ urls: 'stun:x' }])).toBe(false);
    expect(iceServersHaveTurn([{ urls: 'turn:x' }])).toBe(true);
  });

  it('summarizes servers without usernames or credentials', () => {
    const summary = summarizeIceServers([
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: ['turn:turn.example:3478', 'turns:turn.example:443'], username: 'secret-user', credential: 'secret-pass' },
    ]);
    expect(summary).toContain('stun:stun.l.google.com:19302');
    expect(summary).toContain('turn:turn.example:3478');
    expect(summary).not.toContain('secret-user');
    expect(summary).not.toContain('secret-pass');
  });
});

describe('fallback ICE config', () => {
  it('includes public STUN and the development openrelay TURN servers', () => {
    const config = fallbackIceConfig();
    expect(config.source).toBe('fallback');
    expect(config.iceServers).toEqual(FALLBACK_ICE_SERVERS);
    expect(iceServersHaveTurn(config.iceServers)).toBe(true);
    expect(GOOGLE_STUN_SERVERS.length).toBeGreaterThan(0);
  });
});
