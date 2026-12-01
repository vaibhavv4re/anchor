// supabase/functions/pin-login/index.ts
//
// Server-side PIN authentication. The service-role credential and JWT signing
// secret remain server-side. Client applications call this function only when
// AUTH_MODE=server.
//
// Required Edge Function secrets:
//   JWT_SECRET          - signing secret compatible with this project's legacy
//                         HS256 JWT validation configuration.
//   SUPERADMIN_PIN      - six-digit break-glass superadmin PIN.
//   TENANT_ADMIN_PIN    - six-digit tenant-admin bootstrap PIN.
//
// No privileged PIN defaults are embedded in source. Missing configuration
// fails closed. Never put these values in a client file or commit an env file.
//
// For local development, use an ignored env file with:
//   supabase functions serve pin-login --env-file supabase/functions/.env.local
//
// Production deployment and secret configuration are separate release steps.

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

const ALLOWED = '*';
const JWT_TTL_SECONDS = 60 * 60 * 8;

const attempts = new Map<string, { count: number; resetAt: number }>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now > rec.resetAt) {
    attempts.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  rec.count += 1;
  return rec.count > 10;
}

function cors(): HeadersInit {
  return {
    'Access-Control-Allow-Origin': ALLOWED,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };
}

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(), 'Content-Type': 'application/json' }
  });
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}

async function signJwt(claims: Record<string, unknown>, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = b64url(enc.encode(JSON.stringify(header)));
  const encodedPayload = b64url(enc.encode(JSON.stringify(claims)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(signingInput)));
  return `${signingInput}.${b64url(sig)}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors() });
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const jwtSecret = Deno.env.get('JWT_SECRET') || Deno.env.get('SUPABASE_JWT_SECRET');
  const superadminPin = Deno.env.get('SUPERADMIN_PIN');
  const tenantAdminPin = Deno.env.get('TENANT_ADMIN_PIN');

  if (!supabaseUrl || !serviceKey || !jwtSecret || !superadminPin || !tenantAdminPin) {
    console.error('[pin-login] Required authentication configuration is missing.');
    return json({ error: 'AUTH_CONFIG_MISSING' }, 500);
  }
  if (!/^\\d{6}$/.test(superadminPin) || !/^\\d{6}$/.test(tenantAdminPin) || superadminPin === tenantAdminPin) {
    console.error('[pin-login] Privileged PIN configuration is invalid.');
    return json({ error: 'AUTH_CONFIG_INVALID' }, 500);
  }

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (rateLimited(ip)) return json({ error: 'RATE_LIMITED' }, 429);

  let pin = '';
  let deviceId = 'LOCAL-POS-01';
  try {
    const body = await req.json();
    pin = String(body.pin || '').trim();
    deviceId = String(body.deviceId || deviceId);
  } catch {
    return json({ error: 'INVALID_PIN' }, 401);
  }

  if (!/^\\d{6}$/.test(pin)) return json({ error: 'INVALID_PIN' }, 401);

  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json'
  };
  const now = Math.floor(Date.now() / 1000);
  let claims: Record<string, unknown> | null = null;

  if (pin === superadminPin) {
    claims = {
      sub: 'id-superadmin',
      tenant_id: 'system',
      role_id: 'role-superadmin',
      workspace: 'superadmin'
    };
  } else if (pin === tenantAdminPin) {
    // The bootstrap PIN is intentionally limited to a single-tenant install.
    // Never silently grant the first tenant's admin role in a multi-tenant DB.
    const tenantResponse = await fetch(
      `${supabaseUrl}/rest/v1/tenants?select=tenant_id,admin_name&limit=2`,
      { headers }
    );
    if (!tenantResponse.ok) {
      console.error('[pin-login] Tenant lookup failed:', tenantResponse.status);
      return json({ error: 'AUTH_BACKEND_UNAVAILABLE' }, 503);
    }
    const tenants = await tenantResponse.json();
    if (!Array.isArray(tenants) || tenants.length !== 1 || !tenants[0].tenant_id) {
      console.error('[pin-login] Tenant admin bootstrap requires exactly one tenant.');
      return json({ error: 'TENANT_ADMIN_BOOTSTRAP_NOT_AVAILABLE' }, 403);
    }
    claims = {
      sub: 'tenant-admin-bootstrap',
      tenant_id: tenants[0].tenant_id,
      role_id: 'role-admin',
      workspace: 'admin'
    };
  } else {
    const hash = await sha256Hex(pin);
    const identityResponse = await fetch(
      `${supabaseUrl}/rest/v1/identities?pin_hash=eq.${hash}&status=eq.ACTIVE&select=*`,
      { headers }
    );
    if (!identityResponse.ok) {
      console.error('[pin-login] Identity lookup failed:', identityResponse.status);
      return json({ error: 'AUTH_BACKEND_UNAVAILABLE' }, 503);
    }
    const identities = await identityResponse.json();

    if (Array.isArray(identities) && identities.length > 1) {
      // A PIN must resolve to exactly one active identity. Selecting the first
      // row makes duplicate hashes an account-takeover / tenant-confusion risk.
      console.error('[pin-login] Ambiguous PIN: multiple active identities matched.');
      return json({ error: 'AUTH_IDENTITY_AMBIGUOUS' }, 403);
    }

    if (Array.isArray(identities) && identities.length === 1) {
      const identity = identities[0];
      if (!identity.id || !identity.tenant_id) {
        console.error('[pin-login] Identity is missing its id or tenant scope.');
        return json({ error: 'AUTH_IDENTITY_INVALID' }, 403);
      }

      const employeeResponse = await fetch(
        `${supabaseUrl}/rest/v1/employees?identity_id=eq.${encodeURIComponent(identity.id)}&status=eq.ACTIVE&select=*`,
        { headers }
      );
      if (!employeeResponse.ok) {
        console.error('[pin-login] Employee lookup failed:', employeeResponse.status);
        return json({ error: 'AUTH_BACKEND_UNAVAILABLE' }, 503);
      }
      const employees = await employeeResponse.json();

      if (!Array.isArray(employees) || employees.length > 1) {
        console.error('[pin-login] Ambiguous identity-to-employee relationship.');
        return json({ error: 'AUTH_EMPLOYEE_AMBIGUOUS' }, 403);
      }

      const employee = employees[0] || null;
      if (employee && employee.tenant_id !== identity.tenant_id) {
        console.error('[pin-login] Identity and employee tenant scopes do not match.');
        return json({ error: 'AUTH_TENANT_MISMATCH' }, 403);
      }

      if (employee) {
        if (!employee.id || !employee.role_id || !employee.workspace_default) {
          console.error('[pin-login] Employee is missing required authorization attributes.');
          return json({ error: 'AUTH_EMPLOYEE_INVALID' }, 403);
        }
        claims = {
          sub: employee.id,
          tenant_id: employee.tenant_id,
          role_id: employee.role_id,
          workspace: employee.workspace_default
        };
      } else if (identity.tenant_id === 'system' && identity.id === 'id-superadmin') {
        claims = {
          sub: identity.id,
          tenant_id: 'system',
          role_id: 'role-superadmin',
          workspace: 'superadmin'
        };
      }
    }
  }

  if (!claims) return json({ error: 'INVALID_PIN' }, 401);

  const token = await signJwt(
    { ...claims, role: 'authenticated', aud: 'authenticated', iss: 'supabase', iat: now, exp: now + JWT_TTL_SECONDS },
    jwtSecret
  );

  return json({
    token,
    claims,
    deviceId,
    expiresAt: new Date((now + JWT_TTL_SECONDS) * 1000).toISOString()
  });
});
