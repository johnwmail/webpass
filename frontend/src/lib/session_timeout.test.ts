// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { Session, parseIdleSeconds } from './session';

describe('Session PGP key timeout from index.html meta tag', () => {
  it('uses pgp-key-timeout-seconds', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'pgp-key-timeout-seconds');
    meta.setAttribute('content', '45');
    document.head.appendChild(meta);
    try {
      const s = new Session();
      expect(s.keyTimeoutSeconds()).toBe(45);
    } finally {
      meta.remove();
    }
  });

  it('falls back to 30 seconds when the tag is absent', () => {
    const s = new Session();
    expect(s.keyTimeoutSeconds()).toBe(30);
  });

  it('disables caching when set to 0', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'pgp-key-timeout-seconds');
    meta.setAttribute('content', '0');
    document.head.appendChild(meta);
    try {
      const s = new Session();
      expect(s.keyTimeoutSeconds()).toBe(0);
      s.setCachedPrivateKey({} as any);
      expect(s.getCachedPrivateKey()).toBeNull();
    } finally {
      meta.remove();
    }
  });
});

describe('Session idle limit', () => {
  it('parses the server-injected idle seconds with sane bounds', () => {
    expect(parseIdleSeconds(undefined)).toBe(300);
    expect(parseIdleSeconds('abc')).toBe(300);
    expect(parseIdleSeconds('0')).toBe(300);
    expect(parseIdleSeconds('600')).toBe(600);
    expect(parseIdleSeconds('5')).toBe(60);
    expect(parseIdleSeconds('999999')).toBe(3600);
  });

  it('reads session-idle-seconds from the meta tag', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'session-idle-seconds');
    meta.setAttribute('content', '900');
    document.head.appendChild(meta);
    try {
      expect(new Session().idleTimeoutSeconds()).toBe(900);
    } finally {
      meta.remove();
    }
  });

  it('counts down from the last API activity and resets on touch', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const s = new Session();
      expect(s.idleRemainingSeconds()).toBe(0); // unknown until activity
      s.touchActivity();
      expect(s.idleRemainingSeconds()).toBe(300);
      vi.advanceTimersByTime(100_000);
      expect(s.idleRemainingSeconds()).toBe(200);
      s.touchActivity();
      expect(s.idleRemainingSeconds()).toBe(300);
      vi.advanceTimersByTime(400_000);
      expect(s.idleRemainingSeconds()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('activate wires API requests to the idle clock', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const s = new Session();
      s.activate({
        apiUrl: 'http://x/api',
        account: {
          fingerprint: 'AB',
          email: 'a@example.com',
          privateKey: 'priv',
          publicKey: 'pk',
        },
        expiresAt: 4102444800,
      });
      vi.advanceTimersByTime(250_000);
      expect(s.idleRemainingSeconds()).toBe(50);
      s.api!.onActivity!();
      expect(s.idleRemainingSeconds()).toBe(300);
      s.clear();
      expect(s.idleRemainingSeconds()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
