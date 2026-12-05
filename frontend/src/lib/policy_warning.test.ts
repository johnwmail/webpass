import { describe, it, expect } from 'vitest';
import { isPolicyWarning, type PolicyOutcome } from './policy';

describe('isPolicyWarning', () => {
  it('warns for invalid, rollback and missing policies', () => {
    expect(isPolicyWarning({ kind: 'invalid' })).toBe(true);
    expect(isPolicyWarning({ kind: 'rollback' })).toBe(true);
    expect(isPolicyWarning({ kind: 'missing' })).toBe(true);
  });

  it('warns about an unverified policy only once a policy was seen', () => {
    expect(isPolicyWarning({ kind: 'unverified', hadPolicy: true })).toBe(true);
    expect(isPolicyWarning({ kind: 'unverified', hadPolicy: false })).toBe(false);
  });

  it('does not warn for normal outcomes', () => {
    const normal: PolicyOutcome[] = [
      { kind: 'none' },
      { kind: 'unchanged' },
      { kind: 'applied', strict: true, patch: { policyVersion: 1 } },
    ];
    for (const outcome of normal) {
      expect(isPolicyWarning(outcome)).toBe(false);
    }
  });
});
