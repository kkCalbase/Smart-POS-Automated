export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: unknown) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("content-type", "application/json");
  if (init.idempotencyKey) headers.set("idempotency-key", init.idempotencyKey);
  const res = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: "include" });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const message = typeof body?.message === "string" ? body.message : `Request failed (${res.status})`;
    throw new ApiError(res.status, message, body);
  }
  return body as T;
}

export interface Me {
  user: { id: string; fullName: string; email: string | null };
  tenant: { id: string; name: string; slug: string; status: string; kraPin: string | null; vatRegistered: boolean };
  roles: { name: string; branchId: string | null }[];
  permissions: string[];
  sessionKind: "WEB" | "POS";
  /** set when signed in with a PIN at a till (Feature 8) */
  till: { id: string; name: string; branchId: string; branchName: string } | null;
}

export interface Branch {
  id: string;
  code: string;
  name: string;
  createdAt: string;
}

export interface AuditRow {
  seq: number;
  occurredAt: string;
  action: string;
  entityType: string;
  entityId: string | null;
}

export interface StaffMember {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  status: "ACTIVE" | "DISABLED";
  hasPin: boolean;
  canSignInToBackOffice: boolean;
  locked: boolean;
  role: { id: string; name: string } | null;
  branch: { id: string; code: string; name: string } | null;
  createdAt: string;
}

export interface Role {
  id: string;
  name: string;
  isSystem: boolean;
  permissions: string[];
  assignable: boolean;
}

/** Turns an API validation error into { field: message } for showing under form fields. */
export function fieldErrors(err: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (err instanceof ApiError) {
    const issues = (err.body as { issues?: { path: string; message: string }[] } | null)?.issues ?? [];
    for (const i of issues) out[i.path || "form"] ??= i.message;
  }
  return out;
}

export interface BusinessSettings {
  name: string;
  slug: string;
  status: string;
  currency: string;
  kraPin: string | null;
  vatRegistered: boolean;
  pricesIncludeTax: boolean;
  phone: string | null;
  email: string | null;
  address: string | null;
  receiptFooter: string | null;
  cashRoundingCents: 0 | 100 | 500 | 1000;
}

export type Unit = "PCS" | "KG" | "G" | "L" | "ML" | "M" | "PACK" | "BOX" | "DOZEN";
export type ProductTaxCategory = "STANDARD" | "ZERO_RATED" | "EXEMPT";

export interface Product {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  unit: Unit;
  sellingPriceCents: number;
  /** only sent to people with finance.view_cost */
  costPriceCents?: number | null;
  taxCategory: ProductTaxCategory;
  status: "ACTIVE" | "ARCHIVED";
  category: { id: string; name: string } | null;
  updatedAt: string;
}

export interface ProductCategory {
  id: string;
  name: string;
  productCount: number;
}

export interface ImportResult {
  dryRun: boolean;
  committed: boolean;
  created: number;
  updated: number;
  unchanged: number;
  errors: { row: number; message: string }[];
}

export interface StockItem {
  product: { id: string; name: string; sku: string | null; barcode: string | null; unit: Unit; category: string | null };
  qtyMilli: number;
  reorderLevelMilli: number;
  status: "OK" | "LOW" | "OUT";
  /** only sent to people with finance.view_cost */
  valueCents?: number | null;
}

export interface StockList {
  items: StockItem[];
  total: number;
  summary: { products: number; low: number; out: number; valueCents?: number };
}

export interface StockReceiptSummary {
  id: string;
  number: string;
  supplierName: string | null;
  supplierRef: string | null;
  receivedBy: string | null;
  lines: number;
  totalCostCents?: number | null;
  createdAt: string;
}

export interface StockReceipt {
  id: string;
  number: string;
  branchId: string;
  supplierName: string | null;
  supplierRef: string | null;
  note: string | null;
  receivedBy: string | null;
  createdAt: string;
  lines: { productId: string; name: string; unit: Unit; qtyMilli: number; unitCostCents?: number | null }[];
}

export interface StockMovement {
  id: number;
  kind: "RECEIVE" | "ADJUST" | "SALE" | "RETURN" | "TRANSFER_IN" | "TRANSFER_OUT";
  changeMilli: number;
  balanceAfterMilli: number;
  reason: string | null;
  note: string | null;
  receiptNumber: string | null;
  user: string | null;
  createdAt: string;
}

/** ACCOUNT: the customer pays later (Feature 11) */
export type PaymentMethod = "CASH" | "MPESA" | "CARD" | "ACCOUNT";

