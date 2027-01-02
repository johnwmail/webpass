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
  new Response(JSON.stringify({ error: status === 401 ? 'unauthorized' : 'nope' }), {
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
  {
    name: 'gitMerge',
    call: (a) => a.gitMerge('tok'),
    ok: () =>
      json({
        status: 'success',
        operation: 'merge',
        entries_changed: 0,
        auto_merged: 0,
        conflicts_resolved: 0,
        message: 'merged 0 entries',
      }),
  },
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
  document.cookie = 'webpass_csrf=test-csrf-token; path=/';
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  document.cookie = 'webpass_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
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


describe('reauth 401 is not treated as session expiry', () => {
  it('keeps the session when a sensitive action rejects the current password', async () => {
    const api = new ApiClient('http://localhost');
    api.fingerprint = 'TESTFP';
    api.authenticated = true;
    const onExpired = vi.fn();
    window.addEventListener('session-expired', onExpired);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid current password' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(api.changePassword('wrong-password', 'new-password-123')).rejects.toThrow(
      /invalid current password/i
    );

    expect(onExpired).not.toHaveBeenCalled();
    window.removeEventListener('session-expired', onExpired);
  });
});

describe('gitMerge conflict response', () => {
  it('returns the 409 conflict plan as data instead of throwing', async () => {
    const api = makeClient();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'conflicts',
          code: 'merge_conflict',
          error: '1 merge conflict(s)',
          auto_merged: 2,
          remote_commit: 'abc123',
          conflicts: [
            {
              path: 'a/one',
              reason: 'both_modified',
              local: { size: 3, updated_at: '2026-01-01T00:00:00Z', content: 'bG9j' },
              remote: { size: 3, content: 'cmVt' },
            },
          ],
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await api.gitMerge('tok');

    expect(result.status).toBe('conflicts');
    if (result.status === 'conflicts') {
      expect(result.remote_commit).toBe('abc123');
      expect(result.conflicts[0].path).toBe('a/one');
      expect(result.conflicts[0].local?.content).toBe('bG9j');
    }
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ token: 'tok' });
  });

  it('sends per-entry resolutions when applying', async () => {
    const api = makeClient();
    fetchMock.mockResolvedValueOnce(
      json({
        status: 'success',
        operation: 'merge',
        entries_changed: 1,
        auto_merged: 0,
        conflicts_resolved: 1,
        message: 'merged 1 entries',
      })
    );

    await api.gitMerge('tok', { 'a/one': 'remote' });

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      token: 'tok',
      resolutions: { 'a/one': 'remote' },
    });
  });
});

describe('cross-origin CSRF bootstrap', () => {
  it('reads the CSRF token from the health response header and sends it', async () => {
    // Clear the cookie set in beforeEach to simulate a cross-origin frontend
    // that cannot read the API host's host-only CSRF cookie.
    document.cookie = 'webpass_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    const api = new ApiClient('http://localhost:18080');
    api.fingerprint = 'TESTFP';

    fetchMock
      .mockResolvedValueOnce(
        new Response('{"status":"ok"}', {
          status: 200,
          headers: { 'X-CSRF-Token': 'remote-token' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ expires_at: 123 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await api.login('password1234');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/health');
    const headers = new Headers(fetchMock.mock.calls[1][1].headers);
    expect(headers.get('X-CSRF-Token')).toBe('remote-token');
  });
});
