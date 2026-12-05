import { assertEquals } from 'https://deno.land/std@0.168.0/testing/asserts.ts';
import {
  clearServiceRoleJwksCache,
  constantTimeEquals,
  isServiceRoleJwt,
} from '../edge-auth-utils.ts';

function base64Url(value: string): string {
  return btoa(value).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function signHs256(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64Url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${header}.${body}`)
  );
  const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

Deno.test('constantTimeEquals matches equal strings only', () => {
  assertEquals(constantTimeEquals('secret', 'secret'), true);
  assertEquals(constantTimeEquals('secret', 'secreT'), false);
  assertEquals(constantTimeEquals('secret', 'secret-longer'), false);
  assertEquals(constantTimeEquals('', ''), true);
});

Deno.test('isServiceRoleJwt rejects an unsigned service_role payload', async () => {
  Deno.env.set('SUPABASE_JWT_SECRET', 'unit-test-jwt-secret-unit-test');
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({ role: 'service_role', ref: 'hbdnzajbyjakdhuavrvb' })
  );
  const forged = `${header}.${payload}.not-a-signature`;
  assertEquals(await isServiceRoleJwt(forged, 'hbdnzajbyjakdhuavrvb'), false);
  Deno.env.delete('SUPABASE_JWT_SECRET');
});

Deno.test('isServiceRoleJwt accepts a signed service_role token', async () => {
  const secret = 'unit-test-jwt-secret-unit-test';
  Deno.env.set('SUPABASE_JWT_SECRET', secret);
  const token = await signHs256(
    { role: 'service_role', ref: 'hbdnzajbyjakdhuavrvb', exp: Math.floor(Date.now() / 1000) + 60 },
    secret
  );
  assertEquals(await isServiceRoleJwt(token, 'hbdnzajbyjakdhuavrvb'), true);
  assertEquals(await isServiceRoleJwt(token, 'other-project'), false);
  Deno.env.delete('SUPABASE_JWT_SECRET');
});

Deno.test('isServiceRoleJwt accepts an ES256 token signed by the project JWKS', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  jwk.kid = 'test-kid';
  jwk.alg = 'ES256';
  const header = base64Url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'test-kid' }));
  const body = base64Url(
    JSON.stringify({
      role: 'service_role',
      ref: 'hbdnzajbyjakdhuavrvb',
      exp: Math.floor(Date.now() / 1000) + 60,
    })
  );
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    new TextEncoder().encode(`${header}.${body}`)
  );
  const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const token = `${header}.${body}.${sig}`;

  Deno.env.set('SUPABASE_URL', 'https://hbdnzajbyjakdhuavrvb.supabase.co');
  Deno.env.delete('SUPABASE_JWT_SECRET');
  clearServiceRoleJwksCache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(new Response(JSON.stringify({ keys: [jwk] })))) as typeof fetch;

  try {
    assertEquals(await isServiceRoleJwt(token, 'hbdnzajbyjakdhuavrvb'), true);
    assertEquals(await isServiceRoleJwt(token, 'other-project'), false);
  } finally {
    globalThis.fetch = originalFetch;
    clearServiceRoleJwksCache();
    Deno.env.delete('SUPABASE_URL');
  }
});

Deno.test('isServiceRoleJwt fails closed when the JWT secret is missing', async () => {
  Deno.env.delete('SUPABASE_JWT_SECRET');
  Deno.env.delete('JWT_SECRET');
  const token = await signHs256({ role: 'service_role', ref: 'hbdnzajbyjakdhuavrvb' }, 'unused');
  assertEquals(await isServiceRoleJwt(token, 'hbdnzajbyjakdhuavrvb'), false);
});
