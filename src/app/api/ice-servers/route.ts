import { NextRequest, NextResponse } from 'next/server';
import { authenticate } from '@/lib/server/auth';
import { resolveIceServers } from '@/lib/server/iceServers';
import { rateLimit } from '@/lib/server/rateLimit';

export const dynamic = 'force-dynamic';

// Returns ICE server config for WebRTC. Dedicated TURN secrets stay on the
// server; the browser only receives short-lived or static relay credentials
// after Firebase Auth. Unauthenticated callers get 401 and the client falls
// back to public STUN/TURN so a missing token never crashes call setup.
export async function GET(req: NextRequest) {
  const caller = await authenticate(req);
  if (!caller?.uid) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (!rateLimit(`ice:${caller.uid}`, 30, 60_000)) {
    return NextResponse.json({ error: 'too many requests' }, { status: 429 });
  }

  const config = await resolveIceServers({ uid: caller.uid });
  return NextResponse.json(config, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
