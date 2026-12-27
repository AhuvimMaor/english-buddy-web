// Shared ICE/TURN helpers used by the browser and the /api/ice-servers route.
// Keep this file free of Node-only and Firebase imports so both sides can use it.

export type IceServerConfig = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type IceConfigSource =
  | 'cloudflare'
  | 'metered'
  | 'coturn'
  | 'static'
  | 'legacy-public'
  | 'fallback';

export interface IceConfig {
  iceServers: IceServerConfig[];
  source: IceConfigSource;
  ttlSeconds?: number;
}

export const GOOGLE_STUN_SERVERS: IceServerConfig[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// Public openrelay is shared, rate-limited, and meant only as a last-resort
// fallback when dedicated TURN is not configured or the provider is down.
const OPENRELAY_AUTH = { username: 'openrelayproject', credential: 'openrelayproject' };

export const FALLBACK_ICE_SERVERS: IceServerConfig[] = [
  ...GOOGLE_STUN_SERVERS,
  { urls: 'stun:stun.relay.metered.ca:80' },
  { urls: 'turn:openrelay.metered.ca:80', ...OPENRELAY_AUTH },
  { urls: 'turn:openrelay.metered.ca:443', ...OPENRELAY_AUTH },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', ...OPENRELAY_AUTH },
];

export function fallbackIceConfig(): IceConfig {
  return { iceServers: FALLBACK_ICE_SERVERS, source: 'fallback' };
}

export function parseTurnUrls(raw: string | undefined): string[] {
  return (raw || '').split(',').map((u) => u.trim()).filter(Boolean);
}

function asUrlList(urls: unknown): string[] {
  if (typeof urls === 'string' && urls.trim()) return [urls.trim()];
  if (Array.isArray(urls)) return urls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
  return [];
}

function asIceServer(value: unknown): IceServerConfig | null {
  if (!value || typeof value !== 'object') return null;
  const rec = value as Record<string, unknown>;
  const urls = asUrlList(rec.urls);
  if (urls.length === 0) return null;
  const server: IceServerConfig = { urls: urls.length === 1 ? urls[0] : urls };
  if (typeof rec.username === 'string') server.username = rec.username;
  if (typeof rec.credential === 'string') server.credential = rec.credential;
  return server;
}

/** Accept Metered's bare array or Cloudflare's `{ iceServers }` wrapper. */
export function normalizeIceServers(payload: unknown): IceServerConfig[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { iceServers?: unknown }).iceServers)
      ? (payload as { iceServers: unknown[] }).iceServers
      : [];
  return list.map(asIceServer).filter((s): s is IceServerConfig => s !== null);
}

export function hasTurnServer(server: IceServerConfig): boolean {
  return asUrlList(server.urls).some((u) => /^turns?:/i.test(u));
}

export function iceServersHaveTurn(servers: IceServerConfig[]): boolean {
  return servers.some(hasTurnServer);
}

/** URLs only — never usernames or credentials — for logs. */
export function summarizeIceServers(servers: IceServerConfig[]): string {
  return servers.flatMap((s) => asUrlList(s.urls)).join(', ');
}

export function defaultRtcConfiguration(iceServers: IceServerConfig[]): RTCConfiguration {
  return {
    iceServers,
    iceCandidatePoolSize: 4,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  };
}
