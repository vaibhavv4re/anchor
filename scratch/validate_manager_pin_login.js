/**
 * Explicitly opt-in PIN-login smoke test.
 *
 * Safe by default: requires a caller-supplied PIN and Supabase URL/key, and
 * refuses production hosts unless a second explicit confirmation is supplied.
 * Never prints the submitted PIN, its hash, the anon key, or the returned JWT.
 *
 * Local example (PowerShell):
 *   $env:SUPABASE_URL = "http://127.0.0.1:54321"
 *   $env:SUPABASE_ANON_KEY = "<local-anon-key>"
 *   $env:PIN_LOGIN_TEST_PIN = "<six-digit-test-pin>"
 *   node scratch/validate_manager_pin_login.js
 *
 * Production use additionally requires:
 *   $env:ALLOW_PRODUCTION_AUTH_TEST = "true"
 *   $env:CONFIRM_PRODUCTION_AUTH_TEST = "I_UNDERSTAND_THIS_CALLS_PRODUCTION"
 *
 * Prefer local/staging. Do not use employee or privileged production PINs for
 * routine verification.
 */
const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\\/+$/, '');
const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
const pin = String(process.env.PIN_LOGIN_TEST_PIN || '').trim();

if (!supabaseUrl || !anonKey || !/^\\d{6}$/.test(pin)) {
  console.error('Refusing to run: set SUPABASE_URL, SUPABASE_ANON_KEY, and PIN_LOGIN_TEST_PIN (six digits).');
  process.exit(2);
}

let parsedUrl;
try {
  parsedUrl = new URL(supabaseUrl);
} catch {
  console.error('Refusing to run: SUPABASE_URL is not a valid URL.');
  process.exit(2);
}

const isLocal = ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname);
const productionConfirmed =
  process.env.ALLOW_PRODUCTION_AUTH_TEST === 'true' &&
  process.env.CONFIRM_PRODUCTION_AUTH_TEST === 'I_UNDERSTAND_THIS_CALLS_PRODUCTION';

if (!isLocal && !productionConfirmed) {
  console.error('Refusing non-local Supabase target. Use local/staging, or explicitly set both production confirmation variables.');
  process.exit(2);
}

console.log(`PIN-login smoke test target: ${parsedUrl.origin}`);
console.log('Calling pin-login; submitted credentials and tokens will not be printed.');

const response = await fetch(`${supabaseUrl}/functions/v1/pin-login`, {
  method: 'POST',
  headers: { apikey: anonKey, 'Content-Type': 'application/json' },
  body: JSON.stringify({ pin, deviceId: 'PIN-LOGIN-SMOKE-TEST' })
});

let payload = {};
try { payload = await response.json(); } catch { /* report status only */ }

console.log(`HTTP ${response.status} ${response.statusText}`);
if (response.ok) {
  const claims = payload.claims || {};
  console.log('Returned claims:', JSON.stringify({
    tenant_id: claims.tenant_id,
    role_id: claims.role_id,
    workspace: claims.workspace
  }));
  console.log('RESULT: PIN-login accepted the supplied credential.');
} else {
  console.log('Error code:', String(payload.error || 'UNKNOWN'));
  console.log('RESULT: PIN-login rejected the supplied credential or could not complete the request.');
}
