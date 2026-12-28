alter table sale_lines
  add column unit_cost_cents bigint check (unit_cost_cents is null or unit_cost_cents >= 0);

-- reports across all branches look sales and refunds up by business and date
create index sales_tenant_created on sales (tenant_id, created_at);
create index refunds_tenant_created on refunds (tenant_id, created_at);
create index shifts_tenant_closed on shifts (tenant_id, closed_at);