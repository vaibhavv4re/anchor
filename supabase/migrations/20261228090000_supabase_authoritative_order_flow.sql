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
  v_fingerprint := pg_catalog.md5((p_order - 'id' - 'orderId' - 'orderNumber' - 'order_number' - 'createdAt' - 'updatedAt' - 'operationId' - 'correlationId' - 'data')::text);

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
  v_fingerprint := pg_catalog.md5((p_payload - 'id' - 'revisionId' - 'revisionNumber' - 'revision_number' - 'createdAt' - 'updatedAt' - 'operationId' - 'correlationId')::text);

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


-- One transaction for tender, payment-to-invoice links, bill revision status,
-- session settlement status, and an open cashier register sale posting.
create or replace function public.rpc_anchor_settle_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_payment jsonb;
  v_revision public.bill_revisions%rowtype;
  v_session public.table_sessions%rowtype;
  v_revision_id text := nullif(p_payload ->> 'revisionId', '');
  v_total_paid numeric(14,2);
  v_total_waived numeric(14,2);
  v_payable numeric(14,2);
  v_status text;
  v_settlement_type text;
  v_outstanding numeric(14,2);
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_session_id is null or p_session_id = '' or v_revision_id is null
     or p_correlation_id is null or p_correlation_id = '' then
    raise exception 'PAYMENT_SESSION_REVISION_AND_IDEMPOTENCY_KEY_REQUIRED';
  end if;
  if coalesce(p_amount, 0) <= 0 then raise exception 'PAYMENT_AMOUNT_MUST_BE_POSITIVE'; end if;

  -- This existing RPC enforces tenant scope and payment correlation idempotency.
  v_payment := public.rpc_record_payment(
    p_tenant_id, p_session_id, p_invoice_number, p_amount,
    p_payment_method, p_correlation_id, p_payload
  );

  select r.* into v_revision
  from public.bill_revisions r
  where r.id = v_revision_id and r.tenant_id = v_tenant and r.session_id = p_session_id
  for update;
  if not found then raise exception 'PAYMENT_BILL_REVISION_NOT_FOUND'; end if;

  select coalesce(sum(p.amount), 0)::numeric(14,2)
    into v_total_paid
  from public.payments p
  where p.tenant_id = v_tenant and p.session_id = p_session_id and p.status = 'SETTLED';

  select coalesce(sum(w.amount), 0)::numeric(14,2)
    into v_total_waived
  from public.commercial_waivers w
  where w.tenant_id = v_tenant and w.session_id = p_session_id and w.waiver_status = 'RECORDED';

  v_payable := round(coalesce(v_revision.grand_total, 0), 2);
  v_outstanding := greatest(0, round(v_payable - v_total_paid - v_total_waived, 2));
  if v_total_paid + 0.01 >= v_payable then
    v_status := 'PAID';
    v_settlement_type := 'PAYMENT';
  elsif v_total_paid + v_total_waived + 0.01 >= v_payable and v_total_waived > 0 then
    v_status := 'SETTLED_WITH_WAIVER';
    v_settlement_type := 'PARTIAL_PAYMENT_PLUS_WAIVER';
  elsif v_total_paid > 0 then
    v_status := 'PARTIALLY_PAID';
    v_settlement_type := 'UNSETTLED';
  else
    v_status := 'UNPAID';
    v_settlement_type := 'UNSETTLED';
  end if;

  update public.bill_revisions r
  set payment_status = v_status,
      data = coalesce(r.data, '{}'::jsonb) || pg_catalog.jsonb_build_object(
        'paymentStatus', v_status,
        'payment_status', v_status,
        'settledAmount', v_total_paid,
        'settled_amount', v_total_paid,
        'amountCollected', v_total_paid,
        'amount_collected', v_total_paid,
        'waivedAmount', v_total_waived,
        'waived_amount', v_total_waived,
        'outstandingAmount', v_outstanding,
        'settlementType', v_settlement_type,
        'status', case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else v_status end
      ),
      updated_at = pg_catalog.now()
  where r.id = v_revision_id and r.tenant_id = v_tenant
  returning * into v_revision;

  select s.* into v_session
  from public.table_sessions s
  where s.id = p_session_id and s.tenant_id = v_tenant
  for update;
  if not found then raise exception 'PAYMENT_TABLE_SESSION_NOT_FOUND'; end if;

  update public.table_sessions s
  set bill_status = case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else 'PARTIALLY_PAID' end,
      status = case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAYMENT_RECEIVED' else s.status end,
      data = coalesce(s.data, '{}'::jsonb) || pg_catalog.jsonb_build_object(
        'billStatus', case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else 'PARTIALLY_PAID' end,
        'paymentStatus', v_status,
        'settlementType', v_settlement_type,
        'amountCollected', v_total_paid,
        'waivedAmount', v_total_waived,
        'outstandingAmount', v_outstanding
      ),
      updated_at = pg_catalog.now()
  where s.id = p_session_id and s.tenant_id = v_tenant
  returning * into v_session;

  -- Mirror the same idempotent sale into CASHIER-01 when a restaurant drawer is open.
  insert into public.register_transactions (
    id, tenant_id, register_id, business_unit, transaction_type,
    payment_method, amount, reference_type, reference_id,
    correlation_id, performed_by, occurred_at, data
  )
  select
    'rt_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
    v_tenant, cr.register_id, 'RESTAURANT', 'SALE',
    pg_catalog.upper(coalesce(nullif(p_payment_method, ''), 'CASH')),
    p_amount, 'INVOICE', coalesce(nullif(p_invoice_number, ''), ''),
    p_correlation_id, coalesce(nullif(p_payload ->> 'receivedByName', ''), 'Cashier'),
    pg_catalog.now(),
    p_payload || pg_catalog.jsonb_build_object('transactionType','SALE','correlationId',p_correlation_id,'referenceId',p_invoice_number)
  from public.cash_registers cr
  where cr.tenant_id = v_tenant and cr.register_id = 'CASHIER-01'
    and cr.business_unit = 'RESTAURANT' and cr.status = 'OPEN'
    and p_correlation_id is not null and p_correlation_id <> ''
  for update
  on conflict (tenant_id, correlation_id, register_id, transaction_type) do nothing;

  return pg_catalog.jsonb_build_object(
    'success', true,
    'payment', v_payment,
    'revision', pg_catalog.to_jsonb(v_revision),
    'session', pg_catalog.to_jsonb(v_session),
    'paymentStatus', v_status,
    'settlementType', v_settlement_type,
    'settledAmount', v_total_paid,
    'waivedAmount', v_total_waived,
    'outstandingAmount', v_outstanding
  );
