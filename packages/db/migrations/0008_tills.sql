-- Feature 8: till mode. A manager turns a shop computer into a named till. The browser
-- keeps a secret till key (only its SHA-256 is stored here); with it, cashiers sign in
-- by tapping their name and entering their 4-digit PIN. Removing a till cuts it off.

create table tills (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  branch_id     uuid not null,
  name          text not null check (length(name) between 1 and 40),
  token_hash    bytea not null unique,
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz,
  revoked_at    timestamptz,
  revoked_by    uuid,
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, created_by) references users(tenant_id, id),
  foreign key (tenant_id, revoked_by) references users(tenant_id, id)
);
-- no two working tills with the same name at a branch
create unique index tills_name_in_use on tills (tenant_id, branch_id, lower(name)) where revoked_at is null;

alter table tills enable row level security;
alter table tills force row level security;
create policy tenant_isolation on tills using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id());

grant select, insert on tills to kyapta_app;
grant update (last_seen_at, revoked_at, revoked_by) on tills to kyapta_app;

-- Before anyone is signed in, the till key is the only thing that says which business
-- this is. Like auth_find_session, this looks it up without opening the tables.
create or replace function auth_find_till(p_token_hash bytea)
returns table (till_id uuid, tenant_id uuid, branch_id uuid, name text, revoked_at timestamptz, tenant_status text)
language sql stable security definer set search_path = public as $$
  select k.id, k.tenant_id, k.branch_id, k.name, k.revoked_at, t.status
    from tills k
    join tenants t on t.id = k.tenant_id
   where k.token_hash = p_token_hash
$$;

revoke all on function auth_find_till(bytea) from public;
grant execute on function auth_find_till(bytea) to kyapta_app;