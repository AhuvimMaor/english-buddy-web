import { withRetry } from './retry';
import {
  fallbackIceConfig,
  normalizeIceServers,
  summarizeIceServers,
  type IceConfig,
  type IceConfigSource,
} from './iceServers';

const SOURCES: IceConfigSource[] = ['cloudflare', 'metered', 'coturn', 'static', 'legacy-public', 'fallback'];

function asSource(value: unknown): IceConfigSource {
  return typeof value === 'string' && (SOURCES as string[]).includes(value)
    ? (value as IceConfigSource)
    : 'fallback';
}

/**
 * Load ICE servers from the authenticated API. On any failure the caller still
 * gets a usable public STUN/TURN list so a missing Railway env or a blip never
 * blocks the call from starting.
 */
export async function fetchIceServers(idToken: string | null): Promise<IceConfig> {
  if (!idToken) {
    console.warn('[ICE] No ID token; using fallback ICE servers');
    return fallbackIceConfig();
  }

  try {
    const config = await withRetry(async () => {
      const res = await fetch('/api/ice-servers', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) throw new Error(`ICE API ${res.status}`);
      const body = await res.json().catch(() => null) as { iceServers?: unknown; source?: unknown; ttlSeconds?: unknown } | null;
      const iceServers = normalizeIceServers(body);
      if (iceServers.length === 0) throw new Error('ICE API returned no servers');
      return {
        iceServers,
        source: asSource(body?.source),
        ttlSeconds: typeof body?.ttlSeconds === 'number' ? body.ttlSeconds : undefined,
      } satisfies IceConfig;
    }, { attempts: 3, baseDelayMs: 250 });

    console.log('[ICE] Loaded ICE servers', {
      source: config.source,
      urls: summarizeIceServers(config.iceServers),
    });
    return config;
  } catch (err) {
    console.warn('[ICE] Failed to load dedicated ICE servers; using fallback', err instanceof Error ? err.message : err);
    return fallbackIceConfig();
  }
}
