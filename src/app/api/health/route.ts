import { NextResponse } from 'next/server';
import { deployedCommitSha } from '@/lib/deployInfo';

// Liveness probe for the host (Railway). It must not touch external services
// or expose secrets — only a public status and the deployed commit SHA.
export function GET() {
  return NextResponse.json({ status: 'ok', commit: deployedCommitSha() });
}
