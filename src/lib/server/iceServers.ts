import { createHmac } from 'node:crypto';
import {
  GOOGLE_STUN_SERVERS,
  fallbackIceConfig,
  iceServersHaveTurn,
  normalizeIceServers,
  parseTurnUrls,
  summarizeIceServers,
  type IceConfig,
  type IceServerConfig,
} from '../iceServers';

const DEFAULT_TTL_SECONDS = 12 * 60 * 60;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 48 * 60 * 60;
const PROVIDER_TIMEOUT_MS = 8_000;

export interface ResolveIceServersOptions {
  uid: string;
  nowMs?: number;
}

export function iceCredentialTtlSeconds(raw = process.env.TURN_TTL_SECONDS): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(parsed)));
}

/** coturn REST / TURN REST API ephemeral credentials (draft-uberti-behave-turn-rest). */
export function mintCoturnCredential(opts: {
  secret: string;
  uid: string;
  ttlSeconds: number;
  nowMs?: number;
}): { username: string; credential: string } {
  const expiry = Math.floor((opts.nowMs ?? Date.now()) / 1000) + opts.ttlSeconds;
  const username = `${expiry}:${opts.uid}`;
  const credential = createHmac('sha1', opts.secret).update(username).digest('base64');
  return { username, credential };
}

function withGoogleStun(servers: IceServerConfig[]): IceServerConfig[] {
  const existing = new Set(servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls])));
  const extra = GOOGLE_STUN_SERVERS.filter((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.every((u) => !existing.has(u));
  });
  return [...extra, ...servers];
}

function staticTurnServers(urls: string[], username: string, credential: string): IceServerConfig[] {
  return withGoogleStun([{ urls, username, credential }]);
}

async function fetchJson(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

async function fetchCloudflareIceServers(ttlSeconds: number): Promise<IceConfig | null> {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!keyId || !apiToken) return null;

  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  try {
    const { ok, status, body } = await fetchJson(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: ttlSeconds }),
    });
    const iceServers = normalizeIceServers(body);
    if (!ok || iceServers.length === 0 || !iceServersHaveTurn(iceServers)) {
      console.error('[ICE] Cloudflare TURN credential request failed', { status });
      return null;
    }
    return { iceServers: withGoogleStun(iceServers), source: 'cloudflare', ttlSeconds };
  } catch (err) {
    console.error('[ICE] Cloudflare TURN credential request error', err instanceof Error ? err.message : err);
    return null;
  }
}

async function fetchMeteredIceServers(): Promise<IceConfig | null> {
  const appName = process.env.METERED_TURN_APP_NAME?.trim();
  const apiKey = process.env.METERED_TURN_API_KEY?.trim();
  if (!appName || !apiKey) return null;

  const params = new URLSearchParams({ apiKey });
  const region = process.env.METERED_TURN_REGION?.trim();
  if (region) params.set('region', region);
  const url = `https://${appName}.metered.live/api/v1/turn/credentials?${params.toString()}`;
  try {
    const { ok, status, body } = await fetchJson(url, { method: 'GET' });
    const iceServers = normalizeIceServers(body);
    if (!ok || iceServers.length === 0 || !iceServersHaveTurn(iceServers)) {
      console.error('[ICE] Metered TURN credential request failed', { status, appName });
      return null;
    }
    return { iceServers: withGoogleStun(iceServers), source: 'metered' };
  } catch (err) {
    console.error('[ICE] Metered TURN credential request error', err instanceof Error ? err.message : err);
    return null;
  }
}

function resolveCoturn(uid: string, ttlSeconds: number, nowMs?: number): IceConfig | null {
  const urls = parseTurnUrls(process.env.TURN_URLS);
  const secret = process.env.TURN_SECRET?.trim();
  if (urls.length === 0 || !secret) return null;
  const minted = mintCoturnCredential({ secret, uid, ttlSeconds, nowMs });
  return {
    iceServers: staticTurnServers(urls, minted.username, minted.credential),
    source: 'coturn',
    ttlSeconds,
  };
}

function resolveStaticTurn(): IceConfig | null {
  const urls = parseTurnUrls(process.env.TURN_URLS);
  const username = process.env.TURN_USERNAME?.trim();
  const credential = process.env.TURN_CREDENTIAL?.trim();
  if (urls.length === 0 || !username || !credential) return null;
  return { iceServers: staticTurnServers(urls, username, credential), source: 'static' };
}

function resolveLegacyPublicTurn(): IceConfig | null {
  const urls = parseTurnUrls(process.env.NEXT_PUBLIC_TURN_URLS);
  const username = process.env.NEXT_PUBLIC_TURN_USERNAME?.trim();
  const credential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL?.trim();
  if (urls.length === 0 || !username || !credential) return null;
  console.warn('[ICE] Using legacy NEXT_PUBLIC_TURN_* credentials. Move them to server-only TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL so they are not baked into the client bundle.');
  return { iceServers: staticTurnServers(urls, username, credential), source: 'legacy-public' };
}

function logResolved(config: IceConfig) {
  console.log('[ICE] Resolved ICE servers', {
    source: config.source,
    ttlSeconds: config.ttlSeconds ?? null,
    urls: summarizeIceServers(config.iceServers),
  });
}

/**
 * Mint or load ICE servers for a signed-in caller. Dedicated providers are
 * tried first; if they fail or are unset, the app still returns a usable
 * STUN/TURN list so calls never hard-fail before Railway env vars exist.
 */
export async function resolveIceServers(opts: ResolveIceServersOptions): Promise<IceConfig> {
  const ttlSeconds = iceCredentialTtlSeconds();

  const cloudflare = await fetchCloudflareIceServers(ttlSeconds);
  if (cloudflare) {
    logResolved(cloudflare);
    return cloudflare;
  }

  const metered = await fetchMeteredIceServers();
  if (metered) {
    logResolved(metered);
    return metered;
  }

  const coturn = resolveCoturn(opts.uid, ttlSeconds, opts.nowMs);
  if (coturn) {
    logResolved(coturn);
    return coturn;
  }

  const staticTurn = resolveStaticTurn();
  if (staticTurn) {
    logResolved(staticTurn);
    return staticTurn;
  }

  const legacy = resolveLegacyPublicTurn();
  if (legacy) {
    logResolved(legacy);
    return legacy;
  }

  const fallback = fallbackIceConfig();
  console.warn('[ICE] dedicated TURN env vars are not set; falling back to public STUN/TURN. Set CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN (recommended), or METERED_TURN_APP_NAME + METERED_TURN_API_KEY, or TURN_URLS with TURN_SECRET / TURN_USERNAME+TURN_CREDENTIAL.');
  logResolved(fallback);
  return fallback;
}