end;
$function$;

revoke all on function public.rpc_anchor_settle_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.rpc_anchor_settle_payment(text, text, text, numeric, text, text, jsonb) to authenticated;

-- Restrict the existing definer RPCs to authenticated tenants only. Their
-- tenant checks remain in place; this removes accidental anonymous execution.
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;


-- Server-owned session creation and optimistic lifecycle transitions.
alter table public.table_sessions
  add column if not exists operation_id text,
  add column if not exists version integer not null default 1;

create unique index if not exists table_sessions_tenant_operation_id_uq
  on public.table_sessions (tenant_id, operation_id)
  where operation_id is not null;

create or replace function public.rpc_anchor_create_session(
  p_tenant_id text,
  p_session jsonb,
  p_operation_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_id text;
  v_existing public.table_sessions%rowtype;
  v_row public.table_sessions%rowtype;
  v_fingerprint text;
  v_data jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_session is null or pg_catalog.jsonb_typeof(p_session) <> 'object'
     or p_operation_id is null or p_operation_id = '' then
    raise exception 'INVALID_SESSION_CREATE_REQUEST';
  end if;
  v_fingerprint := pg_catalog.md5((p_session - 'id' - 'sessionId' - 'createdAt' - 'updatedAt' - 'operationId' - 'correlationId')::text);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_operation_id, 0));
  select s.* into v_existing from public.table_sessions s
  where s.tenant_id = v_tenant and s.operation_id = p_operation_id limit 1;
  if found then
    if v_existing.data ->> '_operationFingerprint' is distinct from v_fingerprint then
      raise exception 'SESSION_IDEMPOTENCY_KEY_REUSED';
    end if;
    return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'session',pg_catalog.to_jsonb(v_existing));
  end if;

  v_id := coalesce(nullif(p_session ->> 'id',''), 'sess_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text,'-',''));
  v_data := coalesce(p_session -> 'data','{}'::jsonb) || p_session
    || pg_catalog.jsonb_build_object('id',v_id,'sessionId',v_id,'tenantId',v_tenant,'tenant_id',v_tenant,'operationId',p_operation_id,'version',1,'_operationFingerprint',v_fingerprint);

  insert into public.table_sessions (
    id, tenant_id, table_number, table_code, status, bill_status,
    data, operation_id, version, created_at, updated_at
  ) values (
    v_id, v_tenant,
    nullif(coalesce(p_session ->> 'tableNumber', p_session ->> 'table_number'),'')::integer,
    coalesce(nullif(p_session ->> 'tableCode',''), nullif(p_session ->> 'table_code','')),
    coalesce(nullif(p_session ->> 'status',''),'GUESTS_SEATED'),
    coalesce(nullif(p_session ->> 'billStatus',''),nullif(p_session ->> 'bill_status',''),'UNBILLED'),
    v_data, p_operation_id, 1,
    coalesce(nullif(p_session ->> 'createdAt','')::timestamptz,pg_catalog.now()),
    pg_catalog.now()
  ) returning * into v_row;

  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'session',pg_catalog.to_jsonb(v_row));
end;
$function$;

