alter table tenants
  add column phone text
    check (phone is null or phone ~ '^\+?[0-9 ]{9,15}$'),
  add column email citext
    check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  add column address text
    check (address is null or length(address) <= 300),
  add column receipt_footer text
    check (receipt_footer is null or length(receipt_footer) <= 300),
  -- how cash totals are rounded: 0 = no rounding, 100 = nearest KES 1, 500 = KES 5, 1000 = KES 10
  add column cash_rounding_cents int not null default 100
    check (cash_rounding_cents in (0, 100, 500, 1000));

-- KRA only issues VAT registration to businesses with a KRA PIN
alter table tenants
  add constraint tenants_vat_needs_kra_pin check (not vat_registered or kra_pin is not null);

-- The app may change settings, but never slug, status, currency or id.
-- Subscription status is changed only by Kyapta staff (admin role).
revoke update on tenants from kyapta_app;
grant update (name, kra_pin, vat_registered, prices_include_tax, phone, email, address,
              receipt_footer, cash_rounding_cents)
  on tenants to kyapta_app;