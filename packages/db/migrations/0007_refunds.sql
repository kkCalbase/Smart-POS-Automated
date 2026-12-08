-- Feature 7: refunds. A refund returns some or all of what was sold on an earlier sale,
-- at any time, and is recorded as a numbered credit note. Like sales, refunds are
-- written once and never edited. Cash refunds come out of an open till drawer (shift).

-- refund lines point at the exact sale line they return
alter table sale_lines add constraint sale_lines_tenant_id_unique unique (tenant_id, id);

create table refunds (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  branch_id      uuid not null,                     -- where the goods came back
  sale_id        uuid not null,                     -- the original sale
  number         text not null,                     -- credit note, e.g. HQ-CN-000001
  shift_id       uuid,                              -- the drawer a cash refund came out of
  refunded_by    uuid not null,
  reason         text not null check (length(reason) between 3 and 300),
  restock        boolean not null,                  -- false for damaged goods
  method         text not null check (method in ('CASH','MPESA','CARD')),
  reference      text check (reference is null or length(reference) <= 40),
  net_cents      bigint not null,
  tax_cents      bigint not null,
  total_cents    bigint not null check (total_cents > 0),
  rounding_cents bigint not null default 0,         -- cash rounding, as on the sale
  amount_cents   bigint not null check (amount_cents > 0),  -- what the customer got back
  created_at     timestamptz not null default now(),
  check (method <> 'CASH' or shift_id is not null),
  check (method <> 'MPESA' or reference is not null),
  unique (tenant_id, number),
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, sale_id) references sales(tenant_id, id),
  foreign key (tenant_id, shift_id) references shifts(tenant_id, id),
  foreign key (tenant_id, refunded_by) references users(tenant_id, id)
);
create index refunds_sale on refunds (tenant_id, sale_id);
create index refunds_recent on refunds (tenant_id, branch_id, created_at desc);
create index refunds_shift on refunds (tenant_id, shift_id);

create table refund_lines (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null,
  refund_id     uuid not null,
  sale_line_id  uuid not null,
  product_id    uuid not null,
  qty_milli     bigint not null check (qty_milli > 0),
  net_cents     bigint not null,
  tax_cents     bigint not null,
  total_cents   bigint not null,
  foreign key (tenant_id, refund_id) references refunds(tenant_id, id),
  foreign key (tenant_id, sale_line_id) references sale_lines(tenant_id, id),
  foreign key (tenant_id, product_id) references products(tenant_id, id)
);
create index refund_lines_sale_line on refund_lines (tenant_id, sale_line_id);

do $$
declare t text;
begin
  foreach t in array array['refunds','refund_lines']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

-- written once, never changed
grant select, insert on refunds, refund_lines to kyapta_app;