create or replace function public.rpc_anchor_update_session(
  p_tenant_id text,
  p_session_id text,
  p_expected_version integer,
  p_session jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_row public.table_sessions%rowtype;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_session_id is null or p_expected_version is null or p_session is null then
    raise exception 'INVALID_SESSION_UPDATE_REQUEST';
  end if;

  select s.* into v_row from public.table_sessions s
  where s.id = p_session_id and s.tenant_id = v_tenant for update;
  if not found then raise exception 'SESSION_NOT_FOUND'; end if;
  if v_row.version <> p_expected_version then
    raise exception 'SESSION_VERSION_CONFLICT: expected %, current %', p_expected_version, v_row.version;
  end if;

  update public.table_sessions s
  set status = coalesce(nullif(p_session ->> 'status',''),s.status),
      bill_status = coalesce(nullif(p_session ->> 'billStatus',''),nullif(p_session ->> 'bill_status',''),s.bill_status),
      table_number = coalesce(nullif(coalesce(p_session ->> 'tableNumber',p_session ->> 'table_number'),'')::integer,s.table_number),
      table_code = coalesce(nullif(p_session ->> 'tableCode',''),nullif(p_session ->> 'table_code',''),s.table_code),
      data = coalesce(s.data,'{}'::jsonb) || coalesce(p_session -> 'data','{}'::jsonb) || (p_session - 'data') || pg_catalog.jsonb_build_object('version',v_row.version + 1),
      version = v_row.version + 1,
      updated_at = pg_catalog.now()
  where s.id = p_session_id and s.tenant_id = v_tenant
  returning * into v_row;

  return pg_catalog.jsonb_build_object('success',true,'session',pg_catalog.to_jsonb(v_row));
end;
$function$;

revoke all on function public.rpc_anchor_create_session(text,jsonb,text) from public, anon;
revoke all on function public.rpc_anchor_update_session(text,text,integer,jsonb) from public, anon;
grant execute on function public.rpc_anchor_create_session(text,jsonb,text) to authenticated;
grant execute on function public.rpc_anchor_update_session(text,text,integer,jsonb) to authenticated;


-- Idempotency ledger for atomic cross-order item transfers.
create table if not exists public.order_transfers (
  tenant_id text not null,
  transfer_id text not null,
  source_order_id text not null,
  destination_order_id text not null,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  primary key (tenant_id, transfer_id)
);
alter table public.order_transfers enable row level security;
drop policy if exists tenant_isolation_order_transfers on public.order_transfers;
create policy tenant_isolation_order_transfers
  on public.order_transfers for all to authenticated
  using (tenant_id = public.jwt_tenant_id())
  with check (tenant_id = public.jwt_tenant_id());
revoke all on table public.order_transfers from public, anon;
grant select, insert, update on table public.order_transfers to authenticated;

create or replace function public.rpc_anchor_transfer_order_line(
  p_tenant_id text,
  p_transfer_id text,
  p_source_order_id text,
  p_source_expected_version integer,
  p_source_order jsonb,
  p_destination_order jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_existing public.order_transfers%rowtype;
  v_source_result jsonb;
  v_destination_result jsonb;
  v_source_order jsonb;
  v_destination_order jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_transfer_id is null or p_transfer_id = '' or p_source_order_id is null
     or p_source_order is null or p_destination_order is null then
    raise exception 'INVALID_ORDER_TRANSFER_REQUEST';
  end if;
  if p_source_order_id = p_destination_order ->> 'id' then raise exception 'SOURCE_AND_DESTINATION_ORDER_MATCH'; end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_transfer_id, 0));
  select t.* into v_existing from public.order_transfers t
  where t.tenant_id = v_tenant and t.transfer_id = p_transfer_id;
  if found then
    return pg_catalog.jsonb_build_object(
      'success',true,'idempotentReplay',true,
      'sourceOrder',v_existing.data -> 'sourceOrder',
      'destinationOrder',v_existing.data -> 'destinationOrder'
    );
  end if;

  v_destination_result := public.rpc_anchor_create_order(v_tenant, p_destination_order, p_transfer_id);
  if coalesce((v_destination_result ->> 'success')::boolean,false) is not true then
    raise exception 'DESTINATION_ORDER_CREATE_FAILED';
  end if;

  v_source_result := public.rpc_anchor_update_order(
    v_tenant, p_source_order_id, p_source_expected_version, p_source_order
  );
  if coalesce((v_source_result ->> 'success')::boolean,false) is not true then
    raise exception 'SOURCE_ORDER_UPDATE_FAILED';
  end if;

  v_source_order := v_source_result -> 'order';
  v_destination_order := v_destination_result -> 'order';

  insert into public.order_transfers (
    tenant_id, transfer_id, source_order_id, destination_order_id, data
  ) values (
    v_tenant, p_transfer_id, p_source_order_id,
    v_destination_order ->> 'id',
    pg_catalog.jsonb_build_object('sourceOrder',v_source_order,'destinationOrder',v_destination_order)
  );

  return pg_catalog.jsonb_build_object(
    'success',true,'idempotentReplay',false,
    'sourceOrder',v_source_order,'destinationOrder',v_destination_order
  );
end;
$function$;

revoke all on function public.rpc_anchor_transfer_order_line(text,text,text,integer,jsonb,jsonb) from public, anon;
grant execute on function public.rpc_anchor_transfer_order_line(text,text,text,integer,jsonb,jsonb) to authenticated;


-- Idempotency ledger and atomic session/table/order location transfer.
create table if not exists public.session_table_transfers (
  tenant_id text not null,
  transfer_id text not null,
  session_id text not null,
  destination_table_number integer not null,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  primary key (tenant_id, transfer_id)
);
alter table public.session_table_transfers enable row level security;
drop policy if exists tenant_isolation_session_table_transfers on public.session_table_transfers;
create policy tenant_isolation_session_table_transfers
  on public.session_table_transfers for all to authenticated
  using (tenant_id = public.jwt_tenant_id())
  with check (tenant_id = public.jwt_tenant_id());
revoke all on table public.session_table_transfers from public, anon;
grant select, insert, update on table public.session_table_transfers to authenticated;

create or replace function public.rpc_anchor_transfer_session_table(
  p_tenant_id text,
  p_session_id text,
  p_expected_session_version integer,
  p_destination_table_number integer,
  p_destination_table_code text,
  p_destination_table_id text,
  p_transfer_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_existing public.session_table_transfers%rowtype;
  v_session public.table_sessions%rowtype;
  v_orders jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if p_session_id is null or p_transfer_id is null or p_transfer_id = '' or p_destination_table_number is null then
    raise exception 'INVALID_SESSION_TABLE_TRANSFER';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_transfer_id, 0));
  select t.* into v_existing from public.session_table_transfers t
  where t.tenant_id = v_tenant and t.transfer_id = p_transfer_id;
  if found then
    select s.* into v_session from public.table_sessions s
    where s.id = p_session_id and s.tenant_id = v_tenant;
    select coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(o)), '[]'::jsonb) into v_orders
    from public.orders o where o.tenant_id = v_tenant and coalesce(o.data ->> 'sessionId', o.data ->> 'session_id') = p_session_id;
    return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'session',pg_catalog.to_jsonb(v_session),'orders',v_orders);
  end if;

  select s.* into v_session from public.table_sessions s
  where s.id = p_session_id and s.tenant_id = v_tenant for update;
  if not found then raise exception 'SESSION_NOT_FOUND'; end if;
  if v_session.version <> p_expected_session_version then
    raise exception 'SESSION_VERSION_CONFLICT: expected %, current %', p_expected_session_version, v_session.version;
  end if;

  if exists (
    select 1 from public.table_sessions s
    where s.tenant_id = v_tenant and s.table_number = p_destination_table_number
      and s.id <> p_session_id and s.status not in ('CLOSED','COMPLETED','CANCELLED')
  ) then raise exception 'DESTINATION_TABLE_ALREADY_OCCUPIED'; end if;

  update public.table_sessions s
  set table_number = p_destination_table_number,
      table_code = coalesce(p_destination_table_code,s.table_code),
      data = coalesce(s.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'tableNumber',p_destination_table_number,
        'tableCode',coalesce(p_destination_table_code,s.table_code),
        'tableId',p_destination_table_id,
        'lastTableTransferId',p_transfer_id
      ),
      version = s.version + 1,
      updated_at = pg_catalog.now()
  where s.id = p_session_id and s.tenant_id = v_tenant
  returning * into v_session;

  update public.orders o
  set table_id = coalesce(p_destination_table_id,o.table_id),
      data = coalesce(o.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'tableNumber',p_destination_table_number,
        'tableCode',coalesce(p_destination_table_code,o.data ->> 'tableCode'),
        'tableId',p_destination_table_id,
        'version',o.version + 1
      ),
      version = o.version + 1
  where o.tenant_id = v_tenant and coalesce(o.data ->> 'sessionId', o.data ->> 'session_id') = p_session_id;

  select coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(o)), '[]'::jsonb) into v_orders
  from public.orders o where o.tenant_id = v_tenant and coalesce(o.data ->> 'sessionId', o.data ->> 'session_id') = p_session_id;

  insert into public.session_table_transfers(tenant_id,transfer_id,session_id,destination_table_number,data)
  values(v_tenant,p_transfer_id,p_session_id,p_destination_table_number,pg_catalog.jsonb_build_object('session',pg_catalog.to_jsonb(v_session),'orders',v_orders));

  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'session',pg_catalog.to_jsonb(v_session),'orders',v_orders);
