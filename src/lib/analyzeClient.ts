/** Trigger the existing authenticated analyze route. force/reprocess are not sent. */
export async function requestAnalysis(
  callId: string,
  idToken: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await fetch('/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify({ callId }),
  });
  if (res.ok) return { ok: true, status: res.status };
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return { ok: false, status: res.status, error: data.error || `Server error: ${res.status}` };
}
