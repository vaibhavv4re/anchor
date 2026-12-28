-- Supabase-authoritative order lifecycle.
-- Additive only: existing order rows and embedded ticket payloads are preserved.
-- This migration is intentionally NOT applied to production from this branch.

alter table public.orders
  add column if not exists operation_id text,
  add column if not exists version integer not null default 1;

create unique index if not exists orders_tenant_operation_id_uq
  on public.orders (tenant_id, operation_id)
  where operation_id is not null;

-- The legacy standalone tickets table is not the active ticket store (tickets
-- currently live inside orders.data.tickets), but its old anon-wide policy is
-- unsafe. Keep it tenant-scoped for authenticated clients before it is used.
alter table public.tickets enable row level security;
drop policy if exists "Anon Full Access" on public.tickets;
drop policy if exists tenant_isolation_tickets on public.tickets;
create policy tenant_isolation_tickets
  on public.tickets
  for all
  to authenticated
  using (tenant_id = public.jwt_tenant_id())
  with check (tenant_id = public.jwt_tenant_id());
revoke all on table public.tickets from public, anon;
grant select, insert, update, delete on table public.tickets to authenticated;

create or replace function public.rpc_anchor_create_order(
  p_tenant_id text,
  p_order jsonb,
  p_operation_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_year text := pg_catalog.to_char(pg_catalog.now() at time zone 'Asia/Kolkata', 'YYYY');
  v_order_id text;
  v_order_number text;
  v_next bigint;
  v_row public.orders%rowtype;
  v_existing public.orders%rowtype;
  v_fingerprint text;
  v_data jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_order is null or pg_catalog.jsonb_typeof(p_order) <> 'object'
     or pg_catalog.jsonb_typeof(coalesce(p_order -> 'items', '[]'::jsonb)) <> 'array'
     or p_operation_id is null or pg_catalog.length(pg_catalog.btrim(p_operation_id)) = 0 then
    raise exception 'INVALID_ORDER_CREATE_REQUEST';
  end if;

  v_order_id := coalesce(nullif(p_order ->> 'id', ''), 'ord_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''));
  v_fingerprint := pg_catalog.md5(p_order::text);

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || v_year, 0));

  select o.* into v_existing
  from public.orders o
  where o.tenant_id = v_tenant and o.operation_id = p_operation_id
  limit 1;

  if found then
    if v_existing.data ->> '_operationFingerprint' is distinct from v_fingerprint then
      raise exception 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_ORDER';
    end if;
    return pg_catalog.jsonb_build_object(
      'success', true,
      'idempotentReplay', true,
      'order', pg_catalog.to_jsonb(v_existing)
    );
  end if;

  select coalesce(
    max(nullif(pg_catalog.substring(o.order_number from ('^ORD-' || v_year || '-([0-9]+)$')), '')::bigint),
    0
  ) into v_next
  from public.orders o
  where o.tenant_id = v_tenant;

  loop
    v_next := v_next + 1;
    v_order_number := 'ORD-' || v_year || '-' || pg_catalog.lpad(v_next::text, 6, '0');
    exit when not exists (
      select 1 from public.orders o
      where o.tenant_id = v_tenant and o.order_number = v_order_number
    );
  end loop;

  v_data := coalesce(p_order -> 'data', '{}'::jsonb)
    || pg_catalog.jsonb_build_object(
      'id', v_order_id,
      'orderId', v_order_id,
      'tenantId', v_tenant,
      'tenant_id', v_tenant,
      'orderNumber', v_order_number,
      'order_number', v_order_number,
      'operationId', p_operation_id,
      'version', 1,
      '_operationFingerprint', v_fingerprint
    );

  insert into public.orders (
    id, tenant_id, order_number, table_id, waiter_id, status,
    total_amount, items, data, operation_id, version, created_at
  ) values (
    v_order_id,
    v_tenant,
    v_order_number,
    coalesce(nullif(p_order ->> 'tableId', ''), nullif(p_order ->> 'tableCode', '')),
    nullif(p_order ->> 'waiterId', ''),
    coalesce(nullif(p_order ->> 'status', ''), 'CONFIRMED'),
    coalesce(nullif(p_order ->> 'totalAmount', '')::numeric, nullif(p_order ->> 'subtotal', '')::numeric, 0),
    coalesce(p_order -> 'items', '[]'::jsonb),
    v_data,
    p_operation_id,
    1,
    coalesce(nullif(p_order ->> 'createdAt', '')::timestamptz, pg_catalog.now())
  )
  returning * into v_row;

  return pg_catalog.jsonb_build_object(
    'success', true,
    'idempotentReplay', false,
    'order', pg_catalog.to_jsonb(v_row)
  );
end;
$function$;

