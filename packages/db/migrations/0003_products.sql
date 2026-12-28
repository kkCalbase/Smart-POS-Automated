create table product_categories (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  name        citext not null check (length(name) between 1 and 60),
  created_at  timestamptz not null default now(),
  unique (tenant_id, name),
  unique (tenant_id, id)
);

create table products (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  name                citext not null check (length(name) between 2 and 160),
  sku                 citext check (sku is null or sku ~ '^[A-Za-z0-9._/-]{1,40}$'),
  barcode             text check (barcode is null or barcode ~ '^[A-Za-z0-9-]{4,32}$'),
  category_id         uuid,
  -- how the product is counted: weight and volume units may be sold in fractions
  unit                text not null default 'PCS'
                      check (unit in ('PCS','KG','G','L','ML','M','PACK','BOX','DOZEN')),
  selling_price_cents bigint not null check (selling_price_cents between 0 and 100000000000),
  cost_price_cents    bigint check (cost_price_cents is null or cost_price_cents between 0 and 100000000000),
  tax_category        text not null default 'STANDARD'
                      check (tax_category in ('STANDARD','ZERO_RATED','EXEMPT')),
  -- products are archived, never deleted: past sales must still point at them
  status              text not null default 'ACTIVE' check (status in ('ACTIVE','ARCHIVED')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, id),
  -- removing a category leaves its products without one (PostgreSQL 15+ column list)
  foreign key (tenant_id, category_id) references product_categories(tenant_id, id)
    on delete set null (category_id)
);

-- one name, SKU and barcode per business, so the till never scans the wrong item
create unique index products_name_unique    on products (tenant_id, name);
create unique index products_sku_unique     on products (tenant_id, sku) where sku is not null;
create unique index products_barcode_unique on products (tenant_id, barcode) where barcode is not null;
create index products_category on products (tenant_id, category_id);

create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger products_touch before update on products
  for each row execute function touch_updated_at();

-- Row-Level Security, same rule as every other tenant table
do $$
declare t text;
begin
  foreach t in array array['product_categories','products']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

grant select, insert, update, delete on product_categories to kyapta_app;
grant select, insert, update on products to kyapta_app;  -- no delete: archive instead