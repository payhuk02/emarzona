/**
 * Edge Function: Rate Limiter
 * Fail-closed for payment/checkout when the log store is unavailable.
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.58.0';
import {
  enforceRateLimit,
  getClientIp,
  isFailClosedEndpoint,
  RATE_LIMIT_PRESETS,
  AUTH_ACTION_PRESETS,
  buildAuthRateLimitEndpoint,
} from '../_shared/rate-limit.ts';
import {
  constantTimeEquals,
  getProjectRefFromSupabaseUrl,
  isServiceRoleJwt,
} from '../_shared/edge-auth-utils.ts';
import { createSupabaseUserClient } from '../_shared/supabase-admin.ts';
import { buildCorsHeaders } from '../_shared/cors.ts';

async function authorizeRateLimitRequest(req: Request): Promise<boolean> {
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')?.trim() ?? '';
  const apikey = req.headers.get('apikey')?.trim() ?? '';
  if (apikey && anonKey && constantTimeEquals(apikey, anonKey)) {
    return true;
  }

  const authHeader = req.headers.get('authorization');
  if (!authHeader?.toLowerCase().startsWith('bearer ')) {
    return false;
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const internalSecret = Deno.env.get('EDGE_INTERNAL_SECRET')?.trim() ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const projectRef = getProjectRefFromSupabaseUrl(Deno.env.get('SUPABASE_URL') ?? '');

  if (internalSecret && token && constantTimeEquals(token, internalSecret)) return true;
  if (serviceKey && token && constantTimeEquals(token, serviceKey)) return true;
  if (await isServiceRoleJwt(token, projectRef)) return true;
  if (anonKey && token && constantTimeEquals(token, anonKey)) return true;

  try {
    const userClient = createSupabaseUserClient(authHeader);
    const {
      data: { user },
      error,
    } = await userClient.auth.getUser(token);
    return !error && !!user;
  } catch {
    return false;
  }
}

serve(async req => {
  const corsHeaders = buildCorsHeaders(req.headers.get('origin'));

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 200,
      headers: corsHeaders,
    });
  }

  let endpoint = 'default';

  try {
    const authorized = await authorizeRateLimitRequest(req);
    if (!authorized) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    const body = await req.json();
    endpoint = body.endpoint ?? 'default';
    const authAction = typeof body.authAction === 'string' ? body.authAction : undefined;
    const authIdentifier = typeof body.identifier === 'string' ? body.identifier : undefined;
    const ip = getClientIp(req);

    let config = RATE_LIMIT_PRESETS[endpoint] || RATE_LIMIT_PRESETS.default;
    let rateLimitKey = endpoint;
    let scopeByEndpointOnly = false;

    if (authAction && authIdentifier) {
      config = AUTH_ACTION_PRESETS[authAction] || RATE_LIMIT_PRESETS.auth;
      // IP is part of the bucket so one caller cannot exhaust another person's quota.
      rateLimitKey = buildAuthRateLimitEndpoint(authAction, `${ip}|${authIdentifier}`);
      scopeByEndpointOnly = true;
    }

    const result = await enforceRateLimit(supabase, ip, rateLimitKey, config, undefined, {
      scopeByEndpointOnly,
    });

    const headers = {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'X-RateLimit-Limit': config.maxRequests.toString(),
      'X-RateLimit-Remaining': result.remaining.toString(),
      'X-RateLimit-Reset': result.resetAt.toISOString(),
    };

    if (!result.allowed) {
      const status = result.degraded && isFailClosedEndpoint(endpoint) ? 503 : 429;
      return new Response(
        JSON.stringify({
          error: status === 503 ? 'Rate limit service unavailable' : 'Rate limit exceeded',
          message:
            status === 503
              ? 'Payment protection is temporarily unavailable. Please try again shortly.'
              : `Too many requests. Please try again in ${config.windowSeconds} seconds.`,
          resetAt: result.resetAt,
          degraded: result.degraded ?? false,
        }),
        { status, headers }
      );
    }

    return new Response(
      JSON.stringify({
        allowed: true,
        remaining: result.remaining,
        resetAt: result.resetAt,
        limit: config.maxRequests,
      }),
      { status: 200, headers }
    );
  } catch (error) {
    console.error('Rate limiter error:', error);
    const failClosed = isFailClosedEndpoint(endpoint);
    const status = failClosed ? 503 : 500;
    return new Response(
      JSON.stringify({
        error: failClosed ? 'Rate limit service unavailable' : 'Internal server error',
        message: failClosed
          ? 'Payment protection is temporarily unavailable. Please try again shortly.'
          : undefined,
        degraded: failClosed,
      }),
      { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
