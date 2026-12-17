-- Feature 11: customers and credit sales ("lipa baadaye").
-- A customer can buy on account up to a credit limit the owner sets, and pay back
-- later in cash, M-Pesa or card. Every shilling on an account is a line in an
-- append-only ledger; the balance on the customer is kept in step with it.

create table customers (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  name                text not null check (length(name) between 2 and 120),
  phone               text check (phone is null or phone ~ '^254[17][0-9]{8}$'),
  kra_pin             text check (kra_pin is null or kra_pin ~ '^[AP][0-9]{9}[A-Z]$'),
  notes               text check (notes is null or length(notes) <= 500),
  credit_limit_cents  bigint not null default 0 check (credit_limit_cents >= 0),
  -- what the customer owes now: always the sum of their ledger (kept in step under a row lock)
  balance_cents       bigint not null default 0,
  is_active           boolean not null default true,
  created_by          uuid not null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, created_by) references users(tenant_id, id)
);
create unique index customers_phone_once on customers (tenant_id, phone) where phone is not null;
create index customers_name on customers (tenant_id, lower(name));
create index customers_owing on customers (tenant_id) where balance_cents <> 0;

-- a sale can name its customer (always for a sale on account)
alter table sales add column customer_id uuid;
alter table sales add foreign key (tenant_id, customer_id) references customers(tenant_id, id);
create index sales_customer on sales (tenant_id, customer_id, created_at) where customer_id is not null;

-- "On account": the part of a sale the customer will pay later, or a refund put back on their account
alter table sale_payments drop constraint sale_payments_method_check;
alter table sale_payments add constraint sale_payments_method_check check (method in ('CASH','MPESA','CARD','ACCOUNT'));
alter table refunds drop constraint refunds_method_check;
alter table refunds add constraint refunds_method_check check (method in ('CASH','MPESA','CARD','ACCOUNT'));

-- One line per change to what a customer owes. + they owe more, - they owe less.
--   SALE        bought on account                 VOID     that sale was voided
--   PAYMENT     paid back (cash, M-Pesa or card)  REFUND   goods returned, put back on the account
--   ADJUSTMENT  a manager's correction, e.g. a debt brought over from the old book, or written off
create table customer_ledger (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  customer_id       uuid not null,
  branch_id         uuid not null,
  kind              text not null check (kind in ('SALE','VOID','PAYMENT','REFUND','ADJUSTMENT')),
  amount_cents      bigint not null check (amount_cents <> 0),
  balance_after     bigint not null,
  sale_id           uuid,
  refund_id         uuid,
  number            text,                                   -- payment receipt number, e.g. HQ-PAY-000001
  method            text check (method in ('CASH','MPESA','CARD')),
  reference         text,
  mpesa_request_id  uuid,
  shift_id          uuid,                                   -- the drawer a cash payment went into
  note              text check (note is null or length(note) <= 300),
  created_by        uuid not null,
  created_at        timestamptz not null default now(),
  check ((kind in ('SALE','VOID')) = (sale_id is not null)),
  check ((kind = 'REFUND') = (refund_id is not null)),
  check ((kind = 'PAYMENT') = (method is not null and number is not null and amount_cents < 0)),
  check (kind <> 'SALE' or amount_cents > 0),
  check (kind not in ('VOID','REFUND') or amount_cents < 0),
  check (kind <> 'ADJUSTMENT' or note is not null),
  check (method is distinct from 'CASH' or shift_id is not null),
  check (method is distinct from 'MPESA' or reference is not null or mpesa_request_id is not null),
  foreign key (tenant_id, customer_id) references customers(tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, sale_id) references sales(tenant_id, id),
  foreign key (tenant_id, refund_id) references refunds(tenant_id, id),
  foreign key (tenant_id, mpesa_request_id) references mpesa_requests(tenant_id, id),
  foreign key (tenant_id, shift_id) references shifts(tenant_id, id),
  foreign key (tenant_id, created_by) references users(tenant_id, id)
);
create index customer_ledger_statement on customer_ledger (tenant_id, customer_id, created_at, id);
create index customer_ledger_shift on customer_ledger (shift_id) where shift_id is not null;
create unique index customer_ledger_number_once on customer_ledger (tenant_id, number) where number is not null;
create unique index customer_ledger_mpesa_once on customer_ledger (tenant_id, reference) where method = 'MPESA' and reference is not null;
create unique index customer_ledger_request_once on customer_ledger (mpesa_request_id) where mpesa_request_id is not null;
-- a sale goes on an account once, and comes off it (void) once
create unique index customer_ledger_sale_once on customer_ledger (sale_id, kind) where sale_id is not null;

do $$
declare t text;
begin
  foreach t in array array['customers','customer_ledger']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

grant select, insert on customers to kyapta_app;
grant update (name, phone, kra_pin, notes, credit_limit_cents, balance_cents, is_active, updated_at) on customers to kyapta_app;
-- the ledger is history: rows are added, never changed or removed
grant select, insert on customer_ledger to kyapta_app;

-- payment receipt numbers for every existing branch (new branches get them automatically)
insert into document_sequences (tenant_id, scope, doc_type, prefix)
  select tenant_id, code, 'PAYMENT', code || '-PAY-' from branches
  on conflict do nothing;

-- new permissions, and who gets them in businesses that already exist
insert into permissions (code, description) values
  ('customers.view',   'See customers and what they owe'),
  ('customers.manage', 'Add and edit customers'),
  ('customers.credit', 'Set credit limits and correct customer balances'),
  ('sales.credit',     'Sell on account (up to the customer''s credit limit)')
on conflict do nothing;

insert into role_permissions (tenant_id, role_id, permission_code)
  select r.tenant_id, r.id, p.code
    from roles r
    join (values
      ('Owner', 'customers.view'), ('Owner', 'customers.manage'), ('Owner', 'customers.credit'), ('Owner', 'sales.credit'),
      ('Branch Manager', 'customers.view'), ('Branch Manager', 'customers.manage'), ('Branch Manager', 'customers.credit'), ('Branch Manager', 'sales.credit'),
      ('Cashier', 'customers.view'), ('Cashier', 'customers.manage'), ('Cashier', 'sales.credit'),
      ('Accountant', 'customers.view')
    ) as p(role, code) on p.role = r.name
   where r.is_system
on conflict do nothing;