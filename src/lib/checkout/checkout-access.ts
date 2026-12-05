/**
 * Guest checkout session helpers (Epic 1.4).
 * Orders receive a one-time `checkout_token` in metadata at insert time.
 */

const CHECKOUT_TOKEN_STORAGE_PREFIX = 'emz_checkout_token:';

export function rememberCheckoutToken(orderId: string, token: string): void {
  if (typeof sessionStorage === 'undefined' || !orderId || !token) return;
  sessionStorage.setItem(`${CHECKOUT_TOKEN_STORAGE_PREFIX}${orderId}`, token);
}

export function readRememberedCheckoutToken(orderId: string): string | undefined {
  if (typeof sessionStorage === 'undefined' || !orderId) return undefined;
  const value = sessionStorage.getItem(`${CHECKOUT_TOKEN_STORAGE_PREFIX}${orderId}`);
  return value && value.length > 0 ? value : undefined;
}

export function extractCheckoutToken(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }
  const token = (metadata as Record<string, unknown>).checkout_token;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export function withCheckoutTokenMetadata(
  metadata: Record<string, unknown> | undefined,
  checkoutToken?: string
): Record<string, unknown> {
  if (!checkoutToken) {
    return metadata ?? {};
  }
  return {
    ...(metadata ?? {}),
    checkout_token: checkoutToken,
  };
}
