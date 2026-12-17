import {
  bigint,
  bigserial,
  boolean,
  char,
  customType,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";


const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  kraPin: text("kra_pin"),
  vatRegistered: boolean("vat_registered").notNull().default(false),
  currency: char("currency", { length: 3 }).notNull().default("KES"),
  pricesIncludeTax: boolean("prices_include_tax").notNull().default(true),
  status: text("status").notNull().default("TRIAL"),
  createdAt: ts("created_at").notNull().defaultNow(),
  phone: text("phone"),
  email: text("email"),
  address: text("address"),
  receiptFooter: text("receipt_footer"),
  cashRoundingCents: integer("cash_rounding_cents").notNull().default(100),
});

export const branches = pgTable("branches", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  email: text("email"),
  phone: text("phone"),
  fullName: text("full_name").notNull(),
  passwordHash: text("password_hash"),
  pinHash: text("pin_hash"),
  status: text("status").notNull().default("ACTIVE"),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: ts("locked_until"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const permissions = pgTable("permissions", {
  code: text("code").primaryKey(),
  description: text("description").notNull(),
});

export const roles = pgTable("roles", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  isSystem: boolean("is_system").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const rolePermissions = pgTable(
  "role_permissions",
  {
    tenantId: uuid("tenant_id").notNull(),
    roleId: uuid("role_id").notNull(),
    permissionCode: text("permission_code").notNull(),
  },
  (t) => [primaryKey({ columns: [t.roleId, t.permissionCode] })],
);

export const userRoles = pgTable("user_roles", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  roleId: uuid("role_id").notNull(),
  branchId: uuid("branch_id"),
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  kind: text("kind").notNull(),
  deviceId: text("device_id"),
  ip: inet("ip"),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
});

export const auditLogs = pgTable("audit_logs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  occurredAt: ts("occurred_at").notNull(),
  userId: uuid("user_id"),
  action: text("action").notNull(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id"),
  before: jsonb("before"),
  after: jsonb("after"),
  reason: text("reason"),
  deviceId: text("device_id"),
  ip: inet("ip"),
  prevHash: bytea("prev_hash"),
  hash: bytea("hash").notNull(),
});

export const documentSequences = pgTable(
  "document_sequences",
  {
    tenantId: uuid("tenant_id").notNull(),
    scope: text("scope").notNull(),
    docType: text("doc_type").notNull(),
    prefix: text("prefix").notNull(),
    nextValue: bigint("next_value", { mode: "number" }).notNull().default(1),
    pad: integer("pad").notNull().default(6),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.scope, t.docType] })],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    tenantId: uuid("tenant_id").notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code"),
    response: jsonb("response"),
    createdAt: ts("created_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

export const productCategories = pgTable("product_categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const products = pgTable("products", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  sku: text("sku"),
  barcode: text("barcode"),
  categoryId: uuid("category_id"),
  unit: text("unit").notNull().default("PCS"),
  sellingPriceCents: bigint("selling_price_cents", { mode: "number" }).notNull(),
  costPriceCents: bigint("cost_price_cents", { mode: "number" }),
  taxCategory: text("tax_category").notNull().default("STANDARD"),
  status: text("status").notNull().default("ACTIVE"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const stockReceipts = pgTable("stock_receipts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  number: text("number").notNull(),
  supplierName: text("supplier_name"),
  supplierRef: text("supplier_ref"),
  note: text("note"),
  receivedBy: uuid("received_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const stockReceiptLines = pgTable("stock_receipt_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  receiptId: uuid("receipt_id").notNull(),
  productId: uuid("product_id").notNull(),
  qtyMilli: bigint("qty_milli", { mode: "number" }).notNull(),
  unitCostCents: bigint("unit_cost_cents", { mode: "number" }),
});

export const stockLevels = pgTable(
  "stock_levels",
  {
    tenantId: uuid("tenant_id").notNull(),
    branchId: uuid("branch_id").notNull(),
    productId: uuid("product_id").notNull(),
    qtyMilli: bigint("qty_milli", { mode: "number" }).notNull().default(0),
    reorderLevelMilli: bigint("reorder_level_milli", { mode: "number" }).notNull().default(0),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.branchId, t.productId] })],
);

