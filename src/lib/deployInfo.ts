/** Deployed git SHA when running on Railway; never reads or returns secrets. */
export function deployedCommitSha(env: Record<string, string | undefined> = process.env): string {
  const sha = env.RAILWAY_GIT_COMMIT_SHA?.trim();
  return sha || 'unknown';
}
