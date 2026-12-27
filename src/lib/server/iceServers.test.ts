import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { iceServersHaveTurn } from '../iceServers';
import { resolveIceServers, mintCoturnCredential } from './iceServers';

const ENV_KEYS = [
  'CLOUDFLARE_TURN_KEY_ID',
  'CLOUDFLARE_TURN_API_TOKEN',
  'METERED_TURN_APP_NAME',
  'METERED_TURN_API_KEY',
  'METERED_TURN_REGION',
  'TURN_URLS',
  'TURN_USERNAME',
  'TURN_CREDENTIAL',
  'TURN_SECRET',
  'TURN_TTL_SECONDS',
  'NEXT_PUBLIC_TURN_URLS',
  'NEXT_PUBLIC_TURN_USERNAME',
  'NEXT_PUBLIC_TURN_CREDENTIAL',
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('mintCoturnCredential', () => {
  it('builds a time-limited username and HMAC-SHA1 credential', () => {
    const nowMs = 1_700_000_000_000;
    const minted = mintCoturnCredential({
      secret: 'turn-secret',
      uid: 'user-1',
      ttlSeconds: 3600,
      nowMs,
    });
    expect(minted.username).toBe(`${1_700_000_000 + 3600}:user-1`);
    const expected = createHmac('sha1', 'turn-secret').update(minted.username).digest('base64');
    expect(minted.credential).toBe(expected);
  });
});

describe('resolveIceServers', () => {
  it('falls back to public STUN/TURN and logs when no dedicated TURN env is set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('fallback');
    expect(iceServersHaveTurn(config.iceServers)).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('dedicated TURN'))).toBe(true);
  });

  it('uses static TURN_URLS credentials from server env', async () => {
    process.env.TURN_URLS = 'turn:turn.example:3478,turns:turn.example:443';
    process.env.TURN_USERNAME = 'buddy';
    process.env.TURN_CREDENTIAL = 's3cret';
    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('static');
    const turn = config.iceServers.find((s) => iceServersHaveTurn([s]));
    expect(turn?.username).toBe('buddy');
    expect(turn?.credential).toBe('s3cret');
    expect(turn?.urls).toEqual(['turn:turn.example:3478', 'turns:turn.example:443']);
  });

  it('mints ephemeral coturn credentials when TURN_SECRET is set', async () => {
    process.env.TURN_URLS = 'turn:coturn.example:3478';
    process.env.TURN_SECRET = 'hmac-secret';
    process.env.TURN_TTL_SECONDS = '1200';
    const config = await resolveIceServers({ uid: 'alice', nowMs: 1_700_000_000_000 });
    expect(config.source).toBe('coturn');
    const turn = config.iceServers.find((s) => iceServersHaveTurn([s]));
    expect(turn?.username).toBe(`${1_700_000_000 + 1200}:alice`);
    expect(turn?.credential).toBe(
      createHmac('sha1', 'hmac-secret').update(turn!.username!).digest('base64'),
    );
    expect(config.ttlSeconds).toBe(1200);
  });

  it('prefers Cloudflare ephemeral credentials over static TURN', async () => {
    process.env.CLOUDFLARE_TURN_KEY_ID = 'key-id';
    process.env.CLOUDFLARE_TURN_API_TOKEN = 'cf-token';
    process.env.TURN_URLS = 'turn:turn.example:3478';
    process.env.TURN_USERNAME = 'static';
    process.env.TURN_CREDENTIAL = 'static';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'cf-user', credential: 'cf-pass' },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('cloudflare');
    expect(config.iceServers.some((s) => s.username === 'cf-user')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/v1/turn/keys/key-id/credentials/generate-ice-servers');
    expect(init.headers.Authorization).toBe('Bearer cf-token');
    expect(JSON.parse(init.body).ttl).toBeGreaterThanOrEqual(60);
  });

  it('uses Metered when Cloudflare is not configured', async () => {
    process.env.METERED_TURN_APP_NAME = 'englishbuddy';
    process.env.METERED_TURN_API_KEY = 'metered-key';
    process.env.METERED_TURN_REGION = 'europe';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ([
        { urls: 'stun:stun.relay.metered.ca:80' },
        { urls: 'turn:a.relay.metered.ca:443', username: 'm-user', credential: 'm-pass' },
      ]),
    });
    vi.stubGlobal('fetch', fetchMock);

    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('metered');
    expect(config.iceServers.some((s) => s.username === 'm-user')).toBe(true);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('https://englishbuddy.metered.live/api/v1/turn/credentials');
    expect(url).toContain('apiKey=metered-key');
    expect(url).toContain('region=europe');
  });

  it('falls back when the dedicated provider request fails', async () => {
    process.env.CLOUDFLARE_TURN_KEY_ID = 'key-id';
    process.env.CLOUDFLARE_TURN_API_TOKEN = 'cf-token';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502, json: async () => ({}) }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('fallback');
    expect(iceServersHaveTurn(config.iceServers)).toBe(true);
    expect(error).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('still accepts legacy NEXT_PUBLIC_TURN_* on the server during migration', async () => {
    process.env.NEXT_PUBLIC_TURN_URLS = 'turn:legacy.example:3478';
    process.env.NEXT_PUBLIC_TURN_USERNAME = 'legacy';
    process.env.NEXT_PUBLIC_TURN_CREDENTIAL = 'legacy-pass';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await resolveIceServers({ uid: 'u1' });
    expect(config.source).toBe('legacy-public');
    expect(config.iceServers.some((s) => s.username === 'legacy')).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('NEXT_PUBLIC_TURN'))).toBe(true);
  });

  it('never includes provider API tokens in the returned ICE config', async () => {
    process.env.CLOUDFLARE_TURN_KEY_ID = 'key-id';
    process.env.CLOUDFLARE_TURN_API_TOKEN = 'super-secret-cf-token';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        iceServers: [{ urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'p' }],
      }),
    }));
    const config = await resolveIceServers({ uid: 'u1' });
    expect(JSON.stringify(config)).not.toContain('super-secret-cf-token');
    expect(JSON.stringify(config)).not.toContain('key-id');
  });
});
