// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiClient } from './api';

/**
 * Every authenticated request must go through guardedFetch so that:
 *  - a success refreshes the idle clock (`onActivity`), and
 *  - a 401 ends the session instead of surfacing a generic request error.
 *
 * These methods used raw fetch(), which is why opening an entry (getEntry) or
 * refreshing the list did not reset the footer idle timer.
 */

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const binary = (): Response => new Response(new Uint8Array([1, 2, 3]));

const authError = (status: 401 | 403): Response =>
  new Response(JSON.stringify({ error: 'nope' }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

interface Case {
  name: string;
  call: (api: ApiClient) => Promise<unknown>;
  ok: () => Response;
}

const cases: Case[] = [
  { name: 'listEntries', call: (a) => a.listEntries(), ok: () => json({ entries: [] }) },
  { name: 'getEntry', call: (a) => a.getEntry('folder/name'), ok: binary },
  { name: 'exportAll', call: (a) => a.exportAll(), ok: binary },
  {
    name: 'getGitStatus',
    call: (a) => a.getGitStatus(),
    ok: () => json({ configured: false, success_count: 0, failed_count: 0 }),
  },
  {
    name: 'getGitConfig',
    call: (a) => a.getGitConfig(),
    ok: () =>
      json({
        configured: false,
        repo_url: '',
        auth_type: 'https',
        encrypted_pat: '',
        has_encrypted_pat: false,
        encrypted_ssh_key: '',
        has_encrypted_ssh_key: false,
      }),
  },
  { name: 'getGitLog', call: (a) => a.getGitLog(), ok: () => json({ logs: [] }) },
  { name: 'getTrustedHosts', call: (a) => a.getTrustedHosts(), ok: () => json({ hosts: [] }) },
  { name: 'listPasskeys', call: (a) => a.listPasskeys(), ok: () => json({ credentials: [] }) },
];

let fetchMock: ReturnType<typeof vi.fn>;

function makeClient(): ApiClient {
  const api = new ApiClient('http://localhost');
  api.fingerprint = 'TESTFP';
  api.authenticated = true;
  return api;
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(cases)('$name', ({ call, ok }) => {
  it('refreshes the idle clock on success', async () => {
    const api = makeClient();
    const onActivity = vi.fn();
    api.onActivity = onActivity;
    fetchMock.mockResolvedValueOnce(ok());

    await call(api);

    expect(onActivity).toHaveBeenCalledTimes(1);
  });

  it('dispatches session-expired on 401', async () => {
    const api = makeClient();
    const onActivity = vi.fn();
    api.onActivity = onActivity;
    const onExpired = vi.fn();
    window.addEventListener('session-expired', onExpired);
    fetchMock.mockResolvedValueOnce(authError(401));

    await expect(call(api)).rejects.toThrow();

    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onActivity).not.toHaveBeenCalled();
    window.removeEventListener('session-expired', onExpired);
  });

  it('does not treat 403 as an expired session', async () => {
    const api = makeClient();
    const onActivity = vi.fn();
    api.onActivity = onActivity;
    const onExpired = vi.fn();
    window.addEventListener('session-expired', onExpired);
    fetchMock.mockResolvedValueOnce(authError(403));

    await expect(call(api)).rejects.toThrow();

    expect(onExpired).not.toHaveBeenCalled();
    expect(onActivity).not.toHaveBeenCalled();
    window.removeEventListener('session-expired', onExpired);
  });
});
