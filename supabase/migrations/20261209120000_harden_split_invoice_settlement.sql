-- Harden mixed Food/Bar invoice issuance and settlement linkage.
-- This migration is additive: original invoices/payments are never rewritten.
-- Apply only after staging verification; keep WRITES_MODE disabled until then.

create extension if not exists pgcrypto;

-- The legacy payment row keeps invoice_number as its primary/FOOD reference.
-- This array explicitly links a single settlement tender to every fiscal
-- document generated for the same bill.
alter table public.payments
  add column if not exists invoice_numbers text[] not null default '{}';

-- Append-only many-to-many bridge. Historical payment rows remain immutable;
-- invoice recovery adds a link row instead of rewriting the original payment.
create table if not exists public.payment_invoice_links (
  tenant_id text not null,
  payment_id text not null,
  session_id text not null,
  invoice_number text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, payment_id, invoice_number)
);
create index if not exists payment_invoice_links_tenant_session_idx
  on public.payment_invoice_links (tenant_id, session_id);
alter table public.payment_invoice_links enable row level security;
alter table public.payment_invoice_links force row level security;
drop policy if exists tenant_isolation_payment_invoice_links on public.payment_invoice_links;
create policy tenant_isolation_payment_invoice_links
  on public.payment_invoice_links
  for all to authenticated
  using (tenant_id = public.jwt_tenant_id())
  with check (tenant_id = public.jwt_tenant_id());
revoke all on public.payment_invoice_links from anon, authenticated;

-- Server-owned sequence per tenant/FY/fiscal series. POS numbers remain bare;
-- BAR uses the reserved R suffix so independently allocated series cannot
-- produce the same visible invoice number.
create table if not exists public.invoice_sequence (
  tenant_id text not null,
  financial_year text not null,
  series text not null default 'POS',
  next_value bigint not null default 1000,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, financial_year, series)
);
alter table public.invoice_sequence enable row level security;
alter table public.invoice_sequence force row level security;
revoke all on public.invoice_sequence from anon, authenticated;

-- Seed counters from existing invoice numbers. The max is raised only; a
-- re-run can never move a live counter backwards.
insert into public.invoice_sequence (tenant_id, financial_year, series, next_value)
select
  i.tenant_id,
  coalesce(
    nullif(i.data ->> 'financialYear', ''),
    case when i.invoice_number ~ '^INV/[0-9]{2}-[0-9]{2}/'
      then '20' || substring(i.invoice_number from 5 for 2) || '-' || substring(i.invoice_number from 8 for 2)
      else 'seed' end
  ),
  case when coalesce(i.data ->> 'invoiceSeries', case when i.invoice_number ~ 'R$' then 'BAR' else 'POS' end) = 'BAR' then 'BAR' else 'POS' end,
  greatest(1000, max(substring(i.invoice_number from '/([0-9]+)R?
from public.invoices i
where i.tenant_id is not null
  and i.tenant_id <> ''
  and i.invoice_number ~ '^INV\/[0-9]{2}-[0-9]{2}\/[0-9]+R?$'
group by i.tenant_id, 2, 3
on conflict (tenant_id, financial_year, series)
do update set
  next_value = greatest(public.invoice_sequence.next_value, excluded.next_value),
  updated_at = now();

create or replace function public.next_invoice_number(
  p_tenant_id text,
  p_financial_year text,
  p_series text default 'POS'
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_fy_short text;
  v_series text := coalesce(nullif(p_series, ''), 'POS');
  v_number text;
begin
  if p_tenant_id is null or btrim(p_tenant_id) = ''
     or p_financial_year is null or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}
     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;
)::bigint))
from public.invoices i
where i.tenant_id is not null
  and i.tenant_id <> ''
  and i.invoice_number ~ '^INV\/[0-9]{2}-[0-9]{2}\/[0-9]+R?$'
group by i.tenant_id, 2, 3
on conflict (tenant_id, financial_year, series)
do update set
  next_value = greatest(public.invoice_sequence.next_value, excluded.next_value),
  updated_at = now();

create or replace function public.next_invoice_number(
  p_tenant_id text,
  p_financial_year text,
  p_series text default 'POS'
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_fy_short text;
  v_series text := coalesce(nullif(p_series, ''), 'POS');
  v_number text;
begin
  if p_tenant_id is null or btrim(p_tenant_id) = ''
     or p_financial_year is null or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}
     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;

     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;
)::bigint))
from public.invoices i
where i.tenant_id is not null
  and i.tenant_id <> ''
  and i.invoice_number ~ '^INV\/[0-9]{2}-[0-9]{2}\/[0-9]+R?$'