export const stockMovements = pgTable("stock_movements", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  productId: uuid("product_id").notNull(),
  kind: text("kind").notNull(),
  qtyChangeMilli: bigint("qty_change_milli", { mode: "number" }).notNull(),
  balanceAfterMilli: bigint("balance_after_milli", { mode: "number" }).notNull(),
  reason: text("reason"),
  note: text("note"),
  receiptId: uuid("receipt_id"),
  saleId: uuid("sale_id"),
  userId: uuid("user_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const sales = pgTable("sales", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  /** who the sale was for; always set when part of it is on account (Feature 11) */
  customerId: uuid("customer_id"),
  number: text("number").notNull(),
  cashierId: uuid("cashier_id").notNull(),
  pricesIncludeTax: boolean("prices_include_tax").notNull(),
  vatRegistered: boolean("vat_registered").notNull(),
  grossCents: bigint("gross_cents", { mode: "number" }).notNull(),
  discountCents: bigint("discount_cents", { mode: "number" }).notNull().default(0),
  netCents: bigint("net_cents", { mode: "number" }).notNull(),
  taxCents: bigint("tax_cents", { mode: "number" }).notNull(),
  totalCents: bigint("total_cents", { mode: "number" }).notNull(),
  roundingCents: bigint("rounding_cents", { mode: "number" }).notNull().default(0),
  amountDueCents: bigint("amount_due_cents", { mode: "number" }).notNull(),
  paidCents: bigint("paid_cents", { mode: "number" }).notNull(),
  changeCents: bigint("change_cents", { mode: "number" }).notNull().default(0),
  status: text("status").notNull().default("COMPLETED"),
  voidedAt: ts("voided_at"),
  voidedBy: uuid("voided_by"),
  voidReason: text("void_reason"),
  createdAt: ts("created_at").notNull().defaultNow(),
  shiftId: uuid("shift_id"),
});

export const saleLines = pgTable("sale_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  saleId: uuid("sale_id").notNull(),
  lineNo: integer("line_no").notNull(),
  productId: uuid("product_id").notNull(),
  name: text("name").notNull(),
  unit: text("unit").notNull(),
  qtyMilli: bigint("qty_milli", { mode: "number" }).notNull(),
  unitPriceCents: bigint("unit_price_cents", { mode: "number" }).notNull(),
  discountCents: bigint("discount_cents", { mode: "number" }).notNull().default(0),
  taxCategory: text("tax_category").notNull(),
  rateBp: integer("rate_bp").notNull(),
  netCents: bigint("net_cents", { mode: "number" }).notNull(),
  taxCents: bigint("tax_cents", { mode: "number" }).notNull(),
  totalCents: bigint("total_cents", { mode: "number" }).notNull(),
  unitCostCents: bigint("unit_cost_cents", { mode: "number" }),
});

export const salePayments = pgTable("sale_payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  saleId: uuid("sale_id").notNull(),
  method: text("method").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  reference: text("reference"),
  /** set when the customer paid by a prompt on their phone (Feature 10) */
  mpesaRequestId: uuid("mpesa_request_id"),
});

export const shifts = pgTable("shifts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  cashierId: uuid("cashier_id").notNull(),
  status: text("status").notNull().default("OPEN"),
  openingFloatCents: bigint("opening_float_cents", { mode: "number" }).notNull(),
  openedAt: ts("opened_at").notNull().defaultNow(),
  closedAt: ts("closed_at"),
  closedBy: uuid("closed_by"),
  expectedCashCents: bigint("expected_cash_cents", { mode: "number" }),
  countedCashCents: bigint("counted_cash_cents", { mode: "number" }),
  varianceCents: bigint("variance_cents", { mode: "number" }),
  denominations: jsonb("denominations"),
  closeNote: text("close_note"),
  report: jsonb("report"),
});