end;
$function$;

revoke all on function public.rpc_anchor_transfer_session_table(text,text,integer,integer,text,text,text) from public, anon;
grant execute on function public.rpc_anchor_transfer_session_table(text,text,integer,integer,text,text,text) to authenticated;

revoke all on function public.rpc_issue_invoice(text,text,text,text,jsonb) from public, anon;
grant execute on function public.rpc_issue_invoice(text,text,text,text,jsonb) to authenticated;
revoke all on function public.rpc_issue_split_invoices(text,text,text,jsonb,jsonb) from public, anon;
grant execute on function public.rpc_issue_split_invoices(text,text,text,jsonb,jsonb) to authenticated;


-- Atomic invoice issuance + bill revision status.
create or replace function public.rpc_anchor_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text,
  p_financial_year text,
  p_payload jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_result jsonb;
  v_invoice_number text;
  v_revision_id text := nullif(p_payload ->> 'revisionId','');
  v_revision public.bill_revisions%rowtype;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_session_id is null or p_session_id = '' then raise exception 'INVOICE_SESSION_REQUIRED'; end if;

  v_result := public.rpc_issue_invoice(p_tenant_id,p_session_id,p_series,p_financial_year,p_payload);
  if coalesce((v_result ->> 'success')::boolean,false) is not true then raise exception 'INVOICE_ISSUE_FAILED'; end if;
  v_invoice_number := coalesce(v_result ->> 'invoiceNumber',v_result ->> 'invoice_number');
  if v_invoice_number is null then raise exception 'INVOICE_NUMBER_MISSING_FROM_RPC'; end if;

  if v_revision_id is null then
    select r.id into v_revision_id from public.bill_revisions r
    where r.tenant_id = v_tenant and r.session_id = p_session_id
    order by r.revision_number desc limit 1;
  end if;
  if v_revision_id is not null then
    update public.bill_revisions r
    set revision_status = 'ACCEPTED',
        invoice_status = 'ISSUED',
        data = coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
          'revisionStatus','ACCEPTED','invoiceStatus','ISSUED','invoiceNumber',v_invoice_number,
          'invoice_number',v_invoice_number,'status','ISSUED'
        ),
        updated_at = pg_catalog.now()
    where r.id = v_revision_id and r.tenant_id = v_tenant and r.session_id = p_session_id
    returning * into v_revision;
    if not found then raise exception 'INVOICE_BILL_REVISION_NOT_FOUND'; end if;
  end if;
  return pg_catalog.jsonb_build_object('success',true,'invoiceNumber',v_invoice_number,'invoiceId',v_result ->> 'id','invoice',v_result,'revision',pg_catalog.to_jsonb(v_revision));
end;
$function$;

revoke all on function public.rpc_anchor_issue_invoice(text,text,text,text,jsonb) from public, anon;
grant execute on function public.rpc_anchor_issue_invoice(text,text,text,text,jsonb) to authenticated;

-- Atomic complimentary settlement, with an idempotency key separate from the
-- immutable revision-creation operation key.
alter table public.bill_revisions add column if not exists settlement_operation_id text;
create unique index if not exists bill_revisions_tenant_settlement_operation_uq
  on public.bill_revisions(tenant_id,settlement_operation_id)
  where settlement_operation_id is not null;

create or replace function public.rpc_anchor_settle_complimentary(
  p_tenant_id text,
  p_session_id text,
  p_revision_id text,
  p_operation_id text,
  p_amount numeric,
  p_reason text,
  p_actor_id text,
  p_actor_name text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_revision public.bill_revisions%rowtype;
  v_session public.table_sessions%rowtype;
  v_now timestamptz := pg_catalog.now();
  v_fingerprint text := pg_catalog.md5(pg_catalog.concat_ws('|',p_revision_id,p_amount,p_reason,p_actor_id,p_actor_name));
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_operation_id is null or p_operation_id = '' or p_reason is null or pg_catalog.btrim(p_reason) = '' then raise exception 'COMPLIMENTARY_REASON_AND_IDEMPOTENCY_REQUIRED'; end if;

  select r.* into v_revision from public.bill_revisions r
  where r.id = p_revision_id and r.tenant_id = v_tenant and r.session_id = p_session_id for update;
  if not found then raise exception 'BILL_REVISION_NOT_FOUND'; end if;
  if v_revision.settlement_operation_id = p_operation_id then
    if v_revision.data ->> 'complimentaryOperationFingerprint' is distinct from v_fingerprint then raise exception 'COMPLIMENTARY_IDEMPOTENCY_KEY_REUSED'; end if;
    select s.* into v_session from public.table_sessions s where s.id = p_session_id and s.tenant_id = v_tenant;
    return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'revision',pg_catalog.to_jsonb(v_revision),'session',pg_catalog.to_jsonb(v_session));
  end if;
  if v_revision.invoice_status <> 'ISSUED' then raise exception 'OFFICIAL_INVOICE_REQUIRED'; end if;
  if v_revision.payment_status in ('PAID','SETTLED_WITH_WAIVER') then raise exception 'BILL_ALREADY_SETTLED'; end if;
  if p_amount is null or p_amount <= 0 or round(p_amount,2) <> round(v_revision.grand_total,2) then raise exception 'COMPLIMENTARY_AMOUNT_MUST_MATCH_BILL_TOTAL'; end if;

  update public.bill_revisions r
  set settlement_operation_id = p_operation_id,
      payment_status = 'PAID',
      data = coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'settlementOperationId',p_operation_id,'complimentaryOperationFingerprint',v_fingerprint,
        'settlementType','COMPLIMENTARY','settlement_type','COMPLIMENTARY',
        'complimentaryAmount',p_amount,'complimentary_amount',p_amount,
        'amountCollected',0,'amount_collected',0,
        'complimentaryReason',p_reason,'complimentary_reason',p_reason,
        'complimentaryById',p_actor_id,'complimentary_by_id',p_actor_id,
        'complimentaryByName',p_actor_name,'complimentary_by_name',p_actor_name,
        'complimentaryAt',v_now,'complimentary_at',v_now,
        'paymentStatus','PAID','status','PAID'
      ),
      updated_at = v_now
  where r.id = p_revision_id and r.tenant_id = v_tenant returning * into v_revision;

  update public.table_sessions s
  set bill_status = 'PAID', status = 'PAYMENT_RECEIVED',
      data = coalesce(s.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'billStatus','PAID','paymentStatus','SETTLED','settlementType','COMPLIMENTARY',
        'complimentaryAmount',p_amount,'amountCollected',0
      ),
      version = s.version + 1, updated_at = v_now
  where s.id = p_session_id and s.tenant_id = v_tenant returning * into v_session;
  if not found then raise exception 'TABLE_SESSION_NOT_FOUND'; end if;
  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'revision',pg_catalog.to_jsonb(v_revision),'session',pg_catalog.to_jsonb(v_session));
