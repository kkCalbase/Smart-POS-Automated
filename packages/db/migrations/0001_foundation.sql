create extension if not exists pgcrypto;
create extension if not exists citext;

-- Application role (no superuser, no BYPASSRLS, does not own any table)

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'kyapta_app') then
    create role kyapta_app login password '1504c321989d1b6476232a10a13d90b633f46a661253944c1baa2476e478dee2' nosuperuser nobypassrls nocreatedb nocreaterole;
  end if;
end $$;

grant usage on schema public to kyapta_app;

-- The tenant for the current transaction, set by the API with
--   select set_config('app.tenant_id', '<uuid>', true)
-- Returns null when not set, so every RLS policy fails closed.
create or replace function app_tenant_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

create table tenants (
  id              uuid primary key default gen_random_uuid(),
  slug            citext not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{2,40}$'),
  name            text not null,
  kra_pin         text check (kra_pin is null or kra_pin ~ '^[A-Z][0-9]{9}[A-Z]$'),
  vat_registered  boolean not null default false,
  currency        char(3) not null default 'KES',
  prices_include_tax boolean not null default true,
  status          text not null default 'TRIAL'
                  check (status in ('TRIAL','ACTIVE','PAST_DUE','READ_ONLY','SUSPENDED','CANCELLED')),
  created_at      timestamptz not null default now()
);

create table branches (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  code        text not null check (code ~ '^[A-Z0-9]{2,8}$'),
  name        text not null,
  created_at  timestamptz not null default now(),
  unique (tenant_id, code),
  unique (tenant_id, id)
);


create table users (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  email            citext,
  phone            text,
  full_name        text not null,
  password_hash    text,
  pin_hash         text,
  status           text not null default 'ACTIVE' check (status in ('ACTIVE','DISABLED')),
  failed_logins    int not null default 0,
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  unique (tenant_id, email),
  unique (tenant_id, id)
);

-- Global catalogue of capabilities; not tenant data.
create table permissions (
  code         text primary key check (code ~ '^[a-z_]+\.[a-z_]+$'),
  description  text not null
);

create table roles (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  name        text not null,
  is_system   boolean not null default false,
  created_at  timestamptz not null default now(),
  unique (tenant_id, name),
  unique (tenant_id, id)
);

create table role_permissions (
  tenant_id        uuid not null,
  role_id          uuid not null,
  permission_code  text not null references permissions(code),
  primary key (role_id, permission_code),
  foreign key (tenant_id, role_id) references roles(tenant_id, id) on delete cascade
);