export const shiftCashMovements = pgTable("shift_cash_movements", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  shiftId: uuid("shift_id").notNull(),
  kind: text("kind").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  reason: text("reason").notNull(),
  userId: uuid("user_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const refunds = pgTable("refunds", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  saleId: uuid("sale_id").notNull(),
  number: text("number").notNull(),
  shiftId: uuid("shift_id"),
  refundedBy: uuid("refunded_by").notNull(),
  reason: text("reason").notNull(),
  restock: boolean("restock").notNull(),
  method: text("method").notNull(),
  reference: text("reference"),
  netCents: bigint("net_cents", { mode: "number" }).notNull(),
  taxCents: bigint("tax_cents", { mode: "number" }).notNull(),
  totalCents: bigint("total_cents", { mode: "number" }).notNull(),
  roundingCents: bigint("rounding_cents", { mode: "number" }).notNull().default(0),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const refundLines = pgTable("refund_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  refundId: uuid("refund_id").notNull(),
  saleLineId: uuid("sale_line_id").notNull(),
  productId: uuid("product_id").notNull(),
  qtyMilli: bigint("qty_milli", { mode: "number" }).notNull(),
  netCents: bigint("net_cents", { mode: "number" }).notNull(),
  taxCents: bigint("tax_cents", { mode: "number" }).notNull(),
  totalCents: bigint("total_cents", { mode: "number" }).notNull(),
});

export const tills = pgTable("tills", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  name: text("name").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  createdBy: uuid("created_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at"),
  revokedAt: ts("revoked_at"),
  revokedBy: uuid("revoked_by"),
});

export const mpesaSettings = pgTable("mpesa_settings", {
  tenantId: uuid("tenant_id").primaryKey(),
  environment: text("environment").notNull(),
  kind: text("kind").notNull(),
  shortcode: text("shortcode").notNull(),
  tillNumber: text("till_number"),
  accountReference: text("account_reference"),
  consumerKeyEnc: text("consumer_key_enc").notNull(),
  consumerSecretEnc: text("consumer_secret_enc").notNull(),
  passkeyEnc: text("passkey_enc").notNull(),
  keyHint: text("key_hint").notNull(),
  updatedBy: uuid("updated_by").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const mpesaRequests = pgTable("mpesa_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  requestedBy: uuid("requested_by").notNull(),
  phone: text("phone").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  status: text("status").notNull().default("PENDING"),
  callbackTokenHash: bytea("callback_token_hash").notNull(),
  sentAt: ts("sent_at"),
  merchantRequestId: text("merchant_request_id"),
  checkoutRequestId: text("checkout_request_id"),
  resultCode: text("result_code"),
  resultMessage: text("result_message"),
  receiptNumber: text("receipt_number"),
  paidAt: ts("paid_at"),
  lastCheckedAt: ts("last_checked_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  phone: text("phone"),
  kraPin: text("kra_pin"),
  notes: text("notes"),
  creditLimitCents: bigint("credit_limit_cents", { mode: "number" }).notNull().default(0),
  balanceCents: bigint("balance_cents", { mode: "number" }).notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdBy: uuid("created_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const customerLedger = pgTable("customer_ledger", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  customerId: uuid("customer_id").notNull(),
  branchId: uuid("branch_id").notNull(),
  kind: text("kind").notNull(),
  amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  balanceAfter: bigint("balance_after", { mode: "number" }).notNull(),
  saleId: uuid("sale_id"),
  refundId: uuid("refund_id"),
  number: text("number"),
  method: text("method"),
  reference: text("reference"),
  mpesaRequestId: uuid("mpesa_request_id"),
  shiftId: uuid("shift_id"),
  note: text("note"),
  createdBy: uuid("created_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});