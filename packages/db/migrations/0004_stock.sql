-- Feature 4: stock per branch. Quantities are in thousandths (1 kg = 1000, 2 pieces = 2000),
-- so weighed goods are exact. Every change is a row in stock_movements, which can never be
-- edited or deleted; stock_levels is the running total kept in step in the same transaction.

-- Deliveries received from suppliers (goods received notes)
create table stock_receipts (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  branch_id      uuid not null,
  number         text not null,                       -- e.g. HQ-GRN-000001
  supplier_name  text check (supplier_name is null or length(supplier_name) <= 120),
  supplier_ref   text check (supplier_ref is null or length(supplier_ref) <= 60),  -- their invoice / delivery note no.
  note           text check (note is null or length(note) <= 300),
  received_by    uuid not null,
  created_at     timestamptz not null default now(),
  unique (tenant_id, number),
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, received_by) references users(tenant_id, id)
);

create table stock_receipt_lines (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null,
  receipt_id       uuid not null,
  product_id       uuid not null,
  qty_milli        bigint not null check (qty_milli > 0),
  unit_cost_cents  bigint check (unit_cost_cents is null or unit_cost_cents >= 0),
  foreign key (tenant_id, receipt_id) references stock_receipts(tenant_id, id),
  foreign key (tenant_id, product_id) references products(tenant_id, id)
);

-- Running totals: one row per branch and product, created on first movement
create table stock_levels (
  tenant_id            uuid not null,
  branch_id            uuid not null,
  product_id           uuid not null,
  qty_milli            bigint not null default 0,
  reorder_level_milli  bigint not null default 0 check (reorder_level_milli >= 0),
  updated_at           timestamptz not null default now(),
  primary key (tenant_id, branch_id, product_id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, product_id) references products(tenant_id, id)
);

-- The ledger: append-only
create table stock_movements (
  id                 bigserial primary key,
  tenant_id          uuid not null,
  branch_id          uuid not null,
  product_id         uuid not null,
  kind               text not null check (kind in ('RECEIVE','ADJUST','SALE','RETURN','TRANSFER_IN','TRANSFER_OUT')),
  qty_change_milli   bigint not null check (qty_change_milli <> 0),
  balance_after_milli bigint not null,
  reason             text check (reason is null or reason in
                       ('COUNT','DAMAGED','EXPIRED','THEFT','OWN_USE','FOUND','OTHER')),
  note               text check (note is null or length(note) <= 300),
  receipt_id         uuid,
  user_id            uuid not null,
  created_at         timestamptz not null default now(),
  -- an adjustment always says why
  check (kind <> 'ADJUST' or reason is not null),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, product_id) references products(tenant_id, id),
  foreign key (tenant_id, receipt_id) references stock_receipts(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);
create index stock_movements_product on stock_movements (tenant_id, branch_id, product_id, id desc);
create index stock_receipts_recent on stock_receipts (tenant_id, branch_id, created_at desc);

do $$
declare t text;
begin
  foreach t in array array['stock_receipts','stock_receipt_lines','stock_levels','stock_movements']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

-- receipts and the ledger are written once and never changed
grant select, insert on stock_receipts, stock_receipt_lines, stock_movements to kyapta_app;
grant select, insert, update on stock_levels to kyapta_app;
grant usage on sequence stock_movements_id_seq to kyapta_app;