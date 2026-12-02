import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [authEngine, pinLogin, smokeTest] = await Promise.all([
  readFile(new URL('../businessos/platform/authentication/authEngine.js', import.meta.url), 'utf8'),
  readFile(new URL('../supabase/functions/pin-login/index.ts', import.meta.url), 'utf8'),
  readFile(new URL('../scratch/validate_manager_pin_login.js', import.meta.url), 'utf8')
]);

test('server auth rejects incomplete claims before storing the access token', () => {
  const guard = authEngine.indexOf('!data.token');
  const tokenWrite = authEngine.indexOf('runtimeConfig.setAccessToken(data.token)');
  assert.notEqual(guard, -1, 'missing server-claim guard');
  assert.notEqual(tokenWrite, -1, 'missing access-token write');
  assert.ok(guard < tokenWrite, 'claims must be validated before token persistence');
  for (const claim of ['claims.sub', 'claims.tenant_id', 'claims.role_id', 'claims.workspace']) {
    assert.ok(authEngine.includes(claim), `missing required claim check: ${claim}`);
  }
  assert.match(authEngine, /claims\.role_id\s*===\s*['"]role-superadmin['"]\s*&&\s*claims\.tenant_id\s*!==\s*['"]system['"]/);
});

test('server auth does not persist plaintext PIN in the session object', () => {
  const sessionStart = authEngine.indexOf('const session = {', authEngine.indexOf('async authenticate('));
  const sessionEnd = authEngine.indexOf('\n    };', sessionStart);
  assert.ok(sessionStart >= 0 && sessionEnd > sessionStart, 'could not locate local session object');
  const sessionSource = authEngine.slice(sessionStart, sessionEnd);
  assert.doesNotMatch(sessionSource, /\bpin\s*:/, 'plaintext PIN must not be included in session');
  assert.match(authEngine, /Never persist plaintext credentials in the session\/localStorage/);
});

test('PIN login rejects duplicate active identities for one PIN hash', () => {
  assert.match(pinLogin, /identities\.length\s*>\s*1/);
  assert.match(pinLogin, /AUTH_IDENTITY_AMBIGUOUS/);
  assert.match(pinLogin, /identities\.length\s*===\s*1/);
});

test('PIN login requires an identity ID and tenant scope', () => {
  assert.match(pinLogin, /!identity\.id\s*\|\|\s*!identity\.tenant_id/);
  assert.match(pinLogin, /AUTH_IDENTITY_INVALID/);
});

test('PIN login rejects ambiguous identity-to-employee links', () => {
  assert.match(pinLogin, /employees\.length\s*>\s*1/);
  assert.match(pinLogin, /AUTH_EMPLOYEE_AMBIGUOUS/);
});

test('PIN login rejects identity and employee tenant mismatches', () => {
  assert.match(pinLogin, /employee\.tenant_id\s*!==\s*identity\.tenant_id/);
  assert.match(pinLogin, /AUTH_TENANT_MISMATCH/);
});

test('PIN login does not synthesize tenant, role, or workspace defaults for employees', () => {
  assert.match(pinLogin, /tenant_id:\s*employee\.tenant_id\s*,/);
  assert.match(pinLogin, /role_id:\s*employee\.role_id\s*,/);
  assert.match(pinLogin, /workspace:\s*employee\.workspace_default\s*[,}]/);
  assert.doesNotMatch(pinLogin, /employee\.tenant_id\s*\|\|\s*identity\.tenant_id/);
  assert.doesNotMatch(pinLogin, /employee\.role_id\s*\|\|\s*['"]role-waiter['"]/);
  assert.doesNotMatch(pinLogin, /employee\.workspace_default\s*\|\|\s*['"]waiter['"]/);
});

test('superadmin identity exception is restricted to the explicit system identity', () => {
  assert.match(pinLogin, /identity\.tenant_id\s*===\s*['"]system['"]\s*&&\s*identity\.id\s*===\s*['"]id-superadmin['"]/);
});

test('PIN login requires explicit privileged PIN and JWT secrets with no embedded defaults', () => {
  for (const secret of ['JWT_SECRET', 'SUPERADMIN_PIN', 'TENANT_ADMIN_PIN']) {
    assert.ok(pinLogin.includes(secret), `missing required secret: ${secret}`);
  }
  assert.match(pinLogin, /if\s*\(!supabaseUrl\s*\|\|\s*!serviceKey\s*\|\|\s*!jwtSecret\s*\|\|\s*!superadminPin\s*\|\|\s*!tenantAdminPin\)/);
  assert.doesNotMatch(pinLogin, /SUPERADMIN_PIN\s*\|\|\s*['"]\d{6}['"]/);
  assert.doesNotMatch(pinLogin, /TENANT_ADMIN_PIN\s*\|\|\s*['"]\d{6}['"]/);
});

test('smoke test is safe by default and does not embed production credentials', () => {
  assert.match(smokeTest, /process\.env\.SUPABASE_URL/);
  assert.match(smokeTest, /process\.env\.SUPABASE_ANON_KEY/);
  assert.match(smokeTest, /process\.env\.PIN_LOGIN_TEST_PIN/);
  assert.match(smokeTest, /ALLOW_PRODUCTION_AUTH_TEST/);
  assert.match(smokeTest, /CONFIRM_PRODUCTION_AUTH_TEST/);
  assert.doesNotMatch(smokeTest, /eyJ[A-Za-z0-9_-]{20,}\./, 'must not embed a JWT-like anon key');
  assert.doesNotMatch(smokeTest, /123456/);
  assert.doesNotMatch(smokeTest, /console\.log\([^\n]*\bPIN=/);
});
