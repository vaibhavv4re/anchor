-- Anchor Print Station infrastructure.
-- Stations are provisioned by an administrator. Device tokens are stored as SHA-256
-- hashes; only the station-specific RPCs accept the plaintext token.
create extension if not exists pgcrypto;

create table if not exists public.print_stations (
  id text primary key,
  tenant_id text not null,
  station_code text not null,
  display_name text not null,
  station_type text not null check (station_type in ('KITCHEN','BAR','CASHIER')),
  device_token_hash text not null,
  printer_name text,
  is_active boolean not null default true,
  last_seen_at timestamptz,
  agent_version text,
  capabilities jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, station_code)
);

create table if not exists public.print_jobs (
  id text primary key default ('prn_' || replace(gen_random_uuid()::text, '-', '')),
  tenant_id text not null,
  station_id text not null references public.print_stations(id),
  job_type text not null check (job_type in ('KOT','BOT','RECEIPT','FOOD_INVOICE','BAR_VAT_BILL','TEST')),
  source_id text,
  idempotency_key text not null,
  payload jsonb not null,
  status text not null default 'QUEUED'
    check (status in ('QUEUED','CLAIMED','SPOOLER_ACCEPTED','FAILED','UNKNOWN','CANCELLED')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  claimed_by text,
  spooler_job_id integer,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, idempotency_key)
);

create index if not exists print_jobs_station_pending_idx
  on public.print_jobs (station_id, status, available_at, created_at);
create index if not exists print_jobs_lease_idx
  on public.print_jobs (status, lease_expires_at)
  where status = 'CLAIMED';

alter table public.print_stations enable row level security;
alter table public.print_jobs enable row level security;
-- No direct client access. Provisioning/enqueueing is performed by trusted server
-- paths; station agents can only use the narrowly-scoped SECURITY DEFINER RPCs.
revoke all on public.print_stations from anon, authenticated;
revoke all on public.print_jobs from anon, authenticated;

create or replace function public.print_station_auth(p_station_id text, p_device_token text)
returns boolean
language sql
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1 from public.print_stations s
    where s.id = p_station_id
      and s.is_active
      and s.device_token_hash = encode(digest(coalesce(p_device_token,''), 'sha256'), 'hex')
  );
$$;
revoke all on function public.print_station_auth(text,text) from public, anon, authenticated;

create or replace function public.print_station_heartbeat(
  p_station_id text, p_device_token text, p_agent_version text default null,
  p_printer_name text default null, p_capabilities jsonb default '{}'::jsonb
) returns boolean
language plpgsql security definer set search_path = public, extensions
as $$
begin
  update public.print_stations
     set last_seen_at = now(), agent_version = p_agent_version,
         printer_name = coalesce(p_printer_name, printer_name),
         capabilities = coalesce(p_capabilities, '{}'::jsonb), updated_at = now()
   where id = p_station_id and is_active
     and device_token_hash = encode(digest(coalesce(p_device_token,''), 'sha256'), 'hex');
  return found;
end;
$$;
grant execute on function public.print_station_heartbeat(text,text,text,text,jsonb) to anon, authenticated;

create or replace function public.claim_print_jobs(
  p_station_id text, p_device_token text, p_agent_instance text,
  p_limit integer default 5, p_lease_seconds integer default 90
) returns setof public.print_jobs
language plpgsql security definer set search_path = public, extensions
as $$
begin
  if not public.print_station_auth(p_station_id, p_device_token) then
    raise exception 'Invalid station credentials' using errcode = '28000';
  end if;

  -- A station may have printed after claiming but crashed before acknowledging.
  -- An expired lease is therefore ambiguous: require manual inspection/reprint.
  -- Never automatically requeue a job that may already have reached the spooler.
  update public.print_jobs
     set status = 'UNKNOWN', claimed_at = null, lease_expires_at = null,
         claimed_by = null,
         last_error = coalesce(last_error, 'Agent lease expired before print outcome was acknowledged; inspect printer before any manual reprint.'),
         updated_at = now()
   where station_id = p_station_id and status = 'CLAIMED'
     and lease_expires_at < now();

  return query
  with picked as (
    select j.id from public.print_jobs j
     where j.station_id = p_station_id and j.status = 'QUEUED'
       and j.available_at <= now() and j.attempts < j.max_attempts
     order by j.created_at
     for update skip locked
     limit greatest(1, least(coalesce(p_limit,5),20))
  )
  update public.print_jobs j
     set status = 'CLAIMED', attempts = attempts + 1, claimed_at = now(),
         lease_expires_at = now() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds,90),600))),
         claimed_by = p_agent_instance, updated_at = now()
    from picked where j.id = picked.id
  returning j.*;
end;
$$;
grant execute on function public.claim_print_jobs(text,text,text,integer,integer) to anon, authenticated;

create or replace function public.finish_print_job(
  p_station_id text, p_device_token text, p_job_id text, p_outcome text,
  p_spooler_job_id integer default null, p_error text default null
) returns boolean
language plpgsql security definer set search_path = public, extensions
as $$
begin
  if not public.print_station_auth(p_station_id, p_device_token) then
    raise exception 'Invalid station credentials' using errcode = '28000';
  end if;
  if p_outcome not in ('SPOOLER_ACCEPTED','FAILED','UNKNOWN') then
    raise exception 'Invalid print outcome';
  end if;
  update public.print_jobs
     set spooler_job_id = p_spooler_job_id,
         last_error = left(p_error,2000), claimed_at = null,
         lease_expires_at = null, updated_at = now(),
         available_at = case when p_outcome = 'FAILED' and attempts < max_attempts
           then now() + make_interval(secs => least(300, 15 * attempts)) else available_at end,
         status = case when p_outcome = 'FAILED' and attempts < max_attempts
           then 'QUEUED' else p_outcome end
   where id = p_job_id and station_id = p_station_id and status = 'CLAIMED';
  return found;
end;
$$;
grant execute on function public.finish_print_job(text,text,text,text,integer,text) to anon, authenticated;
