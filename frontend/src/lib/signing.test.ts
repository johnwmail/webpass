import { describe, it, expect } from 'vitest';
import { isSigningEnabled } from './signing';

describe('isSigningEnabled', () => {
  it('is off when neither flag is set', () => {
    expect(isSigningEnabled({})).toBe(false);
    expect(isSigningEnabled({ signEntries: false, strictSigning: false })).toBe(false);
    expect(isSigningEnabled(null)).toBe(false);
  });

  it('is on when signing is enabled', () => {
    expect(isSigningEnabled({ signEntries: true })).toBe(true);
  });

  it('treats strict mode as signing, even if the plain flag is missing', () => {
    // A strict device that did not sign its saves would lock itself out.
    expect(isSigningEnabled({ strictSigning: true })).toBe(true);
    expect(isSigningEnabled({ signEntries: false, strictSigning: true })).toBe(true);
  });
});