group by i.tenant_id, 2, 3
on conflict (tenant_id, financial_year, series)
do update set
  next_value = greatest(public.invoice_sequence.next_value, excluded.next_value),
  updated_at = now();

create or replace function public.next_invoice_number(
  p_tenant_id text,
  p_financial_year text,
  p_series text default 'POS'
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_fy_short text;
  v_series text := coalesce(nullif(p_series, ''), 'POS');
  v_number text;
begin
  if p_tenant_id is null or btrim(p_tenant_id) = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;

     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;

     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;
)::bigint))
from public.invoices i
where i.tenant_id is not null
  and i.tenant_id <> ''
  and i.invoice_number ~ '^INV\/[0-9]{2}-[0-9]{2}\/[0-9]+R?$'
group by i.tenant_id, 2, 3
on conflict (tenant_id, financial_year, series)
do update set
  next_value = greatest(public.invoice_sequence.next_value, excluded.next_value),
  updated_at = now();

create or replace function public.next_invoice_number(
  p_tenant_id text,
  p_financial_year text,
  p_series text default 'POS'
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_fy_short text;
  v_series text := coalesce(nullif(p_series, ''), 'POS');
  v_number text;
begin
  if p_tenant_id is null or btrim(p_tenant_id) = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or v_series not in ('POS', 'BAR') then
    raise exception 'INVALID_INVOICE_SEQUENCE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from p_tenant_id then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  v_fy_short := replace(p_financial_year, '20', '');
  insert into public.invoice_sequence (tenant_id, financial_year, series, next_value, updated_at)
  values (p_tenant_id, p_financial_year, v_series, 1001, now())
  on conflict (tenant_id, financial_year, series)
  do update set
    next_value = public.invoice_sequence.next_value + 1,
    updated_at = now()
  returning next_value into v_seq;

  v_number := 'INV/' || v_fy_short || '/' || v_seq::text
    || case when v_series = 'BAR' then 'R' else '' end;

  return jsonb_build_object(
    'financialYear', p_financial_year,
    'invoiceSeries', v_series,
    'invoiceSequence', v_seq,
    'invoiceNumber', v_number
  );
end;
$$;

create or replace function public.rpc_issue_invoice(
  p_tenant_id text,
  p_session_id text,
  p_series text default 'POS',
  p_financial_year text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_class text := upper(coalesce(p_payload ->> 'billClass', ''));
  v_existing public.invoices%rowtype;
  v_fy text;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = '' then
    raise exception 'RPC_ISSUE_INVOICE_CONTEXT_REQUIRED';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;
  if v_class not in ('', 'FOOD', 'BAR') then
    raise exception 'INVALID_FISCAL_BILL_CLASS';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_existing
  from public.invoices i
  where i.tenant_id = v_tenant
    and i.session_id = p_session_id
    and (
      (v_class in ('FOOD', 'BAR') and upper(coalesce(i.data ->> 'billClass', '')) = v_class)
      or (v_class = '' and coalesce(i.data ->> 'billClass', '') = '')
    )
  order by i.created_at nulls last
  limit 1;
  if found then
    return jsonb_build_object(
      'success', true, 'idempotentReplay', true,
      'id', v_existing.id,
      'invoiceNumber', v_existing.invoice_number,
      'invoiceSequence', nullif(v_existing.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_existing.data ->> 'financialYear',
      'invoiceSeries', v_existing.data ->> 'invoiceSeries',
      'billClass', v_existing.data ->> 'billClass'
    );
  end if;

  v_fy := coalesce(nullif(p_financial_year, ''), nullif(p_payload ->> 'financialYear', ''));
  if v_fy is null then raise exception 'FINANCIAL_YEAR_REQUIRED'; end if;
  v_alloc := public.next_invoice_number(v_tenant, v_fy, coalesce(nullif(p_series, ''), 'POS'));
  v_seq := (v_alloc ->> 'invoiceSequence')::bigint;
  v_number := v_alloc ->> 'invoiceNumber';
  v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
  v_total := coalesce(nullif(p_payload ->> 'grandTotal', '')::numeric, 0);

  insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
  values (
    v_id, v_tenant, p_session_id, v_number,
    coalesce(p_payload ->> 'billNumber', ''),
    v_total, 'ISSUED',
    p_payload || jsonb_build_object(
      'id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
      'invoiceSequence', v_seq, 'financialYear', v_fy,
      'invoiceSeries', coalesce(nullif(p_series, ''), 'POS')
    )
  );

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values (
    'aud_' || replace(gen_random_uuid()::text, '-', ''),
    v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'cashierName', ''), 'system'),
    'INVOICE_ISSUED ' || v_number,
    coalesce(p_payload ->> 'correlationId', p_payload ->> 'correlation_id'),
    now()
  );

  return jsonb_build_object(
    'success', true, 'id', v_id, 'invoiceNumber', v_number,
    'invoiceSequence', v_seq, 'financialYear', v_fy,
    'invoiceSeries', coalesce(nullif(p_series, ''), 'POS'),
    'billClass', v_class
  );
end;
$$;

-- Atomic split-pair operation. Both rows are inserted in one PostgreSQL
-- transaction. If one already exists, only the missing class is inserted.
create or replace function public.rpc_issue_split_invoices(
  p_tenant_id text,
  p_session_id text,
  p_financial_year text,
  p_food_payload jsonb,
  p_bar_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_food public.invoices%rowtype;
  v_bar public.invoices%rowtype;
  v_alloc jsonb;
  v_id text;
  v_number text;
  v_seq bigint;
  v_payload jsonb;
  v_class text;
  v_series text;
  v_total numeric;
begin
  if v_tenant is null or v_tenant = '' or p_session_id is null or p_session_id = ''
     or p_financial_year !~ '^20[0-9]{2}-[0-9]{2}$'
     or upper(coalesce(p_food_payload ->> 'billClass', '')) <> 'FOOD'
     or upper(coalesce(p_bar_payload ->> 'billClass', '')) <> 'BAR' then
    raise exception 'INVALID_SPLIT_INVOICE_REQUEST';
  end if;
  if public.jwt_tenant_id() is distinct from v_tenant then
    raise exception 'TENANT_SCOPE_MISMATCH';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_tenant || ':' || p_session_id, 0));

  select i.* into v_food from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'FOOD'
   order by i.created_at nulls last limit 1;
  select i.* into v_bar from public.invoices i
   where i.tenant_id = v_tenant and i.session_id = p_session_id
     and upper(coalesce(i.data ->> 'billClass', '')) = 'BAR'
   order by i.created_at nulls last limit 1;

  if not found and v_food.id is null then
    -- no-op: explicit null checks below determine whether each class exists
    null;
  end if;

  if v_food.id is null then
    v_payload := p_food_payload; v_class := 'FOOD'; v_series := 'POS';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_food;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  if v_bar.id is null then
    v_payload := p_bar_payload; v_class := 'BAR'; v_series := 'BAR';
    v_alloc := public.next_invoice_number(v_tenant, p_financial_year, v_series);
    v_seq := (v_alloc ->> 'invoiceSequence')::bigint; v_number := v_alloc ->> 'invoiceNumber';
    v_id := 'inv_' || replace(gen_random_uuid()::text, '-', '');
    v_total := coalesce(nullif(v_payload ->> 'grandTotal', '')::numeric, 0);
    insert into public.invoices (id, tenant_id, session_id, invoice_number, bill_number, grand_total, status, data)
    values (v_id, v_tenant, p_session_id, v_number, coalesce(v_payload ->> 'billNumber', ''), v_total, 'ISSUED',
      v_payload || jsonb_build_object('id', v_id, 'invoiceNumber', v_number, 'invoice_number', v_number,
        'invoiceSequence', v_seq, 'financialYear', p_financial_year, 'invoiceSeries', v_series))
    returning * into v_bar;
    insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
    values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
      to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      coalesce(nullif(v_payload ->> 'cashierName', ''), 'system'),
      'INVOICE_ISSUED ' || v_number, v_payload ->> 'settlementId', now());
  end if;

  -- Link every already-recorded tender for this session to both
  -- fiscal documents without mutating the original payment ledger rows.
  insert into public.payment_invoice_links (tenant_id, payment_id, session_id, invoice_number)
  select pm.tenant_id, pm.id, pm.session_id, invoice_ref.invoice_number
  from public.payments pm
  cross join unnest(array[v_food.invoice_number, v_bar.invoice_number]) as invoice_ref(invoice_number)
  where pm.tenant_id = v_tenant and pm.session_id = p_session_id
  on conflict (tenant_id, payment_id, invoice_number) do nothing;

  return jsonb_build_object(
    'success', true,
    'foodInvoice', jsonb_build_object(
      'id', v_food.id, 'invoiceNumber', v_food.invoice_number,
      'invoiceSequence', nullif(v_food.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_food.data ->> 'financialYear', 'invoiceSeries', v_food.data ->> 'invoiceSeries'
    ),
    'barInvoice', jsonb_build_object(
      'id', v_bar.id, 'invoiceNumber', v_bar.invoice_number,
      'invoiceSequence', nullif(v_bar.data ->> 'invoiceSequence', '')::bigint,
      'financialYear', v_bar.data ->> 'financialYear', 'invoiceSeries', v_bar.data ->> 'invoiceSeries'
    )
  );
end;
$$;

create or replace function public.rpc_record_payment(
  p_tenant_id text,
  p_session_id text,
  p_invoice_number text,
  p_amount numeric,
  p_payment_method text default 'CASH',
  p_correlation_id text default null,
  p_payload jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenant text := coalesce(nullif(p_tenant_id, ''), public.jwt_tenant_id());
  v_id text;
  v_existing public.payments%rowtype;
  v_invoice_numbers text[];
begin
  if v_tenant is null or v_tenant = '' then raise exception 'RPC_RECORD_PAYMENT: no tenant in context'; end if;
  if public.jwt_tenant_id() is distinct from v_tenant then raise exception 'TENANT_SCOPE_MISMATCH'; end if;

  if p_correlation_id is not null and p_correlation_id <> '' then
    select pm.* into v_existing from public.payments pm
    where pm.tenant_id = v_tenant and pm.data ->> 'correlationId' = p_correlation_id limit 1;
    if found then
      return jsonb_build_object('success', true, 'idempotentReplay', true,
        'id', v_existing.id, 'paymentId', v_existing.id);
    end if;
  end if;

  select coalesce(array_agg(distinct value), '{}'::text[])
    into v_invoice_numbers
  from jsonb_array_elements_text(
    case when jsonb_typeof(p_payload -> 'invoiceNumbers') = 'array'
      then p_payload -> 'invoiceNumbers' else '[]'::jsonb end
  ) as invoice_list(value);
  if cardinality(v_invoice_numbers) = 0 and nullif(p_invoice_number, '') is not null then
    v_invoice_numbers := array[p_invoice_number];
  end if;

  v_id := 'pay_' || replace(gen_random_uuid()::text, '-', '');
  insert into public.payments
    (id, tenant_id, session_id, bill_number, invoice_number, invoice_numbers, amount, payment_method, status, data)
  values (
    v_id, v_tenant, p_session_id,
    coalesce(p_payload ->> 'billNumber', ''),
    coalesce(nullif(p_invoice_number, ''), p_payload ->> 'invoiceNumber', ''),
    v_invoice_numbers, coalesce(p_amount, 0),
    upper(coalesce(nullif(p_payment_method, ''), 'CASH')), 'SETTLED',
    p_payload || jsonb_build_object('id', v_id, 'paymentId', v_id,
      'correlationId', p_correlation_id, 'invoiceNumbers', to_jsonb(v_invoice_numbers))
  );

  insert into public.payment_invoice_links (tenant_id, payment_id, session_id, invoice_number)
  select v_tenant, v_id, p_session_id, invoice_ref.invoice_number
  from unnest(v_invoice_numbers) as invoice_ref(invoice_number)
  on conflict (tenant_id, payment_id, invoice_number) do nothing;

  insert into public.audit_logs (id, tenant_id, time, user_name, action, correlation_id, created_at)
  values ('aud_' || replace(gen_random_uuid()::text, '-', ''), v_tenant,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    coalesce(nullif(p_payload ->> 'receivedByName', ''), 'system'),
    'PAYMENT_RECORDED ' || coalesce(nullif(p_invoice_number, ''), 'N/A') || ' amt=' || coalesce(p_amount, 0)::text,
    p_correlation_id, now());

  return jsonb_build_object('success', true, 'id', v_id, 'paymentId', v_id,
    'invoiceNumber', p_invoice_number, 'invoiceNumbers', to_jsonb(v_invoice_numbers));
end;
$$;

revoke all on function public.next_invoice_number(text, text, text) from public, anon;
revoke all on function public.rpc_issue_invoice(text, text, text, text, jsonb) from public, anon;
revoke all on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) from public, anon;
revoke all on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) from public, anon;
grant execute on function public.next_invoice_number(text, text, text) to authenticated;
grant execute on function public.rpc_issue_invoice(text, text, text, text, jsonb) to authenticated;
grant execute on function public.rpc_issue_split_invoices(text, text, text, jsonb, jsonb) to authenticated;
grant execute on function public.rpc_record_payment(text, text, text, numeric, text, text, jsonb) to authenticated;