-- branch_id null = the role applies in every branch
create table user_roles (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null,
  user_id    uuid not null,
  role_id    uuid not null,
  branch_id  uuid,
  foreign key (tenant_id, user_id) references users(tenant_id, id) on delete cascade,
  foreign key (tenant_id, role_id) references roles(tenant_id, id) on delete cascade,
  foreign key (tenant_id, branch_id) references branches(tenant_id, id)
);
create unique index user_roles_unique on user_roles (user_id, role_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'));


create table sessions (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null,
  user_id     uuid not null,
  token_hash  bytea not null unique,
  kind        text not null check (kind in ('WEB','POS')),
  device_id   text,
  ip          inet,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  foreign key (tenant_id, user_id) references users(tenant_id, id) on delete cascade
);

create table audit_logs (
  id           bigserial primary key,
  tenant_id    uuid not null references tenants(id),
  seq          bigint not null,
  occurred_at  timestamptz not null default now(),
  user_id      uuid,
  action       text not null,
  entity_type  text not null,
  entity_id    text,
  before       jsonb,
  after        jsonb,
  reason       text,
  device_id    text,
  ip           inet,
  prev_hash    bytea,
  hash         bytea not null,
  unique (tenant_id, seq)
);

-- Timezone-independent timestamp text used inside the hash
create or replace function audit_ts(t timestamptz) returns text
language sql immutable as $$
  select to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

create or replace function audit_logs_chain() returns trigger
language plpgsql as $$
declare
  last record;
begin
  -- serialise writers per tenant so the chain has no forks
  perform pg_advisory_xact_lock(hashtextextended(new.tenant_id::text, 0));
  select seq, hash into last from audit_logs
   where tenant_id = new.tenant_id order by seq desc limit 1;
  new.seq := coalesce(last.seq, 0) + 1;
  new.prev_hash := last.hash;
  new.occurred_at := now();
  new.hash := digest(
    coalesce(encode(last.hash, 'hex'), '') || '|' ||
    new.tenant_id::text || '|' || new.seq::text || '|' || audit_ts(new.occurred_at) || '|' ||
    coalesce(new.user_id::text, '') || '|' || new.action || '|' || new.entity_type || '|' ||
    coalesce(new.entity_id, '') || '|' || coalesce(new.before::text, '') || '|' ||
    coalesce(new.after::text, '') || '|' || coalesce(new.reason, ''),
    'sha256');
  return new;
end $$;

create trigger audit_logs_chain before insert on audit_logs
  for each row execute function audit_logs_chain();

create or replace function forbid_change() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'P0001';
end $$;

create trigger audit_logs_no_update before update or delete on audit_logs
  for each row execute function forbid_change();

create table document_sequences (
  tenant_id   uuid not null references tenants(id),
  scope       text not null,          -- e.g. branch code 'HQ' or terminal 'HQ-T01'
  doc_type    text not null,          -- INVOICE, CREDIT_NOTE, PO, GRN, RECEIPT ...
  prefix      text not null,
  next_value  bigint not null default 1 check (next_value > 0),
  pad         int not null default 6,
  primary key (tenant_id, scope, doc_type)
);

-- Takes the next number inside the caller's transaction. The row lock means a
-- rolled-back transaction gives its number back, so numbers stay gap-free.
create or replace function next_document_number(p_scope text, p_doc_type text)
returns text
language plpgsql as $$
declare
  v_prefix text; v_value bigint; v_pad int;
begin
  update document_sequences
     set next_value = next_value + 1
   where tenant_id = app_tenant_id() and scope = p_scope and doc_type = p_doc_type
  returning prefix, next_value - 1, pad into v_prefix, v_value, v_pad;
  if not found then
    raise exception 'no document sequence for % / %', p_scope, p_doc_type using errcode = 'P0002';
  end if;
  return v_prefix || lpad(v_value::text, v_pad, '0');
end $$;

create table idempotency_keys (
  tenant_id     uuid not null references tenants(id),
  key           text not null check (length(key) between 8 and 200),
  request_hash  text not null,
  status_code   int,
  response      jsonb,
  created_at    timestamptz not null default now(),
  completed_at  timestamptz,
  primary key (tenant_id, key)
);

alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_self on tenants
  using (id = app_tenant_id()) with check (id = app_tenant_id());

do $$
declare t text;
begin
  foreach t in array array['branches','users','roles','role_permissions','user_roles',
                           'sessions','audit_logs','document_sequences','idempotency_keys']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;


grant select, update on tenants to kyapta_app;
grant select, insert, update, delete on branches, users, roles, role_permissions, user_roles,
  sessions, document_sequences, idempotency_keys to kyapta_app;
grant select, insert on audit_logs to kyapta_app;           -- no update/delete: append-only
grant select on permissions to kyapta_app;
grant usage on all sequences in schema public to kyapta_app;
grant execute on function app_tenant_id(), next_document_number(text, text) to kyapta_app;

create or replace function auth_find_user(p_tenant_slug text, p_email text)
returns table (tenant_id uuid, tenant_status text, user_id uuid, password_hash text,
               user_status text, failed_logins int, locked_until timestamptz)
language sql stable security definer set search_path = public as $$
  select t.id, t.status, u.id, u.password_hash, u.status, u.failed_logins, u.locked_until
    from tenants t join users u on u.tenant_id = t.id
   where t.slug = p_tenant_slug::citext and u.email = p_email::citext
$$;

create or replace function auth_find_session(p_token_hash bytea)
returns table (session_id uuid, tenant_id uuid, user_id uuid, kind text, expires_at timestamptz,
               revoked_at timestamptz, tenant_status text, user_status text, device_id text)
language sql stable security definer set search_path = public as $$
  select s.id, s.tenant_id, s.user_id, s.kind, s.expires_at, s.revoked_at, t.status, u.status, s.device_id
    from sessions s
    join tenants t on t.id = s.tenant_id
    join users u on u.id = s.user_id
   where s.token_hash = p_token_hash
$$;

revoke all on function auth_find_user(text, text) from public;
revoke all on function auth_find_session(bytea) from public;
grant execute on function auth_find_user(text, text), auth_find_session(bytea) to kyapta_app;

insert into permissions (code, description) values
  ('sales.sell',              'Sell and take payment'),
  ('sales.discount_small',    'Give a discount up to the cashier limit'),
  ('sales.discount_large',    'Give a discount above the cashier limit'),
  ('sales.refund',            'Refund a sale'),
  ('sales.void',              'Void a completed sale'),
  ('catalog.view',            'View products and prices'),
  ('catalog.manage',          'Create and edit products'),
  ('catalog.change_price',    'Change selling prices'),
  ('inventory.receive',       'Receive stock (GRN)'),
  ('inventory.adjust',        'Adjust stock levels'),
  ('purchasing.manage',       'Create purchase orders'),
  ('purchasing.pay',          'Pay suppliers'),
  ('finance.expense',         'Record expenses'),
  ('finance.view_cost',       'See cost prices and profit'),
  ('reports.view',            'View reports'),
  ('users.manage',            'Manage users and roles'),
  ('settings.manage',         'Change company, tax and branch settings'),
  ('branches.manage',         'Create and edit branches'),
  ('audit.view',              'Read the audit log');