end;
$function$;

revoke all on function public.rpc_anchor_settle_complimentary(text,text,text,text,numeric,text,text,text) from public, anon;
grant execute on function public.rpc_anchor_settle_complimentary(text,text,text,text,numeric,text,text,text) to authenticated;

-- Commercial waiver insertion and settlement projection in one transaction.
create unique index if not exists commercial_waivers_tenant_operation_id_uq
  on public.commercial_waivers(tenant_id, (data ->> 'operationId'))
  where data ->> 'operationId' is not null;

create or replace function public.rpc_anchor_record_commercial_waiver(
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
  v_existing public.commercial_waivers%rowtype;
  v_waiver public.commercial_waivers%rowtype;
  v_revision public.bill_revisions%rowtype;
  v_session public.table_sessions%rowtype;
  v_paid numeric(14,2);
  v_waived numeric(14,2);
  v_amount numeric(14,2);
  v_total numeric(14,2);
  v_status text;
  v_now timestamptz := pg_catalog.now();
  v_id text;
  v_fingerprint text := pg_catalog.md5((p_payload - 'id' - 'createdAt' - 'updatedAt' - 'operationId' - 'correlationId')::text);
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_session_id is null or p_operation_id is null or p_operation_id = '' or p_payload is null then raise exception 'INVALID_COMMERCIAL_WAIVER_REQUEST'; end if;
  v_amount := round(coalesce(nullif(p_payload ->> 'amount','')::numeric,0),2);
  if v_amount <= 0 then raise exception 'WAIVER_AMOUNT_MUST_BE_POSITIVE'; end if;

  select r.* into v_revision from public.bill_revisions r
  where r.tenant_id = v_tenant and r.session_id = p_session_id
  order by r.revision_number desc limit 1 for update;
  if not found or v_revision.invoice_status <> 'ISSUED' then raise exception 'ISSUED_BILL_REVISION_REQUIRED'; end if;

  select w.* into v_existing from public.commercial_waivers w
  where w.tenant_id = v_tenant and w.data ->> 'operationId' = p_operation_id limit 1;
  if found then
    if v_existing.data ->> '_operationFingerprint' is distinct from v_fingerprint then raise exception 'WAIVER_IDEMPOTENCY_KEY_REUSED'; end if;
    v_waiver := v_existing;
  else
    select coalesce(sum(p.amount),0)::numeric(14,2) into v_paid
    from public.payments p where p.tenant_id = v_tenant and p.session_id = p_session_id and p.status = 'SETTLED';
    select coalesce(sum(w.amount),0)::numeric(14,2) into v_waived
    from public.commercial_waivers w where w.tenant_id = v_tenant and w.session_id = p_session_id and w.waiver_status = 'RECORDED';
    if v_paid + v_waived + v_amount > round(v_revision.grand_total,2) + 0.01 then raise exception 'WAIVER_EXCEEDS_OUTSTANDING_BALANCE'; end if;

    v_id := coalesce(nullif(p_payload ->> 'id',''),'waiver_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text,'-',''));
    insert into public.commercial_waivers(
      id,tenant_id,session_id,bill_number,invoice_numbers,amount,reason,cashier_id,cashier_name,waiver_status,data,created_at
    ) values (
      v_id,v_tenant,p_session_id,nullif(p_payload ->> 'billNumber',''),
      case when pg_catalog.jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array' then array(select pg_catalog.jsonb_array_elements_text(p_payload -> 'invoiceNumbers')) else '{}'::text[] end,
      v_amount,coalesce(p_payload ->> 'reason',''),nullif(p_payload ->> 'cashierId',''),coalesce(nullif(p_payload ->> 'cashierName',''),'Cashier'),
      'RECORDED',
      p_payload || pg_catalog.jsonb_build_object('id',v_id,'tenantId',v_tenant,'tenant_id',v_tenant,'sessionId',p_session_id,'operationId',p_operation_id,'_operationFingerprint',v_fingerprint,'status','RECORDED'),
      v_now
    ) on conflict do nothing;

    select w.* into v_waiver from public.commercial_waivers w
    where w.tenant_id = v_tenant and w.data ->> 'operationId' = p_operation_id limit 1;
  end if;

  select coalesce(sum(p.amount),0)::numeric(14,2) into v_paid
  from public.payments p where p.tenant_id = v_tenant and p.session_id = p_session_id and p.status = 'SETTLED';
  select coalesce(sum(w.amount),0)::numeric(14,2) into v_waived
  from public.commercial_waivers w where w.tenant_id = v_tenant and w.session_id = p_session_id and w.waiver_status = 'RECORDED';
  v_total := round(v_revision.grand_total,2);
  v_status := case when v_paid + 0.01 >= v_total then 'PAID'
                   when v_paid + v_waived + 0.01 >= v_total then 'SETTLED_WITH_WAIVER'
                   when v_paid > 0 then 'PARTIALLY_PAID' else 'UNPAID' end;

  update public.bill_revisions r
  set payment_status = v_status,
      data = coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'paymentStatus',v_status,'settledAmount',v_paid,'amountCollected',v_paid,
        'waivedAmount',v_waived,'outstandingAmount',greatest(0,round(v_total-v_paid-v_waived,2)),
        'settlementType',case when v_status = 'SETTLED_WITH_WAIVER' then 'PARTIAL_PAYMENT_PLUS_WAIVER' else 'UNSETTLED' end,
        'status',case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else v_status end
      ),
      updated_at = v_now
  where r.id = v_revision.id and r.tenant_id = v_tenant returning * into v_revision;

  update public.table_sessions s
  set bill_status = case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else 'PARTIALLY_PAID' end,
      status = case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAYMENT_RECEIVED' else s.status end,
      data = coalesce(s.data,'{}'::jsonb) || pg_catalog.jsonb_build_object('billStatus',case when v_status in ('PAID','SETTLED_WITH_WAIVER') then 'PAID' else 'PARTIALLY_PAID' end,'paymentStatus',v_status,'amountCollected',v_paid,'waivedAmount',v_waived,'outstandingAmount',greatest(0,round(v_total-v_paid-v_waived,2))),
      version = s.version + 1, updated_at = v_now
  where s.id = p_session_id and s.tenant_id = v_tenant returning * into v_session;
  if not found then raise exception 'WAIVER_TABLE_SESSION_NOT_FOUND'; end if;

  return pg_catalog.jsonb_build_object('success',true,'waiver',pg_catalog.to_jsonb(v_waiver),'revision',pg_catalog.to_jsonb(v_revision),'session',pg_catalog.to_jsonb(v_session),'paymentStatus',v_status,'settledAmount',v_paid,'waivedAmount',v_waived,'outstandingAmount',greatest(0,round(v_total-v_paid-v_waived,2)));
end;
$function$;

revoke all on function public.rpc_anchor_record_commercial_waiver(text,text,text,jsonb) from public, anon;
grant execute on function public.rpc_anchor_record_commercial_waiver(text,text,text,jsonb) to authenticated;


-- Cash drawer shift lifecycle is server-owned; one open shift per tenant/register.
alter table public.register_transactions add column if not exists note text;

alter table public.cash_registers add column if not exists operation_id text;
create unique index if not exists cash_registers_tenant_operation_id_uq
  on public.cash_registers(tenant_id,operation_id) where operation_id is not null;
create unique index if not exists cash_registers_one_open_shift_uq
  on public.cash_registers(tenant_id,register_id,business_unit) where status = 'OPEN';

create or replace function public.rpc_anchor_open_register(
  p_tenant_id text,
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
  v_existing public.cash_registers%rowtype;
  v_open public.cash_registers%rowtype;
  v_row public.cash_registers%rowtype;
  v_id text;
  v_register_id text;
  v_business_unit text;
  v_fingerprint text;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_operation_id is null or p_operation_id = '' or p_payload is null then raise exception 'INVALID_REGISTER_OPEN_REQUEST'; end if;
  v_register_id := coalesce(nullif(p_payload ->> 'registerId',''), 'CASHIER-01');
  v_business_unit := coalesce(nullif(p_payload ->> 'businessUnit',''), 'RESTAURANT');
  v_fingerprint := pg_catalog.md5((p_payload - 'id' - 'openedAt' - 'opened_at' - 'createdAt' - 'operationId')::text);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || v_business_unit || ':' || v_register_id,0));

  select r.* into v_existing from public.cash_registers r
  where r.tenant_id = v_tenant and r.operation_id = p_operation_id limit 1;
  if found then
    if v_existing.data ->> '_operationFingerprint' is distinct from v_fingerprint then raise exception 'REGISTER_OPEN_IDEMPOTENCY_KEY_REUSED'; end if;
    return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'register',pg_catalog.to_jsonb(v_existing));
  end if;

  select r.* into v_open from public.cash_registers r
  where r.tenant_id = v_tenant and r.register_id = v_register_id
    and r.business_unit = v_business_unit and r.status = 'OPEN'
  for update;
  if found then return pg_catalog.jsonb_build_object('success',false,'error','OPEN_REGISTER_ALREADY_EXISTS','register',pg_catalog.to_jsonb(v_open)); end if;

  v_id := coalesce(nullif(p_payload ->> 'id',''),'cr-' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text,'-',''));
  insert into public.cash_registers(
    id,tenant_id,register_id,business_unit,status,operator_name,opening_balance,
    cash_in,cash_out,refunds,expected_closing,physical_closing,data,opened_at,closed_at,created_at,operation_id
  ) values (
    v_id,v_tenant,v_register_id,v_business_unit,'OPEN',
    coalesce(nullif(p_payload ->> 'operatorName',''),'Operator'),
    coalesce(nullif(p_payload ->> 'openingBalance','')::numeric,0),
    0,0,0,0,0,
    p_payload || pg_catalog.jsonb_build_object('id',v_id,'tenantId',v_tenant,'tenant_id',v_tenant,'registerId',v_register_id,'businessUnit',v_business_unit,'status','OPEN','operationId',p_operation_id,'_operationFingerprint',v_fingerprint),
    coalesce(nullif(p_payload ->> 'openedAt','')::timestamptz,pg_catalog.now()),
    null,pg_catalog.now(),p_operation_id
  ) returning * into v_row;
  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'register',pg_catalog.to_jsonb(v_row));
