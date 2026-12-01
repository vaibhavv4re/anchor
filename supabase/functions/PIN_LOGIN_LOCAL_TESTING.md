# Local PIN login testing

This workflow is for a local Supabase stack. It does not deploy or change the production Supabase project.

## 1. Start local Supabase

From the repository root:

```powershell
supabase start
```

Use the local API URL, local service-role key, and local JWT secret printed by the CLI. The local database must have the Anchor schema and a single test tenant. Do not point this workflow at the production database.

## 2. Create the local function env file

Copy `supabase/functions/.env.local.example` to `supabase/functions/.env.local`, then replace the two placeholders with the local service-role key and local project's legacy JWT secret.

The file is ignored by Git. Never commit it or paste its values into chat.

## 3. Serve the function

```powershell
supabase functions serve pin-login --env-file supabase/functions/.env.local
```

The function is available at `http://127.0.0.1:54321/functions/v1/pin-login`.

## 4. Test authenticated staff PIN reset

In a second terminal, serve the reset function with the same local secrets:

```powershell
supabase functions serve staff-pin-reset --env-file supabase/functions/.env.local
```

The app sends the signed-in session JWT in `Authorization`. The function verifies the JWT, re-checks that the caller is still active, enforces tenant isolation and role hierarchy, hashes the PIN server-side, and updates only the matching `identities.pin_hash` row using the server-only service-role credential.

Test with a Manager account:
- Reset a PIN for an active non-management employee in the same tenant (allowed).
- Try resetting another Manager, Admin, Owner, or Superadmin (denied).
- Try resetting an identity from another tenant (denied).
- Try with an expired, missing, or invalid session (denied).
- Confirm the old PIN no longer logs in and the new PIN does.
- Confirm no plaintext PIN is stored in either database table or local cache.

Do not grant `anon` UPDATE privileges on `public.identities`. The browser must not write credential hashes directly.

## 5. Point the local app at local Supabase

In the local, uncommitted `restaurantos/frontend/config/runtime-env.js`, set the local Supabase URL and local anon key, and set:

```js
AUTH_MODE: "server"
```

Preserve any other local edits. Do not commit local credentials.

## 6. Test both clients

In separate terminals, run:

```powershell
npm run dev
npm run desktop:dev
```

Test:
- Superadmin bootstrap PIN: the local value configured in `SUPERADMIN_PIN`
- Tenant-admin bootstrap PIN: the local value configured in `TENANT_ADMIN_PIN`
- A valid employee PIN from the local test database
- An invalid PIN
- Missing or malformed function secrets (must fail closed)
- Tenant-admin PIN when there are zero or multiple tenants (must be denied)

The tenant-admin bootstrap PIN is intentionally enabled only when exactly one tenant exists. A multi-tenant installation must use tenant-specific identities or a redesigned tenant selection flow rather than granting the first tenant.

## Production promotion (separate approval)

After local tests pass, promote the reviewed auth commits to the shared production-bound branch, configure production Edge Function secrets through the Supabase Dashboard or CLI, deploy the function, and then deploy the web client. Publish the Electron installer separately. None of those production steps are performed by this local test workflow.
