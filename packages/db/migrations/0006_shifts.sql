-- Feature 6: cash-up. A cashier opens a shift with a float, every sale belongs to a
-- shift, cash taken out or put in is recorded with a reason, and closing the shift
-- compares the counted drawer with what the system expects. The closing report is
-- frozen when the shift closes, so later changes can never rewrite it.

create table shifts (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id),
  branch_id            uuid not null,
  cashier_id           uuid not null,
  status               text not null default 'OPEN' check (status in ('OPEN','CLOSED')),
  opening_float_cents  bigint not null check (opening_float_cents >= 0),
  opened_at            timestamptz not null default now(),
  closed_at            timestamptz,
  closed_by            uuid,
  expected_cash_cents  bigint,
  counted_cash_cents   bigint check (counted_cash_cents is null or counted_cash_cents >= 0),
  variance_cents       bigint,                        -- counted minus expected: + over, - short
  denominations        jsonb,                         -- what was counted, note by note
  close_note           text check (close_note is null or length(close_note) <= 300),
  report               jsonb,                         -- the Z report, frozen at close
  check (status <> 'CLOSED' or (closed_at is not null and closed_by is not null and expected_cash_cents is not null
                                and counted_cash_cents is not null and variance_cents is not null and report is not null)),
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, cashier_id) references users(tenant_id, id),
  foreign key (tenant_id, closed_by) references users(tenant_id, id)
);
-- a cashier has at most one open shift, anywhere
create unique index shifts_one_open_per_cashier on shifts (tenant_id, cashier_id) where status = 'OPEN';
create index shifts_recent on shifts (tenant_id, branch_id, opened_at desc);

-- once cashed up, a shift is history: the database refuses any change to it
create or replace function shifts_frozen_once_closed() returns trigger
language plpgsql as $$
begin
  if old.status = 'CLOSED' then
    raise exception 'a closed shift cannot be changed' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger shifts_frozen before update on shifts
  for each row execute function shifts_frozen_once_closed();

-- cash put into or taken out of the drawer during a shift
create table shift_cash_movements (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null,
  shift_id      uuid not null,
  kind          text not null check (kind in ('PAY_IN','PAY_OUT','DROP')),
  amount_cents  bigint not null check (amount_cents > 0),
  reason        text not null check (length(reason) between 3 and 200),
  user_id       uuid not null,
  created_at    timestamptz not null default now(),
  foreign key (tenant_id, shift_id) references shifts(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

-- every new sale belongs to a shift (sales made before this feature have none)
alter table sales add column shift_id uuid;
alter table sales add foreign key (tenant_id, shift_id) references shifts(tenant_id, id);
create index sales_shift on sales (tenant_id, shift_id);

do $$
declare t text;
begin
  foreach t in array array['shifts','shift_cash_movements']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

grant select, insert on shifts, shift_cash_movements to kyapta_app;
-- the only change ever made to a shift is closing it
grant update (status, closed_at, closed_by, expected_cash_cents, counted_cash_cents, variance_cents,
              denominations, close_note, report)
  on shifts to kyapta_app;