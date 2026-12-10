-- Feature 10: M-Pesa STK push. The till sends a payment prompt to the customer's phone
-- (Safaricom Daraja "Lipa na M-Pesa Online"), and the sale completes once Safaricom
-- confirms the payment.

-- Each business connects its own M-Pesa till or paybill. The Daraja keys and passkey
-- are stored encrypted by the API (AES-256-GCM, key in DATA_ENCRYPTION_KEY); the
-- database never sees them in the clear, and the API never sends them back out.
create table mpesa_settings (
  tenant_id            uuid primary key references tenants(id),
  environment          text not null check (environment in ('SANDBOX','PRODUCTION')),
  kind                 text not null check (kind in ('TILL','PAYBILL')),
  shortcode            text not null check (shortcode ~ '^[0-9]{5,7}$'),      -- paybill, or the store number for a till
  till_number          text check (till_number is null or till_number ~ '^[0-9]{5,7}$'),
  account_reference    text check (account_reference is null or length(account_reference) <= 12),
  consumer_key_enc     text not null,
  consumer_secret_enc  text not null,
  passkey_enc          text not null,
  key_hint             text not null,                                        -- last 4 of the consumer key, to recognise it
  updated_by           uuid not null,
  updated_at           timestamptz not null default now(),
  check (kind = 'PAYBILL' or till_number is not null),
  foreign key (tenant_id, updated_by) references users(tenant_id, id)
);

-- One row per payment prompt sent. It moves PENDING -> PAID or FAILED, and nothing else
-- about it ever changes. The phone is kept so a manager can trace a payment.
create table mpesa_requests (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id),
  branch_id            uuid not null,
  requested_by         uuid not null,
  phone                text not null check (phone ~ '^254[17][0-9]{8}$'),
  amount_cents         bigint not null check (amount_cents >= 100 and amount_cents % 100 = 0),
  status               text not null default 'PENDING' check (status in ('PENDING','PAID','FAILED')),
  callback_token_hash  bytea not null,                                       -- proves a callback came for this request
  sent_at              timestamptz,                                          -- set once, by whoever sends it to Safaricom
  merchant_request_id  text,
  checkout_request_id  text unique,
  result_code          text,
  result_message       text,
  receipt_number       text check (receipt_number is null or receipt_number ~ '^[A-Z0-9]{10}$'),
  paid_at              timestamptz,
  last_checked_at      timestamptz,
  created_at           timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches(tenant_id, id),
  foreign key (tenant_id, requested_by) references users(tenant_id, id)
);
create unique index mpesa_requests_receipt_once on mpesa_requests (tenant_id, receipt_number) where receipt_number is not null;
create index mpesa_requests_branch_status on mpesa_requests (tenant_id, branch_id, status, created_at);

-- a payment made by prompt points at its request, and each request pays for one sale only
alter table sale_payments add column mpesa_request_id uuid;
alter table sale_payments add foreign key (tenant_id, mpesa_request_id) references mpesa_requests(tenant_id, id);
create unique index sale_payments_request_once on sale_payments (mpesa_request_id) where mpesa_request_id is not null;

do $$
declare t text;
begin
  foreach t in array array['mpesa_settings','mpesa_requests']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;

grant select, insert, update on mpesa_settings to kyapta_app;
grant select, insert on mpesa_requests to kyapta_app;
grant update (status, sent_at, merchant_request_id, checkout_request_id, result_code, result_message,
              receipt_number, paid_at, last_checked_at) on mpesa_requests to kyapta_app;

-- Safaricom's callback arrives with no session. The request id and the secret token in
-- the callback address say which business it belongs to; nothing else is revealed.
create or replace function mpesa_find_request(p_id uuid, p_token_hash bytea)
returns table (tenant_id uuid, checkout_request_id text)
language sql stable security definer set search_path = public as $$
  select r.tenant_id, r.checkout_request_id
    from mpesa_requests r
   where r.id = p_id and r.callback_token_hash = p_token_hash
$$;

revoke all on function mpesa_find_request(uuid, bytea) from public;
grant execute on function mpesa_find_request(uuid, bytea) to kyapta_app;