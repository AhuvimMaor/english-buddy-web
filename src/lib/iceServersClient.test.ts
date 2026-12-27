import { describe, it, expect, vi, afterEach } from 'vitest';
import { FALLBACK_ICE_SERVERS } from './iceServers';
import { fetchIceServers } from './iceServersClient';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchIceServers', () => {
  it('returns dedicated ICE servers from the authenticated API', async () => {
    const iceServers = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'p' },
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ iceServers, source: 'cloudflare' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const config = await fetchIceServers('id-token');
    expect(config.source).toBe('cloudflare');
    expect(config.iceServers).toEqual(iceServers);
    expect(fetchMock).toHaveBeenCalledWith('/api/ice-servers', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer id-token' }),
    }));
  });

  it('falls back to public ICE servers when the API fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await fetchIceServers('id-token');
    expect(config.source).toBe('fallback');
    expect(config.iceServers).toEqual(FALLBACK_ICE_SERVERS);
    expect(warn).toHaveBeenCalled();
  });

  it('falls back when the API returns no usable ICE servers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ iceServers: [] }),
    }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await fetchIceServers('id-token');
    expect(config.source).toBe('fallback');
    expect(config.iceServers).toEqual(FALLBACK_ICE_SERVERS);
  });

  it('falls back without calling the API when there is no ID token', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await fetchIceServers(null);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(config.source).toBe('fallback');
  });
});
