-- Enforce one canonical tax configuration per tenant.
-- Existing tenant rows were checked for duplicates before applying this index.
create unique index if not exists tax_configurations_tenant_id_uidx
  on public.tax_configurations (tenant_id);
