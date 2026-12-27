import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const authenticate = vi.fn();
const resolveIceServers = vi.fn();
const rateLimit = vi.fn();

vi.mock('@/lib/server/auth', () => ({ authenticate: (...args: unknown[]) => authenticate(...args) }));
vi.mock('@/lib/server/iceServers', () => ({ resolveIceServers: (...args: unknown[]) => resolveIceServers(...args) }));
vi.mock('@/lib/server/rateLimit', () => ({ rateLimit: (...args: unknown[]) => rateLimit(...args) }));

import { GET } from './route';

function req(token?: string) {
  return new NextRequest('http://localhost/api/ice-servers', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

beforeEach(() => {
  authenticate.mockReset();
  resolveIceServers.mockReset();
  rateLimit.mockReset();
  rateLimit.mockReturnValue(true);
});

describe('GET /api/ice-servers', () => {
  it('rejects unauthenticated requests', async () => {
    authenticate.mockResolvedValue(null);
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(resolveIceServers).not.toHaveBeenCalled();
  });

  it('returns ICE servers for a signed-in user', async () => {
    authenticate.mockResolvedValue({ uid: 'user-1', internal: false });
    resolveIceServers.mockResolvedValue({
      iceServers: [{ urls: 'turn:turn.example:3478', username: 'u', credential: 'p' }],
      source: 'static',
    });
    const res = await GET(req('firebase-token'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('static');
    expect(body.iceServers).toHaveLength(1);
    expect(resolveIceServers).toHaveBeenCalledWith({ uid: 'user-1' });
  });

  it('rate-limits signed-in users', async () => {
    authenticate.mockResolvedValue({ uid: 'user-1', internal: false });
    rateLimit.mockReturnValue(false);
    const res = await GET(req('firebase-token'));
    expect(res.status).toBe(429);
    expect(resolveIceServers).not.toHaveBeenCalled();
  });
});
