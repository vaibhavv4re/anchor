// supabase/functions/staff-pin-reset/index.ts
//
// Authenticated staff credential mutation. The browser never receives a
// service-role credential and never writes identities.pin_hash directly.
// Supabase verifies the caller JWT at the function boundary; this handler also
// verifies the legacy HS256 signature so the role/tenant claims it consumes
// cannot be supplied by an untrusted request.
//
// Required Edge Function secrets:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   JWT_SECRET (same signing secret used by pin-login)
//
// Keep the function's platform JWT verification enabled.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

type Claims = {
  sub?: string;
  tenant_id?: string;
  role_id?: string;
  role?: string;
  aud?: string;
  iss?: string;
  exp?: number;
};

const corsHeaders: HeadersInit = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const attempts = new Map<string, { count: number; resetAt: number }>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now > entry.resetAt) {
    attempts.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 20;
}

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function decodeJsonPart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

async function verifyCaller(req: Request, secret: string): Promise<Claims | null> {
  const authorization = req.headers.get('authorization') || '';
  const match = /^Bearer\s+([A-Za-z0-9._-]+)$/.exec(authorization);
  if (!match) return null;

  const parts = match[1].split('.');
  if (parts.length !== 3) return null;

  try {
    const header = decodeJsonPart<{ alg?: string; typ?: string }>(parts[0]);
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;

    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
    );
    const valid = await crypto.subtle.verify(
      'HMAC', key, decodeBase64Url(parts[2]),
      new TextEncoder().encode(parts[0] + '.' + parts[1])
    );
    if (!valid) return null;

    const claims = decodeJsonPart<Claims>(parts[1]);
    const now = Math.floor(Date.now() / 1000);
    if (
      claims.iss !== 'supabase' ||
      claims.aud !== 'authenticated' ||
      !claims.exp || claims.exp <= now ||
      !claims.sub || !claims.tenant_id || !claims.role_id ||
      claims.role !== 'authenticated'
    ) return null;
    return claims;
  } catch {
    return null;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function rest<T>(
  url: string,
  serviceKey: string,
  init: RequestInit = {}
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(init.headers || {})
    }
  });
  const raw = await response.text();
  let data: T | null = null;
  if (raw) {
    try { data = JSON.parse(raw) as T; } catch { /* keep null; do not echo DB errors */ }
  }
  return { ok: response.ok, status: response.status, data };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const jwtSecret = Deno.env.get('JWT_SECRET') || Deno.env.get('SUPABASE_JWT_SECRET');
  if (!supabaseUrl || !serviceKey || !jwtSecret) {
    console.error('[staff-pin-reset] Required server configuration is missing.');
    return json({ error: 'SERVICE_UNAVAILABLE' }, 503);
  }

  const claims = await verifyCaller(req, jwtSecret);
  if (!claims) return json({ error: 'UNAUTHENTICATED' }, 401);

  const allowedRoles = new Set(['role-manager', 'role-admin', 'role-owner', 'role-superadmin']);
  if (!allowedRoles.has(claims.role_id || '')) return json({ error: 'FORBIDDEN' }, 403);

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (rateLimited(`${claims.sub}:${ip}`)) return json({ error: 'RATE_LIMITED' }, 429);

  let identityId = '';
  let newPin = '';
  try {
    const body = await req.json();
    identityId = String(body.identityId || '').trim();
    newPin = String(body.newPin || '').trim();
  } catch {
    return json({ error: 'INVALID_REQUEST' }, 400);
  }
  if (!identityId || identityId.length > 128 || !/^\d{6}$/.test(newPin)) {
    return json({ error: 'INVALID_REQUEST', message: 'Provide a staff identity and a six-digit PIN.' }, 400);
  }

  const base = supabaseUrl.replace(/\/+$/, '');
  const actorRole = claims.role_id || '';
  const isSuperadmin = actorRole === 'role-superadmin' && claims.tenant_id === 'system';
  // The currently deployed pin-login issues the tenant bootstrap/admin token
  // with sub equal to tenant_id (not the newer branch's
  // "tenant-admin-bootstrap" marker). Treat that exact signed claim shape as
  // a tenant-admin principal, but confirm the tenant still exists.
  const isTenantAdminPrincipal = actorRole === 'role-admin' &&
    claims.tenant_id !== 'system' && claims.sub === claims.tenant_id;

  if (isTenantAdminPrincipal) {
    const tenantLookup = await rest<Array<{ tenant_id: string }>>(
      `${base}/rest/v1/tenants?tenant_id=eq.${encodeURIComponent(claims.tenant_id || '')}&select=tenant_id&limit=1`,
      serviceKey
    );
    if (!tenantLookup.ok || !tenantLookup.data?.length) {
      return json({ error: 'FORBIDDEN', message: 'Tenant administrator access is no longer active.' }, 403);
    }
  }

  // Re-check employee status and role on every sensitive operation. This
  // prevents a stale eight-hour JWT from retaining reset privileges after the
  // caller has been disabled or demoted.
  if (!isSuperadmin && !isTenantAdminPrincipal && claims.sub !== 'tenant-admin-bootstrap') {
    const actorLookup = await rest<Array<{ id: string; tenant_id: string; role_id: string; status: string }>>(
      `${base}/rest/v1/employees?id=eq.${encodeURIComponent(claims.sub || '')}&tenant_id=eq.${encodeURIComponent(claims.tenant_id || '')}&select=id,tenant_id,role_id,status&limit=1`,
      serviceKey
    );
    const actor = actorLookup.data?.[0];
    if (!actorLookup.ok || !actor || actor.status !== 'ACTIVE' || actor.role_id !== actorRole) {
      return json({ error: 'FORBIDDEN', message: 'Your staff access is no longer active.' }, 403);
    }
  }

  // Resolve the target through its linked employee row. This establishes the
  // tenant boundary and gives us the target role for hierarchy enforcement.
  const targetLookup = await rest<Array<{ id: string; tenant_id: string; status: string }>>(
    `${base}/rest/v1/identities?id=eq.${encodeURIComponent(identityId)}&select=id,tenant_id,status&limit=1`,
    serviceKey
  );
  const targetIdentity = targetLookup.data?.[0];
  if (!targetLookup.ok || !targetIdentity || targetIdentity.status !== 'ACTIVE') {
    return json({ error: 'STAFF_NOT_FOUND' }, 404);
  }

  const employeeLookup = await rest<Array<{ id: string; tenant_id: string; role_id: string; status: string }>>(
    `${base}/rest/v1/employees?identity_id=eq.${encodeURIComponent(identityId)}&select=id,tenant_id,role_id,status&limit=1`,
    serviceKey
  );
  const targetEmployee = employeeLookup.data?.[0];
  if (!employeeLookup.ok || !targetEmployee || targetEmployee.status !== 'ACTIVE') {
    return json({ error: 'STAFF_NOT_FOUND' }, 404);
  }

  if (!isSuperadmin && (
    targetIdentity.tenant_id !== claims.tenant_id ||
    targetEmployee.tenant_id !== claims.tenant_id
  )) return json({ error: 'FORBIDDEN' }, 403);

  // Enforce a strict role hierarchy: a caller may reset credentials only
  // below their own privilege level. Equal-level peers and higher roles are
  // protected from lateral privilege takeover.
  const roleRank: Record<string, number> = {
    'role-waiter': 0,
    'role-bartender': 0,
    'role-cashier': 0,
    'role-chef': 0,
    'role-ca': 0,
    'role-inventory': 0,
    'role-inventory-manager': 0,
    'role-manager': 1,
    'role-retail-manager': 1,
    'role-admin': 2,
    'role-owner': 3,
    'role-superadmin': 4
  };
  const actorRank = roleRank[actorRole] ?? -1;
  // Unknown roles are denied rather than implicitly treated as junior staff.
  const targetRank = roleRank[targetEmployee.role_id] ?? Number.POSITIVE_INFINITY;
  if (!isSuperadmin && (actorRank < 0 || targetRank >= actorRank)) {
    return json({ error: 'FORBIDDEN', message: 'You can reset PINs only for staff below your role level.' }, 403);
  }

  const pinHash = await sha256Hex(newPin);
  const update = await rest<Array<{ id: string }>>(
    `${base}/rest/v1/identities?id=eq.${encodeURIComponent(identityId)}&tenant_id=eq.${encodeURIComponent(targetIdentity.tenant_id)}&select=id`,
    serviceKey,
    { method: 'PATCH', body: JSON.stringify({ pin_hash: pinHash }) }
  );
  if (!update.ok || !update.data?.length) {
    console.error('[staff-pin-reset] Credential update failed:', update.status);
    return json({ error: 'PIN_UPDATE_FAILED' }, 500);
  }

  return json({ success: true, identityId });
});
