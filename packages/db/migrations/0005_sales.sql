-- Feature 5: the till. A sale, its lines and its payments are written once and never
-- edited. A mistake is undone by voiding the sale (with a reason), which puts the
-- stock back; the original record stays for the audit trail and for KRA.

create table sales (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id),
  branch_id            uuid not null,
  number               text not null,                 -- e.g. HQ-RCP-000001
  cashier_id           uuid not null,
  prices_include_tax   boolean not null,              -- the setting when the sale was made
  vat_registered       boolean not null,
  gross_cents          bigint not null,               -- before discount
  discount_cents       bigint not null default 0 check (discount_cents >= 0),
  net_cents            bigint not null,               -- excluding VAT
  tax_cents            bigint not null,
  total_cents          bigint not null check (total_cents >= 0),
  rounding_cents       bigint not null default 0,     -- cash rounding, e.g. -75 when 675.75 becomes 675.00
  amount_due_cents     bigint not null,               -- total + rounding
  paid_cents           bigint not null,
  change_cents         bigint not null default 0 check (change_cents >= 0),
  status               text not null default 'COMPLETED' check (status in ('COMPLETED','VOIDED')),
  voided_at            timestamptz,
  voided_by            uuid,
  void_reason          text check (void_reason is null or length(void_reason) between 3 and 300),
  created_at           timestamptz not null default now(),
  check (paid_cents >= amount_due_cents),
  check (status <> 'VOIDED' or (voided_at is not null and voided_by is not null and void_reason is not null)),
  unique (tenant_id, number),
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, cashier_id) references users(tenant_id, id),
  foreign key (tenant_id, voided_by) references users(tenant_id, id)
);
create index sales_recent on sales (tenant_id, branch_id, created_at desc);

create table sale_lines (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null,
  sale_id           uuid not null,
  line_no           int not null,
  product_id        uuid not null,
  name              text not null,                    -- as it was when sold, for the receipt
  unit              text not null,
  qty_milli         bigint not null check (qty_milli > 0),
  unit_price_cents  bigint not null check (unit_price_cents >= 0),
  discount_cents    bigint not null default 0,
  tax_category      text not null check (tax_category in ('STANDARD','ZERO_RATED','EXEMPT','NON_VAT')),
  rate_bp           int not null,
  net_cents         bigint not null,
  tax_cents         bigint not null,
  total_cents       bigint not null,
  unique (tenant_id, sale_id, line_no),
  foreign key (tenant_id, sale_id) references sales(tenant_id, id),
  foreign key (tenant_id, product_id) references products(tenant_id, id)
);

create table sale_payments (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null,
  sale_id       uuid not null,
  method        text not null check (method in ('CASH','MPESA','CARD')),
  amount_cents  bigint not null check (amount_cents > 0),
  reference     text check (reference is null or length(reference) <= 40),  -- M-Pesa code, card slip no.
  foreign key (tenant_id, sale_id) references sales(tenant_id, id)
);
create unique index sale_payments_mpesa_once on sale_payments (tenant_id, reference) where method = 'MPESA';

-- stock movements from sales point back at the sale
alter table stock_movements add column sale_id uuid;
alter table stock_movements add foreign key (tenant_id, sale_id) references sales(tenant_id, id);

-- receipt numbers for every existing branch (new branches get them automatically)
insert into document_sequences (tenant_id, scope, doc_type, prefix)
  select tenant_id, code, 'RECEIPT', code || '-RCP-' from branches
  on conflict do nothing;

do $$
declare t text;
begin
  foreach t in array array['sales','sale_lines','sale_payments']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

grant select, insert on sales, sale_lines, sale_payments to kyapta_app;
-- the only change ever made to a sale is voiding it
grant update (status, voided_at, voided_by, void_reason) on sales to kyapta_app;