export interface Sale {
  id: string;
  number: string;
  branchId: string;
  branchCode: string;
  branchName: string;
  cashier: string | null;
  status: "COMPLETED" | "VOIDED";
  pricesIncludeTax: boolean;
  vatRegistered: boolean;
  grossCents: number;
  discountCents: number;
  netCents: number;
  taxCents: number;
  totalCents: number;
  roundingCents: number;
  amountDueCents: number;
  paidCents: number;
  changeCents: number;
  voidedAt: string | null;
  voidReason: string | null;
  createdAt: string;
  lines: {
    id: string; productId: string; name: string; unit: Unit; qtyMilli: number; unitPriceCents: number; discountCents: number;
    taxCategory: "STANDARD" | "ZERO_RATED" | "EXEMPT" | "NON_VAT"; netCents: number; taxCents: number; totalCents: number;
    refundedQtyMilli: number;
  }[];
  payments: { method: PaymentMethod; amountCents: number; reference: string | null }[];
  /** who the sale was for; balanceAfterCents is what they owed right after it went on account */
  customer?: { id: string; name: string; balanceAfterCents: number | null } | null;
  refunds: { id: string; number: string; method: PaymentMethod; amountCents: number; createdAt: string }[];
}

export interface SalesDay {
  date: string;
  summary: {
    count: number; voided: number; totalCents: number; taxCents: number;
    /** money taken per method, after change and refunds */
    byMethod: Record<PaymentMethod, number>;
    refunds: { count: number; amountCents: number };
    netCents: number;
  };
  items: {
    id: string; number: string; totalCents: number; amountDueCents: number; status: Sale["status"];
    cashier: string | null; items: number; methods: PaymentMethod[]; createdAt: string;
  }[];
  refunds: {
    id: string; number: string; saleId: string; saleNumber: string; method: PaymentMethod;
    amountCents: number; refundedBy: string | null; createdAt: string;
  }[];
}

export type CashMovementKind = "PAY_IN" | "PAY_OUT" | "DROP";

/** A shift and its figures. While a cashier's own shift is open the view is blind: no expected cash. */
export interface Shift {
  id: string;
  branchId: string;
  branchName: string;
  cashierId: string;
  cashier: string | null;
  status: "OPEN" | "CLOSED";
  blind: boolean;
  openedAt: string;
  closedAt: string | null;
  closedBy: string | null;
  openingFloatCents: number;
  sales: {
    count: number; voided: number; totalCents?: number; taxCents?: number; discountCents?: number;
    byMethod?: Record<PaymentMethod, number>;
  };
  movements: { kind: CashMovementKind; amountCents: number; reason: string; user: string | null; createdAt: string }[];
  payInsCents?: number;
  payOutsCents?: number;
  dropsCents?: number;
  /** cash refunds out of this drawer (absent on reports closed before refunds existed) */
  refundsCount?: number;
  refundsCents?: number;
  /** cash customers paid off their accounts into this drawer (missing on cash-ups before Feature 11) */
  accountPaymentsCount?: number;
  accountPaymentsCents?: number;
  expectedCashCents?: number;
  countedCashCents: number | null;
  varianceCents: number | null;
  denominations: { notes: Record<string, number>; coinsCents: number } | null;
  closeNote: string | null;
}

export interface ShiftDay {
  date: string;
  items: {
    id: string; status: Shift["status"]; cashier: string | null; openedAt: string; closedAt: string | null;
    openingFloatCents: number; expectedCashCents: number | null; countedCashCents: number | null;
    varianceCents: number | null; salesCount: number;
  }[];
}

/** A credit note: goods returned and money given back. */
export interface Refund {
  id: string;
  number: string;
  saleId: string;
  saleNumber: string;
  branchName: string;
  refundedBy: string | null;
  reason: string;
  restock: boolean;
  method: PaymentMethod;
  reference: string | null;
  netCents: number;
  taxCents: number;
  totalCents: number;
  roundingCents: number;
  amountCents: number;
  vatRegistered: boolean;
  createdAt: string;
  lines: { name: string; unit: Unit; qtyMilli: number; taxCategory: string; totalCents: number; taxCents: number }[];
}

/** What a till computer shows before anyone is signed in. */
export interface TillInfo {
  till: { id: string; name: string };
  business: string;
  branch: string;
  staff: { id: string; fullName: string }[];
}

export interface TillDevice {
  id: string;
  name: string;
  branchName: string;
  createdBy: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  signedIn: number;
}

