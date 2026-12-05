import { describe, expect, it, vi } from 'vitest';
import {
  extractCheckoutToken,
  readRememberedCheckoutToken,
  rememberCheckoutToken,
  withCheckoutTokenMetadata,
} from '@/lib/checkout/checkout-access';

describe('checkout-access', () => {
  it('extracts checkout_token from metadata', () => {
    expect(extractCheckoutToken({ checkout_token: 'abc123' })).toBe('abc123');
  });

  it('returns undefined for invalid metadata', () => {
    expect(extractCheckoutToken(null)).toBeUndefined();
    expect(extractCheckoutToken({ checkout_token: '' })).toBeUndefined();
  });

  it('remembers a checkout token for the same browser session', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    });
    rememberCheckoutToken('order-1', 'tok-1');
    expect(readRememberedCheckoutToken('order-1')).toBe('tok-1');
    expect(readRememberedCheckoutToken('order-2')).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('merges checkout token into metadata', () => {
    expect(withCheckoutTokenMetadata({ foo: 'bar' }, 'tok')).toEqual({
      foo: 'bar',
      checkout_token: 'tok',
    });
  });
});