end;
$function$;

create or replace function public.rpc_anchor_record_register_transaction(
  p_tenant_id text,
  p_register_id text,
  p_business_unit text,
  p_transaction_type text,
  p_amount numeric,
  p_payment_method text,
  p_reference_type text,
  p_reference_id text,
  p_correlation_id text,
  p_performed_by text,
  p_note text default '',
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_register public.cash_registers%rowtype;
  v_existing public.register_transactions%rowtype;
  v_txn public.register_transactions%rowtype;
  v_type text := pg_catalog.upper(coalesce(p_transaction_type,''));
  v_method text := pg_catalog.upper(coalesce(p_payment_method,'CASH'));
  v_amount numeric(14,2) := round(coalesce(p_amount,0),2);
  v_now timestamptz := pg_catalog.now();
  v_id text;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_correlation_id is null or p_correlation_id = '' then raise exception 'REGISTER_TRANSACTION_IDEMPOTENCY_REQUIRED'; end if;
  if v_type not in ('CASH_IN','CASH_OUT','CORRECTION_ADJUSTMENT') then raise exception 'INVALID_REGISTER_TRANSACTION_TYPE'; end if;
  if v_amount = 0 then raise exception 'REGISTER_TRANSACTION_AMOUNT_REQUIRED'; end if;
  if v_method not in ('CASH','UPI','CARD') then raise exception 'INVALID_REGISTER_PAYMENT_METHOD'; end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_correlation_id,0));
  select t.* into v_existing from public.register_transactions t
  where t.tenant_id = v_tenant and t.correlation_id = p_correlation_id
    and t.register_id = p_register_id and t.transaction_type = v_type limit 1;
  if found then return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'transaction',pg_catalog.to_jsonb(v_existing)); end if;

  select r.* into v_register from public.cash_registers r
  where r.tenant_id = v_tenant and r.register_id = p_register_id
    and r.business_unit = p_business_unit and r.status = 'OPEN'
  for update;
  if not found then raise exception 'NO_OPEN_REGISTER'; end if;

  v_id := coalesce(nullif(p_payload ->> 'id',''),'rt-' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text,'-',''));
  insert into public.register_transactions(
    id,tenant_id,register_id,business_unit,transaction_type,payment_method,amount,
    reference_type,reference_id,correlation_id,performed_by,note,occurred_at,created_at,data
  ) values (
    v_id,v_tenant,p_register_id,p_business_unit,v_type,v_method,v_amount,
    coalesce(p_reference_type,'REGISTER'),coalesce(p_reference_id,''),
    p_correlation_id,coalesce(p_performed_by,'Operator'),coalesce(p_note,''),
    v_now,v_now,
    p_payload || pg_catalog.jsonb_build_object('id',v_id,'tenantId',v_tenant,'registerId',p_register_id,'businessUnit',p_business_unit,'transactionType',v_type,'paymentMethod',v_method,'amount',v_amount,'correlationId',p_correlation_id,'occurredAt',v_now)
  ) returning * into v_txn;

  if v_type = 'CASH_IN' then
    update public.cash_registers r
    set cash_in = coalesce(r.cash_in,0) + v_amount,
        data = coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object('cashIn',coalesce(r.cash_in,0)+v_amount,'cash_in',coalesce(r.cash_in,0)+v_amount)
    where r.id = v_register.id and r.tenant_id = v_tenant;
  elsif v_type = 'CASH_OUT' then
    update public.cash_registers r
    set cash_out = coalesce(r.cash_out,0) + v_amount,
        data = coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object('cashOut',coalesce(r.cash_out,0)+v_amount,'cash_out',coalesce(r.cash_out,0)+v_amount)
    where r.id = v_register.id and r.tenant_id = v_tenant;
  end if;
  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'transaction',pg_catalog.to_jsonb(v_txn));