export interface ReportSummary {
  from: string;
  to: string;
  branchId: string | null;
  totals: {
    salesCount: number; voidedCount: number; takingsCents: number; refundsCount: number; refundsCents: number;
    netTakingsCents: number; averageSaleCents: number; discountCents: number; vatCents: number; salesExVatCents: number;
    /** only for people with finance.view_cost */
    profit?: { cogsCents: number; grossProfitCents: number; marginBp: number; estimatedCostSalesCents: number; noCostSalesCents: number };
  };
  daily: { date: string; salesCount: number; takingsCents: number; refundsCents: number; netCents: number }[];
  byMethod: Record<PaymentMethod, number>;
  accounts: { soldOnAccountCents: number; paidBackCents: number; paymentsCount: number; owedNowCents: number; customersOwing: number };
  topProducts: { productId: string; name: string; unit: Unit; qtyMilli: number; salesCents: number; salesExVatCents: number; profitCents?: number | null }[];
  cashiers: {
    userId: string; name: string; salesCount: number; takingsCents: number; averageSaleCents: number;
    voidedCount: number; discountCents: number; shiftsClosed: number; shiftsShort: number; varianceCents: number;
  }[];
  branches: { branchId: string; code: string; name: string; salesCount: number; takingsCents: number; refundsCents: number; netTakingsCents: number }[] | null;
  vat: { category: "STANDARD" | "ZERO_RATED" | "EXEMPT" | "NON_VAT"; salesExVatCents: number; vatCents: number; salesCents: number }[];
}

export interface ReportAlerts {
  stock: { outCount: number; lowCount: number };
  runningLow: { name: string; unit: Unit; branch: string; qtyMilli: number; reorderLevelMilli: number }[];
  openShifts: { id: string; cashier: string; branch: string; openedAt: string }[];
}

/** M-Pesa connection in Settings (Feature 10). The keys themselves never come back. */
export interface MpesaSettings {
  configured: boolean;
  environment?: "SANDBOX" | "PRODUCTION";
  kind?: "TILL" | "PAYBILL";
  shortcode?: string;
  tillNumber?: string | null;
  accountReference?: string | null;
  /** last 4 characters of the saved consumer key */
  keyHint?: string;
  updatedAt?: string;
  updatedBy?: string | null;
  /** false until DATA_ENCRYPTION_KEY is set on the API */
  canSave: boolean;
  /** true when Safaricom can call the API back; otherwise tills ask every few seconds */
  callbacks: boolean;
}

/** A payment prompt sent to a customer's phone. */
export interface MpesaRequest {
  id: string;
  branchId: string;
  status: "PENDING" | "PAID" | "FAILED";
  amountCents: number;
  /** masked, e.g. "0712 *** 678" */
  phone: string;
  /** the M-Pesa code; may arrive a little after the payment */
  receiptNumber: string | null;
  /** why it failed, in words for the customer */
  message: string | null;
  /** already on a sale */
  used: boolean;
  createdAt: string;
  paidAt: string | null;
}

/** A customer as lists show them (Feature 11). Balances: + they owe, − they are in credit. */
export interface Customer {
  id: string;
  name: string;
  /** 2547XXXXXXXX */
  phone: string | null;
  kraPin: string | null;
  creditLimitCents: number;
  balanceCents: number;
  /** what they can still take on account */
  availableCents: number;
  isActive: boolean;
  /** what is owed, by how old it is (payments clear the oldest first) */
  aging: { d0_30: number; d31_60: number; d61_90: number; d90Plus: number };
  oldestUnpaidAt: string | null;
  lastActivityAt: string | null;
}

export interface CustomerList {
  customers: Customer[];
  totals: { owedCents: number; customersOwing: number; over60Cents: number };
}

export interface LedgerEntry {
  id: string;
  kind: "SALE" | "VOID" | "PAYMENT" | "REFUND" | "ADJUSTMENT";
  amountCents: number;
  balanceAfterCents: number;
  number: string | null;
  method: "CASH" | "MPESA" | "CARD" | null;
  reference: string | null;
  note: string | null;
  saleId: string | null;
  saleNumber: string | null;
  refundNumber: string | null;
  branch: string;
  by: string | null;
  createdAt: string;
}

export interface CustomerDetail extends Customer {
  notes: string | null;
  createdAt: string;
  /** oldest first, with the balance after each line */
  statement: LedgerEntry[];
}

/** A payment off an account, laid out for its receipt. */
export interface CustomerPayment {
  id: string;
  number: string;
  method: "CASH" | "MPESA" | "CARD";
  reference: string | null;
  amountCents: number;
  balanceAfterCents: number;
  customerId: string;
  customerName: string;
  branchName: string;
  receivedBy: string | null;
  note: string | null;
  createdAt: string;
}

/** 254712345678 -> "0712 345 678" */
export function displayPhone(phone: string | null): string {
  if (!phone) return "";
  const local = `0${phone.slice(3)}`;
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}