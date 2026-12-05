/**
 * Auth helpers for Edge Functions (JWT service_role + secrets)
 */

import { createClient, type User } from 'npm:@supabase/supabase-js@2.58.0';

export function getProjectRefFromSupabaseUrl(url: string): string | null {
  const match = url.match(/https:\/\/([^.]+)\.supabase\.co/);
  return match?.[1] ?? null;
}

/** Length-independent equality for secrets and tokens. */
export function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  const length = Math.max(left.length, right.length, 1);
  let mismatch = left.length === right.length ? 0 : 1;
  for (let i = 0; i < length; i++) {
    mismatch |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return mismatch === 0;
}

function base64UrlToBytes(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type JwtHeader = { alg?: string; kid?: string };
type JwtClaims = { role?: string; ref?: string; iss?: string; exp?: number };
type PublicJwk = JsonWebKey & { kid?: string; alg?: string };

const JWKS_TTL_MS = 10 * 60 * 1000;
let jwksCache: { fetchedAt: number; keys: PublicJwk[] } | null = null;

function jwtSecret(): string {
  return (Deno.env.get('SUPABASE_JWT_SECRET') ?? Deno.env.get('JWT_SECRET') ?? '').trim();
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function claimsAccepted(payload: JwtClaims, projectRef?: string | null): boolean {
  if (payload.role !== 'service_role') return false;
  if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return false;
  if (!projectRef) return true;
  return payload.ref === projectRef || (payload.iss ?? '').includes(projectRef);
}

async function verifyHs256(
  headerPart: string,
  payloadPart: string,
  signaturePart: string,
  secret: string
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signature = base64UrlToBytes(signaturePart);
  return crypto.subtle.verify('HMAC', key, toArrayBuffer(signature), toArrayBuffer(data));
}

/** Test hook. Production callers leave the cache to expire on its own. */
export function clearServiceRoleJwksCache(): void {
  jwksCache = null;
}

async function loadProjectJwks(): Promise<PublicJwk[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;

  const supabaseUrl = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '');
  if (!supabaseUrl) return [];

  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const response = await fetch(`${supabaseUrl}/auth/v1/.well-known/jwks.json`, {
    headers: anonKey ? { apikey: anonKey } : {},
  });
  if (!response.ok) return [];

  const body = (await response.json()) as { keys?: PublicJwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache = { fetchedAt: Date.now(), keys };
  return keys;
}

async function verifyEs256(
  header: JwtHeader,
  headerPart: string,
  payloadPart: string,
  signaturePart: string
): Promise<boolean> {
  const keys = await loadProjectJwks();
  const candidates = keys.filter(key => {
    const alg = (key.alg ?? 'ES256').toUpperCase();
    if (alg !== 'ES256' && key.kty !== 'EC') return false;
    return !header.kid || !key.kid || key.kid === header.kid;
  });

  const data = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signature = base64UrlToBytes(signaturePart);
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { ...jwk, key_ops: ['verify'], ext: true },
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
      const valid = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        toArrayBuffer(signature),
        toArrayBuffer(data)
      );
      if (valid) return true;
    } catch {
      // Try the next published key.
    }
  }
  return false;
}

/**
 * Accepts a service_role JWT only after signature verification.
 * HS256 uses SUPABASE_JWT_SECRET when the project still has a legacy secret.
 * ES256 uses the public JWKS of the project (current Supabase signing keys).
 * Callers must also accept an exact match of SUPABASE_SERVICE_ROLE_KEY.
 */
export async function isServiceRoleJwt(
  token: string,
  projectRef?: string | null
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) return false;

  let header: JwtHeader;
  let payload: JwtClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerPart))) as JwtHeader;
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadPart))) as JwtClaims;
  } catch {
    return false;
  }

  if (!claimsAccepted(payload, projectRef)) return false;

  try {
    if (header.alg === 'HS256') {
      const secret = jwtSecret();
      if (!secret) return false;
      return await verifyHs256(headerPart, payloadPart, signaturePart, secret);
    }
    if (header.alg === 'ES256') {
      return await verifyEs256(header, headerPart, payloadPart, signaturePart);
    }
    return false;
  } catch {
    return false;
  }
}

export interface EdgeAuthResult {
  authorized: boolean;
  isInternalCall: boolean;
  token: string;
}

/** Fail-closed auth: internal secret, exact service key, or signed service_role JWT. */
export async function authorizeEdgeCronOrService(
  req: Request,
  options: {
    internalSecret?: string;
    serviceRoleKey: string;
    projectRef?: string | null;
  }
): Promise<EdgeAuthResult> {
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const headerInternal = req.headers.get('x-internal-secret')?.trim() ?? '';
  const expectedInternal = options.internalSecret?.trim() ?? '';
  const serviceRoleKey = options.serviceRoleKey.trim();

  if (
    expectedInternal &&
    headerInternal &&
    constantTimeEquals(headerInternal, expectedInternal)
  ) {
    return { authorized: true, isInternalCall: true, token };
  }

  if (serviceRoleKey && token && constantTimeEquals(token, serviceRoleKey)) {
    return { authorized: true, isInternalCall: true, token };
  }

  if (token && (await isServiceRoleJwt(token, options.projectRef))) {
    return { authorized: true, isInternalCall: true, token };
  }

  return { authorized: false, isInternalCall: false, token };
}

/** Cron / internal jobs: EDGE_INTERNAL_SECRET, CRON_SECRET, or signed service_role JWT. */
export async function requireCronOrInternalAuth(
  req: Request,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const projectRef = getProjectRefFromSupabaseUrl(Deno.env.get('SUPABASE_URL') ?? '');
  const internalSecret = Deno.env.get('EDGE_INTERNAL_SECRET')?.trim() ?? '';
  const cronHeader = req.headers.get('x-cron-secret')?.trim() ?? '';
  const expectedCron = Deno.env.get('CRON_SECRET')?.trim() ?? '';

  const auth = await authorizeEdgeCronOrService(req, {
    internalSecret,
    serviceRoleKey,
    projectRef,
  });

  if (auth.authorized) return null;
  if (expectedCron && cronHeader && constantTimeEquals(cronHeader, expectedCron)) return null;

  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** Authenticated seller/buyer endpoints (AI, SEO inspect, FedEx rates). */
export async function requireAuthenticatedUser(
  req: Request,
  corsHeaders: Record<string, string>
): Promise<{ user: User; authHeader: string } | Response> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.toLowerCase().startsWith('bearer ')) {
    return new Response(JSON.stringify({ error: 'Connexion requise' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const authClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: authData, error: authError } = await authClient.auth.getUser();
  if (authError || !authData?.user) {
    return new Response(JSON.stringify({ error: 'Session invalide ou expirée' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  return { user: authData.user, authHeader };
}