end;
$function$;

create or replace function public.rpc_anchor_close_register(
  p_tenant_id text,
  p_register_id text,
  p_business_unit text,
  p_physical_closing numeric,
  p_operator_name text,
  p_variance_reason text,
  p_enforce_variance_reason boolean,
  p_unsettled_count integer,
  p_operation_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_tenant text := public.jwt_tenant_id();
  v_register public.cash_registers%rowtype;
  v_existing_operation text;
  v_now timestamptz := pg_catalog.now();
  v_cash_sales numeric(14,2);
  v_digital_sales numeric(14,2);
  v_total_sales numeric(14,2);
  v_cash_refunds numeric(14,2);
  v_digital_refunds numeric(14,2);
  v_total_refunds numeric(14,2);
  v_cash_adjustments numeric(14,2);
  v_digital_adjustments numeric(14,2);
  v_total_adjustments numeric(14,2);
  v_cash_in numeric(14,2);
  v_cash_out numeric(14,2);
  v_expected_cash numeric(14,2);
  v_physical numeric(14,2);
  v_variance numeric(14,2);
  v_summary jsonb;
begin
  if v_tenant is null or v_tenant = '' or p_tenant_id is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;
  if p_operation_id is null or p_operation_id = '' then raise exception 'REGISTER_CLOSE_IDEMPOTENCY_REQUIRED'; end if;
  if coalesce(p_unsettled_count,0) > 0 then raise exception 'PENDING_BILLS'; end if;

  select r.* into v_register from public.cash_registers r
  where r.tenant_id = v_tenant and r.register_id = p_register_id
    and r.business_unit = p_business_unit and r.status = 'OPEN'
  for update;
  if not found then
    select r.* into v_register from public.cash_registers r
    where r.tenant_id = v_tenant and r.register_id = p_register_id
      and r.business_unit = p_business_unit
    order by r.opened_at desc limit 1;
    if found and v_register.status = 'CLOSED' and v_register.data ->> 'closeOperationId' = p_operation_id then
      return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',true,'register',pg_catalog.to_jsonb(v_register),'summary',v_register.data -> 'summary');
    end if;
    if found and v_register.status = 'CLOSED' then raise exception 'REGISTER_ALREADY_CLOSED'; end if;
    raise exception 'NO_OPEN_REGISTER';
  end if;
  v_existing_operation := v_register.data ->> 'closeOperationId';

  select
    coalesce(sum(amount) filter (where transaction_type='SALE' and payment_method='CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='SALE' and payment_method<>'CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='SALE'),0),
    coalesce(sum(amount) filter (where transaction_type='REFUND' and payment_method='CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='REFUND' and payment_method<>'CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='REFUND'),0),
    coalesce(sum(amount) filter (where transaction_type='CORRECTION_ADJUSTMENT' and payment_method='CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='CORRECTION_ADJUSTMENT' and payment_method<>'CASH'),0),
    coalesce(sum(amount) filter (where transaction_type='CORRECTION_ADJUSTMENT'),0),
    coalesce(sum(amount) filter (where transaction_type='CASH_IN'),0),
    coalesce(sum(amount) filter (where transaction_type='CASH_OUT'),0)
  into v_cash_sales,v_digital_sales,v_total_sales,v_cash_refunds,v_digital_refunds,v_total_refunds,
       v_cash_adjustments,v_digital_adjustments,v_total_adjustments,v_cash_in,v_cash_out
  from public.register_transactions t
  where t.tenant_id = v_tenant and t.register_id = p_register_id and t.business_unit = p_business_unit
    and t.occurred_at >= v_register.opened_at and t.occurred_at <= v_now;

  v_expected_cash := round(coalesce(v_register.opening_balance,0)+v_cash_sales-v_cash_refunds+v_cash_adjustments+v_cash_in-v_cash_out,2);
  v_physical := round(coalesce(p_physical_closing,0),2);
  v_variance := round(v_physical-v_expected_cash,2);
  if coalesce(p_enforce_variance_reason,false) and v_variance <> 0 and coalesce(pg_catalog.btrim(p_variance_reason),'') = '' then
    raise exception 'VARIANCE_REASON_REQUIRED';
  end if;

  v_summary := pg_catalog.jsonb_build_object(
    'registerId',p_register_id,'businessUnit',p_business_unit,'status','CLOSED',
    'openingBalance',v_register.opening_balance,'expectedOpening',coalesce(v_register.data -> 'expectedOpening','0'::jsonb),
    'totalSales',v_total_sales,'cashSales',v_cash_sales,'digitalSales',v_digital_sales,
    'totalRefunds',v_total_refunds,'cashRefunds',v_cash_refunds,'digitalRefunds',v_digital_refunds,
    'totalCorrectionAdjustments',v_total_adjustments,'cashCorrectionAdjustments',v_cash_adjustments,'digitalCorrectionAdjustments',v_digital_adjustments,
    'cashIn',v_cash_in,'cashOut',v_cash_out,'netCollections',v_total_sales-v_total_refunds+v_total_adjustments,
    'expectedCash',v_expected_cash
  );

  update public.cash_registers r
  set status='CLOSED',cash_in=v_cash_in,cash_out=v_cash_out,refunds=v_total_refunds,
      expected_closing=v_expected_cash,physical_closing=v_physical,closed_at=v_now,
      data=coalesce(r.data,'{}'::jsonb) || pg_catalog.jsonb_build_object(
        'status','CLOSED','operatorName',coalesce(p_operator_name,r.operator_name),
        'cashIn',v_cash_in,'cashOut',v_cash_out,'refunds',v_total_refunds,
        'expectedClosing',v_expected_cash,'physicalClosing',v_physical,'closingBalance',v_physical,
        'variance',v_variance,'varianceReason',coalesce(p_variance_reason,''),
        'varianceBy',coalesce(p_operator_name,r.operator_name),'varianceAt',v_now,
        'summary',v_summary,'closedAt',v_now,'closed_at',v_now,'closeOperationId',p_operation_id
      )
  where r.id=v_register.id and r.tenant_id=v_tenant
  returning * into v_register;

  return pg_catalog.jsonb_build_object('success',true,'idempotentReplay',false,'register',pg_catalog.to_jsonb(v_register),'summary',v_summary,'physicalClosing',v_physical,'variance',v_variance,'balanced',v_variance=0);
end;
$function$;

revoke all on function public.rpc_anchor_open_register(text,text,jsonb) from public, anon;
revoke all on function public.rpc_anchor_record_register_transaction(text,text,text,text,numeric,text,text,text,text,text,text,jsonb) from public, anon;
revoke all on function public.rpc_anchor_close_register(text,text,text,numeric,text,text,boolean,integer,text) from public, anon;
grant execute on function public.rpc_anchor_open_register(text,text,jsonb) to authenticated;
grant execute on function public.rpc_anchor_record_register_transaction(text,text,text,text,numeric,text,text,text,text,text,text,jsonb) to authenticated;
grant execute on function public.rpc_anchor_close_register(text,text,text,numeric,text,text,boolean,integer,text) to authenticated;



-- Harden the existing inventory RPCs used by KDS/BDS. They previously ran as
-- SECURITY DEFINER and were callable by anon; both functions already operate
-- only on tenant-keyed stock rows, and the stock tables have authenticated
-- tenant-isolation RLS policies. Run them as the caller so RLS is enforced.
alter function public.rpc_record_sale_consumption(
  text, text, text, text, text, text, timestamptz, text, text, jsonb
) security invoker;
alter function public.rpc_record_sale_consumption(
  text, text, text, text, text, text, timestamptz, text, text, jsonb
) set search_path = '';

alter function public.rpc_reverse_sale_consumption(
  text, text, text, text, timestamptz, text
) security invoker;
alter function public.rpc_reverse_sale_consumption(
  text, text, text, text, timestamptz, text
) set search_path = '';

revoke all on function public.rpc_record_sale_consumption(
  text, text, text, text, text, text, timestamptz, text, text, jsonb
) from public, anon;
revoke all on function public.rpc_reverse_sale_consumption(
  text, text, text, text, timestamptz, text
) from public, anon;
grant execute on function public.rpc_record_sale_consumption(
  text, text, text, text, text, text, timestamptz, text, text, jsonb
) to authenticated;
grant execute on function public.rpc_reverse_sale_consumption(
  text, text, text, text, timestamptz, text
) to authenticated;

-- Enable realtime invalidation for authoritative waiver projections.
do $publication$
begin
  if exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_catalog.pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'commercial_waivers'
     ) then
    execute 'alter publication supabase_realtime add table public.commercial_waivers';
  end if;
end;
$publication$;
