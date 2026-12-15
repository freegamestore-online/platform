/** Names of the tools only platform admins (org members) may see. */
export const isAdminTool = (name: string): boolean => name.startsWith('admin_');

/**
 * Ask the agent worker whether this session's user is a platform admin. The
 * org-gated /admin/sessions route answers 403 to everyone else. Any failure
 * counts as "not admin": the tools stay hidden (#514).
 */
export async function probePlatformAdmin(
  agentBase: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetchImpl(`${agentBase}/admin/sessions?limit=1`, {
      headers: { 'X-FGS-Token': token, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
