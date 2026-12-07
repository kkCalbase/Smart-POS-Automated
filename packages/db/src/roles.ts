export const DEFAULT_ROLES: Record<string, readonly string[]> = {
  Owner: [
    "sales.sell", "sales.discount_small", "sales.discount_large", "sales.refund", "sales.void",
    "catalog.view", "catalog.manage", "catalog.change_price",
    "inventory.receive", "inventory.adjust",
    "purchasing.manage", "purchasing.pay",
    "finance.expense", "finance.view_cost",
    "reports.view", "users.manage", "settings.manage", "branches.manage", "audit.view",
  ],
  "Branch Manager": [
    "sales.sell", "sales.discount_small", "sales.discount_large", "sales.refund", "sales.void",
    "catalog.view", "inventory.receive", "purchasing.manage",
    "finance.expense", "finance.view_cost", "reports.view",
  ],
  Cashier: ["sales.sell", "sales.discount_small", "catalog.view"],
  Storekeeper: ["catalog.view", "inventory.receive"],
  Accountant: ["purchasing.manage", "finance.expense", "finance.view_cost", "reports.view", "audit.view"],
};

/** Document types numbered by the server, with their default prefixes. */
export const DEFAULT_SEQUENCES: ReadonlyArray<{ docType: string; prefix: string }> = [
  { docType: "INVOICE", prefix: "INV-" },
  { docType: "CREDIT_NOTE", prefix: "CN-" },
  { docType: "QUOTATION", prefix: "QT-" },
  { docType: "PURCHASE_ORDER", prefix: "PO-" },
  { docType: "GRN", prefix: "GRN-" },
  { docType: "GRN", prefix: "GRN-" },
  { docType: "RECEIPT", prefix: "RCP-" },

];