create or replace function public.rpc_anchor_update_order(
  p_tenant_id text,
  p_order_id text,
  p_expected_version integer,
  p_order jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_row public.orders%rowtype;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_order_id is null or p_expected_version is null or p_order is null then
    raise exception 'INVALID_ORDER_UPDATE_REQUEST';
  end if;

  select o.* into v_row
  from public.orders o
  where o.id = p_order_id and o.tenant_id = v_tenant
  for update;

  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_row.version <> p_expected_version then
    raise exception 'ORDER_VERSION_CONFLICT: expected %, current %', p_expected_version, v_row.version;
  end if;

  update public.orders o
  set status = coalesce(nullif(p_order ->> 'status', ''), o.status),
      total_amount = coalesce(nullif(p_order ->> 'totalAmount', '')::numeric, nullif(p_order ->> 'subtotal', '')::numeric, o.total_amount),
      items = coalesce(p_order -> 'items', o.items),
      data = coalesce(p_order -> 'data', o.data)
        || pg_catalog.jsonb_build_object('version', v_row.version + 1),
      version = v_row.version + 1
  where o.id = p_order_id and o.tenant_id = v_tenant
  returning * into v_row;

  return pg_catalog.jsonb_build_object('success', true, 'order', pg_catalog.to_jsonb(v_row));
end;
$function$;

revoke all on function public.rpc_anchor_create_order(text, jsonb, text) from public, anon;
revoke all on function public.rpc_anchor_update_order(text, text, integer, jsonb) from public, anon;
grant execute on function public.rpc_anchor_create_order(text, jsonb, text) to authenticated;
grant execute on function public.rpc_anchor_update_order(text, text, integer, jsonb) to authenticated;


-- Bill revision creation is serialized per tenant/session and idempotent by
-- operation_id. This prevents two devices from creating the same next revision.
alter table public.bill_revisions
  add column if not exists operation_id text;

create unique index if not exists bill_revisions_tenant_operation_id_uq
  on public.bill_revisions (tenant_id, operation_id)
  where operation_id is not null;

create or replace function public.rpc_anchor_create_bill_revision(
  p_tenant_id text,
  p_session_id text,
  p_operation_id text,
  p_payload jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_existing public.bill_revisions%rowtype;
  v_row public.bill_revisions%rowtype;
  v_revision_number integer;
  v_bill_number text;
  v_id text;
  v_fingerprint text;
  v_data jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_session_id is null or p_session_id = ''
     or p_operation_id is null or pg_catalog.length(pg_catalog.btrim(p_operation_id)) = 0
     or p_payload is null or pg_catalog.jsonb_typeof(p_payload) <> 'object' then
    raise exception 'INVALID_BILL_REVISION_REQUEST';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_tenant || ':' || p_session_id || ':BILL_REVISION', 0)
  );

  select r.* into v_existing
  from public.bill_revisions r
  where r.tenant_id = v_tenant and r.operation_id = p_operation_id
  limit 1;
  v_fingerprint := pg_catalog.md5(p_payload::text);

  if found then
    if v_existing.data ->> '_operationFingerprint' is distinct from v_fingerprint then
      raise exception 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REVISION';
    end if;
    return pg_catalog.jsonb_build_object('success', true, 'idempotentReplay', true, 'revision', pg_catalog.to_jsonb(v_existing));
  end if;

  select coalesce(max(r.revision_number), 0) + 1
    into v_revision_number
  from public.bill_revisions r
  where r.tenant_id = v_tenant and r.session_id = p_session_id;

  select r.bill_number into v_bill_number
  from public.bill_revisions r
  where r.tenant_id = v_tenant and r.session_id = p_session_id
  order by r.revision_number asc
  limit 1;

  if v_bill_number is null then
    v_bill_number := 'BILL-' || pg_catalog.to_char(pg_catalog.now() at time zone 'Asia/Kolkata', 'YYYY')
      || '-' || pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8));
  end if;

  v_id := coalesce(nullif(p_payload ->> 'id', ''), 'rev_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''));
  v_data := p_payload || pg_catalog.jsonb_build_object(
    'id', v_id,
    'revisionId', v_id,
    'tenantId', v_tenant,
    'tenant_id', v_tenant,
    'sessionId', p_session_id,
    'session_id', p_session_id,
    'billNumber', v_bill_number,
    'bill_number', v_bill_number,
    'revisionNumber', v_revision_number,
    'revision_number', v_revision_number,
    'revisionStatus', 'GENERATED',
    'revision_status', 'GENERATED',
    'invoiceStatus', 'NOT_ISSUED',
    'paymentStatus', 'UNPAID',
    'status', 'GENERATED',
    'operationId', p_operation_id,
    '_operationFingerprint', v_fingerprint
  );

  update public.bill_revisions r
  set revision_status = 'SUPERSEDED',
      data = coalesce(r.data, '{}'::jsonb) || pg_catalog.jsonb_build_object(
        'revisionStatus', 'SUPERSEDED', 'revision_status', 'SUPERSEDED', 'status', 'SUPERSEDED'
      ),
      updated_at = pg_catalog.now()
  where r.tenant_id = v_tenant
    and r.session_id = p_session_id
    and r.revision_status in ('GENERATED', 'RECALLED');

  insert into public.bill_revisions (
    id, tenant_id, session_id, bill_number, revision_number,
    grand_total, revision_status, invoice_status, payment_status,
    data, operation_id, created_at, updated_at
  ) values (
    v_id, v_tenant, p_session_id, v_bill_number, v_revision_number,
    coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0),
    'GENERATED', 'NOT_ISSUED', 'UNPAID',
    v_data, p_operation_id,
    coalesce(nullif(p_payload ->> 'createdAt', '')::timestamptz, pg_catalog.now()),
    pg_catalog.now()
  )
  returning * into v_row;

  return pg_catalog.jsonb_build_object('success', true, 'idempotentReplay', false, 'revision', pg_catalog.to_jsonb(v_row));
end;
$function$;

revoke all on function public.rpc_anchor_create_bill_revision(text, text, text, jsonb) from public, anon;
grant execute on function public.rpc_anchor_create_bill_revision(text, text, text, jsonb) to authenticated;
